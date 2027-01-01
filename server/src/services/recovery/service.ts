import { NATIVE_STATUS_COMMITTER_ACTOR_ID } from "../issue-rewake-throttle.js";
import { PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE } from "../project-storage-environment-reason.js";
import { REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE } from "../remote-workspace-environment-reason.js";
import { RESTRICTED_WORKSPACE_SOURCE_REASON } from "../workspace-source-restriction.js";
import { WORKSPACE_RUNTIME_UPDATING_CODE, WORKSPACE_STORAGE_INCOMPLETE_CODE, WORKSPACE_STORAGE_PENDING_CODE } from "../workspace-provider-failure.js";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { notifyScheduledRetryDispatch } from "../run-dispatch-notifications.js";
import { insertLiveRun, lockIssueForLiveRunInsert } from "../heartbeat/live-run-insert.js";
import { restoreHoldReleasedForCurrentOwnerPredicate, getExecutionBlocker } from "../execution-blocker.js";
import { wakeWaitersOfStalledIssues, type BlockerStallWakeup } from "./blocker-stall-wakeups.js";
import { wakeReadyPoolDependentsForBlocker } from "../headless-task-queue.js";
import { failedRunWorkspaceHoldRefusesStart } from "../remote-workspace-writer-hold.js";
import { ANTIGRAVITY_SWARM_UNAVAILABLE } from "../antigravity-swarm-refusal.js";
import { TRUST_PRESET_DENY_REASONS } from "../trust-preset-resolver.js";
import { DEPENDENCY_WAKE_REPEATED_FAILURE_STREAK, readDependencyWakeCircuit } from "./dependency-wake-circuit-breaker.js";
import { INTERACTION_DELIVERY_DENIED, isInteractionDeliveryDeniedRun } from "../agent-interaction-delivery.js";
import { OWNER_UNPROVABLE_CAUSE } from "./owner-gone-attestation.js";
import { promoteDeferredWorkIntents } from "../work-intent-outbox.js";
import { isContextCompactionRun } from "../context-compaction.js";
import { notifyNativeEnvironmentSettlement } from "../native-environment-settlement-notifications.js";
import { notifyExternalAgentSettlement } from "../../modules/external-agents/index.js";
import { notifyNativeStatusReassessment } from "../native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery } from "../unsafe-workspace-export-notifications.js";
import { notifyCancelledWorkspacePreservation } from "../cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "../instruction-collection-notifications.js";
import { notifyChatRunMilestones } from "../chat-run-milestone-notifications.js";
import { boundRunIssueId } from "../run-task-binding.js";
import { REMOTE_WORKSPACE_PREPARATION_TIMEOUT_CODE, REMOTE_WORKSPACE_RESTORE_FAILED_CODE } from "../remote-workspace-transport.js";
import { REUSABLE_SANDBOX_RESUME_FAILED_CODE } from "../reusable-sandbox-resume-error.js";
import { PLUGIN_WORKER_UNAVAILABLE_CODE } from "../plugin-worker-unavailable-error.js";
import { PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE } from "../plugin-runner-task-cleanup-pending-error.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "../environment-provider-unavailable-error.js";
import { REPOSITORY_BUSY_CODE, REPOSITORY_NOT_WRITABLE_CODE } from "../repository-busy-error.js";
import { MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE } from "../managed-project-auth-check-unavailable-error.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { NATIVE_SANDBOX_DISK_FULL } from "../native-runtime/native-sandbox-disk-full.js";
import {
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED,
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED,
} from "../native-runtime/native-staged-attachment-diagnostics.js";
import { recoveryRunContextColumn, recoveryRunVersionColumn } from "./run-context-read.js";
import { recoveryRunResultColumn } from "./run-result-read.js";
import { readLegacyDispositionSource } from "./legacy-disposition-read.js";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import { onboardingFirstTaskAwaitingUserSql, awaitingFirstUserInputSql } from "./onboarding-first-task-wait.js";
import { isAiAuthenticationBlocked, isProviderAccessFailure, isProviderAccessActionRequired } from "../ai-auth-failure.js";
import {
  CLAUDE_CODE_VERSION_FAILURE,
  describeClaudeCodeVersionFailure,
  isClaudeCodeVersionFailure,
} from "../claude-code-version-failure.js";
import { hasCommittedNativePlanWait } from "../native-runtime/native-plan-wait.js";
import { ensureNativePlanReviewCard } from "../native-runtime/native-plan-review-card.js";
import { hasCommittedNativeConversationTurnWait, hasCommittedNativeResponseWakeWait } from "../native-runtime/native-response-wake-wait.js";
import { listExternalReviewWaits } from "../native-runtime/external-review-wait.js";
import { isNativeWorkspaceExportRepairCause } from "@paperclipai/shared";
import { pendingExternalConversationSettlement, settleSlackConversation } from "../slack-conversation-lifecycle.js";
import { externalConversationStateSql } from "../slack-conversation-state.js";
import { isIssueReviewPathRecoveryRun } from "./review-path-recovery.js";
import { escalateExhaustedIssueReviewPathRecovery } from "./review-path-recovery-escalation.js";
import { executionRetryAccounting, INTERRUPTED_PREPARATION_RETRY_REASON } from "../execution-recovery-attempt.js";
import { automaticFollowUpPacing } from "./automatic-follow-up-pacing.js";
import { assignedWorkSweep, ASSIGNED_WORK_CONTINUATION_SOURCE, type AssignedWorkDeps } from "./assigned-work-sweep.js";
import { continuationAllowance } from "./assigned-work-invariant.js";
import { taskAutomaticAttempts } from "./task-automatic-attempts.js";
import { isExplicitContinuationRetryClaim } from "../explicit-continuation-retry-claim.js";
import {
  decideLegacyContinuation, legacyDispositionEpisode, legacyDispositionFingerprint,
  LEGACY_DISPOSITION_REPAIR_INSTRUCTION, type LegacyDispositionEpisode,
} from "./legacy-continuation.js";
import { CONTROLLER_LEASE_LOST_FAILURE_CODE, liveLegacyControllerExpiresAt, hasLiveLegacyController, legacyControllerBootId } from "../legacy-controller-lease.js";
import {
  automaticRunCreationHeldUntil,
  reserveAutomaticRunCreation,
} from "./automatic-run-brake.js";
import {
  decideStrandedSucceededInProgressRecovery,
  readStrandedSucceededMaxPerSweep,
  STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE,
} from "./stranded-succeeded-in-progress.js";
import { activeIssueInteractionCondition } from "../issue-question-context.js";
import { isCompletedOnboardingHandoffWake } from "../chat-completion-delivery.js";
// `instanceSettingsService` is NOT re-imported here: the fork already imports it
// further down this same import block (upstream's copy would duplicate it).
import { isWaitingConversation, settleConversationTurnForRun, deliverConversationComments } from "../agent-conversations.js";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { columnPlaceholder, preparedStatement, preparedStatements } from "../prepared-statements.js";
import type { Db } from "@paperclipai/db";
import {
  hasCommittedNativeBoardResponseWait,
  readNativeBoardResponseWaitSource,
} from "../native-runtime/native-board-response-wait.js";
import { authorizeChatConversationForBoundRun, resolveExternalChatResponseWaitAuthorization } from "../native-runtime/chat-attachment-reuse.js";
import { EXTERNAL_CHAT_RESPONSE_WAIT_AUTHORIZATION_LOST } from "../native-runtime/status-arbiter.js";
import {
  ONBOARDING_FIRST_TASK_ORIGIN_KIND,
  PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
  INTENTIONALLY_OWNERLESS_LABEL,
  ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
  EXECUTION_RECONCILIATION_CAUSES,
  requiresExecutionReconciliation,
  type IssueCommentMetadata,
  type IssueCommentPresentation,
  type IssueRecoveryAction,
  type IssueUnblockDescriptor,
  isAgentStatusInvokable,
} from "@paperclipai/shared";
import {
  agents,
  agentTaskSessions,
  agentWakeupRequests,
  approvals,
  activityLog,
  chatConversations,
  companies,
  executionWorkspaces,
  budgetPolicies,
  heartbeatRunWatchdogDecisions,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issueApprovals,
  issueExecutionDecisions,
  issueRecoveryActions,
  issueWatchdogs,
  issueRelations,
  issueThreadInteractions,
  issueTreeHoldMembers,
  issueTreeHolds,
  issueLabels,
  issues,
  labels,
  nativeRunFinalizations,
  nativeRunResults,
  projects,
  statusDecisions,
  routines,
  unWakeableArchives,
  workAssessments,
  workspaceOperations,
} from "@paperclipai/db";
import { parseObject, asBoolean, asNumber } from "../../adapters/utils.js";
import { isPullOnlyAdapterType } from "../../adapters/builtin-adapter-types.js";
import { canContinueRecoveryRunAutomatically } from "../continuation-cause.js";
import { STRANDED_CONTINUATION_MAX_AGE_MS, STRANDED_KIND, strandedRunCauseIsTemporary, type StrandedHoldRun } from "./stranded-hold-continuation.js";
import { runningProcesses } from "../../adapters/index.js";
import {
  isNativeRunnerOwnershipHeld,
  nativeManualAdmissionHoldsExecution,
  nativeRunnerOwnershipNotHeldCondition,
} from "../native-runtime/native-runner-ownership.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { HttpError, forbidden, notFound } from "../../errors.js";
import { projectGitAuthorizationService } from "../project-git-authorization.js";
import { logger } from "../../middleware/logger.js";
import { handleRecoverySweepIssueError, runRecoverySweepIssue as runIsolatedRecoverySweepIssue, type RecoverySweepName } from "../../lib/recovery-sweep-isolation.js";
import { isRecoveryActionBoardParked, recoveryActionNotBoardParked } from "../recovery-carrier-park-state.js";
import {
  isPidAlive,
  isProcessGroupAlive,
  terminateLocalService,
} from "../local-service-supervisor.js";
import { proveRunProcessGone } from "../run-process-owner.js";
import { LEGACY_HOST_FALLBACK_EVENT } from "../native-runtime/native-restart-recovery.js";
import { redactSensitiveText } from "../../redaction.js";
import { isUniqueViolation } from "../../db-errors.js";
import {
  buildDependencyWakeWithheldActivity,
  readAttributedLandingDischarge,
} from "../blocker-closure.js";
// Fold 2c / SUP-9856 (fork audit contract since 77ad35d95): the fork's `logActivity` is
// best-effort and swallows failures, which is only right after a commit. Audits written inside a
// transaction use the propagating `logActivityInTransaction` so a failed audit rolls the mutation
// back instead of committing it unaudited; upstream's single `logActivity` already propagates.
// Sites are marked "Fold 2c / SUP-9856". Revisit if the fork drops the two-variant split.
import {
  logActivity,
  logActivityInTransaction,
  persistActivity,
  publishActivity,
  redactActivityDetails,
  type ActivityPublication,
} from "../activity-log.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { DISPATCH_UNLAUNCHED_ERROR_CODE } from "../heartbeat-stop-metadata.js";
import { isNonRetryablePreflightFailureCode } from "../non-retryable-preflight-failure-codes.js";
import { isWorkspaceGitScanFailureCode } from "../workspace-git-operation-scheduler.js";
import { emitAgentTaskRun } from "../agent-task-run-telemetry.js";
import { budgetService } from "../budgets.js";
import { instanceSettingsService } from "../instance-settings.js";
import { authorizationService } from "../authorization.js";
import { isBoardOwnedBudgetBlock } from "../budget-block-ownership.js";
import { unadmittedChatWakeupCondition } from "../durable-chat-wakeup.js";
import {
  DEFAULT_RECOVERY_ACTION_MAX_ATTEMPTS,
  OWNER_LIVE_HOLD_RECOVERY_KINDS,
  issueRecoveryActionService,
} from "../issue-recovery-actions.js";
import { SOURCE_TERMINAL_RESOLUTION } from "../issue-recovery-actions.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "../system-recovery-state.js";
import { isProviderQuotaActionRequired, parseProviderQuotaClockReset } from "../provider-quota-reset.js";
import { hasUnverifiedNativeWorkspaceFinalizationOwner } from "../native-runtime/native-workspace-finalization-recovery-state.js";
import {
  legacyExecutionNeedsReconciliationWithEvidence,
  legacyReconciliationRunFields,
  terminalizeLegacyExecution,
} from "../legacy-execution-recovery.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import { isExternalChatPresentationContext } from "../heartbeat-run-summary.js";
import {
  CHAT_CONTROL_RECOVERY_STOP_CODE,
  CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
  readChatControlRecoveryStop,
} from "../chat-control-recovery-stop.js";
import {
  IssueDependencyReadiness,
  TERMINAL_HEARTBEAT_RUN_STATUSES,
  issueService,
  executeIssuePostCommitActions,
  listIssueDependencyReadinessMap,
  listPermanentlyUnfinalizableBlockers as listPermanentlyUnfinalizableBlockersFromIssues,
  type IssuePostCommitAction,
} from "../issues.js";
import {
  applyIssueMonitorPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../issue-execution-policy.js";
import { isMonitorableIssueShape } from "./host-restart-strand-sweep.js";
import {
  REVIEW_PARTICIPANT_LIVE_WINDOW_MS,
  participantRanSince,
} from "./participant-liveness.js";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  buildIssueBlockersResolvedWakeIdempotencyKey,
  buildIssueBlockersResolvedWakeStateKey,
  buildIssueZeroBlockerHealWakeIdempotencyKey,
  findExistingIssueBlockersResolvedWakeForAnyKey,
  findExistingIssueBlockersResolvedWakeForReadyState,
} from "../issue-dependency-wakeups.js";
import { evaluateAgentInvokabilityFromDb, type AgentInvokability, type AgentOrgRow } from "../agent-invokability.js";
import { isHeartbeatWakeOnDemandEnabled, parseHeartbeatPolicy } from "../heartbeat-policy.js";
// SUP-15552: shared with the heartbeat skip write path. Imported from the
// standalone classification module, not from heartbeat.ts, which imports THIS
// module — see wake-skip-classification.ts for why.
import {
  DEFERRABLE_WAKE_SKIP_REASONS,
  readWakeIssueIdFromPayload,
} from "../wake-skip-classification.js";
import { getRunLogStore } from "../run-log-store.js";
import { createRecoveryPassReads, type RecoveryPassReads } from "./pass-reads.js";
import {
  DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS,
  FINISH_SUCCESSFUL_RUN_HANDOFF_REASON,
  SUCCESSFUL_RUN_MISSING_STATE_REASON,
  buildSuccessfulRunHandoffExhaustedNotice,
  isPluginManagedIssueLifecycle,
  noticeMetadataReferencesRecoveryAction,
  type SuccessfulRunHandoffNotice,
} from "./successful-run-handoff.js";
import { hydrateSuccessfulRunHandoffLiveness, SUCCESSFUL_RUN_HANDOFF_LIVE_WAKE_STATUSES } from "../successful-run-handoff-state.js";
import { isExternalPullAgent, isExternalPullAgentSql, runStampedLastHeartbeatAt } from "../agent-work-delivery.js";
import {
  decideExternalPullRecoveryExemption,
  EXTERNAL_PULL_RECOVERY_EXEMPTION_CLEARED_ACTION,
  EXTERNAL_PULL_RECOVERY_NOTICE_REASONS,
  type ExternalPullRecoveryBoardOnlyReason,
  type ExternalPullRecoveryExemption,
} from "./external-pull-exemption.js";
import {
  SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON,
  PROJECT_STORAGE_ENVIRONMENT_NEXT_ACTION,
  REMOTE_WORKSPACE_ENVIRONMENT_NEXT_ACTION,
  sandboxProviderPluginRemedy,
  TIMER_DISPATCH_PARK_RECOVERY_CAUSE,
  TIMER_DISPATCH_PARK_RECOVERY_KIND,
  buildDispatchSuppressionParkNotice,
  buildConfigurationIncompleteRecoveryNoticeSeed,
  buildExecutionReviewParticipantRecoveryNoticeSeed,
  buildExecutionReviewParticipantUnavailableNoticeSeed,
  buildGateWaitingReviewRecoveryNoticeSeed,
  buildStrandedRecoveryEscalationNotice,
  buildTodoStrandedParkNotice,
  withoutRetryInstruction,
  buildNoRunningExecutionNoticeSeed,
  RETRY_FROM_SAVED_WORK_NEXT_ACTION,
  type StrandedRecoveryNoticeSeed,
} from "./stranded-notice.js";
import { isGateWaitingCard, reviewRecoveryInstruction } from "../merge-gate-labels.js";
import {
  TIMER_DISPATCH_SUPPRESSED_ACTION,
  TODO_STRANDED_ACTION,
  buildTodoStrandedDetails,
  evaluateTodoStranded,
  isTerminalRecoveryAction,
  type ContinuationPathDisjuncts,
} from "../issue-continuation-path.js";
import {
  ISSUE_LESS_AUTHOR_HOLDER_SILENCE_BOUND_MS,
  findLiveIssueExecutionHolder,
  listUnlockedIssuesWithDeferredWakesForRun,
  resolveLiveExecutionLeases,
  type LiveExecutionLease,
} from "../issue-execution-lease.js";
import {
  RECOVERY_ORIGIN_KINDS,
  isStrandedIssueRecoveryOriginKind,
} from "./origins.js";
import { withRecoveryContext } from "./status-only-context.js";
import { readWorkspaceProviderFailure, WORKSPACE_RUNTIME_UNAVAILABLE_CODE } from "../workspace-provider-failure.js";
import { currentRunFailureText } from "../native-runtime/native-exact-resume-failure.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import { assertAssigneeWriteDoesNotSelfSatisfyReviewStage, resolveCanonicalWikiMaintainerAgentId, wikiHandoffWriteWouldViolate } from "../issue-assignee-review-gate.js";
import { loadConfig } from "../../config.js";
import {
  canAgentSatisfyIssueWorkspaceSettings,
  gateProjectExecutionWorkspacePolicy,
  parseProjectExecutionWorkspacePolicy,
} from "../execution-workspace-policy.js";
import {
  deliverPendingRecoveryWakesForKinds,
  REHOME_RECOVERY_WAKE,
  rehomeStrandedLegacyWorkspaceTasks,
} from "./legacy-workspace-rehome.js";
import {
  continueTasksAfterWorkspaceWriterReleased,
  RELEASED_WRITER_RECOVERY_WAKE,
} from "./released-writer-escalation.js";
import {
  collectDispositionRepairSourceState,
  readActiveRecoveryReadinessBatch,
  resolveDispositionRepairDurableWaitingState,
  dispositionRepairIssueFields,
  dispositionRepairDelayMs,
  DISPOSITION_REPAIR_MAX_ATTEMPTS,
} from "./disposition-repair.js";
import {
  createActiveRunWatchdog,
  WatchdogDecisionApplicationError,
  type BuildRunOutputSilencesOptions,
  type RunOutputSilenceSummary,
  type WatchdogDecisionActor,
} from "../../modules/active-run-watchdog/index.js";
import { isTransactionHandle } from "../db-handle.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTransaction = Db | DbTransaction;

const strandedAgentFields = {
  id: agents.id,
  companyId: agents.companyId,
  name: agents.name,
  reportsTo: agents.reportsTo,
  status: agents.status,
  lifecycleState: agents.lifecycleState,
  lifecycleHolds: agents.lifecycleHolds,
};
type StrandedAgent = { [K in keyof typeof strandedAgentFields]: (typeof agents.$inferSelect)[K] };

const EXECUTION_PATH_HEARTBEAT_RUN_STATUSES = [
  "queued",
  "running",
  "scheduled_retry",
] as const;

function supportsPreparedStatements(db: Db): boolean {
  return typeof db === "object" && db !== null && typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const latestIssueRunStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      contextSnapshot: recoveryRunContextColumn,
      rowVersion: recoveryRunVersionColumn,
      livenessState: heartbeatRuns.livenessState,
      resultJson: recoveryRunResultColumn,
      startedAt: heartbeatRuns.startedAt,
      createdAt: heartbeatRuns.createdAt,
      finishedAt: heartbeatRuns.finishedAt,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
      runnerProfileJson: heartbeatRuns.runnerProfileJson,
      runtimeMode: heartbeatRuns.runtimeMode,
      controllerBootId: heartbeatRuns.controllerBootId,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${sql.placeholder("issueId")}`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .prepare("recovery_latest_issue_run"),
);

const latestIssueRunForAgentStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      contextSnapshot: recoveryRunContextColumn,
      rowVersion: recoveryRunVersionColumn,
      livenessState: heartbeatRuns.livenessState,
      resultJson: recoveryRunResultColumn,
      startedAt: heartbeatRuns.startedAt,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        eq(heartbeatRuns.agentId, sql.placeholder("agentId")),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${sql.placeholder("issueId")}`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .prepare("recovery_latest_issue_run_for_agent"),
);

const latestIssueRunSinceStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      contextSnapshot: recoveryRunContextColumn,
      rowVersion: recoveryRunVersionColumn,
      livenessState: heartbeatRuns.livenessState,
      resultJson: recoveryRunResultColumn,
      startedAt: heartbeatRuns.startedAt,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        eq(heartbeatRuns.agentId, sql.placeholder("agentId")),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${sql.placeholder("issueId")}`,
        or(
          gte(heartbeatRuns.createdAt, columnPlaceholder("since", heartbeatRuns.createdAt)),
          gte(heartbeatRuns.finishedAt, columnPlaceholder("since", heartbeatRuns.finishedAt)),
        ),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .prepare("recovery_latest_issue_run_since"),
);

const terminalRunSettlingUntilStatement = preparedStatement((db: Db) =>
  db
    .select({ leaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        eq(heartbeatRuns.id, sql.placeholder("runId")),
        sql`${heartbeatRuns.runtimeMode} = 'legacy'`,
        sql`${heartbeatRuns.controllerBootId} is not null`,
        sql`${heartbeatRuns.controllerBootId} <> ${sql.placeholder("bootId")}`,
        sql`${heartbeatRuns.controllerLeaseExpiresAt} > now()`,
      ),
    )
    .prepare("recovery_terminal_run_settling_until"),
);

const hasActiveExecutionPathStatements = preparedStatements((db: Db, shape: "any" | "agent") => {
  const withAgent = shape === "agent";
  const companyId = sql.placeholder("companyId");
  const issueId = sql.placeholder("issueId");
  const agentId = sql.placeholder("agentId");
  return db
    .select({
      active: sql<boolean>`(
        exists (
          select 1 from ${heartbeatRuns}
          where ${heartbeatRuns.companyId} = ${companyId}::uuid
            and ${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')
            and ${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}
            ${withAgent ? sql`and ${heartbeatRuns.agentId} = ${agentId}::uuid` : sql``}
        )
        or exists (
          select 1 from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}::uuid
            and (
              ${agentWakeupRequests.status} = 'deferred_issue_execution'
              or (
                ${agentWakeupRequests.requestedByActorType} = 'system'
                and ${agentWakeupRequests.requestedByActorId} = ${sql.raw(`'${NATIVE_STATUS_COMMITTER_ACTOR_ID}'`)}
                and ${agentWakeupRequests.status} in ('queued', 'claimed')
                and ${agentWakeupRequests.runId} is null
              )
            )
            and ${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}
            ${withAgent ? sql`and ${agentWakeupRequests.agentId} = ${agentId}::uuid` : sql``}
        )
        or exists (
          select 1 from "native_run_finalizations" f
          inner join "heartbeat_runs" r on r.id = f.run_id
          where f.company_id = ${companyId}::uuid
            and f.issue_id = ${issueId}::uuid
            and f.result_id is null
            ${withAgent ? sql`and r.agent_id = ${agentId}::uuid` : sql``}
            and not (
              coalesce(f.failure_detail->>'replacementDenied', '') <> ''
              and r.status in ('failed', 'cancelled', 'timed_out', 'interrupted', 'succeeded')
            )
            and (
              f.recovery_state in ('awaiting_evidence', 'awaiting_runner_reattach', 'resuming_session', 'bootstrap_incomplete')
              or f.phase = 'retryable_failure'
            )
        )
      )`,
    })
    .from(sql`(select 1) as _once`)
    .prepare(`recovery_has_active_execution_path_${shape}`);
});

type StaleLockCandidateShape = `${0 | 1}:${0 | 1}`;

const staleLockCandidatesStatements = preparedStatements((db: Db, shape: StaleLockCandidateShape) => {
  const [hasCompany, hasIssue] = shape.split(":").map((flag) => flag === "1");
  return db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      status: issues.status,
      checkoutRunId: issues.checkoutRunId,
      executionRunId: issues.executionRunId,
    })
    .from(issues)
    .where(
      and(
        sql`(${issues.checkoutRunId} is not null or ${issues.executionRunId} is not null)`,
        hasCompany ? eq(issues.companyId, sql.placeholder("companyId")) : undefined,
        hasIssue ? eq(issues.id, sql.placeholder("issueId")) : undefined,
      ),
    )
    .prepare(`recovery_stale_lock_candidates_${shape.replace(":", "_")}`);
});

const staleLockRunsStatements = preparedStatements((db: Db, hasCompany: "0" | "1") =>
  db
    .select()
    .from(heartbeatRuns)
    .where(
      and(
        sql`${heartbeatRuns.id} = any(${sql.placeholder("runIds")}::uuid[])`,
        hasCompany === "1" ? eq(heartbeatRuns.companyId, sql.placeholder("companyId")) : undefined,
      ),
    )
    .prepare(`recovery_stale_lock_runs_${hasCompany}`),
);

const staleLockOwnershipRefsStatements = preparedStatements((db: Db, hasCompany: "0" | "1") =>
  db
    .select({
      companyId: issues.companyId,
      status: issues.status,
      checkoutRunId: issues.checkoutRunId,
      executionRunId: issues.executionRunId,
    })
    .from(issues)
    .where(
      and(
        hasCompany === "1" ? eq(issues.companyId, sql.placeholder("companyId")) : undefined,
        sql`(${issues.checkoutRunId} = any(${sql.placeholder("runIds")}::uuid[]) or ${issues.executionRunId} = any(${sql.placeholder("runIds")}::uuid[]))`,
      ),
    )
    .prepare(`recovery_stale_lock_ownership_refs_${hasCompany}`),
);

const staleLockPendingResumeStatement = preparedStatement((db: Db) =>
  db
    .select({ runId: nativeRunFinalizations.runId })
    .from(nativeRunFinalizations)
    .where(
      and(
        sql`${nativeRunFinalizations.runId} = any(${sql.placeholder("runIds")}::uuid[])`,
        sql`${nativeRunFinalizations.phase} = 'retryable_failure'`,
        isNull(nativeRunFinalizations.resultId),
      ),
    )
    .prepare("recovery_stale_lock_pending_resume"),
);

const STALE_LOCK_PENDING_RESUME_SQL = sql<boolean>`exists (select 1 from ${nativeRunFinalizations} pending_resume
  where pending_resume.company_id = ${issues.companyId}
    and pending_resume.run_id in (${issues.checkoutRunId}, ${issues.executionRunId})
    and pending_resume.phase = 'retryable_failure'
    and pending_resume.result_id is null)`;

const STALE_LOCK_RUN_LIVE_SQL = sql<boolean>`exists (select 1 from ${heartbeatRuns} lock_run
  where lock_run.id in (${issues.checkoutRunId}, ${issues.executionRunId})
    and lock_run.status not in ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted'))`;
const CONTINUATION_REFUSED_NOTICE: StrandedRecoveryNoticeSeed = {
  title: "Retry needed",
  body: "Paperclip could not continue this task on its own. The earlier Retry or message no longer matches the task, " +
    "for example because the task or the message changed since. Nothing was lost. Press Retry to continue.",
  tone: "warning",
  nextAction: "Press Retry to continue the task.",
};
export const UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES = [
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
] as const;
export const ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS = 5 * 60 * 1000;
export const ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS = 15 * 60 * 1000;
export const ACTIVE_RUN_OUTPUT_CONTINUE_REARM_MS = 30 * 60 * 1000;
// The evaluation path above only ever files review work; nothing in it terminates
// a process, and while the owning agent is paused nothing acts on the issue at
// all, so a child that hung after finishing its work stayed alive indefinitely
// and pinned its run at `running`. Hard-stop that case on a bounded timer, after
// the suspicion evaluation has had a chance to reach a human but well before the
// critical mark.
export const ACTIVE_RUN_NO_OUTPUT_TERMINATION_THRESHOLD_MS = 90 * 60 * 1000;
export const DEFAULT_LIVENESS_REESCALATION_COOLDOWN_MS = 60 * 60 * 1000;
const STRANDED_ISSUE_RECOVERY_ORIGIN_KIND = RECOVERY_ORIGIN_KINDS.strandedIssueRecovery;
const DEFERRED_WAKE_CONTEXT_KEY = "_paperclipWakeContext";
const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON =
  "execution_review_participant_recovery";
const STRANDED_BOARD_ESCALATION_POLICY = "board_escalation_no_takeover_v1";
const EXTERNAL_CHAT_WAIT_RECOVERY_SOURCE = "issue.external_chat_wait_recovery";
const DISPOSITION_REPAIR_IDEMPOTENCY_INDEX =
  "agent_wakeup_requests_disposition_repair_idempotency_uq";
const RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT = 500;
const PENDING_REVIEW_REARM_CANDIDATE_LIMIT = 500;
const PENDING_REVIEW_REARM_REASON = "execution_review_requested";
const BLOCKED_WITHOUT_BLOCKERS_CANDIDATE_LIMIT = 100;
const BLOCKED_WITHOUT_BLOCKERS_GRACE_THRESHOLD_MS = 15 * 60 * 1000;
// ADR-093 D3: after sustained dispatch suppression, park the card and open an
// assignee-owned recovery action. The two-hour window exceeds the 5-minute
// settle and 10-minute suppression dedup windows.
const DISPATCH_SUPPRESSED_PARK_SUSTAINED_MS = 2 * 60 * 60 * 1000;
const DISPATCH_SUPPRESSED_PARK_CANDIDATE_LIMIT = 100;
// ADR-093 D2 (SUP-15553): the `todo` arm's candidate ceiling. Matches the D3
// park sweep — both are bounded, level-triggered liveness parks that must never
// balloon a single sweep across the whole company.
const TODO_STRANDED_PARK_CANDIDATE_LIMIT = 100;
const STILLBORN_ASSIGNED_BACKLOG_CANDIDATE_LIMIT = 100;
const STILLBORN_ASSIGNED_BACKLOG_RELOG_INTERVAL_MS = 5 * 60_000;
// SUP-14907: grace window so the detector does not fire against an issue that
// is still mid-filing (create → assign → promote sequence takes ~10–30 s).
// Observed worst-case filing duration on SUP-14873 was 9 s; 60 s gives a
// comfortable margin while keeping the stillborn-detection latency acceptable.
const STILLBORN_ASSIGNED_BACKLOG_GRACE_MS = 60_000;
const CANCELLED_ONLY_BLOCKER_DEPENDENT_SWEEP_LIMIT = 250;
const CANCELLED_ONLY_BLOCKER_DEPENDENT_RELOG_INTERVAL_MS = 5 * 60_000;
let lastStillbornAssignedBacklogLogAt: Date | null = null;
let lastCancelledOnlyBlockerDependentLogAt: Date | null = null;
const UNDISPATCHABLE_ASSIGNED_CANDIDATE_LIMIT = 100;
const UNDISPATCHABLE_ASSIGNED_RELOG_INTERVAL_MS = 5 * 60_000;
// SUP-14565: the first-class recovery action the undispatchable-assigned
// sweep opens once the condition is confirmed across two sweep cycles.
const UNDISPATCHABLE_ASSIGNEE_RECOVERY_KIND = "undispatchable_assignee" as const;
const UNDISPATCHABLE_ASSIGNEE_RECOVERY_CAUSE = "undispatchable_assignee";
// Bounded memory guard for the per-issue two-cycle confirmation counter: the
// map only ever holds cards observed with the condition true, and entries are
// deleted when a card is observed cleared or its action is resolved. A full
// reset is safe (it only delays escalation one cycle for tracked cards; open
// actions live in the DB, not here).
const UNDISPATCHABLE_ASSIGNED_SIGHT_COUNTS_LIMIT = 10_000;
let lastUndispatchableAssignedSweepLogAt: Date | null = null;
const SESSIONED_LOCAL_ADAPTERS = new Set([
  "claude_local",
  "codex_local",
  "cursor",
  "gemini_local",
  "hermes_local",
  "kimi_local",
  "opencode_local",
  "pi_local",
]);

/**
 * SUP-14225: read the agent id recorded as the issue's execution return
 * assignee (the executor that owed the next action when it was bounced), if
 * any. Execution state is free-form jsonb, so every field is type-guarded.
 */
function readReturnAssigneeAgentId(executionState: unknown): string | null {
  if (!executionState || typeof executionState !== "object") return null;
  const returnAssignee = (executionState as Record<string, unknown>).returnAssignee;
  if (!returnAssignee || typeof returnAssignee !== "object") return null;
  const principal = returnAssignee as { type?: unknown; agentId?: unknown };
  if (principal.type !== "agent" || typeof principal.agentId !== "string") return null;
  return principal.agentId.length > 0 ? principal.agentId : null;
}

// GGU-809: when a stranded `in_progress` issue would otherwise hit the
// `isRepeatedProductiveContinuationRecovery` escalation path, exempt the
// escalation if the assignee posted a comment or attachment within this window.
// Batch workflows (e.g. Image Spec multi-frame generation) make real progress
// every heartbeat and would otherwise trigger a recovery issue after just two
// productive heartbeats. Floor the override at 60s to keep the exemption from
// being effectively disabled by misconfiguration.
const RECOVERY_TASK_NOT_NESTED = "This task was created to recover another task, so Paperclip does not create another recovery task for it.";

export const STRANDED_RECENT_PROGRESS_EXEMPTION_MS = Math.max(
  60_000,
  Number(process.env.STRANDED_RECENT_PROGRESS_EXEMPTION_MS) || 30 * 60 * 1000,
);

export const RECOVERY_ACTION_WAKE_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.RECOVERY_ACTION_WAKE_INTERVAL_MS) || 5 * 60 * 1000,
);

const NO_LIVE_PATH_GRACE_THRESHOLD_MS = 15 * 60 * 1000;

type RecoveryWakeupOptions = {
  source?: "timer" | "assignment" | "on_demand" | "automation";
  triggerDetail?: "manual" | "ping" | "callback" | "system";
  reason?: string | null;
  payload?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  completedRearmCutoff?: Date | null;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
  contextSnapshot?: Record<string, unknown>;
  issueStateGuard?: {
    statuses: string[];
    assigneeAgentId: string;
    withoutSuccessorOfRunId?: string;
  };
  allowRunCoalescing?: boolean;
};

type RecoveryWakeup = (
  agentId: string,
  opts?: RecoveryWakeupOptions,
) => Promise<typeof heartbeatRuns.$inferSelect | null>;

type ResolvedDependencyWakeBackstopSource =
  "issue_graph_liveness.backstop" | "workspace.finalize";

type ResolvedDependencyWakeBackstopOptions = {
  rearmWindowMs?: number;
  rearmMaxCount?: number;
  now?: Date;
  runId?: string | null;
  companyId?: string | null;
  blockerIssueId?: string | null;
  issueId?: string;
  source?: ResolvedDependencyWakeBackstopSource;
  onDeferredDeadline?: (at: number) => void;
};

const recoveryRunFields = {
  ...getTableColumns(heartbeatRuns),
  resultJson: recoveryRunResultColumn,
};

type LatestIssueRun =
  | (Pick<
      typeof heartbeatRuns.$inferSelect,
      | "id"
      | "agentId"
      | "status"
      | "error"
      | "errorCode"
      | "contextSnapshot"
      | "livenessState"
    > & {
      startedAt?: Date | null;
      createdAt?: Date | null;
      resultJson?: unknown;
      rowVersion?: string;
      finishedAt?: Date | null;
      retryOfRunId?: string | null;
      scheduledRetryReason?: string | null;
      runnerProfileJson?: unknown;
      runtimeMode?: string | null;
      controllerBootId?: string | null;
    })
  | null;
type SuccessfulLatestIssueRun = NonNullable<LatestIssueRun> & {
  status: "succeeded";
};

export type StrandedRecoveryCause =
  | "stranded_assigned_issue"
  | "deliberate_wait_without_target"
  | "process_lost"
  // SUP-15842: a run admitted to `running` that registered neither a child process nor an
  // environment lease — the dispatch never actually launched. Named distinctly so recovery
  // evidence reports a launch failure instead of a lost in-flight process.
  | "dispatch_unlaunched"
  | "provider_quota"
  | typeof ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE
  | "codex_output_inactivity_monitor"
  | "workspace_validation_failed"
  | "configuration_incomplete"
  | "dot_remote_workspace_access_unavailable"
  | "native_session_interrupted"
  | "native_runner_process_exited"
  | "provider_transport_failed"
  | "provider_frame_too_large"
  | "execution_review_participant_recovery"
  // SUP-11280: a run killed by the opencode database growth guard. Distinct from
  // a plain stranded issue because the fix is to the command the run chose, not
  // to the runtime or the assignment.
  | "opencode_db_growth_limit"
  // SUP-14184: an assigned `backlog` card that never gained a live execution
  // path (stillborn at filing). Escalated via the same source-scoped action so
  // each card escalates at most once instead of re-logging every sweep tick.
  | "stillborn_assigned_backlog"
  | typeof SUCCESSFUL_RUN_MISSING_STATE_REASON;

const NATIVE_RUNNER_RECOVERY_CAUSES = new Set<StrandedRecoveryCause>([
  "native_session_interrupted",
  "native_runner_process_exited",
  "provider_transport_failed",
  "provider_frame_too_large",
]);

export function shouldRouteRecoveryToOriginalAgent(
  cause: StrandedRecoveryCause,
): boolean {
  // SUP-15842: `dispatch_unlaunched` reaps the same never-progressed run shape that
  // `process_lost` did before it was distinguished. Routing it to the original agent keeps
  // recovery-action routing unchanged (the distinct cause rides only in the evidence).
  return (
    cause === "process_lost" ||
    cause === "dispatch_unlaunched" ||
    cause === SUCCESSFUL_RUN_MISSING_STATE_REASON ||
    cause === "codex_output_inactivity_monitor" ||
    NATIVE_RUNNER_RECOVERY_CAUSES.has(cause)
  );
}

type StrandedPreviousStatus = "backlog" | "todo" | "in_progress" | "in_review";

type SuccessfulRunHandoffRecoveryEvidence = {
  sourceRunId: string | null;
  correctiveRunId: string;
  missingDisposition: string;
  handoffAttempt: number;
  maxHandoffAttempts: number;
};

function compactRecoveryPresentation(title: string): IssueCommentPresentation {
  const normalizedTitle = title.trim();
  return {
    kind: "system_notice",
    tone: "warning",
    title:
      normalizedTitle.length > 160
        ? `${normalizedTitle.slice(0, 159)}…`
        : normalizedTitle,
    detailsDefaultOpen: false,
    density: "compact",
  };
}

function recoveryCauseTitle(cause: StrandedRecoveryCause) {
  switch (cause) {
    case "process_lost":
      return "retries exhausted";
    case "dispatch_unlaunched":
      return "dispatch never launched";
    case "codex_output_inactivity_monitor":
      return "output-inactivity retry exhausted";
    case "workspace_validation_failed":
      return "workspace validation failed";
    case "configuration_incomplete":
      return "configuration incomplete";
    case "dot_remote_workspace_access_unavailable":
      return "dot workspace access unavailable";
    case "execution_review_participant_recovery":
      return "reviewer recovery failed";
    case "provider_quota":
      return "provider quota unavailable";
    case SUCCESSFUL_RUN_MISSING_STATE_REASON:
      return "missing disposition recovery failed";
    default:
      return "execution path recovery failed";
  }
}

function recoveryNoticeMetadata(input: {
  cause: string;
  latestRun: LatestIssueRun;
  recoveryActionId?: string | null;
  previousStatus: string;
  recoveryOwner?: Pick<typeof agents.$inferSelect, "id" | "name"> | null;
}): IssueCommentMetadata {
  const rows: IssueCommentMetadata["sections"][number]["rows"] = [
    ...(input.recoveryActionId
      ? [
          {
            type: "key_value" as const,
            label: "Recovery action",
            value: input.recoveryActionId,
          },
        ]
      : []),
    { type: "key_value", label: "Cause", value: input.cause },
    {
      type: "key_value",
      label: "Previous status",
      value: input.previousStatus,
    },
    ...(input.recoveryOwner
      ? [
          {
            type: "agent_link" as const,
            label: "Recovery owner",
            agentId: input.recoveryOwner.id,
            name: input.recoveryOwner.name.slice(0, 160),
          },
        ]
      : [
          {
            type: "key_value" as const,
            label: "Recovery owner",
            value: "board",
          },
        ]),
    ...(input.latestRun
      ? [
          {
            type: "run_link" as const,
            label: "Latest run",
            runId: input.latestRun.id,
            title: input.latestRun.status,
          },
        ]
      : []),
  ];

  return {
    version: 1,
    sourceRunId: input.latestRun?.id ?? null,
    sections: [{ title: "Recovery", rows }],
  };
}

function readRecoveryRunErrorFamily(latestRun: LatestIssueRun) {
  const result = parseObject(latestRun?.resultJson);
  return readNonEmptyString(result.errorFamily);
}

function isProviderQuotaRecovery(latestRun: LatestIssueRun) {
  if (isProviderQuotaActionRequired(latestRun)) return false;
  if (latestRun?.errorCode === "provider_quota") return true;
  if (readRecoveryRunErrorFamily(latestRun) === "provider_quota") return true;
  if (latestRun?.errorCode !== "adapter_failed") return false;
  return /(?:usage|rate|quota) limit|you(?:'|’)ve hit your (?:\w+ )?limit|quota (?:exceeded|reset)|try again after/i.test(
    currentRunFailureText(latestRun) ?? "",
  );
}

/**
 * Lease acquisition failed before any provider work, and its bounded retry
 * budget is spent. Nothing needs inspection or repair by the board: the task
 * rests on a system-owned action and the normal Retry, never on a board one.
 */
function isPreDispatchEnvironmentProviderFailure(latestRun: LatestIssueRun) {
  if (latestRun?.errorCode !== ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) return false;
  const recovery = parseObject(parseObject(latestRun.resultJson).executionRecovery);
  return recovery.kind === "bootstrap" && recovery.providerWorkStarted === false;
}

function resolveStrandedRecoveryCause(
  latestRun: LatestIssueRun,
  explicitCause?: StrandedRecoveryCause,
): StrandedRecoveryCause {
  if (explicitCause) return explicitCause;
  if (isClaudeCodeVersionFailure(latestRun)) return "configuration_incomplete";
  if (isProviderQuotaRecovery(latestRun)) return "provider_quota";
  if (isPreDispatchEnvironmentProviderFailure(latestRun)) return ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE;
  if (latestRun?.errorCode === "process_lost") return "process_lost";
  if (latestRun?.errorCode === DISPATCH_UNLAUNCHED_ERROR_CODE) return "dispatch_unlaunched";
  if (latestRun?.errorCode === "codex_output_inactivity_monitor") {
    return "codex_output_inactivity_monitor";
  }
  if (latestRun?.errorCode === "opencode_db_growth_limit") {
    return "opencode_db_growth_limit";
  }
  if (NATIVE_RUNNER_RECOVERY_CAUSES.has(latestRun?.errorCode as StrandedRecoveryCause)) {
    return latestRun!.errorCode as StrandedRecoveryCause;
  }
  return "stranded_assigned_issue";
}

function readWorkspaceValidationPayload(
  latestRun: LatestIssueRun,
): Record<string, unknown> | null {
  const payload = parseObject(
    parseObject(latestRun?.resultJson).workspaceValidation,
  );
  return Object.keys(payload).length > 0 ? payload : null;
}

function readWorkspaceValidationFingerprint(
  latestRun: LatestIssueRun,
): string | null {
  const payload = readWorkspaceValidationPayload(latestRun);
  return readNonEmptyString(payload?.fingerprint);
}

// Workspace validation reasons that can clear without a repair:
// - an external read that can fail once and succeed unchanged on the next
//   attempt: cloning the base repository, listing the git worktree registry,
//   fetching the recorded branch from origin;
// - a git command that failed during the clean switch to the recorded branch,
//   or while attaching an existing branch (for example a held index.lock);
// - a blocker that ends on its own: another workspace's live run on the same
//   worktree or branch, a held git index lock, or a runtime service that has
//   not stopped yet during the safe repair.
// Every other workspace validation failure is a property of the stored
// workspace, branch, or configuration, so a recovery run recomputes the same
// refusal on the same workspace. Recovery waits for a repair instead of
// spending its attempts on those, and the board attention feed lists the
// parked action (see attention.ts).
const TRANSIENT_WORKSPACE_VALIDATION_REASONS = new Set<string>([
  "git_worktree_base_materialization_failed",
  "git_worktree_registry_unreadable",
  "git_worktree_live_contention",
  "git_worktree_recorded_branch_fetch_failed",
  "git_worktree_recorded_branch_switch_failed",
  "git_worktree_repair_busy",
  "existing_branch_attach_failed",
]);

// Reasons that wrap a git worktree inspection. Their `reasonCode`
// `git_inspection_failed` means git could not run or read the worktree (EIO,
// EMFILE, ENOMEM, a nonzero exit, an unreadable gitdir), which a retry can cure.
const INSPECTION_WRAPPING_WORKSPACE_VALIDATION_REASONS = new Set<string>([
  "git_worktree_not_reusable",
  "existing_branch_worktree_not_reusable",
  "git_worktree_branch_mismatch",
]);
const TRANSIENT_WORKSPACE_INSPECTION_REASON_CODE = "git_inspection_failed";

// A missing or unknown reason is non-retryable: only a reason known to clear
// on its own spends recovery attempts.
function isNonRetryableWorkspaceValidation(payload: unknown): boolean {
  const validation = parseObject(payload);
  const reason = validation.reason;
  if (typeof reason !== "string") return true;
  if (TRANSIENT_WORKSPACE_VALIDATION_REASONS.has(reason)) return false;
  if (INSPECTION_WRAPPING_WORKSPACE_VALIDATION_REASONS.has(reason)) {
    const reasonCode = validation.reasonCode ?? parseObject(validation.managedGitWorktreeBranch).reasonCode;
    if (reasonCode === TRANSIENT_WORKSPACE_INSPECTION_REASON_CODE) return false;
  }
  return true;
}

function isNonRetryableWorkspaceValidationAction(action: {
  cause: string;
  evidence: unknown;
}): boolean {
  return action.cause === "workspace_validation_failed"
    && isNonRetryableWorkspaceValidation(parseObject(action.evidence).workspaceValidation);
}

function readConfigurationIncompletePayload(
  latestRun: LatestIssueRun,
): Record<string, unknown> | null {
  const payload = parseObject(
    parseObject(latestRun?.resultJson).configurationIncomplete,
  );
  return Object.keys(payload).length > 0 ? payload : null;
}

function readConfigurationIncompleteFingerprint(
  latestRun: LatestIssueRun,
): string | null {
  return readNonEmptyString(
    readConfigurationIncompletePayload(latestRun)?.fingerprint,
  );
}

export type { RunOutputSilenceSummary, WatchdogDecisionActor };

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function summarizeRunFailureForIssueComment(run: LatestIssueRun) {
  if (!run) return null;

  if (readNonEmptyString(run.error) || readNonEmptyString(run.errorCode)) {
    return " The failure details are kept with the run.";
  }
  return null;
}

/**
 * SUP-13090: the recovery action's `evidence.failureSummary` is API-readable state,
 * not issue-thread prose, and the "withheld" placeholder made every
 * `workspace_validation_failed` loop undiagnosable from the API alone — SUP-12986 and
 * SUP-12996 minted a fresh action every ~8s for hours with no readable cause anywhere.
 *
 * `resultJson.workspaceValidation` is server-authored structured state (a reason code
 * plus the provision command's own error), never agent transcript content, so surfacing
 * it here does not reopen what the placeholder was protecting. Fall back to the
 * placeholder whenever no structured payload was recorded.
 */
function summarizeRunFailureForRecoveryEvidence(
  run: LatestIssueRun,
  workspaceValidation: Record<string, unknown> | null,
) {
  const reason = readNonEmptyString(workspaceValidation?.reason);
  if (!reason) {
    // Evidence placeholder: API-readable, deliberately generic (unlike the
    // thread prose in summarizeRunFailureForIssueComment, which must never leak).
    return run && (readNonEmptyString(run.error) || readNonEmptyString(run.errorCode))
      ? "Latest retry failure details were withheld from the issue thread; inspect the linked run for evidence."
      : null;
  }

  const cause = readNonEmptyString(workspaceValidation?.cause);
  return cause ? `${reason}: ${cause.trim()}` : reason;
}


function didAutomaticRecoveryFail(
  latestRun: LatestIssueRun,
  expectedRetryReason:
    | "assignment_recovery"
    | "issue_continuation_needed"
    | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
) {
  if (!latestRun) return false;

  const latestContext = parseObject(latestRun.contextSnapshot);
  const latestRetryReason = readNonEmptyString(latestContext.retryReason);
  return (
    (latestRetryReason === expectedRetryReason
      || (expectedRetryReason === "issue_continuation_needed"
        && latestRetryReason === INTERRUPTED_PREPARATION_RETRY_REASON)) &&
    UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    )
  );
}

function buildExecutionReviewEscalationNotice(kvLabels: unknown) {
  return isGateWaitingCard(kvLabels as Record<string, string> | null)
    ? buildGateWaitingReviewRecoveryNoticeSeed(3)
    : buildExecutionReviewParticipantRecoveryNoticeSeed();
}

function assignedWorkSweepOwnsFailedRun(
  issue: Pick<typeof issues.$inferSelect, "status" | "assigneeAgentId" | "assigneeUserId">,
  latestRun: LatestIssueRun,
  agentId: string,
) {
  return Boolean(latestRun && (issue.status === "todo" || issue.status === "in_progress") && !issue.assigneeUserId
    && issue.assigneeAgentId === agentId && latestRun.agentId === agentId
    && Date.now() - new Date(latestRun.finishedAt ?? latestRun.createdAt ?? 0).getTime() <= STRANDED_CONTINUATION_MAX_AGE_MS
    && canContinueRecoveryRunAutomatically({ status: latestRun.status, errorCode: latestRun.errorCode, error: latestRun.error,
      retryOfRunId: latestRun.retryOfRunId ?? null, scheduledRetryReason: latestRun.scheduledRetryReason ?? null,
      contextSnapshot: latestRun.contextSnapshot as Record<string, unknown> | null, runnerProfileJson: latestRun.runnerProfileJson,
      resultJson: latestRun.resultJson }));
}

function isTerminalIssueRun(latestRun: LatestIssueRun) {
  if (!latestRun) return false;
  return TERMINAL_HEARTBEAT_RUN_STATUSES.has(latestRun.status);
}

const TRANSIENT_INFRA_CONTINUATION_ERROR_CODES = new Set<string>([
  "adapter_failed",
  "codex_transient_upstream",
  "codex_harness_crash",
  "claude_transient_upstream",
  "provider_quota",
  "timeout",
  // The host lost run ownership before dispatch; no provider work began.
  CONTROLLER_LEASE_LOST_FAILURE_CODE,
]);

const OPENCODE_DB_GROWTH_LIMIT_ERROR_CODE = "opencode_db_growth_limit";

const NON_RETRYABLE_CONTINUATION_ERROR_CODES = new Set<string>([
  INTERACTION_DELIVERY_DENIED,
  // A refused /swarm waits for the user; every automatic attempt would refuse again.
  ANTIGRAVITY_SWARM_UNAVAILABLE,
  "project_access_denied",
  "configuration_incomplete",
  "native_provider_model_rejected",
  "provider_tool_definition_invalid",
  NATIVE_SANDBOX_DISK_FULL,
  "adapter_engine_unavailable",
  CLAUDE_CODE_VERSION_FAILURE,
  "dot_remote_workspace_access_unavailable",
  "agent_not_invokable",
  "agent_not_found",
  "budget_blocked",
  "budget_exhausted",
  "issue_paused",
  "issue_dependencies_blocked",
  // FORK-DIVERGENCE(e2big-wake-env): a launch refused because its argv+env
  // envelope exceeds the kernel limit. Re-running recomputes the same oversize
  // payload and fails identically, so recovery must not retry it.
  "spawn_envelope_too_large",
  // SUP-11280: the opencode growth guard kills a run for the command it chose,
  // not for anything about the runtime. Continuing the same work re-runs the same
  // command and trips at the same place -- on 2026-08-06 two identical 250 MB
  // trips on one issue inside four minutes. Nothing retries its way out of this;
  // the command has to change first.
  OPENCODE_DB_GROWTH_LIMIT_ERROR_CODE,
  // SUP-13716: once ACP lane OAuth credentials become unrefreshable, every retry
  // burns an identical failed turn. Stop the storm and put the issue in a
  // board-visible blocked state so the operator can re-login. Both the ACP lane's
  // own code and the CLI lane's claude_auth_required (reached when a default-ACP
  // agent falls back to CLI after a prepare-time credential failure) are covered:
  // neither can refresh its way out of expired OAuth credentials.
  "acpx_auth_required",
  "claude_auth_required",
  // This is the fail-closed fallback for exceptions raised before an adapter
  // process starts. Known transient preflight failures use dedicated bounded
  // retry paths instead of generic issue continuation recovery.
  "setup_failed",
  // Setup owns the shared durable retry budget for temporary Git scans.
  // Generic continuation must not retry permanent failures or reset that budget.
  "workspace_git_scan_timeout",
  "workspace_git_scan_saturated",
  "workspace_git_scan_cancelled",
  "workspace_git_scan_output_limit",
  "workspace_git_scan_failed",
  "workspace_disk_headroom_exceeded",
  REMOTE_WORKSPACE_PREPARATION_TIMEOUT_CODE,
  REUSABLE_SANDBOX_RESUME_FAILED_CODE,
  REMOTE_WORKSPACE_RESTORE_FAILED_CODE,
  PLUGIN_WORKER_UNAVAILABLE_CODE,
  PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE,
  WORKSPACE_STORAGE_PENDING_CODE,
  WORKSPACE_STORAGE_INCOMPLETE_CODE,
  WORKSPACE_RUNTIME_UPDATING_CODE,
  WORKSPACE_RUNTIME_UNAVAILABLE_CODE,
  ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE,
  RUNNER_REVISION_MISMATCH_CODE,
  MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE,
  REPOSITORY_BUSY_CODE, REPOSITORY_NOT_WRITABLE_CODE,
  "low_trust_isolation_unavailable",
  "low_trust_requires_isolated_workspace",
  "low_trust_boundary_mismatch",
  "low_trust_requires_sandbox_environment",
  "low_trust_runtime_services_denied",
  // A low-trust secret binding denial repeats until a person changes the
  // agent's secrets or its trust preset.
  "binding_not_allowed",
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_NOT_AUTHORIZED,
  PAPERCLIP_RUNNER_ATTACHMENT_STAGING_COUNT_DENIED,
  ...TRUST_PRESET_DENY_REASONS,
]);

// A continuation cancelled with this code is a *deliberate wait* (the latest run
// reported it was parked for review/approval), not a lost execution path. When the
// issue has a real waiting target we convert it into a normal dependency wait rather
// than escalating it as stranded.
const CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE =
  "issue_continuation_waiting_on_review";
const INTERACTION_CONTINUATION_REQUEUE_MAX_ATTEMPTS = 3;
// The accept route resolves an interaction and then enqueues its own
// continuation wake. A sweep that reads the issue inside that gap would see an
// accepted interaction with no wake or run and queue a second, redundant
// continuation for the same response, which then shows as an immutable queued
// item. Treat an accepted interaction as stranded only once its accept-time
// wake has had time to appear.
const INTERACTION_CONTINUATION_RECOVERY_GRACE_MS = 2 * 60_000;
const SOURCE_BLOCK_UPDATE_RETRY_MS = 5 * 60_000;

const CONTINUATION_RECOVERY_TRANSIENT_MAX_ATTEMPTS = 3;
const CONTINUATION_RECOVERY_DEFAULT_MAX_ATTEMPTS = 1;
const CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS = 60_000;
export const PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS = PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS;

export const ISSUE_TERMINAL_MIN_RUN_AGE_MS = 60_000;

const PROVIDER_QUOTA_ERROR_RE =
  /(?:you(?:'|’)ve hit your (?:\w+ )?limit|usage limit(?: reached| exceeded)?|provider quota|quota (?:limit )?exceeded|model (?:is )?at capacity)/i;
const CONFIGURATION_INCOMPLETE_ERROR_RE =
  /(?:model_not_found|model [^\n]{0,120} not found|missing (?:api )?(?:key|credentials?)|credentials? (?:are |is )?missing|no (?:api )?(?:key|credentials?) (?:was |were )?(?:found|configured|provided)|api key (?:is )?(?:not set|unavailable)|dot must be paired with a verified event subscription|dot(?:'|’)s event subscription expired)/i;

export type AdapterFailureRecoveryClassification =
  | { kind: "provider_quota"; retryAt: Date; parsedResetTime: boolean }
  | { kind: "configuration_incomplete" }
  | null;

export function classifyAdapterFailureForRecovery(
  latestRun: Pick<
    NonNullable<LatestIssueRun>,
    "error" | "errorCode" | "resultJson"
  >,
  now = new Date(),
): AdapterFailureRecoveryClassification {
  if (isProviderQuotaActionRequired(latestRun, now)) return null;
  // An engine prerequisite cannot be repaired by asking the same unavailable
  // engine to retry. Use the existing configuration-blocker path.
  if (latestRun.errorCode === "adapter_engine_unavailable" || latestRun.errorCode === "provider_tool_definition_invalid"
      || latestRun.errorCode === "native_provider_model_rejected" || latestRun.errorCode === CLAUDE_CODE_VERSION_FAILURE
      || latestRun.errorCode === "dot_remote_workspace_access_unavailable") {
    return { kind: "configuration_incomplete" };
  }
  if (
    latestRun.errorCode !== "adapter_failed" &&
    latestRun.errorCode !== "provider_quota" &&
    latestRun.errorCode !== "configuration_incomplete"
  ) {
    return null;
  }
  const resultJson = parseObject(latestRun.resultJson);
  // A refused exact resume keeps its interrupted attempt for operators in
  // `error` and `nativeExactResumeRefusal`. Recovery follows the refusal only.
  const { nativeExactResumeRefusal: _interruptedAttempt, ...currentResult } = resultJson;
  const error = [
    latestRun.errorCode ?? "",
    currentRunFailureText(latestRun) ?? "",
    JSON.stringify(currentResult),
  ].join("\n");
  if (
    latestRun.errorCode === "configuration_incomplete" ||
    CONFIGURATION_INCOMPLETE_ERROR_RE.test(error)
  ) {
    return { kind: "configuration_incomplete" };
  }
  if (
    latestRun.errorCode !== "provider_quota" &&
    !PROVIDER_QUOTA_ERROR_RE.test(error)
  )
    return null;

  const persistedRetryAt =
    readNonEmptyString(resultJson.retryNotBefore) ??
    readNonEmptyString(resultJson.transientRetryNotBefore) ??
    readNonEmptyString(resultJson.providerQuotaRetryNotBefore);
  const parsedPersistedRetryAt = persistedRetryAt
    ? new Date(persistedRetryAt)
    : null;
  if (
    parsedPersistedRetryAt &&
    !Number.isNaN(parsedPersistedRetryAt.getTime()) &&
    parsedPersistedRetryAt > now
  ) {
    return {
      kind: "provider_quota",
      retryAt: parsedPersistedRetryAt,
      parsedResetTime: true,
    };
  }

  const parsedClockReset = parseProviderQuotaClockReset(error, now);
  if (parsedClockReset) {
    return {
      kind: "provider_quota",
      // A calendar reset read after it passed has released the wait.
      retryAt: parsedClockReset > now ? parsedClockReset : now,
      parsedResetTime: true,
    };
  }
  return {
    kind: "provider_quota",
    retryAt: new Date(
      now.getTime() + PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS,
    ),
    parsedResetTime: false,
  };
}

type ContinuationRetryClassification = {
  kind:
    | "transient_infra"
    | "non_retryable"
    | "deliberate_wait_without_target"
    | "default";
  maxAttempts: number;
  baseBackoffMs: number;
  errorCode: string | null;
};

export function classifyContinuationFailure(
  latestRun: LatestIssueRun,
): ContinuationRetryClassification {
  const errorCode = readNonEmptyString(latestRun?.errorCode);
  if (errorCode === CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE) {
    return {
      kind: "deliberate_wait_without_target",
      maxAttempts: DISPOSITION_REPAIR_MAX_ATTEMPTS,
      baseBackoffMs: CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS,
      errorCode,
    };
  }
  if (isAiAuthenticationBlocked(latestRun) || isProviderAccessFailure(latestRun) || isProviderQuotaActionRequired(latestRun)
      || (errorCode && NON_RETRYABLE_CONTINUATION_ERROR_CODES.has(errorCode))) {
    return {
      kind: "non_retryable",
      maxAttempts: 0,
      baseBackoffMs: 0,
      errorCode,
    };
  }
  if (errorCode && TRANSIENT_INFRA_CONTINUATION_ERROR_CODES.has(errorCode)) {
    return {
      kind: "transient_infra",
      maxAttempts: CONTINUATION_RECOVERY_TRANSIENT_MAX_ATTEMPTS,
      baseBackoffMs: CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS,
      errorCode,
    };
  }
  return {
    kind: "default",
    maxAttempts: CONTINUATION_RECOVERY_DEFAULT_MAX_ATTEMPTS,
    baseBackoffMs: 0,
    errorCode,
  };
}

function successfulRunHandoffRecoveryEvidence(
  latestRun: LatestIssueRun,
): SuccessfulRunHandoffRecoveryEvidence | null {
  if (!latestRun) return null;

  const context = parseObject(latestRun.contextSnapshot);
  const wakeReason = readNonEmptyString(context.wakeReason);
  const handoffReason = readNonEmptyString(context.handoffReason);
  const isSuccessfulRunHandoff =
    wakeReason === FINISH_SUCCESSFUL_RUN_HANDOFF_REASON ||
    handoffReason === SUCCESSFUL_RUN_MISSING_STATE_REASON ||
    asBoolean(context.handoffRequired, false) === true;
  if (!isSuccessfulRunHandoff) return null;

  const handoffAttempt = asNumber(context.handoffAttempt, 1);
  const maxHandoffAttempts = asNumber(
    context.maxHandoffAttempts,
    DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS,
  );
  return {
    sourceRunId:
      readNonEmptyString(context.sourceRunId) ??
      readNonEmptyString(context.resumeFromRunId),
    correctiveRunId: latestRun.id,
    missingDisposition:
      readNonEmptyString(context.missingDisposition) ?? "clear_next_step",
    handoffAttempt,
    maxHandoffAttempts,
  };
}

function isExhaustedSuccessfulRunHandoff(latestRun: LatestIssueRun) {
  const evidence = successfulRunHandoffRecoveryEvidence(latestRun);
  if (!evidence) return null;
  if (evidence.handoffAttempt < evidence.maxHandoffAttempts)
    return { ...evidence, exhausted: false };
  return { ...evidence, exhausted: true };
}

function issueIdFromRunContext(contextSnapshot: unknown) {
  const context = parseObject(contextSnapshot);
  return (
    readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId)
  );
}

function issueIdFromWakePayload(payload: unknown) {
  const parsed = parseObject(payload);
  const nestedContext = parseObject(parsed[DEFERRED_WAKE_CONTEXT_KEY]);
  return (
    readNonEmptyString(parsed.issueId) ??
    readNonEmptyString(nestedContext.issueId) ??
    readNonEmptyString(nestedContext.taskId)
  );
}

function issueUiLink(
  issue: { identifier: string | null; id: string },
  prefix: string,
) {
  const label = issue.identifier ?? issue.id;
  return `[${label}](/${prefix}/issues/${label})`;
}

function runUiLink(run: { id: string; agentId: string }, prefix: string) {
  return `[${run.id}](/${prefix}/agents/${run.agentId}/runs/${run.id})`;
}

function agentUiLink(
  agent: { id: string; name: string | null } | null,
  prefix: string,
) {
  if (!agent) return "unknown";
  return `[${agent.name ?? agent.id}](/${prefix}/agents/${agent.id})`;
}

function formatDuration(ms: number | null) {
  if (ms === null) return "unknown";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function formatIssueLinksForComment(relations: Array<{ identifier?: string | null }>) {
  const identifiers = [
    ...new Set(
      relations
        .map((relation) => relation.identifier)
        .filter((identifier): identifier is string => Boolean(identifier)),
    ),
  ];
  if (identifiers.length === 0) return "another open issue";
  return identifiers
    .slice(0, 5)
    .map((identifier) => {
      const prefix = identifier.split("-")[0] || "PAP";
      return `[${identifier}](/${prefix}/issues/${identifier})`;
    })
    .join(", ");
}

function isStrandedIssueRecoveryIssue(
  issue: Pick<RecoveryIssue, "originKind">,
) {
  return isStrandedIssueRecoveryOriginKind(issue.originKind);
}

/**
 * True when the issue's latest run was cancelled by a board operator (the
 * board cancel route stamps the attribution; interrupt-by-comment uses the
 * operator_interrupted error code). While such a run is the latest activity
 * on an issue, recovery stands down entirely: the operator deliberately
 * stopped the agent, and re-waking it — or escalating "stranding" — would
 * fight the human. Any newer run or wake supersedes the exemption.
 */
function isOperatorCancelledRun(
  latestRun: LatestIssueRun,
  currentAgentId: string,
): boolean {
  if (
    latestRun?.agentId === currentAgentId &&
    [
      CHAT_CONTROL_RECOVERY_STOP_CODE,
      CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
    ].includes(latestRun.errorCode ?? "")
  )
    return true;
  if (!latestRun || latestRun.status !== "cancelled") return false;
  if (latestRun.errorCode === "operator_interrupted") return true;
  const result = parseObject(latestRun.resultJson);
  return (
    result.cancelledByActorType === "user" ||
    result.cancelledByActorType === "board"
  );
}

function nonRetryableContinuationNotice() {
  return {
    body:
      "The agent's run stopped for a reason that retrying alone would not fix, so Paperclip did not retry it. " +
      "Fix the reason shown in the details, then press Retry.",
    title: "Continuation failed",
    tone: "danger" as const,
  };
}

function isUnsuccessfulTerminalIssueRun(latestRun: LatestIssueRun) {
  return Boolean(
    latestRun &&
    UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    ),
  );
}

function isSuccessfulInProgressContinuationRun(
  latestRun: LatestIssueRun,
): latestRun is SuccessfulLatestIssueRun {
  return latestRun?.status === "succeeded";
}

function isProductiveContinuationRun(latestRun: LatestIssueRun) {
  return (
    latestRun?.status === "succeeded" &&
    (latestRun.livenessState === "advanced" ||
      latestRun.livenessState === "completed" ||
      latestRun.livenessState === "needs_followup")
  );
}

function isRepeatedProductiveContinuationRecovery(
  latestRun: SuccessfulLatestIssueRun,
) {
  const latestContext = parseObject(latestRun.contextSnapshot);
  return (
    readNonEmptyString(latestContext.retryReason) ===
      "issue_continuation_needed" &&
    readNonEmptyString(latestContext.source) ===
      "issue.productive_terminal_continuation_recovery" &&
    isProductiveContinuationRun(latestRun)
  );
}

export function isBlockedWithoutBlockers(input: { status: string; blockerIssueIds: string[] }): boolean {
  return input.status === "blocked" && input.blockerIssueIds.length === 0;
}

// SUP-16951 — a self-owned unblockDescriptor with a non-empty action is the
// card's declaration that its park is deliberate and that it names its own
// unblock path. The blocked_without_blockers lane must leave such a card
// alone: healing it back to `todo` would re-dispatch the assignee into the
// same no-op (a fresh run per sweep on a card that can do nothing), and
// minting a board escalation would hand the board a path the card already
// owns. Only a non-empty action string is load-bearing here; owner identity
// is deliberately NOT keyed on (agents may only name themselves, which the
// write path enforces, so owner adds no signal).
export function hasUsableUnblockDescriptor(descriptor: IssueUnblockDescriptor | null | undefined): boolean {
  if (descriptor == null) return false;
  return typeof descriptor.action === "string" && descriptor.action.trim().length > 0;
}

// SUP-24126 — ADR-072 §6 review/approval-stage park. The stage holder parks
// `blocked` with NO blockedByIssueIds edge (§6 forbids adding one), a usable
// unblockDescriptor naming the blocker, and the execution stage still
// `pending` with a `currentStageId`. A zero-blocker heal on this shape wakes the
// holder, who must exit as a no-op (§6), and a succeeded no-op run is exempt
// from the re-arm budget, so the wake repeats every re-arm window forever.
// The park is deliberate and names its own unblock path; only the descriptor
// plus a live pending stage qualifies. A descriptor with no pending stage, or
// a pending stage with no descriptor, is NOT a stage park and still heals.
export function isDescriptorOnlyStagePark(input: {
  executionState: unknown;
  unblockDescriptor: IssueUnblockDescriptor | null | undefined;
}): boolean {
  if (!hasUsableUnblockDescriptor(input.unblockDescriptor)) return false;
  const state = parseIssueExecutionState(input.executionState);
  return state != null && state.status === "pending" && Boolean(state.currentStageId);
}

// fork-specific — a card its own assignee agent deliberately parked: usable
// unblockDescriptor whose explicit `{ agentId }` owner is the card's current
// assignee. The firstmate_external facade parks cards this way (blocked, zero
// blockers, descriptor naming itself); a zero-blocker heal would wake the same
// agent seconds later and re-dispatch it into the park. Owner is matched on the
// explicit agent owner field only: a user, "board", or another agent still heals.
export function isSelfOwnedDescriptorPark(input: {
  assigneeAgentId: string | null | undefined;
  unblockDescriptor: IssueUnblockDescriptor | null | undefined;
}): boolean {
  const { assigneeAgentId, unblockDescriptor } = input;
  if (!assigneeAgentId || !hasUsableUnblockDescriptor(unblockDescriptor)) return false;
  const owner = unblockDescriptor!.owner;
  return typeof owner === "object" && owner !== null && "agentId" in owner && owner.agentId === assigneeAgentId;
}

// ---------------------------------------------------------------------------
// SUP-17884 — the orphan / stranded sweep may only hand a card to an agent that
// can actually START a run. Configuration-invokability (`isAgentInvokable`)
// answers "may this agent legally be invoked"; it does not observe whether a
// dispatch launches. On SUP-17808 the sweep bounced a card onto exec-CEO while
// that agent was failing every dispatch (status `error`, wake requests all
// `failed`) — a state no agent could undo. `error` is deliberately still
// invokable and must stay so: it is set when a run fails and cleared by the
// next success, so stripping it from the invokable set would make any agent
// whose last run failed permanently undispatchable. The fix instead observes
// the wake-request outcomes: an agent whose last K consecutive wake requests
// all terminated `failed` is observably dead regardless of `status`, and the
// sweep must refuse to bounce a card onto it, keeping the card where it already
// sits (or leaving it unassigned) so the recovery ladder can escalate from
// there. `K` is chosen >= 3 so a single transient failure (provider blip,
// one-off OOM) does not mark an agent dead, while a failing-every-dispatch
// agent is caught quickly. No lookback time window: "consecutive" is about the
// outcome sequence, not age; a stale streak with no success since is still
// evidence the agent cannot start, and the check self-clears on the next
// successful wake.
// ---------------------------------------------------------------------------

export const RECOVERY_BOUNCE_CONSECUTIVE_WAKE_FAILURES = 3;

/**
 * SUP-17884 C2 (liveness read, pure). `wakeStatuses` is the agent's
 * most-recent-first list of wake-request statuses (the last K rows). Returns
 * true iff the most recent `consecutiveFailures` wake requests all terminated
 * `failed`. Fewer than K wake requests means the streak cannot be established,
 * so false (no evidence of death).
 */
export function hasConsecutiveWakeFailures(
  wakeStatuses: readonly string[] | null | undefined,
  consecutiveFailures: number,
): boolean {
  if (!wakeStatuses || wakeStatuses.length < consecutiveFailures) return false;
  for (let i = 0; i < consecutiveFailures; i += 1) {
    if (wakeStatuses[i] !== "failed") return false;
  }
  return true;
}

/**
 * SUP-17884 C3 (ordering). Among live candidates prefer the states most
 * clearly able to start a run. `error` is a demotion, never an exclusion: it
 * sorts after active/idle/running but ahead of anything unknown. Lower wins.
 */
export function recoveryBounceStatusRank(status: string | null | undefined): number {
  if (status === "active" || status === "idle" || status === "running") return 0;
  if (status === "error") return 1;
  return 2;
}

export type RecoveryBounceCandidateSource = "return_assignee" | "creator" | "project_lead";

export function canExecuteRecoveryDelivery(
  deliveryRequirement: string | null | undefined,
  capabilities: string | null | undefined,
): boolean {
  if (deliveryRequirement !== "repository_delivery") return true;
  const summary = capabilities?.trim() ?? "";
  if (!summary) return false;
  if (
    /\bread[\s-]*only\b/i.test(summary)
    || /\bdocumentation[\s-]*only\b/i.test(summary)
    || /\badvisory[\s-]*only\b/i.test(summary)
    || /\bno[\s-]*code\b/i.test(summary)
    || /\bno\s+repository\s+changes\b/i.test(summary)
    || /\bnot\s*:[^.;!\n]*\bimplement(?:ation)?\b/i.test(summary)
    || /\b(?:not|never)\s+(?:\w+\s+){0,2}implement(?:ation)?\b/i.test(summary)
  ) {
    return false;
  }
  return /\bimplement(?:s|ing|ation)?\b/i.test(summary) || /\bwrites?\s+code\b/i.test(summary);
}

export function selectRecoveryBounceCandidate(
  candidates: ReadonlyArray<{
    agentId: string;
    status: string | null | undefined;
    source: RecoveryBounceCandidateSource;
  }>,
): { agentId: string; source: RecoveryBounceCandidateSource } | null {
  if (candidates.length === 0) return null;
  let selected = candidates[0];
  for (const candidate of candidates.slice(1)) {
    if (recoveryBounceStatusRank(candidate.status) < recoveryBounceStatusRank(selected.status)) {
      selected = candidate;
    }
  }
  return { agentId: selected.agentId, source: selected.source };
}

/**
 * SUP-17884 C2, status-only form: is this status invokable AND does the recent
 * wake history not show an observably-dead streak? The org-chain term of
 * invokability is applied separately via `isAgentInvokable` at the call sites;
 * this is the liveness term to AND into the selection predicate.
 */
export function isRecoveryBounceTargetLive(
  status: string | null | undefined,
  wakeStatuses: readonly string[] | null | undefined,
  consecutiveFailures: number = RECOVERY_BOUNCE_CONSECUTIVE_WAKE_FAILURES,
): boolean {
  if (!isAgentStatusInvokable(status ?? "")) return false;
  return !hasConsecutiveWakeFailures(wakeStatuses, consecutiveFailures);
}

export type RecoveryReassignmentRefusalReason =
  | "review_stage_self_satisfy"
  | "pending_stage_participant_displaced"
  | "reassignment_target_not_live"
  | "wiki_handoff_non_canonical_assignee"
  | "wiki_handoff_self_satisfy";

export interface RecoveryReassignmentDecision {
  assigneeAgentId: string | null;
  refused: boolean;
  refusalReason: RecoveryReassignmentRefusalReason | null;
  refusedAssigneeAgentId: string | null;
  keptAssigneeAgentId: string | null;
}

/**
 * Would a recovery reassignment move a card OFF the agent that is the current
 * participant of its pending review/approval stage?
 *
 * A pending stage can only be advanced by its participant, and the participant
 * can only act while it holds the card. Re-seating the card under a recovery
 * owner while the stage still names someone else produces the orphaned-stage
 * deadlock: the participant cannot transition the stage (it is not the
 * assignee), the new assignee cannot reach it (it is not the participant), and
 * every recovery wake on either side is refused until the attempt ceiling
 * escalates to the board. Observed on 24 of 27 live cards on 2026-10-24, all
 * minted by `recovery.reconcile_execution_review_participant`.
 *
 * Only an agent participant that currently holds the card is protected; a
 * user-held escalation hold and a card whose assignee already differs from the
 * participant are unaffected (no new orphan can be created there).
 */
export function wouldDisplacePendingStageParticipant(input: {
  executionState: unknown;
  currentAssigneeAgentId: string | null;
  candidateAgentId: string | null;
}): boolean {
  const { currentAssigneeAgentId, candidateAgentId } = input;
  if (!currentAssigneeAgentId || !candidateAgentId) return false;
  if (candidateAgentId === currentAssigneeAgentId) return false;
  const state = parseIssueExecutionState(input.executionState);
  if (
    !state ||
    state.status !== "pending" ||
    !state.currentStageId ||
    (state.currentStageType !== "review" && state.currentStageType !== "approval")
  ) return false;
  const participant = state.currentParticipant;
  if (!participant || participant.type !== "agent") return false;
  return participant.agentId === currentAssigneeAgentId;
}

/**
 * SUP-17884 C1 (refusal) — the single refusal path every recovery
 * reassignment routes through. `recoveryOwnerAgentId` is the agent the
 * recovery wants to write; when it differs from the current assignee, two
 * predicates can refuse the write and keep the card where it already sits:
 *   - `reviewStageSelfSatisfies`: the write would make an incomplete review
 *     stage self-satisfiable (the pre-existing SUP-13526 gate);
 *   - `!recoveryOwnerLive`: the target cannot actually start a run (C2), so
 *     writing it would reduce the set of actors able to act on the card.
 * Keeping the current assignee is the only recovery that does not strand the
 * card. Both refusals carry the same evidence shape.
 */
export function decideRecoveryReassignment(input: {
  currentAssigneeAgentId: string | null;
  recoveryOwnerAgentId: string | null;
  reviewStageSelfSatisfies: boolean;
  /** Optional so existing callers keep compiling; defaults to "does not displace". */
  pendingStageParticipantDisplaced?: boolean;
  wikiHandoffViolation?: "wiki_handoff_non_canonical_assignee" | "wiki_handoff_self_satisfy" | null;
  recoveryOwnerLive: boolean;
}): RecoveryReassignmentDecision {
  const effectiveCurrent = input.currentAssigneeAgentId;
  const candidate = input.recoveryOwnerAgentId ?? effectiveCurrent;
  if (!candidate || candidate === effectiveCurrent) {
    return {
      assigneeAgentId: candidate,
      refused: false,
      refusalReason: null,
      refusedAssigneeAgentId: null,
      keptAssigneeAgentId: effectiveCurrent,
    };
  }
  if (input.wikiHandoffViolation) {
    return {
      assigneeAgentId: effectiveCurrent,
      refused: true,
      refusalReason: input.wikiHandoffViolation,
      refusedAssigneeAgentId: candidate,
      keptAssigneeAgentId: effectiveCurrent,
    };
  }
  if (input.reviewStageSelfSatisfies) {
    return {
      assigneeAgentId: effectiveCurrent,
      refused: true,
      refusalReason: "review_stage_self_satisfy",
      refusedAssigneeAgentId: candidate,
      keptAssigneeAgentId: effectiveCurrent,
    };
  }
  if (input.pendingStageParticipantDisplaced) {
    return {
      assigneeAgentId: effectiveCurrent,
      refused: true,
      refusalReason: "pending_stage_participant_displaced",
      refusedAssigneeAgentId: candidate,
      keptAssigneeAgentId: effectiveCurrent,
    };
  }
  if (!input.recoveryOwnerLive) {
    return {
      assigneeAgentId: effectiveCurrent,
      refused: true,
      refusalReason: "reassignment_target_not_live",
      refusedAssigneeAgentId: candidate,
      keptAssigneeAgentId: effectiveCurrent,
    };
  }
  return {
    assigneeAgentId: candidate,
    refused: false,
    refusalReason: null,
    refusedAssigneeAgentId: null,
    keptAssigneeAgentId: null,
  };
}

async function unresolvedBlockerIssues(db: Db, companyId: string, issueId: string) {
  return db
    .select({ id: issueRelations.issueId, identifier: issues.identifier })
    .from(issueRelations)
    .innerJoin(
      issues,
      and(
        eq(issues.companyId, issueRelations.companyId),
        eq(issues.id, issueRelations.issueId),
      ),
    )
    .where(
      and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.relatedIssueId, issueId),
        eq(issueRelations.type, "blocks"),
        notInArray(issues.status, ["done", "cancelled"]),
      ),
    );
}

/**
 * Write status:"blocked" with the issue's current unresolved blocker set, from one place.
 *
 * A `blocked` row with an **empty** blocker set is not stranded in this fork — it has two
 * wake paths, and which one applies depends on whether a recovery action owns it:
 *
 * - no live action → the dependency-wake backstop's zero-blocker heal (#41, SUP-10663) wakes
 *   the assignee directly; that path exists for exactly these rows.
 * - a live action → the heal defers to it (`hasActiveOrEscalatedRecoveryAction`), and the
 *   owner — or the #46 (SUP-10792) sweep when the owner stalls — re-arms the issue. Once that
 *   sweep exhausts its ceiling the action stops counting as live, so the row falls back to the
 *   zero-blocker heal above rather than deferring to a path that has given up.
 *
 * So the write always happens. Refusing it would be worse than a no-op: contained workspace
 * failures usually carry no issue-level blocker at all (the blocker is environmental), and
 * dropping the write leaves the issue `in_progress` and free to be re-dispatched onto the
 * workspace that just failed containment. See heartbeat-workspace-branch-containment.test.ts.
 *
 * The empty case is logged rather than blocked, so the heal path stays observable.
 */
export async function blockIssueWithUnresolvedBlockers(
  db: Db,
  issue: { id: string; companyId: string; identifier: string | null; status: string },
  opts: {
    source: string;
    previousStatus: string;
    extraUpdate?: Record<string, unknown>;
    tx?: Db;
    // Post-commit queues of the caller's transaction, so the write's activity
    // and deferred side effects run after that transaction commits.
    publications?: ActivityPublication[];
    postCommitActions?: IssuePostCommitAction[];
  },
) {
  const runner = opts.tx ?? db;
  const blockedByIssueIds = (await unresolvedBlockerIssues(runner, issue.companyId, issue.id)).map((row) => row.id);
  if (blockedByIssueIds.length === 0) {
    logger.info(
      { issueId: issue.id, identifier: issue.identifier, source: opts.source, previousStatus: opts.previousStatus },
      "recovery blocked-write has an empty blocker set; zero-blocker heal or recovery owner will wake it",
    );
  }
  return (await issueService(runner).update(
    issue.id,
    { status: "blocked", blockedByIssueIds, ...opts.extraUpdate, companyGuard: issue.companyId },
    runner,
    opts.publications,
    opts.postCommitActions,
  )) ?? null;
}

/**
 * A pending issue-thread interaction whose `continuationPolicy` wakes the assignee
 * (`wake_assignee` / `wake_assignee_on_accept`) is a durable, self-resolving path:
 * answering it wakes the assignee, who can then correct the status. Both the
 * execution-review-participant recovery sweep (the producer that parks a card) and
 * `reconcileBlockedWithoutBlockers` (the zero-blocker heal) must treat it as a live
 * path. Exported as the single shared liveness predicate so the two sweeps cannot
 * drift apart — the drift that minted blocked-with-empty-blocker cards on held
 * review children (SUP-15237).
 */
export async function hasPendingWakeInteraction(db: Db, companyId: string, issueId: string) {
  return db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, companyId),
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.status, "pending"),
        inArray(issueThreadInteractions.continuationPolicy, ["wake_assignee", "wake_assignee_on_accept"]),
      ),
    )
    .limit(1)
    .then((rows) => Boolean(rows[0]));
}

/**
 * SUP-16684: an automatic no-replay disposition (`evidence.automaticRecovery.replay
 * = "blocked"`) is a durable hold that `getExecutionBlocker` keeps reading even
 * after the action is resolved, so a restored-stage wake would be dropped as
 * "Automatic recovery stopped". A board restore that arms a fresh execution stage
 * is new evidence, so clear the hold when we land one.
 *
 * Exported so the periodic recovery sweep (SUP-16698) can clear the same hold
 * from actions that resolved before the restore path learned to clear it.
 */
export function clearRecoveryReplayHold(
  evidence: Record<string, unknown>,
): Record<string, unknown> {
  const automaticRecovery = evidence.automaticRecovery;
  if (
    !automaticRecovery ||
    typeof automaticRecovery !== "object" ||
    Array.isArray(automaticRecovery)
  ) {
    return evidence;
  }
  const automatic = automaticRecovery as Record<string, unknown>;
  if (automatic.replay !== "blocked") return evidence;
  return { ...evidence, automaticRecovery: { ...automatic, replay: "restored" } };
}

/**
 * SUP-16698: clear the durable no-replay hold from recovery actions that are
 * already `resolved`. Before SUP-16684 the hold could only be set, never cleared,
 * so every hold that predates that fix is permanent — it keeps
 * `executionBlockerPredicate` matching a resolved row and makes every wake for
 * the source issue fail (`skipped` / `deferred_issue_execution`) forever.
 *
 * Only `resolved` rows are eligible. `active`/`escalated` actions keep their hold:
 * the live recovery ladder still owns those. Idempotent — a second pass matches
 * nothing and writes nothing.
 */
export async function clearStaleRecoveryReplayHolds(
  db: Db,
  now = new Date(),
  scope?: { companyId?: string; issueId?: string },
): Promise<{ scanned: number; cleared: number; issueIds: string[] }> {
  const rows = await db
    .select({
      id: issueRecoveryActions.id,
      companyId: issueRecoveryActions.companyId,
      sourceIssueId: issueRecoveryActions.sourceIssueId,
      evidence: issueRecoveryActions.evidence,
    })
    .from(issueRecoveryActions)
    .where(
      and(
        eq(issueRecoveryActions.status, "resolved"),
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
        // Retained-workspace recovery actions (native-workspace:<runId>) keep
        // their audit hold: upstream's reassign-after-recovery flow reads it.
        sql`${issueRecoveryActions.fingerprint} NOT LIKE 'native-workspace:%'`,
        scope?.companyId ? eq(issueRecoveryActions.companyId, scope.companyId) : undefined,
        scope?.issueId ? eq(issueRecoveryActions.sourceIssueId, scope.issueId) : undefined,
      ),
    );

  let cleared = 0;
  const issueIds: string[] = [];
  for (const row of rows) {
    const nextEvidence = clearRecoveryReplayHold(row.evidence);
    if (nextEvidence === row.evidence) continue;
    await db
      .update(issueRecoveryActions)
      .set({ evidence: nextEvidence, updatedAt: now })
      .where(
        and(
          eq(issueRecoveryActions.id, row.id),
          eq(issueRecoveryActions.companyId, row.companyId),
        ),
      );
    cleared += 1;
    issueIds.push(row.sourceIssueId);
  }

  if (cleared > 0) {
    logger.warn(
      { scanned: rows.length, cleared, issueIds },
      "cleared stale no-replay holds on resolved recovery actions",
    );
  }

  return { scanned: rows.length, cleared, issueIds };
}

const EXHAUSTED_RECOVERY_PARKED = { kind: "parked" } as const;
const EXHAUSTED_RECOVERY_UNAVAILABLE = { kind: "unavailable" } as const;

type RecoveryIssue = Omit<typeof issues.$inferSelect, "description" | "parentLinkKind"> & {
  parentLinkKind: string | null;
};

const { description: _unusedIssueDescription, ...recoveryIssueFields } = getTableColumns(issues);

/** Why the stranded sweep could not queue a successor. A spent budget and a
 * refused continuation both end automatic recovery for that run, so the sweep
 * escalates the task once instead of trying again on every pass. */
export type StrandedRecoveryOutcome = {
  retryExhausted?: boolean;
  /** The person's original Retry or message no longer authorizes this run's
   * continuation (for example the task or its message changed since). */
  continuationRefused?: boolean;
};

export function recoveryService(
  db: Db,
  deps: {
    enqueueWakeup: RecoveryWakeup;
    scheduleRecoveryRetry?: (
      runId: string,
      outcome?: StrandedRecoveryOutcome,
    ) => Promise<typeof heartbeatRuns.$inferSelect | null>;
    /** Settle retained explicit retry claims through the queue-first release policy. */
    settleExplicitContinuationRetry?: (run: typeof heartbeatRuns.$inferSelect) => Promise<void>;
    /** Promote wakes held behind a run on one card after its lock is cleared. */
    promoteDeferredWakesAfterLockClear?: (
      run: typeof heartbeatRuns.$inferSelect,
      issueId: string,
    ) => Promise<void>;
    /**
     * Whether a failed or interrupted run has consumed every bounded
     * transient retry, so `scheduleRecoveryRetry` can no longer produce a
     * successor for it. Lets the sweeper tell "no retry because the budget
     * is spent" (escalate) from "no retry because something else owns the
     * run" (leave alone).
     */
    transientRetryBudgetSpent?: (
      run: typeof heartbeatRuns.$inferSelect,
    ) => boolean;
    /**
     * Whether a failed run stopped before provider work with a transient
     * preparation failure that its own bounded retry continues. The sweep
     * offers such a run to `scheduleRecoveryRetry` instead of escalating it.
     */
    ownsPreparationRetry?: (
      run: typeof heartbeatRuns.$inferSelect,
    ) => boolean;
    liveRunExecutions?: Readonly<{ has(id: string): boolean }>;
    // SUP-15552: optional so the many route-scoped recoveryService(db, { enqueueWakeup })
    // callers are unchanged. When provided, the deferred-wake replay sweep re-drives
    // only after this reports the instance dispatchable; when omitted the sweep
    // assumes dispatchable (safe — re-drive is idempotent and re-gated by the
    // full dispatch). Structural mirror of HeartbeatSchedulingSuppression to keep
    // this module free of a runtime import cycle with heartbeat.ts.
    resolveSchedulingSuppression?: () => Promise<{ suppressed: boolean; reason: string | null }>;
    /**
     * The one settle path for a `running` legacy run whose adapter child is
     * lost: heartbeat's active-execution reaper (failed/process_lost, with its
     * retry policy). The stale-lock sweep hands such runs to it instead of
     * judging process death itself.
     */
    settleLostRunProcess?: (scope: { companyId: string; runId: string; onDeferredDeadline?: (at: number) => void }) => Promise<unknown>;
    /** Starts a saved-work recovery the recovery queue has not reached in time. */
    startSavedWorkRecovery?: AssignedWorkDeps["startSavedWorkRecovery"];
    cancelStalledQueuedRun?: AssignedWorkDeps["cancelStalledQueuedRun"];
    beforeOrphanedRunTerminalWrite?: (runId: string) => Promise<void>;
    beforeStaleLockClear?: (issueId: string) => Promise<void>;
    afterStrandedLatestRunRead?: (input: { issueId: string; runId: string | null }) => Promise<void>;
  },
) {
  const issuesSvc = issueService(db);
  const recoveryActionsSvc = issueRecoveryActionService(db);
  const treeControlSvc = issueTreeControlService(db);
  // Process-wide sliding window (60s) for stranded-succeeded recoveries so the
  // per-sweep cap is enforced both in batch calls and in production where
  // work.ts calls reconcileStrandedAssignedIssues one issueId at a time.
  const strandedSucceededRecoveryTimes: number[] = [];
  const budgets = budgetService(db);
  const instanceSettings = instanceSettingsService(db);
  const authz = authorizationService(db);
  const runLogStore = getRunLogStore();
  let resolvedDependencyWakeBackstopCandidateCursor: string | null = null;
  let undispatchableAssignedScanCursor: string | null = null;
  let stillbornAssignedBacklogScanCursor: string | null = null;
  // Two-cycle confirmation counter (SUP-14565): issueId -> number of sweep
  // cycles the card has been observed with the undispatchable-assigned
  // condition true. Per service instance, so a control-plane restart counts
  // first-sight again; open recovery actions themselves are persisted and
  // unaffected by the restart.
  const undispatchableAssignedSightCounts = new Map<string, number>();

  async function runRecoverySweepIssue(
    issue: { id: string; identifier?: string | null },
    sweep: RecoverySweepName,
    run: () => Promise<void>,
  ) {
    return runIsolatedRecoverySweepIssue(issue, sweep, async () => {
      await run();
    });
  }

  async function getAgent(agentId: string, database: DbOrTransaction = db) {
    return database
      .select()
      .from(agents)
      .where(eq(agents.id, agentId))
      .then((rows) => rows[0] ?? null);
  }

  // Fork (two-fleet routing): see external-pull-exemption.ts for the rule. The
  // owner is keyed on the agent's own declaration (agent-work-delivery.ts), not
  // on agent ids, and an agent cannot set that declaration itself.
  async function getExternalPullAgent(
    companyId: string,
    agentId: string | null | undefined,
    runner: Db = db,
  ) {
    if (!agentId) return null;
    const agent = await getAgent(agentId, runner);
    return agent && agent.companyId === companyId && isExternalPullAgent(agent) ? agent : null;
  }

  async function isExternalPullRecoveryExemptionBoardCleared(
    companyId: string,
    issueId: string,
    runner: Db = db,
  ) {
    const rows = await runner
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, EXTERNAL_PULL_RECOVERY_EXEMPTION_CLEARED_ACTION),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  // The exemption clock starts at the card's creation and moves only on
  // activity by someone other than the owner: a board user, a plugin or
  // another agent. The owner's own writes (comments, status flips) and
  // system rows written by recovery itself do not move it, so an owner
  // cannot keep a parked card exempt by touching it.
  async function externalPullExemptionClockAt(
    issue: Pick<typeof issues.$inferSelect, "id" | "companyId" | "createdAt">,
    ownerAgentId: string,
    runner: Db = db,
  ): Promise<Date> {
    const [row] = await runner
      .select({ at: sql<Date | string | null>`max(${activityLog.createdAt})` })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, issue.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issue.id),
          sql`${activityLog.actorType} <> 'system'`,
          sql`not (${activityLog.actorType} = 'agent' and ${activityLog.agentId} is not distinct from ${ownerAgentId})`,
        ),
      );
    const latest = row?.at ? new Date(row.at) : null;
    return latest && latest.getTime() > issue.createdAt.getTime() ? latest : issue.createdAt;
  }

  async function evaluateExternalPullRecoveryExemption(
    issue: Pick<typeof issues.$inferSelect, "id" | "companyId" | "status" | "createdAt">,
    ownerAgentId: string | null | undefined,
    now: Date = new Date(),
    runner: Db = db,
  ): Promise<ExternalPullRecoveryExemption> {
    const [owner] = ownerAgentId ? await runner.select({
      id: agents.id,
      status: agents.status,
      lastHeartbeatAt: agents.lastHeartbeatAt,
    }).from(agents).where(and(
      eq(agents.id, ownerAgentId),
      eq(agents.companyId, issue.companyId),
      isExternalPullAgentSql(),
    )).limit(1) : [];
    if (!owner) return { kind: "none" };
    return decideExternalPullRecoveryExemption({
      ownerIsExternalPull: true,
      ownerStatusInvokable: isAgentStatusInvokable(owner.status),
      ownerLastCheckInAt: owner.lastHeartbeatAt,
      issueStatus: issue.status,
      lastActivityAt: await externalPullExemptionClockAt(issue, owner.id, runner),
      boardCleared: await isExternalPullRecoveryExemptionBoardCleared(issue.companyId, issue.id, runner),
      now,
    });
  }

  async function resolveExternalPullOwnerLiveHold(issue: Pick<typeof issues.$inferSelect, "id" | "companyId">) {
    const existingHold = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
    if (existingHold?.kind !== "no_live_path_owner_unavailable") return false;
    const resolved = await recoveryActionsSvc.resolveActiveForIssue({
      companyId: issue.companyId,
      sourceIssueId: issue.id,
      actionId: existingHold.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote:
        "The external_pull owner checked in within the liveness window, so it is a live path for this card; " +
        "no_live_path_owner_unavailable hold cleared.",
    });
    return Boolean(resolved);
  }

  // Called by the owner's check-in: resolves the owner-unavailable holds on
  // its cards that its liveness now exempts. Returns how many it resolved.
  async function resolveExternalPullOwnerLiveHolds(companyId: string, agentId: string, now: Date = new Date()) {
    const heldIssues = await db
      .selectDistinct({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        createdAt: issues.createdAt,
      })
      .from(issues)
      .innerJoin(
        issueRecoveryActions,
        and(
          eq(issueRecoveryActions.companyId, issues.companyId),
          eq(issueRecoveryActions.sourceIssueId, issues.id),
          eq(issueRecoveryActions.kind, "no_live_path_owner_unavailable"),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
        ),
      )
      .where(and(eq(issues.companyId, companyId), eq(issues.assigneeAgentId, agentId)));
    let resolved = 0;
    for (const issue of heldIssues) {
      const exemption = await evaluateExternalPullRecoveryExemption(issue, agentId, now);
      if (exemption.kind !== "exempt" || exemption.reason !== "owner_live") continue;
      if (await resolveExternalPullOwnerLiveHold(issue)) resolved += 1;
    }
    return resolved;
  }

  async function postExternalPullRecoveryNotice(
    input: {
      issue: Pick<typeof issues.$inferSelect, "id" | "companyId" | "status" | "assigneeAgentId">;
      assignee: Pick<typeof agents.$inferSelect, "id" | "name">;
      reason: ExternalPullRecoveryBoardOnlyReason | "recovery_exhausted";
      episodeId: string;
    },
    runner: Db = db,
  ) {
    const reasonPrefix = `external_pull_recovery_notice:${input.reason}:`;
    const episodePrefix = `${reasonPrefix}${input.issue.status}:${input.issue.assigneeAgentId ?? "none"}:`;
    const [latestNotice] = await runner
      .select({ body: issueComments.body, createdAt: issueComments.createdAt })
      .from(issueComments)
      .where(and(
        eq(issueComments.companyId, input.issue.companyId),
        eq(issueComments.issueId, input.issue.id),
        eq(issueComments.authorType, "system"),
        sql`strpos(${issueComments.body}, ${reasonPrefix}) > 0`,
      ))
      .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
      .limit(1);
    if (latestNotice?.body.includes(episodePrefix)) {
      const [transitionSinceNotice] = await runner
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, input.issue.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.issue.id),
          gt(activityLog.createdAt, latestNotice.createdAt),
          sql`(
            ${activityLog.details}->'_previous'->'status' is not null or
            ${activityLog.details}->'_previous'->'assigneeAgentId' is not null or
            ${activityLog.details}->'_previous'->'assigneeUserId' is not null
          )`,
        ))
        .limit(1);
      if (!transitionSinceNotice) return;
    }
    const marker = `${episodePrefix}${input.episodeId}`;
    await issueService(runner).addComment(
      input.issue.id,
      `Recovery notice for ${input.assignee.name}: ${EXTERNAL_PULL_RECOVERY_NOTICE_REASONS[input.reason]} ` +
        `The card stays assigned to ${input.assignee.name}; no other agent was assigned or woken, and the board owns ` +
        `the recovery decision. (\`${marker}\`)`,
      {},
      { authorType: "system" },
      runner,
    );
  }

  async function getAgentInvokability(agent: AgentOrgRow | null | undefined, runner: Db = db): Promise<AgentInvokability> {
    return evaluateAgentInvokabilityFromDb(runner, agent);
  }

  async function isAgentInvokable(
    agent: AgentOrgRow | null | undefined,
    _runner?: Db,
  ) {
    return (await evaluateAgentInvokabilityFromDb(db, agent)).invokable;
  }

  // SUP-17884 C2 liveness read: the agent's K most recent wake-request outcomes,
  // most-recent-first. Ordered by when the dispatch was requested so the tail
  // reflects the agent's most recent attempts. The pure `hasConsecutiveWakeFailures`
  // decides from the returned statuses.
  async function hasConsecutiveWakeFailuresForAgent(
    agentId: string,
    consecutiveFailures: number,
    runner: Db = db,
  ): Promise<boolean> {
    const statuses = await runner
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .orderBy(desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.id))
      .limit(consecutiveFailures)
      .then((rows) => rows.map((row) => row.status));
    return hasConsecutiveWakeFailures(statuses, consecutiveFailures);
  }

  async function readStrandedAgent(agentId: string) {
    const agent: StrandedAgent | null = await db.select(strandedAgentFields).from(agents).where(eq(agents.id, agentId))
      .then((rows) => rows[0] ?? null);
    return agent;
  }

  async function hasExternalReviewWait(issue: RecoveryIssue, pass?: RecoveryPassReads) {
    if (pass?.issueIds.has(issue.id)) {
      const key = `external-review-waits:${issue.companyId}`;
      let waiting = pass.reads.get(key) as Promise<Set<string>> | undefined;
      if (!waiting) {
        waiting = listExternalReviewWaits(db, issue.companyId, [...pass.issueIds])
          .then((waits) => new Set(waits.map((wait) => wait.issueId)));
        pass.reads.set(key, waiting);
      }
      if ((await waiting).has(issue.id)) return true;
    }
    return (await listExternalReviewWaits(db, issue.companyId, [issue.id])).length > 0;
  }

  async function getLatestIssueRun(
    companyId: string,
    issueId: string,
  ): Promise<LatestIssueRun> {
    if (supportsPreparedStatements(db)) {
      return latestIssueRunStatement(db)
        .execute({ companyId, issueId })
        .then((rows) => rows[0] ?? null);
    }
    return db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: recoveryRunContextColumn,
        rowVersion: recoveryRunVersionColumn,
        livenessState: heartbeatRuns.livenessState,
        resultJson: recoveryRunResultColumn,
        startedAt: heartbeatRuns.startedAt,
        createdAt: heartbeatRuns.createdAt,
        finishedAt: heartbeatRuns.finishedAt,
        retryOfRunId: heartbeatRuns.retryOfRunId,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        runnerProfileJson: heartbeatRuns.runnerProfileJson,
        runtimeMode: heartbeatRuns.runtimeMode,
        controllerBootId: heartbeatRuns.controllerBootId,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function getLatestIssueRunForAgent(
    companyId: string,
    issueId: string,
    agentId: string,
  ): Promise<LatestIssueRun> {
    if (supportsPreparedStatements(db)) {
      return latestIssueRunForAgentStatement(db)
        .execute({ companyId, issueId, agentId })
        .then((rows) => rows[0] ?? null);
    }
    return db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: recoveryRunContextColumn,
        rowVersion: recoveryRunVersionColumn,
        livenessState: heartbeatRuns.livenessState,
        resultJson: recoveryRunResultColumn,
        startedAt: heartbeatRuns.startedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function summarizeRecentContinuationRetries(
    companyId: string,
    issueId: string,
    agentId: string,
    errorCodeToMatch: string | null,
    since: Date | null = null,
  ) {
    const rows = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        finishedAt: heartbeatRuns.finishedAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          ...(since
            ? [
                or(
                  gte(heartbeatRuns.createdAt, since),
                  gte(heartbeatRuns.finishedAt, since),
                ),
              ]
            : []),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(10);

    let consecutive = 0;
    let latestFinishedAt: Date | null = null;
    for (const row of rows) {
      // SUP-12466: the bound keys on *repetition of the same errorCode with zero
      // progress*, not on retryReason. The stranded recovery re-dispatch can produce
      // runs that carry no `retryReason` (source-scoped recovery wakes / assignment
      // wakes), so do not break on the retryReason stamp -- any consecutive
      // terminal-unsuccessful run with a matching errorCode counts toward the cap.
      if (
        !UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
          row.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
        )
      ) {
        break;
      }

      const rowErrorCode = readNonEmptyString(row.errorCode);
      if (errorCodeToMatch !== rowErrorCode) {
        break;
      }

      consecutive += 1;
      if (latestFinishedAt === null) latestFinishedAt = row.finishedAt ?? null;
    }
    return { consecutive, latestFinishedAt };
  }

  function hasFutureMonitorCheck(monitorNextCheckAt: string | Date | null | undefined, nowMs = Date.now()) {
    if (!monitorNextCheckAt) return false;
    return new Date(monitorNextCheckAt).getTime() > nowMs;
  }

  async function hasOccupiedExecutionWorkspace(
    companyId: string,
    executionWorkspaceId: string,
    excludingIssueId: string,
    runner: Db = db,
  ) {
    const boundIssues = await runner
      .select({
        executionRunId: issues.executionRunId,
        checkoutRunId: issues.checkoutRunId,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        eq(issues.executionWorkspaceId, executionWorkspaceId),
        isNull(issues.hiddenAt),
        ne(issues.id, excludingIssueId),
      ))
      .limit(50);
    const boundRunIds = [...new Set(boundIssues.flatMap((issue) =>
      [issue.executionRunId, issue.checkoutRunId].filter((runId): runId is string => Boolean(runId)),
    ))];
    const workspaceRunCondition = or(
      boundRunIds.length > 0 ? inArray(heartbeatRuns.id, boundRunIds) : sql`false`,
      sql`${heartbeatRuns.contextSnapshot} ->> 'executionWorkspaceId' = ${executionWorkspaceId}`,
    );
    return runner
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        or(
          inArray(heartbeatRuns.status, ["queued", "running"]),
          and(
            eq(heartbeatRuns.status, "scheduled_retry"),
            eq(heartbeatRuns.scheduledRetryReason, "execution_workspace_occupied"),
          ),
        ),
        workspaceRunCondition,
        sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId') is distinct from ${excludingIssueId}`,
      ))
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }
  /** When a terminal legacy run's executor is still finishing it, the time to
   * look again; null when nothing settles it any more. In this process that is
   * a live execution; another process proves it with its unexpired controller
   * lease, which it clears once settlement (retry scheduling, claim release)
   * is done. This process's own lease without a live execution is stale. */
  async function terminalRunSettlingUntil(companyId: string, runId: string,
    known?: { runtimeMode?: string | null; controllerBootId?: string | null }): Promise<Date | null> {
    if (deps.liveRunExecutions?.has(runId)) return new Date(Date.now() + 30_000);
    if (known?.runtimeMode !== undefined && (known.runtimeMode !== "legacy" || !known.controllerBootId
      || known.controllerBootId === legacyControllerBootId)) return null;
    const [run] = supportsPreparedStatements(db)
      ? await terminalRunSettlingUntilStatement(db).execute({
          companyId,
          runId,
          bootId: legacyControllerBootId,
        })
      : await db.select({ leaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt })
          .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId),
            eq(heartbeatRuns.runtimeMode, "legacy"), sql`${heartbeatRuns.controllerBootId} is not null`,
            sql`${heartbeatRuns.controllerBootId} <> ${legacyControllerBootId}`,
            sql`${heartbeatRuns.controllerLeaseExpiresAt} > now()`));
    return run?.leaseExpiresAt ?? null;
  }

  async function failedRunOwnsPreparationRetry(companyId: string, runId: string): Promise<boolean> {
    if (!deps.ownsPreparationRetry || !deps.scheduleRecoveryRetry) return false;
    const [run] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
    return Boolean(run && deps.ownsPreparationRetry(run));
  }

  async function hasActiveExecutionPath(
    companyId: string,
    issueId: string,
    agentId?: string | null,
    monitorNextCheckAt?: string | Date | null,
  ) {
    if (hasFutureMonitorCheck(monitorNextCheckAt)) return true;

    if (supportsPreparedStatements(db)) {
      const [row] = await hasActiveExecutionPathStatements(db, agentId ? "agent" : "any").execute(
        agentId ? { companyId, issueId, agentId } : { companyId, issueId },
      );
      return Boolean(row?.active);
    }
    const [run, deferredWake, nativeRecovery] = await Promise.all([
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.status, [
              ...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES,
            ]),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
            agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            or(
              sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
              and(
                eq(agentWakeupRequests.requestedByActorType, "system"),
                eq(agentWakeupRequests.requestedByActorId, NATIVE_STATUS_COMMITTER_ACTOR_ID),
                sql`${agentWakeupRequests.status} IN ('queued', 'claimed')`,
                isNull(agentWakeupRequests.runId),
              ),
            ),
            sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
            agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: nativeRunFinalizations.runId })
        .from(nativeRunFinalizations)
        .innerJoin(
          heartbeatRuns,
          eq(heartbeatRuns.id, nativeRunFinalizations.runId),
        )
        .where(
          and(
            eq(nativeRunFinalizations.companyId, companyId),
            eq(nativeRunFinalizations.issueId, issueId),
            isNull(nativeRunFinalizations.resultId),
            agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
            // A continuation or reconciliation already replaced this stopped run;
            // the replacement owns the task, not this leftover state.
            sql`not (coalesce(${nativeRunFinalizations.failureDetail}->>'replacementDenied', '') <> ''
              and ${heartbeatRuns.status} in ('failed', 'cancelled', 'timed_out', 'interrupted', 'succeeded'))`,
            or(
              inArray(nativeRunFinalizations.recoveryState, [
                "awaiting_evidence",
                "awaiting_runner_reattach",
                "resuming_session",
                "bootstrap_incomplete",
              ]),
              eq(nativeRunFinalizations.phase, "retryable_failure"),
            ),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);

    return Boolean(run || deferredWake || nativeRecovery);
  }

  async function wasBlockedByAssigneeAgent(
    companyId: string,
    issueId: string,
    agentId: string,
    blockedTransitionAt: Date | null,
    blockerIssueIds: string[],
  ) {
    if (!blockedTransitionAt) return false;
    const row = await db
      .select({
        actorType: activityLog.actorType,
        actorId: activityLog.actorId,
        agentId: activityLog.agentId,
        runAgentId: heartbeatRuns.agentId,
        details: activityLog.details,
      })
      .from(activityLog)
      .leftJoin(heartbeatRuns, and(
        eq(heartbeatRuns.id, activityLog.runId),
        eq(heartbeatRuns.companyId, companyId),
        or(eq(heartbeatRuns.issueId, issueId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`),
      ))
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, "issue.updated"),
          gte(activityLog.createdAt, new Date(blockedTransitionAt.getTime() - 5_000)),
          sql`(
            ${activityLog.details} ?| array['status', 'toStatus', 'assigneeAgentId', 'assigneeUserId', 'blockedByIssueIds']
            or (${activityLog.details}->'changes') ?| array['status', 'assigneeAgentId', 'assigneeUserId', 'blockedByIssueIds']
          )`,
        ),
      )
      .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    const details = row?.details ?? {};
    const selfBlocked = row?.actorType === "agent" && row.agentId === agentId && details.status === "blocked";
    const nativeSelfBlocked = row?.actorType === "system" &&
      row.actorId === "native-status-committer" && row.runAgentId === agentId &&
      details.source === "native_status_decision" && details.toStatus === "blocked" &&
      details.reasonCode !== "durable_dependency_blocker_bound";
    if (!selfBlocked && !nativeSelfBlocked) return false;
    const newlyCompletedBlocker = await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, companyId),
      inArray(issues.id, blockerIssueIds),
      gt(issues.completedAt, blockedTransitionAt),
    )).limit(1);
    if (newlyCompletedBlocker.length > 0) return false;
    const newlyFinalizedWorkspaceBlocker = await db.select({ id: workspaceOperations.id }).from(issues)
      .innerJoin(workspaceOperations, and(
        eq(workspaceOperations.companyId, issues.companyId),
        eq(workspaceOperations.executionWorkspaceId, issues.executionWorkspaceId),
        eq(workspaceOperations.issueId, issues.id),
      ))
      .where(and(
        eq(issues.companyId, companyId),
        inArray(issues.id, blockerIssueIds),
        eq(workspaceOperations.phase, "workspace_finalize"),
        eq(workspaceOperations.status, "succeeded"),
        gt(workspaceOperations.finishedAt, blockedTransitionAt),
      ))
      .limit(1);
    if (newlyFinalizedWorkspaceBlocker.length > 0) return false;
    const newlyRecoveredBlocker = await db.select({ id: workspaceOperations.id }).from(workspaceOperations)
      .where(and(
        eq(workspaceOperations.companyId, companyId),
        isNull(workspaceOperations.executionWorkspaceId),
        inArray(workspaceOperations.issueId, blockerIssueIds),
        eq(workspaceOperations.phase, "workspace_finalize"),
        eq(workspaceOperations.status, "succeeded"),
        gt(workspaceOperations.finishedAt, blockedTransitionAt),
        sql`${workspaceOperations.metadata}->>'owningService' = 'workspace_recovery'`,
      ))
      .limit(1);
    return newlyRecoveredBlocker.length === 0;
  }

  // An operator who resumed a pause without waking ("unpaused but will not
  // start", upstream #13232) recorded that choice on the release: the resume
  // dialog always sends `metadata.wakeAgents`, and `false` is a deliberate
  // decline, not an absence. The zero-blocker heal honours the LATEST such
  // release for the issue's current blocked cycle and stays out of the way;
  // any other release (wake requested, or none recorded) leaves the heal
  // unchanged. A release from before the current blocked cycle began does
  // not govern it.
  async function latestTreeHoldReleaseDeclinedWake(
    companyId: string,
    issueId: string,
    blockedTransitionAt: Date | null,
  ) {
    const [hold] = await db
      .select({
        releasedAt: issueTreeHolds.releasedAt,
        releaseMetadata: issueTreeHolds.releaseMetadata,
      })
      .from(issueTreeHoldMembers)
      .innerJoin(issueTreeHolds, eq(issueTreeHolds.id, issueTreeHoldMembers.holdId))
      .where(
        and(
          eq(issueTreeHoldMembers.companyId, companyId),
          eq(issueTreeHoldMembers.issueId, issueId),
          eq(issueTreeHoldMembers.skipped, false),
          eq(issueTreeHolds.mode, "pause"),
          eq(issueTreeHolds.status, "released"),
        ),
      )
      .orderBy(desc(issueTreeHolds.releasedAt))
      .limit(1);
    if (!hold || hold.releaseMetadata?.wakeAgents !== false) return false;
    if (blockedTransitionAt && hold.releasedAt && hold.releasedAt < blockedTransitionAt) return false;
    return true;
  }

  // "Live" means the action can still re-arm the issue on its own. An action
  // that walked its attempt ceiling is `escalated` with `outcome:'exhausted'`:
  // the sweep has stopped re-firing it and it now waits on a board operator, so
  // it must NOT be treated as covering the issue. Counting it as live would let
  // the zero-blocker heal defer forever to a path that has already given up.
  // `outcome` is null for actions that have not concluded, so NULL counts as live.
  async function hasActiveOrEscalatedRecoveryAction(companyId: string, issueId: string) {
    return db
      .select({ id: issueRecoveryActions.id })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, issueId),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
          or(
            isNull(issueRecoveryActions.outcome),
            ne(issueRecoveryActions.outcome, "exhausted"),
          ),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  /**
   * Receipt-EXISTENCE half of `hasCurrentNativePassiveWait`: did this issue's
   * latest run finalize a native turn into an APPLIED Board / external-chat
   * passive-wait decision at all?
   *
   * Deliberately drops every currency predicate the fuller check adds on top --
   * finalization `phase`, run status, `issues.lastStatusDecisionId`, the
   * assignee/run-agent match, source-comment freshness, destination
   * authorization. Each of those is precisely what one of upstream's
   * invalidation modes flips, so re-testing any of them here would re-ask the
   * currency question this predicate exists to avoid asking.
   *
   * Used only to tell a parked wait apart from a silent no-live-path strand.
   */
  async function hasNativePassiveWaitReceipt(
    issue: RecoveryIssue,
    latestRun: LatestIssueRun,
  ): Promise<boolean> {
    if (!latestRun) return false;
    const [receipt] = await db
      .select({ id: statusDecisions.id })
      .from(nativeRunFinalizations)
      .innerJoin(
        statusDecisions,
        and(
          eq(statusDecisions.id, nativeRunFinalizations.decisionId),
          eq(statusDecisions.assessmentId, nativeRunFinalizations.assessmentId),
          eq(statusDecisions.companyId, issue.companyId),
          eq(statusDecisions.issueId, issue.id),
          eq(statusDecisions.runId, latestRun.id),
          eq(statusDecisions.applicationState, "applied"),
          inArray(statusDecisions.reasonCode, [
            "board_response_waiting",
            "external_chat_response_waiting",
          ]),
        ),
      )
      .where(
        and(
          eq(nativeRunFinalizations.companyId, issue.companyId),
          eq(nativeRunFinalizations.issueId, issue.id),
          eq(nativeRunFinalizations.runId, latestRun.id),
        ),
      )
      .limit(1);
    return Boolean(receipt);
  }

  /**
   * Pausing an agent does not turn an already committed passive response into
   * stranded work. This only preserves the exact current wait; it grants no
   * execution or presentation authority and does not repair historical state.
   * Keep it separate from the broader monitor/delegated/legacy wait predicate.
   */
  async function hasCurrentNativePassiveWait(
    issue: RecoveryIssue,
    latestRun: LatestIssueRun,
  ): Promise<boolean> {
    if (
      !["in_progress", "in_review"].includes(issue.status) ||
      latestRun?.status !== "succeeded" ||
      latestRun.agentId !== issue.assigneeAgentId
    )
      return false;
    const binding = {
      companyId: issue.companyId,
      issueId: issue.id,
      runId: latestRun.id,
      agentId: latestRun.agentId,
    };
    if (await hasCommittedNativePlanWait(db, binding)) return true;
    if (issue.status === "in_progress" && await hasCommittedNativeResponseWakeWait(db, binding)) return true;
    const [receipt] = await db
      .select({
        run: heartbeatRuns,
        resultJson: nativeRunResults.resultJson,
        reason: statusDecisions.reasonCode,
      })
      .from(nativeRunFinalizations)
      .innerJoin(
        nativeRunResults,
        and(
          eq(nativeRunResults.id, nativeRunFinalizations.resultId),
          eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
          eq(nativeRunResults.issueId, nativeRunFinalizations.issueId),
          eq(nativeRunResults.runId, nativeRunFinalizations.runId),
          eq(nativeRunResults.schemaStatus, "accepted"),
        ),
      )
      .innerJoin(
        heartbeatRuns,
        and(
          eq(heartbeatRuns.id, nativeRunResults.runId),
          eq(heartbeatRuns.companyId, nativeRunResults.companyId),
          eq(heartbeatRuns.nativeIssueId, nativeRunResults.issueId),
          eq(
            heartbeatRuns.completionContractId,
            nativeRunResults.completionContractId,
          ),
          eq(heartbeatRuns.agentId, binding.agentId),
          eq(heartbeatRuns.runtimeMode, "native"),
          eq(heartbeatRuns.status, "succeeded"),
        ),
      )
      .innerJoin(
        statusDecisions,
        and(
          eq(statusDecisions.id, nativeRunFinalizations.decisionId),
          eq(statusDecisions.assessmentId, nativeRunFinalizations.assessmentId),
          eq(statusDecisions.companyId, binding.companyId),
          eq(statusDecisions.issueId, binding.issueId),
          eq(statusDecisions.runId, binding.runId),
          eq(statusDecisions.applicationState, "applied"),
          eq(statusDecisions.toStatus, issue.status),
          inArray(statusDecisions.reasonCode, [
            "board_response_waiting",
            "external_chat_response_waiting",
          ]),
        ),
      )
      .innerJoin(
        issues,
        and(
          eq(issues.id, binding.issueId),
          eq(issues.companyId, binding.companyId),
          eq(issues.assigneeAgentId, binding.agentId),
          eq(issues.status, issue.status),
          eq(issues.lastStatusDecisionId, statusDecisions.id),
          isNull(issues.hiddenAt),
          sql`coalesce(${issues.executionState}->>'status', '') <> 'pending'`,
        ),
      )
      .where(
        and(
          eq(nativeRunFinalizations.companyId, binding.companyId),
          eq(nativeRunFinalizations.issueId, binding.issueId),
          eq(nativeRunFinalizations.runId, binding.runId),
          eq(nativeRunFinalizations.phase, "committed"),
        ),
      )
      .limit(1);
    if (!receipt) return false;
    const envelope = parseObject(receipt.resultJson);
    const result = parseObject(envelope.result);
    const terminal = parseObject(envelope.terminal);
    const continuation = parseObject(result.continuation);
    if (
      result.schema !== "paperclip.run_result.v1" ||
      result.reportedWorkDisposition !== "yielded" ||
      continuation.kind !== "response_wake" ||
      !readNonEmptyString(continuation.idempotencyKey) ||
      terminal.runTerminalState !== "succeeded" ||
      terminal.turnTerminalState !== "completed" ||
      terminal.reportedWorkDisposition !== "yielded" ||
      !Array.isArray(result.attentionRequests) ||
      result.attentionRequests.length !== 0
    )
      return false;
    if (receipt.reason === "board_response_waiting") {
      return (
        (await hasCommittedNativeBoardResponseWait(db, binding)) &&
        (await readNativeBoardResponseWaitSource(db, binding)) !== null
      );
    }

    const context = parseObject(receipt.run.contextSnapshot);
    const ids = context.wakeCommentIds;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > 50 ||
      ids.some(
        (id) =>
          typeof id !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
            id,
          ),
      ) ||
      new Set(ids).size !== ids.length ||
      !receipt.run.startedAt
    )
      return false;
    const commentIds = ids as string[];
    const sources = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, binding.companyId),
          eq(issueComments.issueId, binding.issueId),
          inArray(issueComments.id, commentIds),
          isNull(issueComments.createdByRunId),
          isNull(issueComments.deletedAt),
          sql`${issueComments.updatedAt} = ${issueComments.createdAt}`,
          sql`${issueComments.createdAt} <= (select started_at from heartbeat_runs where id = ${binding.runId})`,
        ),
      );
    if (sources.length !== commentIds.length) return false;
    const [newer, pendingInteraction, pendingApproval] = await Promise.all([
      db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, binding.companyId),
            eq(issueComments.issueId, binding.issueId),
            eq(issueComments.authorType, "user"),
            isNull(issueComments.createdByRunId),
            isNull(issueComments.deletedAt),
            sql`(${issueComments.createdAt}, ${issueComments.id}) > (select created_at, id from issue_comments where id in (${sql.join(
              commentIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )}) order by created_at desc, id desc limit 1)`,
          ),
        )
        .limit(1),
      db
        .select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, binding.companyId),
            eq(issueThreadInteractions.issueId, binding.issueId),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .limit(1),
      db
        .select({ id: approvals.id })
        .from(issueApprovals)
        .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
        .where(
          and(
            eq(issueApprovals.companyId, binding.companyId),
            eq(issueApprovals.issueId, binding.issueId),
            eq(approvals.companyId, binding.companyId),
            inArray(approvals.status, ["pending", "revision_requested"]),
          ),
        )
        .limit(1),
    ]);
    if (newer.length || pendingInteraction.length || pendingApproval.length)
      return false;
    try {
      await authorizeChatConversationForBoundRun(
        db,
        binding,
        receipt.run.contextSnapshot,
        "read",
      );
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        [
          "paperclip_runner_chat_attachment_binding_denied",
          "paperclip_runner_chat_attachment_destination_denied",
          "paperclip_runner_chat_attachment_principal_denied",
        ].includes(error.message)
      )
        return false;
      throw error;
    }
  }

  async function hasPersistedDurableWaitPath(
    issue: RecoveryIssue,
    latestRun: LatestIssueRun,
    pass?: RecoveryPassReads,
  ) {
    if (hasFutureMonitorCheck(issue.monitorNextCheckAt)) return true;
    if (issue.status === "in_review" && latestRun?.status === "succeeded" &&
      await hasExternalReviewWait(issue, pass)) return true;
    if (issue.status === "in_progress" && latestRun?.status === "succeeded" && latestRun.agentId === issue.assigneeAgentId &&
      await hasCommittedNativePlanWait(db, { companyId: issue.companyId, issueId: issue.id, runId: latestRun.id, agentId: latestRun.agentId })) return true;
    if (issue.status === "in_progress" && latestRun?.status === "succeeded" && latestRun.agentId === issue.assigneeAgentId &&
      await hasCommittedNativeResponseWakeWait(db, { companyId: issue.companyId, issueId: issue.id, runId: latestRun.id, agentId: latestRun.agentId })) return true;
    if (
      issue.status === "in_progress" &&
      latestRun?.status === "succeeded" &&
      latestRun.agentId === issue.assigneeAgentId &&
      (await hasCommittedNativeBoardResponseWait(db, {
        companyId: issue.companyId,
        issueId: issue.id,
        runId: latestRun.id,
        agentId: latestRun.agentId,
      }))
    )
      return true;

    // A provider thread owns the next wake for a successful external-chat
    // turn. The Paperclip issue intentionally remains in progress so the next
    // message can reuse it; that idle state is not stranded execution. Keep
    // this scoped to the run that actually came from chat so an unrelated
    // board/internal run on the same issue retains normal recovery semantics.
    if (
      issue.status === "in_progress" &&
      latestRun?.status === "succeeded" &&
      isExternalChatPresentationContext(latestRun.contextSnapshot)
    ) {
      const activeConversation = await db
        .select({ id: chatConversations.id })
        .from(chatConversations)
        .where(
          and(
            eq(chatConversations.companyId, issue.companyId),
            eq(chatConversations.issueId, issue.id),
            inArray(chatConversations.state, ["active", "waiting"]),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (activeConversation) return true;
    }

    if (issue.status !== "in_review") {
      const rawExecutionState = parseObject(issue.executionState);
      if (
        parseIssueExecutionState(issue.executionState)?.status === "pending" ||
        rawExecutionState.status === "pending" ||
        Boolean(rawExecutionState.reviewRequest)
      ) {
        return true;
      }
      const pendingApproval = await db
        .select({ id: approvals.id })
        .from(issueApprovals)
        .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
        .where(
          and(
            eq(issueApprovals.companyId, issue.companyId),
            eq(issueApprovals.issueId, issue.id),
            eq(approvals.companyId, issue.companyId),
            inArray(approvals.status, ["pending", "revision_requested"]),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (pendingApproval) return true;
    }

    return db
      .select({ id: issueRelations.issueId })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, issue.companyId),
          eq(issueRelations.relatedIssueId, issue.id),
          eq(issueRelations.type, "blocks"),
          eq(issues.companyId, issue.companyId),
          notInArray(issues.status, ["done", "cancelled"]),
          isNull(issues.hiddenAt),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function nativeBlockedUnblockAction(
    issue: RecoveryIssue,
    latestRun: LatestIssueRun,
    database: Db = db,
  ) {
    if (issue.status !== "in_progress" || latestRun?.status !== "succeeded")
      return null;
    // Consult the accepted, finalized result bound to this exact native run
    // and contract, not model-looking fields in a legacy adapter summary.
    const row = await database
      .select({
        resultJson: nativeRunResults.resultJson,
        resultId: nativeRunResults.id,
        resultSha256: nativeRunResults.canonicalSha256,
        contractId: nativeRunResults.completionContractId,
        decisionId: nativeRunFinalizations.decisionId,
        assessmentId: nativeRunFinalizations.assessmentId,
        finalizedAt: nativeRunFinalizations.updatedAt,
      })
      .from(nativeRunFinalizations)
      .innerJoin(
        nativeRunResults,
        and(
          eq(nativeRunResults.id, nativeRunFinalizations.resultId),
          eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
          eq(nativeRunResults.issueId, nativeRunFinalizations.issueId),
          eq(nativeRunResults.runId, nativeRunFinalizations.runId),
        ),
      )
      .innerJoin(
        heartbeatRuns,
        and(
          eq(heartbeatRuns.id, nativeRunResults.runId),
          eq(heartbeatRuns.companyId, nativeRunResults.companyId),
          eq(heartbeatRuns.nativeIssueId, nativeRunResults.issueId),
          eq(
            heartbeatRuns.completionContractId,
            nativeRunResults.completionContractId,
          ),
        ),
      )
      .where(
        and(
          eq(nativeRunFinalizations.companyId, issue.companyId),
          eq(nativeRunFinalizations.issueId, issue.id),
          eq(nativeRunFinalizations.runId, latestRun.id),
          eq(nativeRunFinalizations.phase, "committed"),
          eq(nativeRunResults.schemaStatus, "accepted"),
          eq(heartbeatRuns.runtimeMode, "native"),
          eq(heartbeatRuns.status, "succeeded"),
          eq(heartbeatRuns.agentId, latestRun.agentId),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    const envelope = parseObject(row?.resultJson);
    const result = parseObject(envelope.result);
    const terminal = parseObject(envelope.terminal);
    const blocker = parseObject(result.blocker);
    if (
      result.schema !== "paperclip.run_result.v1" ||
      result.reportedWorkDisposition !== "blocked" ||
      terminal.runTerminalState !== "succeeded" ||
      terminal.reportedWorkDisposition !== "blocked" ||
      !["current_track", "task_wide"].includes(String(blocker.scope))
    )
      return null;
    const action = readNonEmptyString(blocker.unblockAction);
    return row && action ? { ...row, action } : null;
  }

  async function repairNativeBlockedWait(
    issue: RecoveryIssue,
    latestRun: NonNullable<LatestIssueRun>,
    candidate: NonNullable<
      Awaited<ReturnType<typeof nativeBlockedUnblockAction>>
    >,
  ) {
    const publications: ActivityPublication[] = [];
    const postCommitActions: IssuePostCommitAction[] = [];
    const repaired = await db.transaction(async (tx) => {
      // Issue -> source evidence -> domain effects, matching ordinary comment
      // admission and wake/queue editing. No provider I/O occurs under this lock.
      const current = await tx
        .select()
        .from(issues)
        .where(
          and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        !current ||
        current.status !== "in_progress" ||
        current.statusVersion !== issue.statusVersion ||
        current.lastStatusDecisionId !== issue.lastStatusDecisionId ||
        current.assigneeAgentId !== issue.assigneeAgentId ||
        current.assigneeUserId !== issue.assigneeUserId ||
        current.executionRunId !== issue.executionRunId ||
        current.checkoutRunId !== issue.checkoutRunId ||
        current.updatedAt.getTime() !== issue.updatedAt.getTime() ||
        current.hiddenAt ||
        current.lastStatusDecisionId !== candidate.decisionId
      )
        return false;

      const source = await tx
        .select({
          ...getTableColumns(heartbeatRuns),
          rowVersion: recoveryRunVersionColumn,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, issue.companyId),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        !source ||
        source.id !== latestRun.id ||
        source.agentId !== current.assigneeAgentId ||
        source.status !== "succeeded" ||
        (latestRun.rowVersion !== undefined
          ? source.rowVersion !== latestRun.rowVersion
          : JSON.stringify(source.contextSnapshot) !== JSON.stringify(latestRun.contextSnapshot))
      )
        return false;
      const proof = await nativeBlockedUnblockAction(
        current,
        source,
        tx as unknown as Db,
      );
      if (
        !proof ||
        proof.resultId !== candidate.resultId ||
        proof.resultSha256 !== candidate.resultSha256 ||
        proof.contractId !== candidate.contractId ||
        proof.action !== candidate.action ||
        proof.decisionId !== candidate.decisionId ||
        proof.assessmentId !== candidate.assessmentId ||
        proof.finalizedAt.getTime() !== candidate.finalizedAt.getTime()
      )
        return false;

      if (proof.assessmentId) {
        const assessment = await tx
          .select({ triggerKind: workAssessments.triggerKind })
          .from(workAssessments)
          .where(
            and(
              eq(workAssessments.id, proof.assessmentId),
              eq(workAssessments.companyId, current.companyId),
              eq(workAssessments.issueId, current.id),
              eq(workAssessments.runId, source.id),
              eq(workAssessments.resultId, proof.resultId),
              eq(workAssessments.contractId, proof.contractId),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        // Attention routing can supersede this coordinator while retaining its
        // blocked result. Only the original result assessment permits repair;
        // a later independently authorized route remains handled but untouched.
        if (assessment?.triggerKind !== "native_result") return false;
      }

      const context = parseObject(source.contextSnapshot);
      const commentIds = [
        ...new Set(
          [
            readNonEmptyString(context.wakeCommentId),
            ...(Array.isArray(context.wakeCommentIds)
              ? context.wakeCommentIds.map(readNonEmptyString)
              : []),
          ].filter((id): id is string => id !== null),
        ),
      ];
      const comments = await tx
        .select()
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, current.companyId),
            eq(issueComments.issueId, current.id),
            or(
              commentIds.length
                ? inArray(issueComments.id, commentIds)
                : sql`false`,
              and(
                or(
                  isNull(issueComments.createdByRunId),
                  not(eq(issueComments.createdByRunId, source.id)),
                ),
                or(
                  gt(issueComments.createdAt, proof.finalizedAt),
                  gt(issueComments.updatedAt, proof.finalizedAt),
                ),
              ),
            ),
          ),
        );
      if (
        comments.some(
          (comment) =>
            !commentIds.includes(comment.id) ||
            comment.deletedAt ||
            comment.updatedAt > proof.finalizedAt,
        ) ||
        commentIds.some((id) => !comments.some((comment) => comment.id === id))
      )
        return false;
      const paths = await collectDispositionRepairSourceState(
        tx as unknown as Db,
        { issue: current },
      );
      if (paths.hasActiveExecutionPath || paths.hasDurableWaitingPath)
        return false;

      const updated = await issuesSvc.update(
        current.id,
        {
          status: "blocked",
          unblockDescriptor: { owner: "board", action: proof.action },
        },
        tx,
        publications,
        postCommitActions,
      );
      if (!updated) return false;
      await issuesSvc.addComment(
        current.id,
        `The native run reported a blocker. The original request and assignee are preserved; no automatic continuation was started.\n\nUnblock request: ${proof.action}`,
        {},
        {
          authorType: "system",
          presentation: compactRecoveryPresentation(
            "Waiting for the current request to be unblocked",
          ),
        },
        tx,
      );
      // Fold 2c / SUP-9856: in-transaction audit shares the mutation's fate.
      await logActivityInTransaction(
        tx as unknown as Db,
        {
          companyId: current.companyId,
          actorType: "system",
          actorId: "recovery",
          action: "issue.updated",
          entityType: "issue",
          entityId: current.id,
          details: {
            source: "recovery.native_blocked_wait",
            status: "blocked",
            previousStatus: "in_progress",
            latestRunId: source.id,
            nativeResultId: proof.resultId,
            completionContractId: proof.contractId,
          },
        },
        publications,
      );
      return true;
    });
    if (repaired) {
      for (const publication of publications) publishActivity(publication);
      await executeIssuePostCommitActions(db, postCommitActions);
    }
    return repaired;
  }

  async function wasTodoHandedBackDuringOrAfterLatestRun(
    issue: RecoveryIssue,
    latestRun: LatestIssueRun,
  ) {
    if (issue.status !== "todo" || latestRun?.status !== "succeeded")
      return false;
    const runBeganAt = latestRun.startedAt ?? latestRun.createdAt;
    if (!runBeganAt) return false;

    return db
      .select({ id: issueRecoveryActions.id })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, issue.companyId),
          eq(issueRecoveryActions.sourceIssueId, issue.id),
          eq(issueRecoveryActions.status, "resolved"),
          eq(issueRecoveryActions.outcome, "handed_back"),
          gte(issueRecoveryActions.resolvedAt, runBeganAt),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  /**
   * Continue a settled external-chat turn whose response wait was lost
   * although its requester and destination are still allowed. No provider
   * message owns its next wake, so the task would otherwise idle in progress.
   * A wait lost because access was revoked stays parked: revocation never
   * starts work. Returns null when the turn is not such a wait.
   *
   * Bounded to one continuation per turn: the successor run owns the task, so
   * the wait is no longer authorized; the queue rechecks for a successor under
   * the issue lock, so overlapping sweeps cannot both queue one.
   */
  async function continueUnregisteredExternalChatWait(
    issue: RecoveryIssue,
    latestRun: LatestIssueRun,
    agentId: string,
  ): Promise<"queued" | "skipped" | null> {
    if (
      issue.status !== "in_progress" || latestRun?.status !== "succeeded" ||
      latestRun.agentId !== agentId || latestRun.agentId !== issue.assigneeAgentId ||
      !isExternalChatPresentationContext(latestRun.contextSnapshot) ||
      parseObject(latestRun.resultJson).finalizationReasonCode !== EXTERNAL_CHAT_RESPONSE_WAIT_AUTHORIZATION_LOST
    ) return null;
    // The caller already proved the invocation budget clear for this task.
    const [authorization, queuedWake] = await Promise.all([
      resolveExternalChatResponseWaitAuthorization({ db, binding: {
        companyId: issue.companyId, issueId: issue.id, runId: latestRun.id, agentId,
      } }),
      hasQueuedIssueWake(issue.companyId, issue.id, agentId),
    ]);
    if (authorization !== "authorized") return null;
    if (queuedWake) return "skipped";
    const queued = await enqueueStrandedIssueRecovery({
      issueId: issue.id,
      agentId,
      reason: "issue_continuation_needed",
      retryReason: "issue_continuation_needed",
      source: EXTERNAL_CHAT_WAIT_RECOVERY_SOURCE,
      retryOfRunId: latestRun.id,
    });
    return queued ? "queued" : "skipped";
  }

  async function hasQueuedIssueWake(
    companyId: string,
    issueId: string,
    agentId?: string | null,
  ) {
    return db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          sql`${agentWakeupRequests.status} = 'queued'`,
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
          agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  // The `todo` arm's wake disjunct (ADR-093 D2). `hasQueuedIssueWake` above
  // matches `queued` only, but the wake lifecycle has three ACTIVE states:
  // `queued` -> `claimed` (in flight, `runId` assigned, not yet finished) and
  // `deferred_issue_execution` (deferred, pending re-drive). A `claimed` wake
  // whose run is not active is neither `queued` nor an active run, so both
  // existing guards read "no live wake" and a live card is parked. Bound to the
  // shared `SUCCESSFUL_RUN_HANDOFF_LIVE_WAKE_STATUSES` set so this sweep and
  // the handoff/blocked-inbox liveness contract can never drift apart.
  // Deliberately separate from `hasQueuedIssueWake`: that helper is shared by
  // the in_progress/D1/D3 park, review-participant recovery,
  // blocked_without_blockers and accepted-interaction continuation sweeps,
  // which are out of scope here and must stay behaviourally unchanged.
  async function hasLiveIssueWake(companyId: string, issueId: string, agentId?: string | null, runner: Db = db) {
    return runner
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          inArray(agentWakeupRequests.status, [...SUCCESSFUL_RUN_HANDOFF_LIVE_WAKE_STATUSES]),
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
          agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function getLatestAcceptedContinuationInteraction(companyId: string, issueId: string) {
    return db
      .select({
        id: issueThreadInteractions.id,
        kind: issueThreadInteractions.kind,
        status: issueThreadInteractions.status,
        continuationPolicy: issueThreadInteractions.continuationPolicy,
        sourceRunId: issueThreadInteractions.sourceRunId,
        resolvedAt: issueThreadInteractions.resolvedAt,
        updatedAt: issueThreadInteractions.updatedAt,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          eq(issueThreadInteractions.issueId, issueId),
          inArray(issueThreadInteractions.status, ["accepted", "answered"]),
          inArray(issueThreadInteractions.continuationPolicy, [
            "wake_assignee",
            "wake_assignee_on_accept",
          ]),
        ),
      )
      .orderBy(
        desc(
          sql`coalesce(${issueThreadInteractions.resolvedAt}, ${issueThreadInteractions.updatedAt})`,
        ),
        desc(issueThreadInteractions.id),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function hasSuccessfulIssueRunSince(
    companyId: string,
    issueId: string,
    agentId: string,
    since: Date,
    interactionId?: string | null,
  ) {
    return db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          eq(heartbeatRuns.status, "succeeded"),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          interactionId
            ? sql`${heartbeatRuns.contextSnapshot} ->> 'interactionId' = ${interactionId}`
            : sql`true`,
          or(
            gte(heartbeatRuns.createdAt, since),
            gte(heartbeatRuns.finishedAt, since),
          ),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function getLatestIssueRunSince(
    companyId: string,
    issueId: string,
    agentId: string,
    since: Date,
  ): Promise<LatestIssueRun> {
    if (supportsPreparedStatements(db)) {
      return latestIssueRunSinceStatement(db)
        .execute({ companyId, issueId, agentId, since })
        .then((rows) => rows[0] ?? null);
    }
    return db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: recoveryRunContextColumn,
        rowVersion: recoveryRunVersionColumn,
        livenessState: heartbeatRuns.livenessState,
        resultJson: recoveryRunResultColumn,
        startedAt: heartbeatRuns.startedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          or(
            gte(heartbeatRuns.createdAt, since),
            gte(heartbeatRuns.finishedAt, since),
          ),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // GGU-809: visible-progress signal for stranded-recovery escalation guard.
  // Returns true if the assignee posted a comment, OR any attachment was added
  // to the issue, within `windowMs`. Used to suppress false-positive recovery
  // issues for batch workflows that genuinely advance every heartbeat.
  async function hasRecentVisibleProgress(
    companyId: string,
    issueId: string,
    assigneeAgentId: string,
    windowMs: number,
  ) {
    const since = new Date(Date.now() - windowMs);
    const [comment, attachment] = await Promise.all([
      db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, companyId),
            eq(issueComments.issueId, issueId),
            eq(issueComments.authorAgentId, assigneeAgentId),
            eq(issueComments.origin, "comment"),
            gt(issueComments.createdAt, since),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: issueAttachments.id })
        .from(issueAttachments)
        .where(
          and(
            eq(issueAttachments.companyId, companyId),
            eq(issueAttachments.issueId, issueId),
            gt(issueAttachments.createdAt, since),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
    return Boolean(comment || attachment);
  }

  /**
   * SUP-9858. `enqueueWakeup` refuses a wake on two conditions that are pure
   * functions of state the sweeps already hold: the assignee's `wakeOnDemand`
   * policy, and whether the issue still has unresolved blockers. Neither
   * refusal is free — each writes a `skipped` row into `agent_wakeup_requests`
   * — and the sweeps re-nominate the same candidate every pass with no
   * backoff, so a single structurally-unwakeable agent produced ~6,500 rows a
   * day and buried genuine skips in noise. Ask here instead of asking the
   * wake path to say no forever.
   *
   * The dependency arm mirrors the gate's own precondition: it only refuses
   * when there is no active execution run, which every caller below has
   * already established via `hasActiveExecutionPath`.
   */
  async function staticWakeRefusalReason(issueId: string, agentId: string) {
    const agent = await getAgent(agentId);
    if (!agent) return "agent_unavailable" as const;
    if (!parseHeartbeatPolicy(agent).wakeOnDemand) return "wake_on_demand_disabled" as const;

    const readiness = await issuesSvc
      .listDependencyReadiness(agent.companyId, [issueId])
      .then((rows) => rows.get(issueId) ?? null);
    if (readiness && !readiness.isDependencyReady) return "issue_dependencies_blocked" as const;

    return null;
  }

  /** SUP-9858: the shared wake-refusal gate every stranded-recovery dispatch path consults. */
  async function isWakeStaticallyRefused(issueId: string, agentId: string) {
    const reason = await staticWakeRefusalReason(issueId, agentId);
    if (!reason) return false;
    logger.debug(
      { issueId, agentId, reason },
      "recovery sweep skipped a wake its own gate would refuse",
    );
    return true;
  }

  async function enqueueStrandedIssueRecovery(input: {
    issueId: string;
    agentId: string;
    reason:
      | "issue_assignment_recovery"
      | "issue_continuation_needed"
      | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON;
    retryReason:
      | "assignment_recovery"
      | "issue_continuation_needed"
      | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON;
    source: string;
    retryOfRunId?: string | null;
    extraContext?: Record<string, unknown>;
    /**
     * Out-parameter: set `retryExhausted` when no successor was queued
     * because the failed predecessor has spent its bounded transient retry
     * budget. A null return without it means another authority owns the
     * run (native runtime, reconciliation) and the caller must leave it.
     */
    outcome?: StrandedRecoveryOutcome;
  }) {
    if (input.retryOfRunId) {
      const [predecessor] = await db
        .select(legacyReconciliationRunFields)
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, input.retryOfRunId),
            eq(heartbeatRuns.agentId, input.agentId),
          ),
        );
      if (
        predecessor &&
        ["failed", "timed_out", "interrupted", "cancelled"].includes(
          predecessor.status,
        )
      ) {
        // Failure recovery shares the durable incident budget and delay. It
        // cannot fall through into the productive-work continuation queue.
        if (predecessor.runtimeMode === "native") return null;
        if (await legacyExecutionNeedsReconciliationWithEvidence(db, predecessor)) {
          await terminalizeLegacyExecution({
            db,
            run: predecessor,
            status: predecessor.status,
          });
          return null;
        }
    if (await isWakeStaticallyRefused(input.issueId, input.agentId)) return null;
        if (deps.scheduleRecoveryRetry) {
          const scheduling: StrandedRecoveryOutcome = {};
          const retry = await deps.scheduleRecoveryRetry(predecessor.id, scheduling);
          if (retry) return retry;
          if (input.outcome && scheduling.continuationRefused) input.outcome.continuationRefused = true;
          // A spent budget is the one "no retry" the sweeper must not wait
          // out: nothing else will ever queue a successor for this run, so
          // it reports the exhaustion instead of leaving the issue with no
          // live path (2026-09-25: three deploy restarts in a row spent the
          // budget and the issue sat in_progress with no run, unescalated).
          if (input.outcome && (scheduling.retryExhausted || deps.transientRetryBudgetSpent?.(predecessor))) {
            input.outcome.retryExhausted = true;
          }
          return null;
        }
        return null;
      }
    }
    if (
      input.retryOfRunId &&
      (input.source === "issue.productive_terminal_continuation_recovery" ||
        input.source === STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE)
    ) {
      const [source] = await db
        .select({
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, input.retryOfRunId))
        .limit(1);
      if (
        !source ||
        (source.agentId === input.agentId &&
          (
            await readChatControlRecoveryStop(db, {
              ...source,
              issueId: input.issueId,
              sourceRunId: input.retryOfRunId,
            })
          ).kind !== "clear")
      )
        return null;
    }
    if (await isWakeStaticallyRefused(input.issueId, input.agentId)) return null;

    const queued = await deps.enqueueWakeup(input.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: input.reason,
      // The sweep can combine an old in-progress issue snapshot with a newer
      // successful run. Validate eligibility under the enqueue issue lock so
      // completion or reassignment cannot create a redundant continuation.
      ...(input.source === "issue.productive_terminal_continuation_recovery"
        ? {
            issueStateGuard: {
              statuses: ["in_progress"],
              assigneeAgentId: input.agentId,
            },
          }
        : (input.source === EXTERNAL_CHAT_WAIT_RECOVERY_SOURCE ||
              input.source === STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE) &&
            input.retryOfRunId
          ? {
              // One continuation per settled turn, even across overlapping sweeps.
              issueStateGuard: {
                statuses: ["in_progress"],
                assigneeAgentId: input.agentId,
                withoutSuccessorOfRunId: input.retryOfRunId,
              },
            }
          : {}),
      payload: withRecoveryContext(
        {
          issueId: input.issueId,
          ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
          ...(input.extraContext ?? {}),
        },
        "normal_model",
      ),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryContext(
        {
          issueId: input.issueId,
          taskId: input.issueId,
          wakeReason: input.reason,
          retryReason: input.retryReason,
          source: input.source,
          ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
          ...(input.extraContext ?? {}),
        },
        "normal_model",
      ),
    });

    // enqueueWakeup can coalesce into a live run instead of creating one, and
    // that run can be the very predecessor named here (SUP-24883). Bind only a
    // run that has no lineage yet and is not the predecessor itself.
    if (queued && input.retryOfRunId) {
      return db
        .update(heartbeatRuns)
        .set({
          retryOfRunId: input.retryOfRunId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(heartbeatRuns.id, queued.id),
            isNull(heartbeatRuns.retryOfRunId),
            ne(heartbeatRuns.id, input.retryOfRunId),
          ),
        )
        .returning()
        .then((rows) => rows[0] ?? queued);
    }

    return queued;
  }

  async function enqueueInitialAssignedTodoDispatch(
    issue: RecoveryIssue,
    agentId: string,
  ) {
    if (await isWakeStaticallyRefused(issue.id, agentId)) return null;

    return deps.enqueueWakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: withRecoveryContext(
        {
          issueId: issue.id,
          mutation: "assigned_todo_liveness_dispatch",
        },
        "normal_model",
      ),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryContext(
        {
          issueId: issue.id,
          taskId: issue.id,
          wakeReason: "issue_assigned",
          source: "issue.assigned_todo_liveness_dispatch",
        },
        "normal_model",
      ),
    });
  }

  // Untouched onboarding first tasks and pre-speech voice conversations are
  // deliberately created without an assignment wake: nothing runs until the
  // user types or speaks. Until a user-authored comment exists, the issue is
  // intentionally idle rather than stranded.
  async function isAwaitingFirstUserInput(
    issue: RecoveryIssue,
  ) {
    if (
      issue.originKind !== ONBOARDING_FIRST_TASK_ORIGIN_KIND &&
      issue.originKind !== "chat_channel"
    ) {
      return false;
    }
    const [result] = await db.execute<{ awaiting: boolean }>(sql`SELECT
      ${awaitingFirstUserInputSql(sql`${issue.companyId}`, sql`${issue.id}`, sql`${issue.originKind}`)} AS awaiting`);
    return result?.awaiting === true;
  }

  async function isCompanyPaused(companyId: string) {
    const company = await db
      .select({ status: companies.status })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0] ?? null);
    return company?.status === "paused";
  }

  async function readInvocationBudgetBlock(
    issue: RecoveryIssue,
    agentId: string,
    budgetRunner: ReturnType<typeof budgetService> = budgets,
  ) {
    const budgetBlock = await budgetRunner.getInvocationBlock(
      issue.companyId,
      agentId,
      {
        issueId: issue.id,
        projectId: issue.projectId,
      },
    );
    return budgetBlock;
  }

  async function isInvocationBudgetBlocked(
    issue: RecoveryIssue,
    agentId: string,
    budgetRunner?: ReturnType<typeof budgetService>,
  ) {
    return Boolean(await readInvocationBudgetBlock(issue, agentId, budgetRunner));
  }

  async function reconcileUnassignedBlockingIssues(opts?: { companyId?: string }) {
    const candidates = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        status: issues.status,
        createdByAgentId: issues.createdByAgentId,
        assigneeAgentId: issues.assigneeAgentId,
        projectId: issues.projectId,
        deliveryRequirement: issues.deliveryRequirement,
        executionPolicy: issues.executionPolicy,
        executionState: issues.executionState,
        executionWorkspaceId: issues.executionWorkspaceId,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.type, "blocks"),
          eq(issueRelations.companyId, issues.companyId),
          opts?.companyId ? eq(issues.companyId, opts.companyId) : undefined,
          inArray(issues.status, ["todo", "blocked"]),
          isNull(issues.assigneeAgentId),
          isNull(issues.assigneeUserId),
          sql`${issues.createdByAgentId} is not null`,
          sql`exists (
            select 1
            from issues blocked_issue
            where blocked_issue.id = ${issueRelations.relatedIssueId}
              and blocked_issue.company_id = ${issues.companyId}
              and blocked_issue.status not in ('done', 'cancelled')
          )`,
        ),
      );

    let assigned = 0;
    let skipped = 0;
    const issueIds: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const completed = await runRecoverySweepIssue(candidate, "recovery.reconcile_unassigned_blocking_issue", async () => {
      if (seen.has(candidate.id)) return;
      seen.add(candidate.id);

      const creatorAgentId = candidate.createdByAgentId;
      if (!creatorAgentId) {
        skipped += 1;
        return;
      }
      if (
        candidate.executionWorkspaceId
        && await hasOccupiedExecutionWorkspace(candidate.companyId, candidate.executionWorkspaceId, candidate.id)
      ) {
        skipped += 1;
        return;
      }

      // SUP-14225: consider the recorded return assignee and creator together.
      // SUP-17884 C3: prefer a live idle/active/running candidate over a live
      // error candidate; preserve source order for equal-ranked candidates.
      const bounceCandidates: Array<{
        agent: typeof agents.$inferSelect;
        source: RecoveryBounceCandidateSource;
      }> = [];
      const bounceCandidateRejections: Array<{
        source: RecoveryBounceCandidateSource;
        reason: string;
      }> = [];
      const addBounceCandidate = async (
        agent: typeof agents.$inferSelect | null | undefined,
        source: RecoveryBounceCandidateSource,
      ) => {
        if (!agent || agent.companyId !== candidate.companyId) {
          bounceCandidateRejections.push({ source, reason: "not available in this company" });
          return;
        }
        if (!canExecuteRecoveryDelivery(candidate.deliveryRequirement, agent.capabilities)) {
          bounceCandidateRejections.push({ source, reason: "cannot execute repository_delivery" });
          return;
        }
        if (!(await isAgentInvokable(agent))) {
          bounceCandidateRejections.push({ source, reason: `not invokable (status ${agent.status})` });
          return;
        }
        if (await hasConsecutiveWakeFailuresForAgent(agent.id, RECOVERY_BOUNCE_CONSECUTIVE_WAKE_FAILURES)) {
          bounceCandidateRejections.push({ source, reason: "recent consecutive wake failures" });
          return;
        }
        bounceCandidates.push({ agent, source });
      };
      const returnAssigneeAgentId = readReturnAssigneeAgentId(candidate.executionState);
      if (returnAssigneeAgentId) {
        await addBounceCandidate(await getAgent(returnAssigneeAgentId), "return_assignee");
      }
      const creatorAgent = await getAgent(creatorAgentId);
      await addBounceCandidate(creatorAgent, "creator");
      let selected = selectRecoveryBounceCandidate(
        bounceCandidates.map(({ agent, source }) => ({
          agentId: agent.id,
          status: agent.status,
          source,
        })),
      );
      if (!selected && candidate.deliveryRequirement === "repository_delivery" && candidate.projectId) {
        const project = await db
          .select({ leadAgentId: projects.leadAgentId })
          .from(projects)
          .where(and(eq(projects.id, candidate.projectId), eq(projects.companyId, candidate.companyId)))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (project?.leadAgentId) {
          await addBounceCandidate(await getAgent(project.leadAgentId), "project_lead");
        }
        selected = selectRecoveryBounceCandidate(
          bounceCandidates.map(({ agent, source }) => ({
            agentId: agent.id,
            status: agent.status,
            source,
          })),
        );
      }
      if (!selected) {
        skipped += 1;
        return;
      }
      const selectedCandidate = bounceCandidates.find(({ agent, source }) =>
        agent.id === selected.agentId && source === selected.source,
      );
      if (!selectedCandidate) {
        skipped += 1;
        return;
      }
      const nextAgent = selectedCandidate.agent;
      const reassignSource = selectedCandidate.source;
      const bounceCandidateLabel = (source: RecoveryBounceCandidateSource) =>
        source === "return_assignee"
          ? "recorded return assignee"
          : source === "project_lead"
            ? "project lead engineer"
            : "creator";
      const outrankedCandidate = bounceCandidates.find(({ agent, source }) =>
        source !== reassignSource
        && recoveryBounceStatusRank(agent.status) > recoveryBounceStatusRank(nextAgent.status),
      );
      const rejectionReason = bounceCandidateRejections
        .map(({ source, reason }) => `${bounceCandidateLabel(source)} rejected: ${reason}`)
        .join("; ");
      const reassignReason = outrankedCandidate
        ? `${bounceCandidateLabel(reassignSource)} status ${nextAgent.status} outranked ${bounceCandidateLabel(outrankedCandidate.source)} status ${outrankedCandidate.agent.status}`
        : rejectionReason || (reassignSource === "return_assignee"
          ? "recorded return assignee owed the next action"
          : reassignSource === "project_lead"
            ? "no execution-capable, invokable creator or recorded return assignee was available"
            : "no usable return assignee was recorded");

      const relations = await issuesSvc.getRelationSummaries(candidate.id);
      const blockingLinks = formatIssueLinksForComment(relations.blocks);
      // SUP-13526: route this recovery reassignment through the same gate as
      // the PATCH handler and the other recovery paths. A refusal keeps the
      // blocker unassigned instead of making its review stage self-satisfiable.
      const updated = await db.transaction(async (tx) => {
        // Drizzle's transaction omits $client from Db's type, but its queries
        // use the same reserved connection as the issue-row lock.
        const txDb = tx as unknown as Db;
        const [current] = await tx.select().from(issues)
          .where(and(eq(issues.id, candidate.id), eq(issues.companyId, candidate.companyId)))
          .for("update").limit(1);
        if (!current) return null;
        if (current.assigneeAgentId || current.assigneeUserId) return null;
        if (
          current.executionWorkspaceId
          && await hasOccupiedExecutionWorkspace(current.companyId, current.executionWorkspaceId, current.id, txDb)
        ) return null;
        const nextAssigneeAgentId = await resolveRecoveryReassignedAssignee(current, nextAgent.id, txDb);
        if (!nextAssigneeAgentId) return null;
        return issueService(txDb).update(candidate.id, {
          assigneeAgentId: nextAssigneeAgentId,
          assigneeUserId: null,
          companyGuard: candidate.companyId,
        }, tx);
      });
      if (!updated) {
        skipped += 1;
        return;
      }
      const nextAssigneeAgentId = updated.assigneeAgentId;
      if (!nextAssigneeAgentId) {
        skipped += 1;
        return;
      }

      await issuesSvc.addComment(
        candidate.id,
        [
          "## Assigned Orphan Blocker",
          "",
          `Paperclip found this issue is blocking ${blockingLinks} but had no assignee, so no heartbeat could pick it up.`,
          "",
          reassignSource === "return_assignee"
            ? "- Assigned it to the recorded return assignee (the executor that owed the next action), not to the creator."
            : reassignSource === "project_lead"
              ? "- Assigned it to the project lead engineer."
              : "- Assigned it back to the agent that created the blocker.",
          `- Recovery route: ${reassignSource}; reason: ${reassignReason}.`,
          "- Next action: resolve this blocker or reassign it to the right owner.",
        ].join("\n"),
        {},
      );

      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: candidate.id,
        details: {
          identifier: candidate.identifier,
          assigneeAgentId: nextAssigneeAgentId,
          reassignSource,
          reassignReason,
          source: "recovery.reconcile_unassigned_blocking_issue",
        },
      });

      const queued = await deps.enqueueWakeup(nextAssigneeAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryContext(
          {
            issueId: candidate.id,
            mutation: "unassigned_blocker_recovery",
          },
          "normal_model",
        ),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryContext(
          {
            issueId: candidate.id,
            taskId: candidate.id,
            wakeReason: "issue_assigned",
            source: "issue.unassigned_blocker_recovery",
          },
          "normal_model",
        ),
      });

      if (queued) {
        assigned += 1;
        issueIds.push(candidate.id);
      } else {
        skipped += 1;
      }
      });
      if (!completed) skipped += 1;
    }

    return { assigned, skipped, issueIds };
  }

  async function getCompanyIssuePrefix(companyId: string, database: DbOrTransaction = db) {
    return database
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0]?.issuePrefix ?? "PAP");
  }

  // The fork's no-output hard-stop (scanTerminableSilentActiveRuns / terminateSilentActiveRun,
  // SUP-9273) still runs here, outside upstream's active-run-watchdog module (#12853). It needs
  // the quiet-until lookup and the process/agent settle helpers the module now keeps private,
  // so the fork's copies stay local to this service.
  async function latestActiveOutputQuietUntilDecision(companyId: string, runId: string, now = new Date()) {
    const [row] = await db
      .select()
      .from(heartbeatRunWatchdogDecisions)
      .where(
        and(
          eq(heartbeatRunWatchdogDecisions.companyId, companyId),
          eq(heartbeatRunWatchdogDecisions.runId, runId),
          inArray(heartbeatRunWatchdogDecisions.decision, ["snooze", "continue"]),
          gt(heartbeatRunWatchdogDecisions.snoozedUntil, now),
        ),
      )
      .orderBy(desc(heartbeatRunWatchdogDecisions.createdAt))
      .limit(1);
    return row ?? null;
  }

  async function cleanupSourceResolvedRunProcess(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
  }) {
    if (!SESSIONED_LOCAL_ADAPTERS.has(input.runningAgent.adapterType)) {
      return {
        attempted: false,
        outcome: "skipped_non_local_adapter",
        adapterType: input.runningAgent.adapterType,
      };
    }

    const running = runningProcesses.get(input.run.id);
    const pid = running?.child.pid ?? input.run.processPid ?? null;
    const processGroupId = running?.processGroupId ?? input.run.processGroupId ?? null;
    if (typeof pid !== "number" && typeof processGroupId !== "number") {
      return {
        attempted: false,
        outcome: "no_process_metadata",
        adapterType: input.runningAgent.adapterType,
      };
    }

    const wasAlive =
      (typeof pid === "number" && isPidAlive(pid)) ||
      (typeof processGroupId === "number" && isProcessGroupAlive(processGroupId));
    if (!wasAlive) {
      runningProcesses.delete(input.run.id);
      return {
        attempted: false,
        outcome: "not_running",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
      };
    }

    try {
      await terminateLocalService(
        {
          pid: typeof pid === "number" && Number.isInteger(pid) && pid > 0
            ? pid
            : (processGroupId ?? 0),
          processGroupId: typeof processGroupId === "number" && Number.isInteger(processGroupId) && processGroupId > 0
            ? processGroupId
            : null,
        },
        running ? { forceAfterMs: Math.max(1, running.graceSec) * 1000 } : undefined,
      );
      runningProcesses.delete(input.run.id);
      const stillAlive =
        (typeof pid === "number" && isPidAlive(pid)) ||
        (typeof processGroupId === "number" && isProcessGroupAlive(processGroupId));
      return {
        attempted: true,
        outcome: stillAlive ? "termination_sent_still_running" : "terminated",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
      };
    } catch (error) {
      return {
        attempted: true,
        outcome: "failed",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function finalizeAgentAfterSourceResolvedRun(run: typeof heartbeatRuns.$inferSelect, status: "succeeded" | "cancelled") {
    const [runningCountRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running")));
    const runningCount = Number(runningCountRow?.count ?? 0);
    const nextStatus = runningCount > 0 ? "running" : status === "succeeded" || status === "cancelled" ? "idle" : "error";
    await db
      .update(agents)
      .set({
        status: nextStatus,
        lastHeartbeatAt: runStampedLastHeartbeatAt(new Date()),
        updatedAt: new Date(),
      })
      .where(and(
        eq(agents.id, run.agentId),
        eq(agents.lifecycleState, "ready"),
        notInArray(agents.status, ["paused", "terminated", "deleted"]),
      ));
  }

  const watchdog = createActiveRunWatchdog(db, {
    suspicionThresholdMs: ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS,
    criticalThresholdMs: ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS,
    continueRearmMs: ACTIVE_RUN_OUTPUT_CONTINUE_REARM_MS,
  });

  async function buildRunOutputSilence(
    run: Pick<
      typeof heartbeatRuns.$inferSelect,
      | "id"
      | "companyId"
      | "status"
      | "lastOutputAt"
      | "lastOutputSeq"
      | "lastOutputStream"
      | "processStartedAt"
      | "startedAt"
      | "createdAt"
    >,
    now = new Date(),
  ): Promise<RunOutputSilenceSummary> {
    return watchdog.buildRunOutputSilence(run, now);
  }

  async function buildRunOutputSilences(
    runs: ReadonlyArray<Pick<
      typeof heartbeatRuns.$inferSelect,
      | "id"
      | "companyId"
      | "status"
      | "lastOutputAt"
      | "lastOutputSeq"
      | "lastOutputStream"
      | "processStartedAt"
      | "startedAt"
      | "createdAt"
    >>,
    now = new Date(),
    options?: BuildRunOutputSilencesOptions,
  ): Promise<RunOutputSilenceSummary[]> {
    return watchdog.buildRunOutputSilences(runs, now, options);
  }

  async function appendRecoveryRunEvent(
    run: typeof heartbeatRuns.$inferSelect,
    event: {
      level: "info" | "warn" | "error";
      message: string;
      payload?: Record<string, unknown>;
    },
  ) {
    await appendHeartbeatRunEvent(db, {
      companyId: run.companyId,
      runId: run.id,
      agentId: run.agentId,
      eventType: "lifecycle",
      stream: "system",
      level: event.level,
      message: event.message,
      payload: event.payload ?? null,
    });
  }

  async function scanSilentActiveRuns(opts?: Parameters<typeof watchdog.scanSilentActiveRuns>[0]) {
    return watchdog.scanSilentActiveRuns(opts);
  }

  /**
   * Bounded hard-stop for a run whose child has emitted nothing at all since it
   * was spawned.
   *
   * The predicate is deliberately narrow: `lastOutputAt` before `processStartedAt`
   * (or absent) means every byte on the run belongs to Paperclip's own pre-spawn
   * banner and the child itself has said nothing. A run that is merely producing
   * output slowly always has output *after* spawn and is never a candidate here —
   * it stays with the evaluation path in `scanSilentActiveRuns`.
   *
   * Process metadata is required: with no pid or process group there is no child
   * to stop, and finalizing such a run would be a guess rather than a hard-stop.
   */
  async function scanTerminableSilentActiveRuns(opts?: { now?: Date; companyId?: string }) {
    const now = opts?.now ?? new Date();
    const terminateBefore = new Date(now.getTime() - ACTIVE_RUN_NO_OUTPUT_TERMINATION_THRESHOLD_MS);
    const candidates = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          opts?.companyId ? eq(heartbeatRuns.companyId, opts.companyId) : undefined,
          eq(heartbeatRuns.status, "running"),
          isNotNull(heartbeatRuns.processStartedAt),
          sql`(${heartbeatRuns.processPid} is not null or ${heartbeatRuns.processGroupId} is not null)`,
          sql`(${heartbeatRuns.lastOutputAt} is null or ${heartbeatRuns.lastOutputAt} < ${heartbeatRuns.processStartedAt})`,
          sql`${heartbeatRuns.processStartedAt} <= ${terminateBefore.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(asc(heartbeatRuns.createdAt))
      .limit(100);

    const result = {
      scanned: candidates.length,
      terminated: 0,
      snoozed: 0,
      skipped: 0,
      runIds: [] as string[],
    };

    for (const run of candidates) {
      if (await latestActiveOutputQuietUntilDecision(run.companyId, run.id, now)) {
        result.snoozed += 1;
        continue;
      }
      const runningAgent = await db
        .select()
        .from(agents)
        .where(eq(agents.id, run.agentId))
        .then((rows) => rows[0] ?? null);
      if (!runningAgent || !SESSIONED_LOCAL_ADAPTERS.has(runningAgent.adapterType)) {
        result.skipped += 1;
        continue;
      }

      const silenceAgeMs = run.processStartedAt ? now.getTime() - run.processStartedAt.getTime() : null;
      const cleanup = await cleanupSourceResolvedRunProcess({ run, runningAgent });
      const terminated = await terminateSilentActiveRun({ run, cleanup, silenceAgeMs, now });
      if (!terminated) {
        result.skipped += 1;
        continue;
      }
      result.terminated += 1;
      result.runIds.push(run.id);
    }

    return result;
  }

  async function promoteDeferredWakesAfterLockClear(
    run: typeof heartbeatRuns.$inferSelect,
    issueIds: string[],
  ) {
    if (!deps.promoteDeferredWakesAfterLockClear) return;
    for (const issueId of issueIds) {
      try {
        await deps.promoteDeferredWakesAfterLockClear(run, issueId);
      } catch (err) {
        logger.error({ err, runId: run.id, issueId }, "failed to promote wakes held behind a cleared lock");
      }
    }
  }

  async function terminateSilentActiveRun(input: {
    run: typeof heartbeatRuns.$inferSelect;
    cleanup: Awaited<ReturnType<typeof cleanupSourceResolvedRunProcess>>;
    silenceAgeMs: number | null;
    now: Date;
  }) {
    const errorMessage =
      `Child process produced no output for ${formatDuration(input.silenceAgeMs ?? 0)} after spawn and was terminated by the recovery watchdog.`;
    const resultJson = {
      ...parseObject(input.run.resultJson),
      noOutputTerminationWatchdog: {
        processStartedAt: input.run.processStartedAt?.toISOString() ?? null,
        lastOutputAt: input.run.lastOutputAt?.toISOString() ?? null,
        silenceAgeMs: input.silenceAgeMs,
        thresholdMs: ACTIVE_RUN_NO_OUTPUT_TERMINATION_THRESHOLD_MS,
        cleanup: input.cleanup,
      },
    };

    let clearedIssueIds: string[] = [];
    const finalizedRun = await db.transaction(async (tx) => {
      const [updatedRun] = await tx
        .update(heartbeatRuns)
        .set({
          status: "failed",
          finishedAt: input.now,
          error: errorMessage,
          errorCode: "child_no_output_timeout",
          resultJson,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(heartbeatRuns.id, input.run.id),
            eq(heartbeatRuns.companyId, input.run.companyId),
            eq(heartbeatRuns.status, "running"),
          ),
        )
        .returning();
      if (!updatedRun) return null;

      if (input.run.wakeupRequestId) {
        await tx
          .update(agentWakeupRequests)
          .set({
            status: "failed",
            finishedAt: input.now,
            error: errorMessage,
            updatedAt: input.now,
          })
          .where(
            and(
              eq(agentWakeupRequests.id, input.run.wakeupRequestId),
              eq(agentWakeupRequests.companyId, input.run.companyId),
            ),
          );
      }

      clearedIssueIds = await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: input.now,
        })
        .where(and(eq(issues.companyId, input.run.companyId), eq(issues.executionRunId, input.run.id)))
        .returning({ id: issues.id })
        .then((rows) => rows.map((row) => row.id));

      await tx.insert(heartbeatRunWatchdogDecisions).values({
        companyId: input.run.companyId,
        runId: input.run.id,
        evaluationIssueId: null,
        decision: "terminated_no_output",
        snoozedUntil: null,
        reason: errorMessage,
        createdByAgentId: null,
        createdByUserId: null,
        createdByRunId: null,
      });

      return updatedRun;
    });
    if (!finalizedRun) return false;

    await appendRecoveryRunEvent(finalizedRun, {
      level: "error",
      message: errorMessage,
      payload: { source: "recovery.no_output_termination", cleanup: input.cleanup },
    });
    await logActivity(db, {
      companyId: finalizedRun.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: finalizedRun.agentId,
      runId: finalizedRun.id,
      action: "heartbeat.run_terminated_no_output",
      entityType: "heartbeat_run",
      entityId: finalizedRun.id,
      details: {
        source: "recovery.no_output_termination",
        silenceAgeMs: input.silenceAgeMs,
        thresholdMs: ACTIVE_RUN_NO_OUTPUT_TERMINATION_THRESHOLD_MS,
        cleanup: input.cleanup,
      },
    });
    // Settle the agent back to idle rather than error: the failure is durably
    // recorded on the run, the activity log and the watchdog decision, and a
    // wedged child is not a reason to make the agent need manual clearing before
    // it can take new work. Paused/terminated agents are left as they are.
    await finalizeAgentAfterSourceResolvedRun(finalizedRun, "cancelled");
    // This hard-stop clears the lock itself, so the normal release never
    // promotes the wakes held behind the run. Promote them here.
    const promotionIssueIds = [...clearedIssueIds];
    if (!issueIdFromRunContext(finalizedRun.contextSnapshot)) {
      const unlockedIssueIds = await listUnlockedIssuesWithDeferredWakesForRun(db, {
        companyId: finalizedRun.companyId,
        runId: finalizedRun.id,
        agentId: finalizedRun.agentId,
      }).catch((err) => {
        logger.error({ err, runId: finalizedRun.id }, "failed to list cards held behind a terminated silent run");
        return [] as string[];
      });
      for (const issueId of unlockedIssueIds) {
        if (!promotionIssueIds.includes(issueId)) promotionIssueIds.push(issueId);
      }
    }
    await promoteDeferredWakesAfterLockClear(finalizedRun, promotionIssueIds);
    return true;
  }

  async function recordWatchdogDecision(input: {
    runId: string;
    actor: WatchdogDecisionActor;
    decision: "snooze" | "continue" | "dismissed_false_positive";
    evaluationIssueId?: string | null;
    reason?: string | null;
    snoozedUntil?: Date | null;
    createdByRunId?: string | null;
    now?: Date;
  }) {
    const [run] = await db
      .select({ companyId: heartbeatRuns.companyId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, input.runId))
      .limit(1);
    if (!run) throw notFound("Heartbeat run not found");
    try {
      return await watchdog.recordWatchdogDecision({
        ...input,
        companyId: run.companyId,
      });
    } catch (error) {
      if (!(error instanceof WatchdogDecisionApplicationError)) throw error;
      if (
        error.code === "run_not_found" ||
        error.code === "evaluation_issue_not_found"
      ) {
        throw notFound(error.message);
      }
      throw forbidden(error.message);
    }
  }

  function isStrandedIssueRecoveryIssue(issue: RecoveryIssue) {
    return issue.originKind === STRANDED_ISSUE_RECOVERY_ORIGIN_KIND;
  }

  async function buildNestedStrandedRecoveryLine(
    issue: RecoveryIssue,
    prefix: string,
  ) {
    const sourceIssueId = readNonEmptyString(issue.originId);
    const sourceIssue = sourceIssueId
      ? await db
          .select({ id: issues.id, identifier: issues.identifier })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, issue.companyId),
              eq(issues.id, sourceIssueId),
            ),
          )
          .then((rows) => rows[0] ?? null)
      : null;
    const sourceLine = sourceIssue
      ? `- Original task: ${issueUiLink(sourceIssue, prefix)}`
      : "- Original task: not found";

    return [
      "",
      `- ${RECOVERY_TASK_NOT_NESTED}`,
      sourceLine,
      "- Next action: press Retry on the original task to start it again from the saved work, then close this task.",
    ].join("\n");
  }

  /**
   * A ladder-discovered owner and the computed return owner must be able to
   * write the source issue *as it currently stands*. The live SUP-13091 failure
   * was a full-trust exec-CTO denied `deny_missing_grant` on
   * `POST /api/issues/{id}/comments` because it was neither assignee, creator,
   * nor org-chain ancestor of the assignee. We therefore evaluate
   * `issue:comment` against the source issue's REAL current assignment, not a
   * reassigned one. This yields `allow_manager_chain` for a manager ancestor
   * and `deny_missing_grant` for a non-ancestor, which is exactly the predicate
   * `decideIssueAccess` uses for the live 403. `issue:mutate` has no
   * manager-chain allow path, so it would reject every manager.
   *
   * The one exception is `evaluateAsAssignee`, used for the owner the recovery
   * cause itself designates (`preferredOwnerAgentId`, e.g. the current
   * execution-review participant). That agent is named by the issue's own
   * execution state and the same escalation hands the issue to it
   * (`assigneeAgentId = ownerAgentId`), so the grant question for it is whether
   * it would still be denied once the issue is theirs. Policy-restricted,
   * low-trust out-of-boundary, scoped-key, and inactive candidates stay denied
   * under that evaluation; a legitimate review participant does not.
   */
  async function candidateCanWriteSourceIssue(
    issue: RecoveryIssue,
    agentId: string,
    opts?: { evaluateAsAssignee?: boolean },
    authorizer = authz,
  ): Promise<boolean> {
    const assigneeAgentId = opts?.evaluateAsAssignee ? agentId : issue.assigneeAgentId;
    const assigneeUserId = opts?.evaluateAsAssignee ? null : issue.assigneeUserId;
    const decision = await authorizer.decide({
      actor: { type: "agent", agentId, companyId: issue.companyId },
      action: "issue:comment",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId,
        assigneeUserId,
        status: issue.status,
        createdByAgentId: issue.createdByAgentId,
      },
      scope: {
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId,
        assigneeUserId,
        createdByAgentId: issue.createdByAgentId,
      },
    });
    return decision.allowed;
  }

  async function resolveStrandedIssueRecoveryOwnerAgentId(
    issue: RecoveryIssue,
    preferredOwnerAgentId?: string | null,
    runner: Db = db,
  ) {
    const candidateIds: string[] = [];
    if (preferredOwnerAgentId) candidateIds.push(preferredOwnerAgentId);
    if (issue.assigneeAgentId) {
      const assignee = await getAgent(issue.assigneeAgentId, runner);
      if (assignee?.reportsTo) candidateIds.push(assignee.reportsTo);
    }
    if (issue.createdByAgentId) {
      const creator = await getAgent(issue.createdByAgentId, runner);
      if (creator?.reportsTo) candidateIds.push(creator.reportsTo);
      candidateIds.push(issue.createdByAgentId);
    }

    const roleCandidates = await runner
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, issue.companyId), inArray(agents.role, ["cto", "ceo"])))
      .orderBy(sql`case when ${agents.role} = 'cto' then 0 else 1 end`, asc(agents.createdAt));
    candidateIds.push(...roleCandidates.map((agent) => agent.id));
    if (issue.assigneeAgentId) candidateIds.push(issue.assigneeAgentId);

    const projectPolicy = issue.projectId
      ? await runner
          .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects)
          .where(and(eq(projects.id, issue.projectId), eq(projects.companyId, issue.companyId)))
          .then((rows) => rows[0]?.executionWorkspacePolicy ?? null)
      : null;
    const parsedProjectPolicy = parseProjectExecutionWorkspacePolicy(projectPolicy);

    const seen = new Set<string>();
    const eligible: Array<{ agentId: string; status: string; order: number }> = [];
    let order = 0;
    const ownerBudgets = budgetService(runner);
    const ownerAuthorization = authorizationService(runner);
    for (const agentId of candidateIds) {
      if (seen.has(agentId)) continue;
      seen.add(agentId);
      const candidate = await getAgent(agentId, runner);
      if (!candidate || candidate.companyId !== issue.companyId) continue;
      const budgetBlock = await ownerBudgets.getInvocationBlock(issue.companyId, candidate.id, {
        issueId: issue.id,
        projectId: issue.projectId,
      });
      if (!canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: issue.projectId,
          projectWorkspaceId: issue.projectWorkspaceId,
          executionWorkspaceId: issue.executionWorkspaceId,
          executionWorkspacePreference: issue.executionWorkspacePreference,
        },
        executionWorkspaceSettings: issue.executionWorkspaceSettings,
        projectPolicy: parsedProjectPolicy,
        agentConfig: candidate.adapterConfig,
      })) continue;
      if (!(await isAgentInvokable(candidate, runner)) || budgetBlock) continue;
      // SUP-17884 C2: an observably-dead agent (K consecutive failed wakes) is
      // not a recovery target even though its `status` may still be invokable.
      if (await hasConsecutiveWakeFailuresForAgent(candidate.id, RECOVERY_BOUNCE_CONSECUTIVE_WAKE_FAILURES, runner)) continue;
      if (
        !(await candidateCanWriteSourceIssue(issue, candidate.id, {
          evaluateAsAssignee: candidate.id === preferredOwnerAgentId,
        }, ownerAuthorization))
      )
        continue;
      eligible.push({ agentId: candidate.id, status: candidate.status, order: order += 1 });
    }

    if (eligible.length === 0) return null;
    // SUP-17884 C3: among live candidates, prefer idle/active/running ahead of
    // error (error is a demotion, never an exclusion); stable candidate order
    // otherwise.
    eligible.sort(
      (a, b) =>
        recoveryBounceStatusRank(a.status) - recoveryBounceStatusRank(b.status) ||
        a.order - b.order,
    );
    return eligible[0].agentId;
  }

  async function resolveInvokableRecoveryAgentId(
    issue: RecoveryIssue,
    agentId: string | null | undefined,
  ) {
    if (!agentId) return null;
    const candidate = await getAgent(agentId);
    if (!candidate || candidate.companyId !== issue.companyId) return null;
    const budgetBlock = await budgets.getInvocationBlock(issue.companyId, candidate.id, {
      issueId: issue.id,
      projectId: issue.projectId,
    });
    return (await isAgentInvokable(candidate)) && !budgetBlock && (await candidateCanWriteSourceIssue(issue, candidate.id)) ? candidate.id : null;
  }

  type StrandedRecoveryRouting = {
    ownerAgentId: string | null;
    returnOwnerAgentId: string | null;
    routingFallbackReason: string | null;
  };

  async function resolveStrandedRecoveryRouting(input: {
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    recoveryCause: StrandedRecoveryCause;
    preferredOwnerAgentId?: string | null;
  }): Promise<StrandedRecoveryRouting> {
    const originalAgentId = input.latestRun?.agentId ?? input.issue.assigneeAgentId;
    const returnOwnerAgentId = input.issue.assigneeAgentId ?? originalAgentId;
    // SUP-15842: `dispatch_unlaunched` reaps the same never-progressed run shape that
    // `process_lost` did before it was distinguished, so it keeps the original-agent routing
    // contract (owner and return owner). Without this term it fell through to the manager
    // ladder, changing routing for a cause that must behave exactly like `process_lost`.
    const routeToOriginal = input.recoveryCause === "process_lost" ||
      input.recoveryCause === "dispatch_unlaunched" ||
      input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON ||
      input.recoveryCause === "codex_output_inactivity_monitor";
    if (input.recoveryCause === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) {
      // Environment-provider waits keep the source assignee and never take
      // the manager ladder: the provider, not a takeover owner, is the fix.
      const retryAgentId = await resolveInvokableRecoveryAgentId(input.issue, originalAgentId);
      return {
        ownerAgentId: null,
        returnOwnerAgentId: retryAgentId ?? originalAgentId,
        routingFallbackReason: retryAgentId ? null : "Environment provider unavailable; waiting for the provider with the source assignee preserved.",
      };
    }
    if (input.recoveryCause === "provider_quota") {
      const retryAgentId = await resolveInvokableRecoveryAgentId(input.issue, originalAgentId);
      if (!retryAgentId) {
        const ladderOwner = await resolveStrandedIssueRecoveryOwnerAgentId(input.issue);
        const computedReturnOwner = originalAgentId;
        if (computedReturnOwner && (await candidateCanWriteSourceIssue(input.issue, computedReturnOwner))) {
          return {
            ownerAgentId: ladderOwner,
            returnOwnerAgentId: computedReturnOwner,
            routingFallbackReason: "The original assignee is not invokable; quota recovery fell through to the manager ladder.",
          };
        }
        return {
          ownerAgentId: ladderOwner,
          returnOwnerAgentId: null,
          routingFallbackReason: "Computed return owner lacks a write grant on the source issue; fell through to board ownership.",
        };
      }
      return {
        ownerAgentId: null,
        returnOwnerAgentId: retryAgentId,
        routingFallbackReason: null,
      };
    }
    if (routeToOriginal) {
      const ownerAgentId = await resolveInvokableRecoveryAgentId(input.issue, originalAgentId);
      if (ownerAgentId) {
        return { ownerAgentId, returnOwnerAgentId: originalAgentId, routingFallbackReason: null };
      }
      const ladderOwner = await resolveStrandedIssueRecoveryOwnerAgentId(input.issue);
      const computedReturnOwner = originalAgentId;
      if (computedReturnOwner && (await candidateCanWriteSourceIssue(input.issue, computedReturnOwner))) {
        return {
          ownerAgentId: ladderOwner,
          returnOwnerAgentId: computedReturnOwner,
          routingFallbackReason: "The original assignee is not invokable; recovery fell through to the manager ladder.",
        };
      }
      return {
        ownerAgentId: ladderOwner,
        returnOwnerAgentId: null,
        routingFallbackReason: "Computed return owner lacks a write grant on the source issue; fell through to board ownership.",
      };
    }
    const ladderOwner = await resolveStrandedIssueRecoveryOwnerAgentId(
      input.issue,
      input.preferredOwnerAgentId,
    );
    const computedReturnOwner = returnOwnerAgentId;
    if (computedReturnOwner && (await candidateCanWriteSourceIssue(input.issue, computedReturnOwner))) {
      return {
        ownerAgentId: ladderOwner,
        returnOwnerAgentId: computedReturnOwner,
        routingFallbackReason: null,
      };
    }
    return {
      ownerAgentId: ladderOwner,
      returnOwnerAgentId: null,
      routingFallbackReason: "Computed return owner lacks a write grant on the source issue; fell through to board ownership.",
    };
  }

  function strandedRecoveryActionKind(cause: StrandedRecoveryCause) {
    return cause === SUCCESSFUL_RUN_MISSING_STATE_REASON
      ? ("missing_disposition" as const)
      : cause === "deliberate_wait_without_target"
        ? ("deliberate_wait_without_target" as const)
        : cause === "workspace_validation_failed"
          ? ("workspace_validation" as const)
          : cause === "configuration_incomplete"
            ? ("configuration_validation" as const)
            : ("stranded_assigned_issue" as const);
  }

  function strandedRecoveryActionFingerprint(input: {
    issue: RecoveryIssue;
    recoveryCause: StrandedRecoveryCause;
    latestRun: LatestIssueRun;
  }) {
    if (input.recoveryCause === "workspace_validation_failed") {
      const workspaceFingerprint = readWorkspaceValidationFingerprint(
        input.latestRun,
      );
      if (workspaceFingerprint) {
        return [
          "source_scoped_recovery",
          input.issue.companyId,
          input.issue.id,
          input.recoveryCause,
          workspaceFingerprint,
        ].join(":");
      }
    }
    // A configuration-incomplete failure that carries a stable identity (for
    // example an unresolved workspace base ref) dedupes per that identity, so a
    // different requested ref makes a new recovery action while the same ref
    // reuses one. Configuration gaps with no fingerprint fall back to the
    // issue-and-cause scope below.
    if (input.recoveryCause === "configuration_incomplete") {
      const configurationFingerprint = readConfigurationIncompleteFingerprint(
        input.latestRun,
      );
      if (configurationFingerprint) {
        return [
          "source_scoped_recovery",
          input.issue.companyId,
          input.issue.id,
          input.recoveryCause,
          configurationFingerprint,
        ].join(":");
      }
    }
    return [
      "source_scoped_recovery",
      input.issue.companyId,
      input.issue.id,
      input.recoveryCause,
    ].join(":");
  }

  // SUP-16658: the review state a source-scoped stranded action was minted
  // against. `classifySourceRecoveryRevalidation` compares it to the issue's
  // current review state to tell a typed participant that is genuinely new
  // (motion, signal P) from one that was already true when the action was
  // minted (the always-true close this key exists to stop). `null` means the
  // issue was not at a pending stage at mint, so any later typed participant is
  // real motion. `evidence` is jsonb, so this needs no migration.
  function readReviewStateAtMint(
    executionState: ReturnType<typeof parseIssueExecutionState>,
  ) {
    if (executionState?.status !== "pending") return null;
    const participant = executionState.currentParticipant;
    return {
      stageId: executionState.currentStageId ?? null,
      participantType: participant?.type ?? null,
      participantAgentId:
        participant?.type === "agent" ? participant.agentId ?? null : null,
      participantUserId:
        participant?.type === "user" ? participant.userId ?? null : null,
    };
  }

  function buildStrandedRecoveryActionEvidence(input: {
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    recoveryCause: StrandedRecoveryCause;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
    agentInvokability?: AgentInvokability | null;
  }) {
    const context = parseObject(input.latestRun?.contextSnapshot);
    const workspaceValidation =
      input.recoveryCause === "workspace_validation_failed"
        ? readWorkspaceValidationPayload(input.latestRun)
        : null;
    return {
      sourceIssueId: input.issue.id,
      sourceIdentifier: input.issue.identifier,
      previousStatus: input.previousStatus,
      latestIssueStatus: input.issue.status,
      latestRunId: input.latestRun?.id ?? null,
      latestRunStatus: input.latestRun?.status ?? null,
      latestRunErrorCode: input.latestRun?.errorCode ?? null,
      retryReason: readNonEmptyString(context.retryReason) ?? null,
      recoveryCause: input.recoveryCause,
      reviewStateAtMint: readReviewStateAtMint(
        parseIssueExecutionState(input.issue.executionState),
      ),
      sourceRunId: input.successfulRunHandoffEvidence?.sourceRunId ?? null,
      correctiveRunId: input.successfulRunHandoffEvidence?.correctiveRunId ?? null,
      missingDisposition: input.successfulRunHandoffEvidence?.missingDisposition ?? null,
      handoffAttempt: input.successfulRunHandoffEvidence?.handoffAttempt ?? null,
      maxHandoffAttempts: input.successfulRunHandoffEvidence?.maxHandoffAttempts ?? null,
      agentInvokable: input.agentInvokability?.invokable ?? null,
      agentInvokabilityReason: input.agentInvokability && !input.agentInvokability.invokable
        ? input.agentInvokability.reason
        : null,
      agentInvokabilityMessage: input.agentInvokability && !input.agentInvokability.invokable
        ? input.agentInvokability.message
        : null,
      ...(workspaceValidation ? { workspaceValidation } : {}),
    };
  }

  async function ensureSourceScopedStrandedRecoveryAction(input: {
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    recoveryCause?: StrandedRecoveryCause;
    recoveryOwnerAgentId?: string | null;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
    agentInvokability?: AgentInvokability | null;
    boardEscalation?: boolean;
    // Resolved by the caller before it takes the issue-row lock: routing reads
    // agents and write grants through the pool.
    routing: StrandedRecoveryRouting;
  }, database: DbOrTransaction = db) {
    const recoveryCause = resolveStrandedRecoveryCause(
      input.latestRun,
      input.recoveryCause,
    );
    const routing = input.routing;
    // FOLD 2c: upstream #12957 reports a not-ready sandbox-provider plugin under
    // `configuration_incomplete`, but it is not the fork's secret-binding gap --
    // no agent owner can clear it, only an operator enabling or repairing the
    // plugin can, which is why the remedy text below says so. The fork's usual
    // agent-owner reroute therefore has nothing to route to for this sub-cause,
    // so park it on the board exactly as upstream does. Every other
    // `configuration_incomplete` cause keeps the reroute (the SUP secret-binding
    // tests assert it). Nothing is lost by this: the fork's wakePolicy for this
    // cause is already `manual_repair_required` and
    // enqueueSourceScopedStrandedRecoveryWake returns early for it, so no owner
    // was ever woken.
    //
    // FOLD s3a: upstream #14046 escalates a stranded issue whose bounded retry
    // budget is spent to a board-owned action that spawns no run. The fork's
    // agent-owner reroute would wake the owner again, which is one more
    // automatic run after the budget said stop, so those callers pass
    // `boardEscalation` and the action parks on the board as upstream does.
    // The Claude Code version preflight also needs the failed run's assignee
    // to remain on the issue: retry eligibility rechecks that same agent's
    // adapter configuration. Its recovery policy already requires manual
    // repair, so routing to a manager cannot start a useful run.
    const ownerAgentId =
      input.boardEscalation ||
      isClaudeCodeVersionFailure(input.latestRun) ||
      (recoveryCause === "configuration_incomplete" &&
        readConfigurationIncompletePayload(input.latestRun)?.reason ===
          SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON)
        ? null
        : routing.ownerAgentId;
    const isProviderQuotaWait = recoveryCause === "provider_quota";
    const isEnvironmentProviderWait = recoveryCause === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE;
    const now = new Date();
    const actions = isTransactionHandle(database) ? issueRecoveryActionService(database) : recoveryActionsSvc;
    const action = await actions.upsertSourceScoped({
      companyId: input.issue.companyId,
      sourceIssueId: input.issue.id,
      // A configuration-incomplete failure carries a per-identity fingerprint
      // (for example the unresolved workspace base ref). A different ref is a
      // distinct blocker, so it must get a new recovery action and notify the
      // operator, not overwrite the active action of the prior ref.
      supersedeOnIdentityChange: recoveryCause === "configuration_incomplete",
      kind: strandedRecoveryActionKind(recoveryCause),
      ownerType: (recoveryCause === "provider_quota" || recoveryCause === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) && !ownerAgentId ? "system" : ownerAgentId ? "agent" : "board",
      ownerAgentId,
      previousOwnerAgentId: input.issue.assigneeAgentId,
      returnOwnerAgentId: routing.returnOwnerAgentId,
      cause: recoveryCause,
      fingerprint: strandedRecoveryActionFingerprint({
        issue: input.issue,
        recoveryCause,
        latestRun: input.latestRun,
      }),
      evidence: {
        ...buildStrandedRecoveryActionEvidence({
          issue: input.issue,
          latestRun: input.latestRun,
          previousStatus: input.previousStatus,
          recoveryCause,
          successfulRunHandoffEvidence: input.successfulRunHandoffEvidence,
          agentInvokability: input.agentInvokability,
        }),
        failureSummary: summarizeRunFailureForRecoveryEvidence(
          input.latestRun,
          recoveryCause === "workspace_validation_failed"
            ? readWorkspaceValidationPayload(input.latestRun)
            : null,
        ),
        routingFallbackReason: routing.routingFallbackReason,
      },
      // Stamped once, at creation, so a later upsert cannot rewrite how the
      // action was originally routed. This fork usually resolves an owner agent
      // instead, so the marker belongs only on the board fall-through -- an
      // agent takeover is not a no-takeover park. The condition mirrors the
      // `ownerType` ternary above: stamped exactly when it resolves to "board".
      evidenceOnCreate: !ownerAgentId && recoveryCause !== "provider_quota" && recoveryCause !== ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE
        ? { routingPolicy: STRANDED_BOARD_ESCALATION_POLICY }
        : {},
      nextAction:
        isClaudeCodeVersionFailure(input.latestRun)
          ? describeClaudeCodeVersionFailure(input.latestRun)
          : recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
            ? "The agent finished without saying whether the task is done. Mark the task done if it is, or press Retry to let the agent continue from the saved work. Choose and record a valid issue disposition without copying transcript content."
          : recoveryCause === "process_lost"
            ? "Retry the original assignee from durable progress without redoing completed steps."
            : recoveryCause === "dispatch_unlaunched"
            ? "Retry the original assignee from durable progress; the previous dispatch never registered a child process or environment lease."
            : recoveryCause === "provider_quota"
              ? "Wait for provider quota recovery, then retry the original assignee; do not wake a takeover owner."
              : recoveryCause === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE
              ? "The sandbox service was unavailable, so no agent work started. Press Retry once it is available again."
              : recoveryCause === "codex_output_inactivity_monitor"
                ? "Retry the same agent from durable progress after the output-inactivity termination."
                : recoveryCause === "workspace_validation_failed"
                  ? readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_branch_incoherence"
                    ? "The task's workspace no longer matches its branch, so the agent did not start. Press Retry to start it again. Repair the source issue git worktree branch incoherence, or choose a new execution workspace, before resuming adapter execution."
                    : readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_live_contention"
                      ? "Wait for the other workspace's live run on this git worktree or branch to finish; recovery retries the original assignee afterwards."
                    : readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_recorded_branch_fetch_failed"
                      ? "Recovery retries fetching the recorded branch from origin; if it keeps failing, check that origin is reachable and its credentials are valid."
                    : readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_recorded_branch_switch_failed"
                      ? "Recovery retries switching the persisted git worktree to its recorded branch after a git command failed (for example a held index.lock); if it keeps failing, check the worktree's git state."
                    : readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_repair_busy"
                      ? "Recovery retries the workspace repair after the git index lock is released and the workspace's runtime services stop; if it keeps failing, stop them or remove a stale index.lock."
                    : readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_recorded_branch_repointed"
                      ? "Check out or merge the recorded branch in the persisted git worktree, or reset the issue to a new execution workspace, then resolve this recovery action or comment on the issue to resume."
                    : readWorkspaceValidationPayload(input.latestRun)?.reason === "git_worktree_base_materialization_failed"
                      ? "Paperclip could not copy the project's repository into the task's workspace. Restore access to the repository in the project settings, then press Retry. Repair the project workspace repository URL or clone access, or configure a local checkout cwd, before resuming adapter execution."
                    : !isNonRetryableWorkspaceValidation(readWorkspaceValidationPayload(input.latestRun))
                      ? "Recovery retries this workspace check because a git command could not run or read the worktree; if it keeps failing, repair the source issue git checkout."
                      : "The task's workspace could not be used, so the agent did not start. Press Retry to start it again. Repair the source issue workspace link, project workspace cwd, or git checkout, then resolve this recovery action or comment on the issue to resume."
                  : recoveryCause === "configuration_incomplete"
                    ? readConfigurationIncompletePayload(input.latestRun)?.reason === "workspace_base_ref_unresolved"
                      ? "The starting branch for this task's workspace was not found in the repository. Set a starting branch that exists, then press Retry. Check the starting branch and repository access, then repair the task's branch and retry the original assignee."
                      : readConfigurationIncompletePayload(input.latestRun)?.reason === "ai_connection_unavailable"
                      ? "Reconnect the selected AI account or choose an available connection, then continue the task."
                      : readConfigurationIncompletePayload(input.latestRun)?.reason === RESTRICTED_WORKSPACE_SOURCE_REASON
                      ? "Retry the task."
                      : readConfigurationIncompletePayload(input.latestRun)?.reason === PROJECT_STORAGE_ENVIRONMENT_INCOMPATIBLE
                      ? PROJECT_STORAGE_ENVIRONMENT_NEXT_ACTION
                      : readConfigurationIncompletePayload(input.latestRun)?.reason === REMOTE_WORKSPACE_ENVIRONMENT_INCOMPATIBLE
                      ? REMOTE_WORKSPACE_ENVIRONMENT_NEXT_ACTION
                      : readConfigurationIncompletePayload(input.latestRun)
                        ?.reason === SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON
                      ? `The plugin that starts this agent's sandbox is not running. To fix it, ${sandboxProviderPluginRemedy(
                          readNonEmptyString(
                            readConfigurationIncompletePayload(input.latestRun)
                              ?.pluginStatus,
                          ) ?? "error",
                        )}, then press Retry.`
                      : buildConfigurationIncompleteRecoveryNoticeSeed(
                          readConfigurationIncompletePayload(input.latestRun),
                        ).nextAction
                    : recoveryCause === "execution_review_participant_recovery"
                      ? "The reviewer did not finish the review. Choose a reviewer, or press Retry to ask the same reviewer again. Repair the failed review participant path, restore the source issue to in_review with a live reviewer, or record an intentional manual resolution."
                    : recoveryCause === "opencode_db_growth_limit"
                      ? "Change the command whose output streamed unbounded — redirect it to a file and report a bounded tail — before resuming the same work."
                      : "Restore a live execution path, fix the runtime/adapter failure, or record an intentional manual resolution.",
      wakePolicy: isProviderQuotaWait || isEnvironmentProviderWait
        ? {
          type: "manual_retry",
          reason: recoveryCause,
          preservesSourceAssignee: true,
        }
        : (recoveryCause as string) === "provider_quota" && !ownerAgentId
        ? {
          type: "monitor_only",
          reason: recoveryCause,
        }
        : recoveryCause === "configuration_incomplete" ||
          (recoveryCause === "workspace_validation_failed" &&
            isNonRetryableWorkspaceValidation(readWorkspaceValidationPayload(input.latestRun)))
        ? {
          type: "manual_repair_required",
          reason: recoveryCause,
          ownerAgentId,
        }
        : ownerAgentId
        ? {
          type: "wake_owner",
          reason: "source_scoped_recovery_action",
          ownerAgentId,
        }
        : {
          type: "board_escalation",
          reason: "no_invokable_recovery_owner",
        },
      monitorPolicy: recoveryCause === "provider_quota" && !ownerAgentId
        ? { type: "wait_recovery", retryAgentId: routing.returnOwnerAgentId }
        : null,
      // Left null: the backstop sweep defaults a null ceiling to
      // MAX_RECOVERY_ACTION_SWEEP_ATTEMPTS, so persisting it here would only
      // freeze the ceiling at creation time.
      maxAttempts: null,
      lastAttemptAt: now,
    });

    return action;
  }

  // Fold 2c / D12 (operator decision 2026-09-15) + SUP-16538 follow-up: upstream first-strike
  // means "no automatic re-dispatch" for the non-retryable preflight refusals. Upstream #11961
  // deleted the owner wake outright; the fork keeps it, but when the owner IS the refused run's
  // agent the wake re-dispatches the same agent onto the same issue policy, which refuses it
  // again (a structural refusal, not a transient one). A different owner can legitimately pass
  // (e.g. low_trust_boundary_mismatch keys on allowedAgentIds), so only the same-agent wake is
  // skipped. The recovery action and the blocked status still stand.
  //
  // SUP-16538: keyed on the run's errorCode, not only on the release path's explicit flag, so a
  // sweep escalation (reconcileStrandedAssignedIssues) suppresses the same wake. Applied at the
  // shared enqueue choke point so the stale-action sweep (reconcileStaleRecoveryActionWakes),
  // which re-fires the action directly, is covered too.
  function ownerWakeWouldRedispatchRefusedAgent(input: {
    ownerAgentId: string | null;
    latestRun: LatestIssueRun;
  }): boolean {
    return (
      input.ownerAgentId != null &&
      input.latestRun?.agentId != null &&
      input.ownerAgentId === input.latestRun.agentId &&
      // Fold 2d: a workspace_git_scan_* failure is a property of the host checkout, not
      // of the agent's policy, and setup already spent its bounded durable retry budget
      // on it. Waking the same agent re-runs the same scan. Upstream #11961 deleted this
      // owner wake outright; the fork keeps it (Fold 2c / D12 + SUP-16538), so the scan
      // codes join the same-agent suppression instead.
      (isNonRetryablePreflightFailureCode(input.latestRun.errorCode) ||
        isWorkspaceGitScanFailureCode(input.latestRun.errorCode))
    );
  }

  async function enqueueSourceScopedStrandedRecoveryWake(input: {
    action: Awaited<ReturnType<typeof recoveryActionsSvc.upsertSourceScoped>>;
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    recoveryCause: StrandedRecoveryCause;
  }): Promise<boolean> {
    if (input.recoveryCause === "provider_quota" && !input.action.ownerAgentId) return false;
    if (input.recoveryCause === "configuration_incomplete") return false;
    if (isNonRetryableWorkspaceValidationAction(input.action)) return false;
    if (!input.action.ownerAgentId) return false;
    if (
      ownerWakeWouldRedispatchRefusedAgent({
        ownerAgentId: input.action.ownerAgentId,
        latestRun: input.latestRun,
      })
    )
      return false;
    await deps.enqueueWakeup(input.action.ownerAgentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "source_scoped_recovery_action",
      idempotencyKey: `source_scoped_recovery_action:${input.action.id}:${input.action.attemptCount}`,
      payload: withRecoveryContext({
        issueId: input.issue.id,
        sourceIssueId: input.issue.id,
        recoveryActionId: input.action.id,
        strandedRunId: input.latestRun?.id ?? null,
        recoveryCause: input.recoveryCause,
      }, "status_only"),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryContext({
        issueId: input.issue.id,
        taskId: input.issue.id,
        wakeReason: "source_scoped_recovery_action",
        skipIssueComment: true,
        source: "issue_recovery_action",
        recoveryActionId: input.action.id,
        sourceIssueId: input.issue.id,
        strandedRunId: input.latestRun?.id ?? null,
        recoveryCause: input.recoveryCause,
      }, "status_only"),
    });
    return true;
  }

  function readProviderQuotaRetryAt(latestRun: LatestIssueRun, now: Date) {
    const result = parseObject(latestRun?.resultJson);
    const context = parseObject(latestRun?.contextSnapshot);
    const raw =
      result.providerQuotaRetryNotBefore ??
      result.retryNotBefore ??
      result.transientRetryNotBefore ??
      context.providerQuotaRetryNotBefore ??
      context.transientRetryNotBefore;
    if (
      typeof raw === "string" ||
      typeof raw === "number" ||
      raw instanceof Date
    ) {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime())
        return parsed;
    }
    return new Date(now.getTime() + PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS);
  }

  async function ensureProviderQuotaWaitRecoveryMonitor(input: {
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    actionId: string;
    agentId: string;
  }, database: DbOrTransaction = db) {
    const existing = await database
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, input.issue.companyId),
          eq(heartbeatRuns.agentId, input.agentId),
          eq(heartbeatRuns.status, "scheduled_retry"),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issue.id}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.scheduledRetryAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) return existing;

    const now = new Date();
    const retryAt = readProviderQuotaRetryAt(input.latestRun, now);
    return database.transaction(async (tx) => {
      const [current] = await tx.select({
        assigneeAgentId: issues.assigneeAgentId,
        executionState: issues.executionState,
      }).from(issues).where(and(
        eq(issues.id, input.issue.id),
        eq(issues.companyId, input.issue.companyId),
      )).for("update");
      if (!current) return null;
      const state = parseIssueExecutionState(current.executionState);
      const pending = state?.currentParticipant;
      if (state?.status === "pending" && pending?.type === "agent" &&
        pending.agentId === current.assigneeAgentId &&
        pending.agentId !== input.agentId) return null;
      await notifyScheduledRetryDispatch(tx, { companyId: input.issue.companyId, issueId: input.issue.id });
      const wakeup = await tx
        .insert(agentWakeupRequests)
        .values({
          companyId: input.issue.companyId,
          agentId: input.agentId,
          source: "automation",
          triggerDetail: "system",
          reason: "provider_quota_recovery",
          payload: withRecoveryContext(
            {
              issueId: input.issue.id,
              retryOfRunId: input.latestRun?.id ?? null,
              retryReason: "provider_quota_recovery",
              providerQuotaRetryNotBefore: retryAt.toISOString(),
            },
            "normal_model",
          ),
          status: "queued",
          requestedByActorType: "system",
          requestedByActorId: null,
          idempotencyKey: `provider_quota_recovery:${input.issue.id}:${retryAt.toISOString()}`,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]!);
      const scheduledRun = await lockIssueForLiveRunInsert(tx, input.issue.companyId, input.issue.id, (issueLock) => insertLiveRun(tx, { kind: "issue-lock", token: issueLock }, {
          companyId: input.issue.companyId,
          agentId: input.agentId,
          scopeKind: "issue",
          issueId: input.issue.id,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "scheduled_retry",
          wakeupRequestId: wakeup.id,
          retryOfRunId: input.latestRun?.id ?? null,
          scheduledRetryAt: retryAt,
          scheduledRetryAttempt: 1,
          scheduledRetryReason: "provider_quota_recovery",
          contextSnapshot: withRecoveryContext(
            {
              issueId: input.issue.id,
              taskId: input.issue.id,
              wakeReason: "provider_quota_recovery",
              retryReason: "provider_quota_recovery",
              providerQuotaRetryNotBefore: retryAt.toISOString(),
            },
            "normal_model",
          ),
          updatedAt: now,
      }));
      await tx
        .update(agentWakeupRequests)
        .set({ runId: scheduledRun.id, updatedAt: now })
        .where(eq(agentWakeupRequests.id, wakeup.id));
      await tx
        .update(issueRecoveryActions)
        .set({
          monitorPolicy: {
            type: "wait_recovery",
            retryAgentId: input.agentId,
            scheduledRunId: scheduledRun.id,
            retryAt: retryAt.toISOString(),
          },
          timeoutAt: retryAt,
          updatedAt: now,
        })
        .where(eq(issueRecoveryActions.id, input.actionId));
      return scheduledRun;
    });
  }

  function buildRecoveryIssueInPlaceEscalationComment(input: {
    issue: RecoveryIssue;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
    prefix: string;
  }) {
    const runLink = input.latestRun
      ? runUiLink(
          { id: input.latestRun.id, agentId: input.latestRun.agentId },
          input.prefix,
        )
      : "none";
    const failureSummary = summarizeRunFailureForIssueComment(input.latestRun);
    const retryReason =
      readNonEmptyString(
        parseObject(input.latestRun?.contextSnapshot)?.retryReason,
      ) ?? "none";

    return [
      "Paperclip stopped trying to recover this task automatically.",
      "Paperclip stopped automatic stranded-work recovery for this recovery issue.",
      "",
      `- Recovery task: ${issueUiLink({ identifier: input.issue.identifier, id: input.issue.id }, input.prefix)}`,
      `- Recovery issue: ${issueUiLink({ identifier: input.issue.identifier, id: input.issue.id }, input.prefix)}`,
      `- Previous status: \`${input.previousStatus}\``,
      `- Latest run: ${runLink}`,
      `- Latest run status: \`${input.latestRun?.status ?? "unknown"}\``,
      `- Retry reason: \`${retryReason}\``,
      failureSummary
        ? `- Failure: ${failureSummary.trim()}`
        : "- Failure: none recorded",
      "- Guard: recovery issues do not create nested `stranded_issue_recovery` issues.",
      "- This task was created to recover another task, so Paperclip does not create another recovery task for it.",
      "",
      "Next action: press Retry to start this task again from the saved work, or the current recovery owner can restore a live execution path or record the manual resolution, then move this recovery issue out of `blocked`.",
    ].join("\n");
  }

  async function escalateStrandedRecoveryIssueInPlace(input: {
    issue: RecoveryIssue;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
  }, transaction?: {
    tx: DbTransaction;
    publications: ActivityPublication[];
    postCommitActions: IssuePostCommitAction[];
  }) {
    const database = transaction?.tx ?? db;
    const mutationIssuesSvc = transaction ? issueService(database as Db) : issuesSvc;
    // The caller's snapshot can predate an accepted close. Recheck the status under the
    // issue-row lock and write through the same transaction so a terminal card is never
    // parked `blocked` (which would also stamp `blockedTransitionAt` and invite a re-open).
    // When the caller already holds the row lock, reuse that transaction; otherwise open one.
    const writeGuardedBlock = async (tx: DbTransaction) => {
      const txDb = tx as unknown as Db;
      const [current] = await tx
        .select({ status: issues.status })
        .from(issues)
        .where(and(eq(issues.id, input.issue.id), eq(issues.companyId, input.issue.companyId)))
        .for("update")
        .limit(1);
      if (!current) return null;
      if (current.status === "done" || current.status === "cancelled") {
        logger.info(
          {
            issueId: input.issue.id,
            identifier: input.issue.identifier,
            status: current.status,
            previousStatus: input.previousStatus,
          },
          "skipping stranded recovery issue escalation: recovery issue is already terminal",
        );
        return null;
      }
      return blockIssueWithUnresolvedBlockers(db, input.issue, {
        source: "recovery.reconcile_stranded_recovery_issue",
        previousStatus: input.previousStatus,
        tx: txDb,
        publications: transaction?.publications,
        postCommitActions: transaction?.postCommitActions,
      });
    };
    const updated = transaction
      ? await writeGuardedBlock(transaction.tx)
      : await db.transaction(writeGuardedBlock);
    if (!updated) return null;

    const prefix = await getCompanyIssuePrefix(input.issue.companyId, database);
    await mutationIssuesSvc.addComment(
      input.issue.id,
      buildRecoveryIssueInPlaceEscalationComment({
        issue: input.issue,
        previousStatus: input.previousStatus,
        latestRun: input.latestRun,
        prefix,
      }),
      {},
      {
        authorType: "system",
        presentation: compactRecoveryPresentation(
          "Recovery: recovery attempt failed — remains blocked",
        ),
        metadata: {
          version: 1,
          sourceRunId: input.latestRun?.id ?? null,
          sections: [
            {
              title: "Recovery",
              rows: [
                {
                  type: "key_value",
                  label: "Cause",
                  value: "recovery_issue_failed",
                },
                {
                  type: "key_value",
                  label: "Previous status",
                  value: input.previousStatus,
                },
                ...(input.latestRun
                  ? [
                      {
                        type: "run_link" as const,
                        label: "Latest run",
                        runId: input.latestRun.id,
                        title: input.latestRun.status,
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
      },
      database,
    );

    await (transaction ? logActivityInTransaction : logActivity)(database as Db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: "issue.updated",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        status: "blocked",
        previousStatus: input.previousStatus,
        source: "recovery.reconcile_stranded_recovery_issue",
        latestRunId: input.latestRun?.id ?? null,
        latestRunStatus: input.latestRun?.status ?? null,
        latestRunErrorCode: input.latestRun?.errorCode ?? null,
        originKind: input.issue.originKind,
        originId: input.issue.originId,
      },
    }, transaction?.publications);

    return updated;
  }

  async function existingBlockerIssueIds(companyId: string, issueId: string) {
    return db
      .select({ blockerIssueId: issueRelations.issueId })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
        ),
      )
      .then((rows) => rows.map((row) => row.blockerIssueId));
  }

  async function existingUnresolvedBlockerIssues(
    companyId: string,
    issueId: string,
    database: DbOrTransaction = db,
  ) {
    return unresolvedBlockerIssues(database as Db, companyId, issueId);
  }

  async function existingUnresolvedBlockerIssueIds(
    companyId: string,
    issueId: string,
    database: DbOrTransaction = db,
  ) {
    return existingUnresolvedBlockerIssues(companyId, issueId, database).then((rows) =>
      rows.map((row) => row.id),
    );
  }

  // SUP-15590 (fork 6d085b472) dropped the unfiltered `openChildIssues` helper and
  // rewired its only caller to `healthyOpenChildIssues`, so a dead-parked child is
  // never minted as a blocker. Upstream's new callers use the same healthy helper.
  async function openChildIssues(issue: RecoveryIssue) {
    return db
      .select({ id: issues.id, identifier: issues.identifier })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, issue.companyId),
          eq(issues.parentId, issue.id),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
  }

  async function healthyOpenChildIssues(
    issue: Pick<RecoveryIssue, "id" | "companyId" | "projectWorkspaceId">,
    sameWorkspaceOnly = false,
  ) {
    if (sameWorkspaceOnly && !issue.projectWorkspaceId) return [];
    const childCandidates = await db
      .select({ ...dispositionRepairIssueFields, identifier: issues.identifier })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, issue.companyId),
          eq(issues.parentId, issue.id),
          ...(sameWorkspaceOnly ? [eq(issues.projectWorkspaceId, issue.projectWorkspaceId!)] : []),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
    const openChildren = [] as Array<{ id: string; identifier: string | null }>;
    for (const child of childCandidates) {
      const childState = await collectDispositionRepairSourceState(db, {
        issue: child,
      });
      if (
        childState.hasActiveExecutionPath ||
        (!sameWorkspaceOnly && childState.hasDurableWaitingPath)
      ) {
        openChildren.push({ id: child.id, identifier: child.identifier });
      }
    }
    return openChildren;
  }

  /**
   * SUP-15590: a card that names an armed review/approval stage with a live
   * participant is waiting on its OWN review stage, not on its children. Its
   * continuation routes to that stage; this reconciler must not park the card
   * on synthesized child edges and override the live review path.
   */
  function hasArmedReviewPathWithLiveParticipant(issue: RecoveryIssue): boolean {
    const state = parseIssueExecutionState(issue.executionState);
    if (!state) return false;
    if (state.currentStageType !== "review" && state.currentStageType !== "approval") return false;
    if (state.status !== "pending" && state.status !== "changes_requested") return false;
    const participant = state.currentParticipant;
    if (!participant) return false;
    if (participant.type === "agent") return Boolean(participant.agentId);
    if (participant.type === "user") return Boolean(participant.userId);
    return false;
  }

  async function resolveContinuationWaitingOnReview(
    issue: RecoveryIssue,
  ) {
    // A card with an armed review/approval stage and a live participant is
    // waiting on its OWN stage, not on its children. Return the card unchanged
    // (truthy) so every caller treats the waiting-on-review report as disposed:
    // parking on synthesized child edges would override the live review path,
    // and handing it to the disposition-repair/escalation fallback would
    // escalate or re-park a card that is not actually stuck.
    if (hasArmedReviewPathWithLiveParticipant(issue)) return issue;

    const [existingBlockers, openChildren] = await Promise.all([
      existingUnresolvedBlockerIssues(issue.companyId, issue.id),
      healthyOpenChildIssues(issue),
    ]);
    const blockedByIssueIds = [
      ...new Set([
        ...existingBlockers.map((row) => row.id),
        ...openChildren.map((row) => row.id),
      ]),
    ];
    if (blockedByIssueIds.length === 0) return null;

    const updated = await issuesSvc.update(issue.id, {
      status: "blocked",
      blockedByIssueIds,
    });
    if (!updated) return null;

    const waitingOn = formatIssueLinksForComment([
      ...openChildren,
      ...existingBlockers,
    ]);
    await issuesSvc.addComment(
      issue.id,
      `This task is waiting on ${waitingOn} to finish. ` +
        "It will continue automatically when that work is done — there's nothing you need to do. " +
        "(It was paused because the latest run reported it was waiting for review/approval; " +
        "Paperclip turned that into a normal dependency wait instead of flagging it as stuck.)",
      {},
      {
        authorType: "system",
        presentation: compactRecoveryPresentation(
          "Recovery: waiting on dependencies — moved to blocked",
        ),
        metadata: {
          version: 1,
          sections: [
            {
              title: "Recovery",
              rows: [
                {
                  type: "key_value",
                  label: "Cause",
                  value: "continuation_waiting_on_review",
                },
                {
                  type: "key_value",
                  label: "Previous status",
                  value: issue.status,
                },
                {
                  type: "key_value",
                  label: "Blocking issues",
                  value: blockedByIssueIds.join(", ").slice(0, 2000),
                },
              ],
            },
          ],
        },
      },
    );
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        status: "blocked",
        previousStatus: issue.status,
        source: "recovery.reconcile_continuation_waiting_on_review",
        blockedByIssueIds,
      },
    });
    return updated;
  }

  /**
   * SUP-13526 / SUP-17884: recovery reassignment writes `assigneeAgentId`
   * straight through the issue service, bypassing the PATCH handler's gate.
   * The reassignment is refused — keeping the current assignee (or leaving the
   * issue unassigned) and still blocking it — when either predicate holds:
   *   - SUP-13526: the recovery owner is a participant of an incomplete review
   *     stage that cannot be cleared without their own approval;
   *   - SUP-17884: the recovery owner cannot actually start a run (its `status`
   *     is still invokable but its last K consecutive wake requests all
   *     terminated `failed`). Writing it would reduce the set of actors able
   *     to act on the card and strand it in a state no agent can undo, so the
   *     card is kept where it already sits and the recovery ladder escalates
   *     from there.
   * Both refusals share one outcome (keep current) and one evidence shape
   * (`refusedAssigneeAgentId` / `keptAssigneeAgentId`).
   */
  async function resolveRecoveryReassignedAssignee(
    issue: {
      id: string;
      identifier?: string | null;
      title?: string | null;
      description?: string | null;
      companyId: string;
      assigneeAgentId: string | null;
      executionPolicy: unknown;
      executionState: unknown;
    },
    recoveryOwnerAgentId: string | null,
    runner: Db = db,
  ): Promise<string | null> {
    const candidate = recoveryOwnerAgentId ?? issue.assigneeAgentId;
    const effectiveCurrent = issue.assigneeAgentId;
    if (!candidate || candidate === effectiveCurrent) return candidate;

    let reviewStageSelfSatisfies = false;
    let reviewStageError: string | null = null;
    try {
      assertAssigneeWriteDoesNotSelfSatisfyReviewStage({
        executionPolicy: issue.executionPolicy,
        executionState: issue.executionState,
        incomingAssigneeAgentId: candidate,
      });
    } catch (error) {
      reviewStageSelfSatisfies = true;
      reviewStageError = error instanceof Error ? error.message : String(error);
    }

    // SUP-17884 C2: the target must actually be able to start a run. Re-read
    // it fresh so a live agent that started failing between selection and
    // write is still refused here (this is also the backstop for the
    // original-agent routing path, which does not run the C2 filter).
    const targetAgent = await getAgent(candidate, runner);
    const recoveryOwnerLive =
      targetAgent != null &&
      targetAgent.companyId === issue.companyId &&
      (await isAgentInvokable(targetAgent, runner)) &&
      !(await hasConsecutiveWakeFailuresForAgent(candidate, RECOVERY_BOUNCE_CONSECUTIVE_WAKE_FAILURES, runner));

    const canonicalMaintainerAgentId = await resolveCanonicalWikiMaintainerAgentId(
      runner,
      issue.companyId,
      issue,
    );
    const wikiHandoffViolation = wikiHandoffWriteWouldViolate({
      canonicalMaintainerAgentId,
      incomingAssigneeAgentId: candidate,
      executionPolicy: issue.executionPolicy,
      executionState: issue.executionState,
    });
    const decision = decideRecoveryReassignment({
      currentAssigneeAgentId: effectiveCurrent,
      recoveryOwnerAgentId,
      reviewStageSelfSatisfies,
      wikiHandoffViolation: wikiHandoffViolation?.reason ?? null,
      pendingStageParticipantDisplaced: wouldDisplacePendingStageParticipant({
        executionState: issue.executionState,
        currentAssigneeAgentId: effectiveCurrent,
        candidateAgentId: candidate,
      }),
      recoveryOwnerLive,
    });
    if (decision.refused && decision.refusalReason === "review_stage_self_satisfy") {
      logger.warn(
        {
          issueId: issue.id,
          identifier: issue.identifier,
          refusedAssigneeAgentId: decision.refusedAssigneeAgentId,
          keptAssigneeAgentId: decision.keptAssigneeAgentId,
          error: reviewStageError,
        },
        "recovery reassignment refused: assignee write would make an incomplete review stage self-satisfiable",
      );
    } else if (decision.refused && decision.refusalReason === "pending_stage_participant_displaced") {
      logger.warn(
        {
          issueId: issue.id,
          identifier: issue.identifier,
          refusedAssigneeAgentId: decision.refusedAssigneeAgentId,
          keptAssigneeAgentId: decision.keptAssigneeAgentId,
        },
        "recovery reassignment refused: it would move the card off its pending review stage participant (orphaned-stage deadlock); keeping current assignee",
      );
    } else if (
      decision.refused &&
      (decision.refusalReason === "wiki_handoff_non_canonical_assignee" ||
        decision.refusalReason === "wiki_handoff_self_satisfy")
    ) {
      logger.warn(
        {
          issueId: issue.id,
          identifier: issue.identifier,
          refusedAssigneeAgentId: decision.refusedAssigneeAgentId,
          keptAssigneeAgentId: decision.keptAssigneeAgentId,
          refusalReason: decision.refusalReason,
        },
        "recovery reassignment refused: Wiki handoff write would violate the canonical maintainer or review-stage invariant; keeping current assignee",
      );
    } else if (decision.refused && decision.refusalReason === "reassignment_target_not_live") {
      logger.warn(
        {
          issueId: issue.id,
          identifier: issue.identifier,
          refusedAssigneeAgentId: decision.refusedAssigneeAgentId,
          keptAssigneeAgentId: decision.keptAssigneeAgentId,
        },
        "recovery reassignment refused: target agent cannot start a run; keeping current assignee",
      );
    }
    return decision.assigneeAgentId;
  }

  function readDispositionRepairAttempt(latestRun: LatestIssueRun) {
    if (!latestRun) return null;
    const context = parseObject(latestRun.contextSnapshot);
    if (
      readNonEmptyString(context.retryReason) !==
      ISSUE_DISPOSITION_REPAIR_RETRY_REASON
    )
      return null;
    return {
      attempt: Math.max(
        1,
        Math.floor(asNumber(context.dispositionRepairAttempt, 1)),
      ),
      fingerprint: readNonEmptyString(context.dispositionRepairFingerprint),
    };
  }

  async function resolveDispositionRepairActionAsCovered(
    issue: RecoveryIssue,
    reason: string,
  ) {
    const active = await recoveryActionsSvc.getActiveForIssue(
      issue.companyId,
      issue.id,
    );
    if (!active || active.kind !== "deliberate_wait_without_target") return;
    await recoveryActionsSvc.resolveActiveForIssue({
      companyId: issue.companyId,
      sourceIssueId: issue.id,
      actionId: active.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: reason,
    });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: null,
      action: "issue.disposition_repair_resolved",
      entityType: "issue_recovery_action",
      entityId: active.id,
      details: {
        sourceIssueId: issue.id,
        sourceIdentifier: issue.identifier,
        reason,
      },
    });
  }

  async function ensureDispositionRepairAction(input: {
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    fingerprint: string;
    attemptCount: number;
    legacyEpisode?: LegacyDispositionEpisode;
  }) {
    let active = await recoveryActionsSvc.getActiveForIssue(
      input.issue.companyId,
      input.issue.id,
    );
    if (
      active &&
      (active.kind !== "deliberate_wait_without_target" ||
        active.fingerprint !== input.fingerprint)
    ) {
      await recoveryActionsSvc.resolveActiveForIssue({
        companyId: input.issue.companyId,
        sourceIssueId: input.issue.id,
        actionId: active.id,
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: "source_state_changed",
      });
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: "system",
        actorId: "recovery",
        agentId: null,
        runId: input.latestRun?.id ?? null,
        action: "issue.disposition_repair_fingerprint_reset",
        entityType: "issue_recovery_action",
        entityId: active.id,
        details: {
          sourceIssueId: input.issue.id,
          previousFingerprint: active.fingerprint,
          nextFingerprint: input.fingerprint,
          terminalReason: "source_state_changed",
        },
      });
      active = null;
    }

    if (active && active.attemptCount >= input.attemptCount) return active;

    return recoveryActionsSvc.upsertSourceScoped({
      companyId: input.issue.companyId,
      sourceIssueId: input.issue.id,
      kind: "deliberate_wait_without_target",
      ownerType: "agent",
      ownerAgentId: input.issue.assigneeAgentId,
      previousOwnerAgentId: input.issue.assigneeAgentId,
      returnOwnerAgentId: input.issue.assigneeAgentId,
      cause: "deliberate_wait_without_target",
      fingerprint: input.fingerprint,
      evidence: {
        sourceIssueId: input.issue.id,
        sourceIdentifier: input.issue.identifier,
        latestRunId: input.latestRun?.id ?? null,
        latestRunStatus: input.latestRun?.status ?? null,
        latestRunErrorCode: input.latestRun?.errorCode ?? null,
        sourceStateFingerprint: input.fingerprint,
        terminalReason: null,
      },
      nextAction:
        "The original owner must replace the parked summary with a terminal, live, blocked, monitored, or typed waiting disposition.",
      wakePolicy: {
        type: "bounded_owner_disposition_repair",
        retryAgentId: input.issue.assigneeAgentId,
        attempt: input.attemptCount,
        maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
      },
      maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
      attemptCount: input.attemptCount,
      lastAttemptAt: new Date(),
    });
  }

  async function scheduleDispositionRepairAttempt(input: {
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    action: Awaited<ReturnType<typeof ensureDispositionRepairAction>>;
    fingerprint: string;
    attempt: number;
    legacyEpisode?: LegacyDispositionEpisode;
  }) {
    const agentId = input.issue.assigneeAgentId;
    if (!agentId) return null;
    // Preserve the initiating identity on the durable row, including while a
    // delayed repair is waiting to dispatch. Never substitute the issue owner.
    const sourceRun = input.latestRun?.id ? await db.select()
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.latestRun.id), eq(heartbeatRuns.companyId, input.issue.companyId)))
      .limit(1).then(rows => rows[0]) : null;
    const timing = dispositionRepairDelayMs(input.attempt, input.fingerprint);
    const now = new Date();
    const retryAt = new Date(now.getTime() + timing.delayMs);
    const idempotencyKey = `issue_disposition_repair:${input.issue.id}:${input.fingerprint}:${input.attempt}`;
    const context = withRecoveryContext(
      {
        issueId: input.issue.id,
        taskId: input.issue.id,
        wakeReason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
        retryReason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
        source: "issue.deliberate_wait_disposition_repair",
        executionRetryAccounting: executionRetryAccounting(sourceRun ?? {}),
        retryOfRunId: input.latestRun?.id ?? null,
        recoveryActionId: input.action.id,
        dispositionRepairFingerprint: input.fingerprint,
        dispositionRepairAttempt: input.attempt,
        dispositionRepairMaxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
        ...(input.legacyEpisode ? {
          legacyDispositionEpisode: { ...input.legacyEpisode, attempt: input.attempt },
          dispositionRepairSourceRunId: input.latestRun?.id ?? null,
        } : {}),
        bypassContinuationSummaryPark: true,
        dispositionRepairInstruction:
          input.legacyEpisode ? LEGACY_DISPOSITION_REPAIR_INSTRUCTION : "Revalidate the issue and replace the invalid parked summary with a durable disposition. Continue productive work when appropriate.",
      },
      "normal_model",
    );

    const findScheduledRun = () =>
      db
        .select({ run: heartbeatRuns })
        .from(agentWakeupRequests)
        .innerJoin(
          heartbeatRuns,
          eq(heartbeatRuns.id, agentWakeupRequests.runId),
        )
        .where(
          and(
            eq(agentWakeupRequests.companyId, input.issue.companyId),
            eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
            sql`${agentWakeupRequests.status} <> 'skipped'`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0]?.run ?? null);

    let scheduledRun = await findScheduledRun();
    let created = false;
    if (!scheduledRun) {
      try {
        if (timing.delayMs === 0) {
          const enqueuedRun = await deps.enqueueWakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
            idempotencyKey,
            payload: withRecoveryContext(
              {
                issueId: input.issue.id,
                retryOfRunId: input.latestRun?.id ?? null,
                recoveryActionId: input.action.id,
                dispositionRepairFingerprint: input.fingerprint,
                dispositionRepairAttempt: input.attempt,
                bypassContinuationSummaryPark: true,
              },
              "normal_model",
            ),
            requestedByActorType: "system",
            requestedByActorId: null,
            contextSnapshot: context,
            ...(input.legacyEpisode ? { issueStateGuard: { statuses: [input.issue.status], assigneeAgentId: agentId } } : {}),
          });
          scheduledRun = enqueuedRun ?? (await findScheduledRun());
          created = Boolean(enqueuedRun);
        } else {
          const deferredRun = await db.transaction(async (tx) => {
            // Match restore's issue lock through both receipt and run insertion.
            // The sweep's earlier snapshot can become stale while restore commits.
            const [currentIssue] = await tx
              .select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status })
              .from(issues)
              .where(and(eq(issues.companyId, input.issue.companyId), eq(issues.id, input.issue.id)))
              .for("update");
            if (
              !currentIssue ||
              currentIssue.assigneeAgentId !== agentId ||
              currentIssue.status === "done" ||
              currentIssue.status === "cancelled"
            ) return null;
            await notifyScheduledRetryDispatch(tx, { companyId: input.issue.companyId, issueId: input.issue.id });
            const wakeup = await tx
              .insert(agentWakeupRequests)
              .values({
                companyId: input.issue.companyId,
                agentId,
                source: "automation",
                triggerDetail: "system",
                reason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
                payload: withRecoveryContext(
                  {
                    issueId: input.issue.id,
                    retryOfRunId: input.latestRun?.id ?? null,
                    recoveryActionId: input.action.id,
                    dispositionRepairFingerprint: input.fingerprint,
                    dispositionRepairAttempt: input.attempt,
                    bypassContinuationSummaryPark: true,
                  },
                  "normal_model",
                ),
                status: "queued",
                requestedByActorType: "system",
                requestedByActorId: null,
                idempotencyKey,
                updatedAt: now,
              })
              .returning()
              .then((rows) => rows[0]!);
            const run = await lockIssueForLiveRunInsert(tx, input.issue.companyId, input.issue.id, (issueLock) => insertLiveRun(tx, { kind: "issue-lock", token: issueLock }, {
                companyId: input.issue.companyId,
                agentId,
                invocationSource: "automation",
                triggerDetail: "system",
                status: "scheduled_retry",
                wakeupRequestId: wakeup.id,
                retryOfRunId: input.latestRun?.id ?? null,
                scheduledRetryAt: retryAt,
                scheduledRetryAttempt: input.attempt,
                scheduledRetryReason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
                responsibleUserId: sourceRun?.responsibleUserId ?? null,
                contextSnapshot: context,
                updatedAt: now,
            }));
            await tx
              .update(agentWakeupRequests)
              .set({ runId: run.id, updatedAt: now })
              .where(eq(agentWakeupRequests.id, wakeup.id));
            return run;
          });
          if (!deferredRun) return null;
          scheduledRun = deferredRun;
          created = true;
        }
      } catch (error) {
        if (!isUniqueViolation(error, DISPOSITION_REPAIR_IDEMPOTENCY_INDEX))
          throw error;
        const winningRun = await findScheduledRun();
        if (!winningRun) throw error;
        scheduledRun = winningRun;
      }
    }

    if (!scheduledRun) return null;

    await db
      .update(issueRecoveryActions)
      .set({
        attemptCount: input.attempt,
        wakePolicy: {
          type: "bounded_owner_disposition_repair",
          retryAgentId: agentId,
          attempt: input.attempt,
          maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
          baseBackoffMs: timing.baseDelayMs,
          jitterMs: timing.jitterMs,
          retryAt: retryAt.toISOString(),
          scheduledRunId: scheduledRun.id,
        },
        timeoutAt: retryAt,
        lastAttemptAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(issueRecoveryActions.id, input.action.id),
          eq(issueRecoveryActions.companyId, input.issue.companyId),
          // A fast successor can reserve the next slot before enqueue returns.
          // An older scheduler must not rewind its ledger or resurrect a wait.
          eq(issueRecoveryActions.status, "active"),
          eq(issueRecoveryActions.ownerType, "agent"),
          eq(issueRecoveryActions.fingerprint, input.fingerprint),
          sql`${issueRecoveryActions.attemptCount} <= ${input.attempt}`,
        ),
      );

    if (created) {
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: "system",
        actorId: "recovery",
        agentId: null,
        runId: input.latestRun?.id ?? null,
        action: "issue.disposition_repair_scheduled",
        entityType: "issue_recovery_action",
        entityId: input.action.id,
        details: {
          sourceIssueId: input.issue.id,
          sourceIdentifier: input.issue.identifier,
          ownerAgentId: agentId,
          sourceStateFingerprint: input.fingerprint,
          attempt: input.attempt,
          maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
          baseBackoffMs: timing.baseDelayMs,
          jitterMs: timing.jitterMs,
          retryAt: retryAt.toISOString(),
          scheduledRunId: scheduledRun.id,
        },
      });
    }

    return scheduledRun;
  }

  // Every producer of a recovery-action run writes `issueId` equal to the
  // action's source issue. The `issueId` predicate lets the planner use the
  // (company, ctx issueId, created_at) index. Without it, the scan reads every
  // company run and detoasts each `context_snapshot` to test recoveryActionId.
  async function latestRecoveryActionRun(
    action: typeof issueRecoveryActions.$inferSelect,
  ) {
    return db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, action.companyId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${action.sourceIssueId}`,
          sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' = ${action.id}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  type ActiveRecoveryRowDisposition =
    | { kind: "skip" }
    | { kind: "ignore" }
    | { kind: "terminal" }
    | {
        kind: "reconcile";
        wakePolicy: Record<string, unknown>;
        wakePolicyType: string | null;
      };

  function classifyActiveRecoveryRow(
    action: typeof issueRecoveryActions.$inferSelect,
    issueStatus: string,
  ): ActiveRecoveryRowDisposition {
    if (action.cause === OWNER_UNPROVABLE_CAUSE) return { kind: "skip" };
    if (issueStatus === "done" || issueStatus === "cancelled") return { kind: "terminal" };
    const wakePolicy = parseObject(action.wakePolicy);
    const wakePolicyType = readNonEmptyString(wakePolicy.type);
    if (
      wakePolicyType !== "bounded_recovery_owner" &&
      wakePolicyType !== "bounded_owner_disposition_repair" &&
      action.ownerType !== "board"
    ) {
      return { kind: "ignore" };
    }
    if (
      requiresExecutionReconciliation(action.cause) ||
      isNativeWorkspaceExportRepairCause(action.cause) ||
      action.cause === "native_workspace_finalization_owner_unverified" ||
      action.cause === "native_workspace_sync_out_unsafe_archive"
    ) {
      return { kind: "skip" };
    }
    return { kind: "reconcile", wakePolicy, wakePolicyType };
  }

  // The undispatchable_assignee condition clears only when the assignee stops
  // being a pull-only adapter agent. A heartbeat run or queued wakeup on the
  // source issue owned by that same pull-only assignee is NOT evidence the card
  // became dispatchable (a process-adapter agent can never be woken), so the
  // execution-path predicate above must not be trusted for this kind.
  async function sourceAssigneeIsStillPullOnly(issue: Pick<typeof issues.$inferSelect, "assigneeAgentId">) {
    if (!issue.assigneeAgentId) return false;
    const [assignee] = await db
      .select({ adapterType: agents.adapterType })
      .from(agents)
      .where(eq(agents.id, issue.assigneeAgentId));
    return !!assignee && isPullOnlyAdapterType(assignee.adapterType);
  }


  async function reconcileActiveRecoveryActions(opts?: { companyId?: string }) {
    // A blocked subtask that an older release bound to a relative's held
    // workspace moves to its own workspace and continues (its board escalation
    // is an active recovery action, so this company-scoped sweep reaches it).
    const rehome = await rehomeStrandedLegacyWorkspaceTasks(db, deps.enqueueWakeup, {
      companyId: opts?.companyId,
      skipPendingWakes: true,
    })
      .catch(error => { logger.warn({ err: error }, "Legacy shared-workspace rehome deferred to the next sweep"); return null; });
    // A task whose runs failed setup only because an earlier run held its own
    // workspace continues once that hold settles (its board escalation is an
    // active recovery action, so this company-scoped sweep reaches it).
    // Both passes share the identical `active/escalated` `setup_failed` candidate
    // predicate, so skip the second scan when the first found zero candidates.
    const releasedWriter = rehome && rehome.candidateCount === 0
      ? { continued: [], nextWakeRetryAt: null }
      : await continueTasksAfterWorkspaceWriterReleased(db, deps.enqueueWakeup, {
          companyId: opts?.companyId,
          skipPendingWakes: true,
        })
          .catch(error => { logger.warn({ err: error }, "Released-writer continuation deferred to the next sweep"); return null; });
    // Deliver any pending recovery wakes across both keys in a single scan of
    // resolved `issue_recovery_actions` instead of four separate scans.
    const pendingWakeRetryAt = deps.enqueueWakeup
      ? await deliverPendingRecoveryWakesForKinds(
          db,
          deps.enqueueWakeup,
          { companyId: opts?.companyId },
          [REHOME_RECOVERY_WAKE, RELEASED_WRITER_RECOVERY_WAKE],
        ).catch(error => {
          logger.warn({ err: error }, "Pending recovery wake delivery deferred to the next sweep");
          return Date.now() + 60_000;
        })
      : null;
    const rows = await db
      .select({
        action: issueRecoveryActions,
        issue: { ...dispositionRepairIssueFields, projectWorkspaceId: issues.projectWorkspaceId },
      })
      .from(issueRecoveryActions)
      .innerJoin(
        issues,
        and(
          eq(issues.id, issueRecoveryActions.sourceIssueId),
          eq(issues.companyId, issueRecoveryActions.companyId),
        ),
      )
      .where(and(sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
        opts?.companyId ? eq(issueRecoveryActions.companyId, opts.companyId) : undefined));

    const classifiedRows = rows.map((row) => ({
      ...row,
      disposition: classifyActiveRecoveryRow(row.action, row.issue.status),
    }));
    const readinessByActionId = await readActiveRecoveryReadinessBatch(
      db,
      classifiedRows
        .filter((row) => row.disposition.kind === "reconcile")
        .map(({ action, issue }) => ({
          actionId: action.id,
          companyId: action.companyId,
          issueId: issue.id,
        })),
    );

    let sourceBlockRetryAt: number | null = null;
    const result = {
      requeued: 0,
      escalated: 0,
      resolved: 0,
      skipped: 0,
      issueIds: [] as string[],
    };
    for (const { action, issue, disposition } of classifiedRows) {
      if (action.cause === OWNER_UNPROVABLE_CAUSE) {
        result.skipped += 1;
        continue;
      }
      try {
      if (await hasUnverifiedNativeWorkspaceFinalizationOwner(db, action)) {
        result.skipped += 1;
        continue;
      }
      if (disposition.kind === "terminal") {
        const systemRecoveryState = readNonEmptyString(
          parseObject(parseObject(action.evidence).systemRecovery).state,
        );
        if (systemRecoveryState && ["scheduled", "running", "awaiting_evidence"].includes(systemRecoveryState)) {
          result.skipped += 1;
          continue;
        }
        const resolved = await recoveryActionsSvc.resolveActiveForIssue({
          companyId: action.companyId,
          sourceIssueId: action.sourceIssueId,
          actionId: action.id,
          status: "resolved",
          outcome: "restored",
          resolutionNote: SOURCE_TERMINAL_RESOLUTION,
          sourceTerminal: true,
        });
        if (resolved) {
          result.resolved += 1;
          result.issueIds.push(issue.id);
        }
        continue;
      }
      if (disposition.kind === "ignore") {
        continue;
      }
      if (disposition.kind === "skip") {
        result.skipped += 1;
        continue;
      }

      const { wakePolicy, wakePolicyType } = disposition;
      const readiness = readinessByActionId.get(action.id);
      if (!readiness) {
        throw new Error(`recovery: missing batched readiness state for action ${action.id}`);
      }
      const sourceState = resolveDispositionRepairDurableWaitingState(issue, readiness);
      const healthyChildren = readiness.hasOpenChild
        ? await healthyOpenChildIssues(issue)
        : [];
      const hasNewSourcePath = readiness.hasNewSourcePath;
      // A pull-only assignee's own run/wake does not prove that the condition cleared.
      const effectiveNewSourcePath =
        action.kind === UNDISPATCHABLE_ASSIGNEE_RECOVERY_KIND && hasNewSourcePath
          ? !(await sourceAssigneeIsStillPullOnly(issue))
          : hasNewSourcePath;
      const durablePathRestored =
        action.ownerType !== "board" && sourceState.hasDurableWaitingPath;
      if (
        durablePathRestored ||
        healthyChildren.length > 0 ||
        effectiveNewSourcePath
      ) {
        let cyclicChildBlockersSkipped = false;
        if (healthyChildren.length > 0 && !sourceState.hasDurableWaitingPath) {
          // Existing source -> child paths make a new child -> source blocker a cycle.
          const relations = await db
            .select({ blockerId: issueRelations.issueId, blockedId: issueRelations.relatedIssueId })
            .from(issueRelations)
            .where(and(eq(issueRelations.companyId, issue.companyId), eq(issueRelations.type, "blocks")));
          const dependents = new Map<string, string[]>();
          for (const relation of relations) {
            const list = dependents.get(relation.blockerId) ?? [];
            list.push(relation.blockedId);
            dependents.set(relation.blockerId, list);
          }
          const reachable = new Set<string>();
          const queue = [issue.id];
          for (let cursor = 0; cursor < queue.length; cursor += 1) {
            for (const dependent of dependents.get(queue[cursor]) ?? []) {
              if (reachable.has(dependent)) continue;
              reachable.add(dependent);
              queue.push(dependent);
            }
          }
          const safeChildren = healthyChildren.filter((child) => !reachable.has(child.id));
          cyclicChildBlockersSkipped = safeChildren.length !== healthyChildren.length;
          if (safeChildren.length === 0 && action.ownerType !== "board") {
            result.skipped += 1;
            sourceBlockRetryAt ??= Date.now() + SOURCE_BLOCK_UPDATE_RETRY_MS;
            continue;
          }
          if (safeChildren.length > 0) {
            try {
              const blockerWriteAllowed = await db.transaction(async (tx) => {
                const [source] = await tx
                  .select({ id: issues.id, status: issues.status })
                  .from(issues)
                  .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)))
                  .for("update");
                const runner = tx as unknown as Db;
                if (!source || source.status === "done" || source.status === "cancelled" ||
                  await isRecoveryActionBoardParked(runner, issue.companyId, action.id)) return false;
                const currentBlockerIds = await existingUnresolvedBlockerIssueIds(issue.companyId, issue.id, runner);
                await issueService(runner).update(issue.id, {
                  status: "blocked",
                  blockedByIssueIds: [...new Set([...currentBlockerIds, ...safeChildren.map((child) => child.id)])],
                }, runner);
                return true;
              });
              if (!blockerWriteAllowed) {
                result.skipped += 1;
                continue;
              }
            } catch (err) {
              logger.warn(
                { err, issueId: issue.id, actionId: action.id },
                "recovery: cannot block source on its children, skipping",
              );
              result.skipped += 1;
              sourceBlockRetryAt ??= Date.now() + SOURCE_BLOCK_UPDATE_RETRY_MS;
              continue;
            }
          }
        }
        const resolved = await recoveryActionsSvc.resolveActiveForIssue({
          companyId: action.companyId,
          sourceIssueId: action.sourceIssueId,
          actionId: action.id,
          status: "resolved",
          outcome: "restored",
          resolutionNote: (durablePathRestored
            ? `durable_path_restored:${sourceState.durablePathReason ?? "unknown"}`
            : healthyChildren.length > 0
              ? "durable_path_restored:healthy_child"
              : "new_source_execution_path") +
          (cyclicChildBlockersSkipped ? ";skipped_cyclic_child_blockers" : ""),
        });
        if (resolved) {
          result.resolved += 1;
          result.issueIds.push(issue.id);
        }
        continue;
      }

      if (wakePolicyType === "bounded_owner_disposition_repair") {
        if (
          await isAutomaticRecoverySuppressedByPauseHold(
            db,
            issue.companyId,
            issue.id,
            treeControlSvc,
          )
        ) {
          result.skipped += 1;
          continue;
        }

        const latestRun = await latestRecoveryActionRun(action);
        const persistedAttempt = Math.max(
          action.attemptCount,
          Math.max(
            0,
            Math.floor(asNumber(wakePolicy.attempt, action.attemptCount)),
          ),
        );
        const outcome = await reconcileDispositionRepair(issue, latestRun, {
          historicalAttemptCount: persistedAttempt,
        });
        if (outcome === "queued") {
          result.requeued += 1;
          result.issueIds.push(issue.id);
        } else if (outcome === "escalated") {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        continue;
      }

      if (action.ownerType === "board") continue;

      // Legacy takeover actions remain readable and resolvable, but recovery no
      // longer schedules another agent-owned wake for them.
      result.skipped += 1;
      } catch (err) {
        logger.error(
          { err, actionId: action.id, companyId: action.companyId },
          "active recovery action reconciliation failed; skipping action",
        );
        result.skipped += 1;
      }
    }
    // A child or blocker stalled on a board-owned action: tell whoever waits on it, once per stall.
    const stalls = await wakeWaitersOfStalledIssues(db, deps.enqueueWakeup as BlockerStallWakeup, { companyId: opts?.companyId });
    // A failed delivery is reported so the recovery worker retries this pass.
    // The earliest owed wake of a moved legacy subtask is a deadline of this pass too.
    const retryAts = [stalls.retryAt, pendingWakeRetryAt, rehome?.nextWakeRetryAt, releasedWriter?.nextWakeRetryAt, sourceBlockRetryAt].filter((at): at is number => typeof at === "number");
    return { ...result, blockerStallWakes: stalls.woken, blockerStallWakeFailures: stalls.failed,
      blockerStallRetryAt: retryAts.length ? Math.min(...retryAts) : null };
  }

  async function escalateDispositionRepair(input: {
    issue: RecoveryIssue;
    latestRun: LatestIssueRun;
    fingerprint: string;
    attemptCount: number;
    terminalReason: string;
    legacyEpisode?: LegacyDispositionEpisode;
  }) {
    const action = await ensureDispositionRepairAction({
      issue: input.issue,
      latestRun: input.latestRun,
      fingerprint: input.fingerprint,
      attemptCount: input.attemptCount,
      legacyEpisode: input.legacyEpisode,
    });
    const now = new Date();
    await db
      .update(issueRecoveryActions)
      .set({
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        ownerUserId: null,
        maxAttempts: null,
        evidence: {
          ...action.evidence,
          latestRunId: input.latestRun?.id ?? null,
          latestRunStatus: input.latestRun?.status ?? null,
          latestRunErrorCode: input.latestRun?.errorCode ?? null,
          terminalReason: input.terminalReason,
          sourceAttemptCount: input.attemptCount,
          sourceMaxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
          routingPolicy: STRANDED_BOARD_ESCALATION_POLICY,
        },
        nextAction:
          action.kind === "deliberate_wait_without_target"
            ? "Choose whether to repair, retry the original owner, explicitly reassign, or resolve the source issue."
            : action.kind === "missing_disposition"
              ? "Record a valid issue disposition: mark the task done if it is, or press Retry to let the agent continue from the saved work."
              : "Restore a live execution path, fix the runtime/adapter failure, or record an intentional manual resolution. The agent stopped without saying what happens next with this task; press Retry to let the agent continue from the saved work.",
        wakePolicy: {
          type: "board_escalation",
          reason: input.terminalReason,
          preservesSourceAssignee: true,
        },
        timeoutAt: null,
        resolutionNote: input.terminalReason,
        updatedAt: now,
      })
      .where(
        and(
          eq(issueRecoveryActions.id, action.id),
          eq(issueRecoveryActions.companyId, input.issue.companyId),
        ),
      );

    const updated = await issuesSvc.update(input.issue.id, {
      status: "blocked",
    });
    if (!updated) return null;
    const sourceAssigneePreserved =
      updated.assigneeAgentId === input.issue.assigneeAgentId &&
      updated.assigneeUserId === input.issue.assigneeUserId;

    await issuesSvc.addComment(
      input.issue.id,
      [
        "Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change.",
        "",
        `- Attempts: ${input.attemptCount}/${input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS}`,
        `- Terminal reason: \`${input.terminalReason}\``,
        "- Recovery requires user input",
        "- Source ownership: unchanged; reassignment requires an explicit decision or a policy-defined serious failure.",
        "",
        "Next action: mark the task done if it is, or press Retry to let the agent continue from the saved work.",
      ].join("\n"),
      {},
      {
        authorType: "system",
        presentation: compactRecoveryPresentation(
          "Agent needs attention",
        ),
        metadata: {
          ...recoveryNoticeMetadata({
            cause: "deliberate_wait_without_target",
            latestRun: input.latestRun,
            recoveryActionId: action.id,
            previousStatus: input.issue.status,
            recoveryOwner: null,
          }),
          recovery: {
            kind: "disposition_repair_escalated",
            actionId: action.id,
            attemptCount: input.attemptCount,
            maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
            reason: input.terminalReason,
            assigneeAgentId: input.issue.assigneeAgentId,
          },
        },
      },
    );

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: input.latestRun?.id ?? null,
      action: "issue.disposition_repair_escalated",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        status: "blocked",
        previousStatus: input.issue.status,
        sourceStateFingerprint: input.fingerprint,
        attemptCount: input.attemptCount,
        maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
        terminalReason: input.terminalReason,
        recoveryActionId: action.id,
        recoveryOwnerAgentId: null,
        recoveryOwnerType: "board",
        routingPolicy: STRANDED_BOARD_ESCALATION_POLICY,
        sourceAssigneeBefore: {
          agentId: input.issue.assigneeAgentId,
          userId: input.issue.assigneeUserId,
        },
        sourceAssigneeAfter: {
          agentId: updated.assigneeAgentId,
          userId: updated.assigneeUserId,
        },
        sourceAssigneePreserved,
      },
    });
    if (!sourceAssigneePreserved) {
      logger.error(
        {
          issueId: input.issue.id,
          beforeAssigneeAgentId: input.issue.assigneeAgentId,
          afterAssigneeAgentId: updated.assigneeAgentId,
          beforeAssigneeUserId: input.issue.assigneeUserId,
          afterAssigneeUserId: updated.assigneeUserId,
        },
        "automatic disposition recovery observed a concurrent source-owner change",
      );
    }
    return updated;
  }

  async function decidePersistedLegacyContinuation(
    issue: RecoveryIssue,
    runId: string,
    state: Awaited<ReturnType<typeof collectDispositionRepairSourceState>>,
    episode: LegacyDispositionEpisode,
    dispatchRunId?: string,
  ) {
    const source = await readLegacyDispositionSource(db, { companyId: issue.companyId, issueId: issue.id, runId });
    if (source.kind === "skip") return source.decision;
    const run = source.run;
    if (!run) return { kind: "skip" as const, reason: "missing_run" };
    const context = parseObject(run.contextSnapshot);
    if ((readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId)) !== issue.id) {
      return { kind: "skip" as const, reason: "invalid_issue_binding" };
    }
    const [agent, pause, budget, stop, active, routine, goal, latest, durableWait, workspaceChildren] = await Promise.all([
      getAgent(run.agentId),
      isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id, treeControlSvc),
      isInvocationBudgetBlocked(issue, run.agentId),
      readChatControlRecoveryStop(db, { companyId: issue.companyId, issueId: issue.id, agentId: run.agentId, sourceRunId: run.id }),
      recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id),
      db.select({ id: routines.id }).from(routines).where(and(eq(routines.companyId, issue.companyId), eq(routines.parentIssueId, issue.id), eq(routines.status, "active"))).limit(1),
      db.select({ status: agentTaskSessions.goalStatus }).from(agentTaskSessions).where(and(eq(agentTaskSessions.companyId, issue.companyId), eq(agentTaskSessions.agentId, run.agentId), eq(agentTaskSessions.taskKey, issue.id))).limit(1),
      getLatestIssueRun(issue.companyId, issue.id),
      hasPersistedDurableWaitPath(issue, run),
      parseObject(context.paperclipWorkspace).mode === "shared_workspace" ? healthyOpenChildIssues(issue, true) : Promise.resolve([]),
    ]);
    const ownsRepair = active?.kind === "deliberate_wait_without_target" && active.ownerType === "agent";
    return decideLegacyContinuation({
      run, issue, agent, episode,
      gates: {
        stopped: stop.kind !== "clear" || isOperatorCancelledRun(run, run.agentId),
        paused: pause, budgetBlocked: budget,
        pendingWait: state.hasDurableWaitingPath || durableWait || parseIssueExecutionState(issue.executionState)?.status === "pending" || Boolean(issue.monitorNextCheckAt),
        activeExecution: state.hasActiveExecutionPath || latest?.id !== (dispatchRunId ?? run.id),
        ownedLifecycle: run.issueCommentStatus === "retry_queued" || run.issueCommentStatus === "retry_exhausted" ||
          Boolean(readNonEmptyString(context.goalControlRequestId)) || context.resumeSessionGoalHeartbeat === true ||
          isContextCompactionRun(context) ||
          isPluginManagedIssueLifecycle(issue) || routine.length > 0 || workspaceChildren.length > 0 ||
          Boolean(goal[0]?.status && goal[0].status !== "complete") || Boolean(active && !ownsRepair),
        conversation: Boolean(issue.conversationAgentId) || isWaitingConversation(issue),
        agentInvokable: Boolean(agent && await isAgentInvokable(agent) && isHeartbeatWakeOnDemandEnabled(agent)),
      },
    });
  }

  async function legacyRepairDispatchBlock(runId: string): Promise<string | null> {
    const [run] = await db.select(recoveryRunFields).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).limit(1);
    const context = parseObject(run?.contextSnapshot);
    if (!run || !parseObject(context.legacyDispositionEpisode).id) return null;
    if (!["queued", "running", "scheduled_retry"].includes(run.status)) return "repair_not_active";
    const episode = legacyDispositionEpisode(run);
    // Infrastructure retries retain the successful disposition source even
    // though their immediate retryOfRunId points at a failed repair attempt.
    const sourceId = readNonEmptyString(context.dispositionRepairSourceRunId) ?? readNonEmptyString(context.retryOfRunId);
    const issueId = readNonEmptyString(context.issueId);
    if (!sourceId || !issueId || episode.attempt < 1 || episode.attempt > episode.maxAttempts) return "invalid_repair_binding";
    const [source] = await db.select(recoveryRunFields).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, sourceId), eq(heartbeatRuns.companyId, run.companyId))).limit(1);
    if (!source || source.agentId !== run.agentId || legacyDispositionEpisode(source).id !== episode.id) return "invalid_repair_source";
    const [issue] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId))).limit(1);
    if (!issue) return "missing_issue";
    const state = await collectDispositionRepairSourceState(db, { issue, excludeRunId: run.id, excludeWakeupRequestId: run.wakeupRequestId ?? undefined });
    // This slot has already been reserved. Check admission for that slot rather
    // than allocating or charging another repair attempt during dispatch.
    const decision = await decidePersistedLegacyContinuation(issue, source.id, state, { ...episode, attempt: episode.attempt - 1 }, run.id);
    return decision.kind === "enqueue" ? null : decision.kind === "skip" ? decision.reason : "repair_exhausted";
  }

  async function reconcileLegacyContinuation(runId: string) {
    const [run] = await db.select(recoveryRunFields).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, runId), not(eq(heartbeatRuns.runtimeMode, "native")), eq(heartbeatRuns.status, "succeeded"),
    )).limit(1);
    if (!run || run.runtimeMode === "native" || run.status !== "succeeded") return "skipped" as const;
    const context = parseObject(run.contextSnapshot);
    const issueId = readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId);
    if (!issueId) return "skipped" as const;
    const [issue] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId))).limit(1);
    if (!issue) return "skipped" as const;
    return reconcileDispositionRepair(issue, run, { legacyEpisode: legacyDispositionEpisode(run) });
  }

  // Bounded liveness continuation (native and external-pull finalization) that
  // is exhausted ends on the card the way the legacy disposition repair does:
  // a board-owned action and `blocked`. A comment alone left the card
  // `in_progress`, so the next wake on it started a fresh chain at attempt 0
  // and the same card re-armed its assignee every few minutes.
  async function escalateExhaustedRunLivenessContinuation(input: {
    runId: string;
    attemptCount: number;
    maxAttempts: number;
    terminalReason: string;
  }) {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.runId)).limit(1);
    if (!run) return null;
    const context = parseObject(run.contextSnapshot);
    const issueId = readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId);
    if (!issueId) return null;
    const [issue] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId))).limit(1);
    if (
      !issue ||
      !["todo", "in_progress"].includes(issue.status) ||
      issue.assigneeAgentId !== run.agentId ||
      issue.assigneeUserId
    ) return null;
    return escalateDispositionRepair({
      issue,
      latestRun: run,
      fingerprint: `run_liveness_continuation_exhausted:${issue.companyId}:${issue.id}:${run.id}`,
      attemptCount: input.attemptCount,
      terminalReason: input.terminalReason,
      legacyEpisode: { id: run.id, attempt: input.attemptCount, maxAttempts: input.maxAttempts },
    });
  }

  async function reconcileDispositionRepair(
    issue: Pick<RecoveryIssue, "id" | "companyId">,
    latestRun: LatestIssueRun,
    options: { historicalAttemptCount?: number; legacyEpisode?: LegacyDispositionEpisode } = {},
  ): Promise<"queued" | "escalated" | "covered" | "skipped"> {
    const current = await db
      .select()
      .from(issues)
      .where(
        and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!current || current.status === "done" || current.status === "cancelled")
      return "skipped";

    const episode = options.legacyEpisode ?? (
      parseObject(parseObject(latestRun?.contextSnapshot).legacyDispositionEpisode).id && latestRun
        ? legacyDispositionEpisode(latestRun) : undefined
    );
    const maxAttempts = episode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS;
    const dependencyWait = episode ? null : await resolveContinuationWaitingOnReview(current);
    if (dependencyWait) {
      await resolveDispositionRepairActionAsCovered(
        current,
        "dependency_wait_created",
      );
      return "covered";
    }

    const state = await collectDispositionRepairSourceState(db, {
      issue: current,
    });
    if (episode) {
      if (!latestRun) return "skipped";
      const decision = await decidePersistedLegacyContinuation(current, latestRun.id, state, episode);
      if (decision.kind === "skip") return "skipped";
      state.fingerprint = legacyDispositionFingerprint(current.companyId, current.id, latestRun.agentId, episode.id);
    }
    if (state.hasActiveExecutionPath) return "skipped";
    if (state.hasDurableWaitingPath) {
      await resolveDispositionRepairActionAsCovered(
        current,
        `durable_path_restored:${state.durablePathReason ?? "unknown"}`,
      );
      return "covered";
    }

    const ownerAgentId = current.assigneeAgentId;
    const ownerAgent = ownerAgentId ? await getAgent(ownerAgentId) : null;
    const ownerInvokable =
      ownerAgent && ownerAgent.companyId === current.companyId
        ? (await isAgentInvokable(ownerAgent)) &&
          isHeartbeatWakeOnDemandEnabled(ownerAgent)
        : false;
    const budgetBlocked = ownerAgentId
      ? await isInvocationBudgetBlocked(current, ownerAgentId)
      : true;
    const previousAttempt = readDispositionRepairAttempt(latestRun);
    const activeRepairAction = await recoveryActionsSvc.getActiveForIssue(
      current.companyId,
      current.id,
    );
    // Budget admission may wait behind another recovery worker. Read the
    // execution paths after the persisted counter so a newly reserved
    // successor cannot be mistaken for permission to schedule the next one.
    const currentState = await collectDispositionRepairSourceState(db, { issue: current });
    if (currentState.hasActiveExecutionPath || currentState.hasDurableWaitingPath) return "skipped";
    if (!episode && currentState.fingerprint !== state.fingerprint) return "skipped";
    const runAttempt =
      previousAttempt?.fingerprint === state.fingerprint
        ? previousAttempt.attempt
        : 0;
    const persistedAttempt =
      activeRepairAction?.kind === "deliberate_wait_without_target" &&
      activeRepairAction.fingerprint === state.fingerprint
        ? activeRepairAction.attemptCount
        : 0;
    // Upgrade compatibility: pre-fingerprint continuation parks already spent
    // attempts against this unchanged source state. Seed the durable counter
    // from that consecutive legacy history instead of granting five fresh
    // attempts merely because the recovery-action row did not exist yet.
    const historicalAttempt = Math.min(
      maxAttempts,
      Math.max(episode?.attempt ?? 0, Math.floor(options.historicalAttemptCount ?? 0)),
    );
    // A source run owns one successor slot. Concurrent checks must not advance
    // the counter again after another checker reserved that same successor.
    if (episode && persistedAttempt > episode.attempt) return "skipped";
    const sameFingerprintAttempt = Math.max(
      runAttempt,
      persistedAttempt,
      historicalAttempt,
    );
    if (episode && (!ownerInvokable || budgetBlocked)) return "skipped";
    if (!ownerInvokable || budgetBlocked) {
      const escalated = await escalateDispositionRepair({
        issue: current,
        latestRun,
        fingerprint: state.fingerprint,
        attemptCount: sameFingerprintAttempt,
        terminalReason: !ownerInvokable
          ? "owner_not_invokable"
          : "owner_budget_blocked",
      });
      return escalated ? "escalated" : "skipped";
    }

    if (sameFingerprintAttempt >= maxAttempts) {
      const escalated = await escalateDispositionRepair({
        issue: current,
        latestRun,
        fingerprint: state.fingerprint,
        attemptCount: sameFingerprintAttempt,
        terminalReason: "unchanged_source_state_exhausted",
        legacyEpisode: episode,
      });
      return escalated ? "escalated" : "skipped";
    }

    const nextAttempt = sameFingerprintAttempt + 1;
    const action = await ensureDispositionRepairAction({
      issue: current,
      latestRun,
      fingerprint: state.fingerprint,
      attemptCount: sameFingerprintAttempt,
      legacyEpisode: episode,
    });
    const scheduled = await scheduleDispositionRepairAttempt({
      issue: current,
      latestRun,
      action,
      fingerprint: state.fingerprint,
      attempt: nextAttempt,
      legacyEpisode: episode,
    });
    if (!scheduled && episode) {
      // Admission can reject a stale snapshot under the issue lock. An empty
      // repair action must not subsequently cause escalation.
      await recoveryActionsSvc.resolveActiveForIssue({
        companyId: current.companyId, sourceIssueId: current.id, actionId: action.id,
        status: "cancelled", outcome: "cancelled", resolutionNote: "repair_admission_rejected",
      });
    }
    return scheduled ? "queued" : "skipped";
  }

  async function escalateStrandedAssignedIssue(input: {
    issue: RecoveryIssue;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
    comment?: string;
    notice?: StrandedRecoveryNoticeSeed | null;
    recoveryCause?: StrandedRecoveryCause;
    recoveryOwnerAgentId?: string | null;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
    agentInvokability?: AgentInvokability | null;
    boardEscalation?: boolean;
  }) {
    if (await isAutomaticRecoverySuppressedByPauseHold(db, input.issue.companyId, input.issue.id, treeControlSvc)) return null;
    const publications: ActivityPublication[] = [];
    const postCommitActions: IssuePostCommitAction[] = [];
    const ownerFollowUps: StrandedEscalationOwnerFollowUp[] = [];
    // Owner routing reads agents and write grants through the pool. Resolve it
    // before taking the issue-row lock so the escalation holds one connection.
    const routing = await resolveStrandedRecoveryRouting({
      issue: input.issue,
      latestRun: input.latestRun,
      recoveryCause: resolveStrandedRecoveryCause(input.latestRun, input.recoveryCause),
      preferredOwnerAgentId: input.recoveryOwnerAgentId,
    });
    const updated = await db.transaction(async (tx) => {
      // Recovery observes candidates before asynchronous policy checks. Serialize
      // its effects with operator decisions; a stale observation grants no new
      // authority to block, assign, or create a recovery action for this task.
      const current = await tx.select().from(issues).where(and(
        eq(issues.companyId, input.issue.companyId),
        eq(issues.id, input.issue.id),
      )).for("update").limit(1).then((rows) => rows[0] ?? null);
      if (!current || current.hiddenAt
        || current.status !== input.issue.status
        || ["done", "cancelled"].includes(current.status)
        || current.statusVersion !== input.issue.statusVersion
        || current.lastStatusDecisionId !== input.issue.lastStatusDecisionId
        || current.assigneeAgentId !== input.issue.assigneeAgentId
        || current.assigneeUserId !== input.issue.assigneeUserId
        || current.executionRunId !== input.issue.executionRunId
        || current.checkoutRunId !== input.issue.checkoutRunId
        || current.executionAgentNameKey !== input.issue.executionAgentNameKey
        || current.updatedAt.getTime() !== input.issue.updatedAt.getTime()) {
        return null;
      }

      if (input.latestRun && await projectGitAuthorizationService(tx as unknown as Db).hasAcceptedPreparationAuthorization(
        current.companyId, current.id, input.latestRun)) return null;

      if (input.recoveryCause === "configuration_incomplete" && input.latestRun) {
        const [restored] = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, current.companyId),
          eq(issueRecoveryActions.sourceIssueId, current.id),
          eq(issueRecoveryActions.cause, "configuration_incomplete"),
          eq(issueRecoveryActions.status, "resolved"),
          eq(issueRecoveryActions.outcome, "restored"),
          sql`${issueRecoveryActions.evidence}->>'latestRunId' = ${input.latestRun.id}`,
        )).limit(1);
        if (restored) return null;
      }

      return applyStrandedAssignedIssueEscalation(input, tx, publications, postCommitActions, ownerFollowUps, routing);
    });
    if (updated) {
      for (const publication of publications) publishActivity(publication);
      await executeIssuePostCommitActions(db, postCommitActions);
      // The recovery-owner wake and the same-assignee re-block run only after
      // the escalation commits: enqueueing on the pool while the issue row lock
      // is held can deadlock, and a wake must not land for a rolled-back escalation.
      for (const followUp of ownerFollowUps) {
        const reblocked = await wakeStrandedRecoveryOwner(input, followUp);
        if (reblocked) return reblocked;
      }
    }
    return updated;
  }

  type StrandedEscalationOwnerFollowUp = {
    recoveryAction: IssueRecoveryAction;
    recoveryCause: StrandedRecoveryCause;
    escalationSource: string;
  };

  async function wakeStrandedRecoveryOwner(
    input: Parameters<typeof escalateStrandedAssignedIssue>[0],
    { recoveryAction, recoveryCause, escalationSource }: StrandedEscalationOwnerFollowUp,
  ) {
    // Fold 2c / D12 + SUP-16538: the same-agent refusal suppression is applied inside
    // enqueueSourceScopedStrandedRecoveryWake (keyed on latestRun.errorCode) so this escalation
    // path and the stale-action sweep share one predicate. See
    // ownerWakeWouldRedispatchRefusedAgent. The recovery action and the blocked status still stand.
    await enqueueSourceScopedStrandedRecoveryWake({
      action: recoveryAction,
      issue: input.issue,
      latestRun: input.latestRun,
      recoveryCause,
    });

    if (!recoveryAction.ownerAgentId || recoveryAction.ownerAgentId !== input.issue.assigneeAgentId) return null;
    const [currentIssue] = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(eq(issues.id, input.issue.id))
      .limit(1);
    if (
      !currentIssue ||
      (currentIssue.status === "blocked" &&
        currentIssue.assigneeAgentId === recoveryAction.ownerAgentId)
    ) {
      return null;
    }
    return db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const [latest] = await tx.select().from(issues)
        .where(and(eq(issues.id, input.issue.id), eq(issues.companyId, input.issue.companyId)))
        .for("update").limit(1);
      if (!latest) return null;
      const nextAssigneeAgentId = await resolveRecoveryReassignedAssignee(latest, recoveryAction.ownerAgentId, txDb);
      return blockIssueWithUnresolvedBlockers(db, latest, {
        source: escalationSource,
        previousStatus: input.previousStatus,
        extraUpdate: nextAssigneeAgentId === latest.assigneeAgentId
          ? {}
          : { assigneeAgentId: nextAssigneeAgentId },
        tx: txDb,
      });
    });
  }

  async function applyStrandedAssignedIssueEscalation(
    input: Parameters<typeof escalateStrandedAssignedIssue>[0],
    tx: DbTransaction,
    publications: ActivityPublication[],
    postCommitActions: IssuePostCommitAction[],
    ownerFollowUps: StrandedEscalationOwnerFollowUp[],
    routing: StrandedRecoveryRouting,
  ) {
    // Bind implicit settings and policy reads to the held connection as well.
    const transactionIssuesSvc = issueService(tx as unknown as Db);
    if (isStrandedIssueRecoveryIssue(input.issue)) {
      return escalateStrandedRecoveryIssueInPlace({
        issue: input.issue,
        previousStatus: input.previousStatus,
        latestRun: input.latestRun,
      }, { tx, publications, postCommitActions });
    }

    const recoveryCause = resolveStrandedRecoveryCause(input.latestRun, input.recoveryCause);
    const escalationSource = input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
      ? "recovery.reconcile_successful_run_handoff_missing_state"
      : input.recoveryCause === "workspace_validation_failed"
        ? "recovery.reconcile_workspace_validation_failed"
      : input.recoveryCause === "configuration_incomplete"
        ? "recovery.reconcile_configuration_incomplete"
      : input.recoveryCause === "execution_review_participant_recovery"
        ? "recovery.reconcile_execution_review_participant"
      : input.recoveryCause === "opencode_db_growth_limit"
        ? "recovery.reconcile_opencode_db_growth_limit"
      : input.recoveryCause === "stillborn_assigned_backlog"
        ? "recovery.reconcile_stillborn_assigned_backlog"
      : "recovery.reconcile_stranded_assigned_issue";
    // The action is created on this transaction, which already holds the
    // issue-row lock: its source foreign key check would deadlock on a second connection.
    const routedAction = await ensureSourceScopedStrandedRecoveryAction({
      issue: input.issue,
      previousStatus: input.previousStatus,
      latestRun: input.latestRun,
      recoveryCause,
      recoveryOwnerAgentId: input.recoveryOwnerAgentId,
      successfulRunHandoffEvidence: input.successfulRunHandoffEvidence,
      agentInvokability: input.agentInvokability,
      boardEscalation: input.boardEscalation,
      routing,
    }, tx);
    if (await isRecoveryActionBoardParked(tx as unknown as Db, input.issue.companyId, routedAction.id)) return null;
    // Recheck the stage and assignee under the issue-row lock the caller already
    // holds. A concurrent transition into review cannot be displaced by the
    // earlier sweep snapshot, and a terminal card is never re-parked.
    const [current] = await tx.select().from(issues)
      .where(and(eq(issues.id, input.issue.id), eq(issues.companyId, input.issue.companyId)))
      .for("update").limit(1);
    if (!current) return null;
    if (current.status === "done" || current.status === "cancelled") {
      logger.info(
        {
          issueId: current.id,
          identifier: current.identifier,
          status: current.status,
          previousStatus: input.previousStatus,
        },
        "skipping stranded assigned escalation: issue is already terminal",
      );
      return null;
    }
    if (await isRecoveryActionBoardParked(tx as unknown as Db, current.companyId, routedAction.id)) return null;
    const pendingState = parseIssueExecutionState(current.executionState);
    const pendingParticipant = pendingState?.currentParticipant;
    // The board may have restored this participant while the stale quota
    // snapshot waited for the issue lock. Do not replace its stage with a
    // recovery park or leave a newly minted action blocking the review.
    if (recoveryCause === "provider_quota" &&
      pendingState?.status === "pending" &&
      current.assigneeAgentId !== input.issue.assigneeAgentId &&
      pendingParticipant?.type === "agent" &&
      pendingParticipant.agentId === current.assigneeAgentId) {
      await issueRecoveryActionService(tx as unknown as Db).resolveActiveForIssue({
        companyId: current.companyId,
        sourceIssueId: current.id,
        actionId: routedAction.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote: "participant_restored_during_quota_escalation",
      });
      return null;
    }
    const participantAgent = pendingParticipant?.type === "agent" &&
      pendingParticipant.agentId &&
      pendingParticipant.agentId === current.assigneeAgentId
      ? await getAgent(pendingParticipant.agentId, tx)
      : null;
    const boardOnlyPendingParticipant =
      wouldDisplacePendingStageParticipant({
        executionState: current.executionState,
        currentAssigneeAgentId: current.assigneeAgentId,
        candidateAgentId: routedAction.ownerAgentId ?? "__recovery_owner__",
      }) &&
      (!participantAgent ||
        !isAgentStatusInvokable(participantAgent.status) ||
        !(await isAgentInvokable(participantAgent, tx as unknown as Db)) ||
        (await isInvocationBudgetBlocked(current, participantAgent.id, budgetService(tx as unknown as Db))) ||
        (await hasConsecutiveWakeFailuresForAgent(participantAgent.id, RECOVERY_BOUNCE_CONSECUTIVE_WAKE_FAILURES, tx as unknown as Db)));
    let recoveryAction = routedAction;
    if (boardOnlyPendingParticipant) {
      // A participant that cannot run cannot complete its pending stage.
      // Even an authorized replacement worker cannot decide that stage on
      // behalf of the participant; require explicit board repair instead.
      const [boardAction] = await tx.update(issueRecoveryActions).set({
        ownerType: "board",
        ownerAgentId: null,
        wakePolicy: { type: "board_escalation", reason: "pending_participant_unavailable" },
        nextAction: `${recoveryAction.nextAction} The pending participant is unavailable. Restore or replace the participant and re-arm the stage, or reset the workflow on the board.`,
        evidence: {
          ...recoveryAction.evidence,
          routingPolicy: STRANDED_BOARD_ESCALATION_POLICY,
          routingFallbackReason: "pending_participant_unavailable",
        },
        updatedAt: new Date(),
      }).where(and(
        eq(issueRecoveryActions.id, recoveryAction.id),
        eq(issueRecoveryActions.companyId, current.companyId),
        inArray(issueRecoveryActions.status, ["active", "escalated"]),
      )).returning();
      if (!boardAction) return null;
      recoveryAction = {
        ...recoveryAction, ownerType: "board", ownerAgentId: null,
        wakePolicy: boardAction.wakePolicy, nextAction: boardAction.nextAction,
        evidence: boardAction.evidence,
      };
    }
    const nextAssigneeAgentId = await resolveRecoveryReassignedAssignee(current, recoveryAction.ownerAgentId, tx as unknown as Db);
    const updated = await blockIssueWithUnresolvedBlockers(db, current, {
      source: escalationSource,
      previousStatus: input.previousStatus,
      // An unchanged assignee must not be validated again: the participant
      // may be terminated or paused, but the board still needs the blocked card.
      extraUpdate: nextAssigneeAgentId === current.assigneeAgentId
        ? {}
        : { assigneeAgentId: nextAssigneeAgentId },
      tx: tx as unknown as Db,
      publications,
      postCommitActions,
    });
    if (!updated) return null;
    const executionBlocker = await getExecutionBlocker(tx as unknown as Db, input.issue.companyId, input.issue.id);
    const retryOffered = !(executionBlocker && executionBlocker.canRetry === false);
    if (!retryOffered && /\bretry\b/i.test(recoveryAction.nextAction ?? "")) {
      recoveryAction.nextAction = withoutRetryInstruction(recoveryAction.nextAction!);
      await tx.update(issueRecoveryActions).set({ nextAction: recoveryAction.nextAction })
        .where(and(eq(issueRecoveryActions.companyId, input.issue.companyId), eq(issueRecoveryActions.id, recoveryAction.id)));
    }
    const isProviderQuotaWait =
      recoveryCause === "provider_quota" &&
      !recoveryAction.ownerAgentId &&
      Boolean(recoveryAction.returnOwnerAgentId);
    if (isProviderQuotaWait && recoveryAction.returnOwnerAgentId) {
      await ensureProviderQuotaWaitRecoveryMonitor({
        issue: current,
        latestRun: input.latestRun,
        actionId: recoveryAction.id,
        agentId: recoveryAction.returnOwnerAgentId,
      }, tx);
    }
    const blockerIds = await existingUnresolvedBlockerIssueIds(
      input.issue.companyId,
      input.issue.id,
      tx,
    );
    if (isProviderQuotaWait) return updated;
    const sourceAssigneePreserved =
      updated.assigneeAgentId === current.assigneeAgentId &&
      updated.assigneeUserId === current.assigneeUserId;

    const recoveryOwner = recoveryAction.ownerAgentId
      ? await getAgent(recoveryAction.ownerAgentId, tx)
      : null;
    const sourceAssignee = input.issue.assigneeAgentId
      ? await getAgent(input.issue.assigneeAgentId, tx)
      : null;
    let notice: SuccessfulRunHandoffNotice | null = null;
    if (
      input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON &&
      input.successfulRunHandoffEvidence
    ) {
      const [sourceRun] = input.successfulRunHandoffEvidence.sourceRunId
        ? await tx
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
              agentId: heartbeatRuns.agentId,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(
                  heartbeatRuns.id,
                  input.successfulRunHandoffEvidence.sourceRunId,
                ),
                eq(heartbeatRuns.companyId, input.issue.companyId),
              ),
            )
            .limit(1)
        : [];
      notice = buildSuccessfulRunHandoffExhaustedNotice({
        issue: input.issue,
        sourceRun: sourceRun ?? null,
        correctiveRun: input.latestRun
          ? {
              id: input.latestRun.id,
              status: input.latestRun.status,
              agentId: input.latestRun.agentId,
            }
          : null,
        sourceAssignee,
        recoveryIssue: null,
        recoveryActionId: recoveryAction.id,
        recoveryOwner,
        latestIssueStatus: input.issue.status,
        latestHandoffRunStatus: input.latestRun?.status ?? "unknown",
        missingDisposition:
          input.successfulRunHandoffEvidence.missingDisposition,
      });
    }
    const versionFailure = isClaudeCodeVersionFailure(input.latestRun) ? describeClaudeCodeVersionFailure(input.latestRun) : null;
    const escalationNotice = buildStrandedRecoveryEscalationNotice({
      seed: versionFailure
        ? { title: "Claude Code version is incompatible", tone: "danger", body: versionFailure, nextAction: versionFailure }
        : input.notice ?? (recoveryCause === "configuration_incomplete"
          ? buildConfigurationIncompleteRecoveryNoticeSeed(readConfigurationIncompletePayload(input.latestRun))
          : undefined),
      fallbackBody: input.comment,
      recoveryCause,
      recoveryActionId: recoveryAction.id,
      retryOffered,
      continuesAutomatically: Boolean(input.latestRun) && recoveryAction.kind === STRANDED_KIND
        && recoveryAction.ownerType === "board" && input.latestRun?.agentId === input.issue.assigneeAgentId
        && strandedRunCauseIsTemporary({
          status: input.latestRun?.status ?? "",
          errorCode: input.latestRun?.errorCode ?? null,
          error: input.latestRun?.error ?? null,
          retryOfRunId: input.latestRun?.retryOfRunId ?? null,
          scheduledRetryReason: input.latestRun?.scheduledRetryReason ?? null,
          contextSnapshot: (input.latestRun?.contextSnapshot ?? null) as Record<string, unknown> | null,
          runnerProfileJson: input.latestRun?.runnerProfileJson,
          executionRecovery: (parseObject(input.latestRun?.resultJson).executionRecovery ?? null) as StrandedHoldRun["executionRecovery"],
          providerFailure: parseObject(input.latestRun?.resultJson).providerFailure,
          configurationIncomplete: parseObject(input.latestRun?.resultJson).configurationIncomplete,
          workspaceProviderFailure: parseObject(input.latestRun?.resultJson).workspaceProviderFailure,
          connectionFailure: parseObject(input.latestRun?.resultJson).connectionFailure,
        }),
      recoveryOwner:
        recoveryAction.ownerAgentId && recoveryOwner
          ? { id: recoveryOwner.id, name: recoveryOwner.name }
          : null,
      sourceRun: input.latestRun
        ? {
            id: input.latestRun.id,
            agentId: input.latestRun.agentId,
            status: input.latestRun.status,
            errorCode: input.latestRun.errorCode,
            errorSummary: summarizeRunFailureForIssueComment(input.latestRun)?.trim() ?? null,
          }
        : null,
    });

    const isSelfDeclaredRunExpiry =
      input.latestRun?.errorCode === "self_declared_run_expired";
    const shouldPostEscalationComment =
      recoveryAction.attemptCount === 1 ||
      input.recoveryCause === "workspace_validation_failed" ||
      input.recoveryCause === "configuration_incomplete" ||
      isSelfDeclaredRunExpiry;
    if (shouldPostEscalationComment) {
      const commentNotice = notice ?? escalationNotice;
      const sourceRunId = isSelfDeclaredRunExpiry ? input.latestRun?.id ?? null : null;
      const escalationCommentMarker = `Recovery action: \`${recoveryAction.id}\``;

      const lockKey = [
        "paperclip:recovery-notice",
        input.issue.companyId,
        input.issue.id,
        sourceRunId ?? recoveryAction.id,
      ].join(":");
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const hasEscalationComment = await tx
        .select({
          id: issueComments.id,
          body: issueComments.body,
          metadata: issueComments.metadata,
        })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, input.issue.companyId),
            eq(issueComments.issueId, input.issue.id),
            eq(issueComments.authorType, "system"),
            ...(sourceRunId
              ? [sql`${issueComments.metadata}->>'sourceRunId' = ${sourceRunId}`]
              : []),
          ),
        )
        .orderBy(desc(issueComments.createdAt))
        .limit(50)
        .then((rows) =>
          rows.some((row) => {
            const matchesNotice = sourceRunId
              ? row.metadata?.sourceRunId === sourceRunId
              : noticeMetadataReferencesRecoveryAction(row.metadata, recoveryAction.id) ||
                (row.body ?? "").includes(escalationCommentMarker);
            if (!matchesNotice) return false;
            // Task threads attach notices to runs. A reused incident needs
            // one notice for each failed run so its latest repair stays visible.
            return recoveryCause !== "configuration_incomplete" || !input.latestRun
              || row.metadata?.sourceRunId === input.latestRun?.id;
          }),
        );

      if (!hasEscalationComment) {
        if (notice) {
          await transactionIssuesSvc.addComment(
            input.issue.id,
            notice.body,
            {},
            {
              authorType: "system",
              presentation: notice.presentation,
              metadata: notice.metadata,
            },
            tx,
          );
        } else {
          await transactionIssuesSvc.addComment(
            input.issue.id,
            escalationNotice.body,
            {},
            {
              authorType: "system",
              presentation: escalationNotice.presentation,
              metadata: escalationNotice.metadata,
            },
            tx,
          );
        }
      }
    }

    await logActivityInTransaction(tx as unknown as Db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action:
        input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
          ? "issue.successful_run_handoff_escalated"
          : "issue.updated",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        status: "blocked",
        previousStatus: input.previousStatus,
        source: escalationSource,
        recoveryCause: input.recoveryCause ?? "stranded_assigned_issue",
        latestRunId: input.latestRun?.id ?? null,
        latestRunStatus: input.latestRun?.status ?? null,
        latestRunErrorCode: input.latestRun?.errorCode ?? null,
        recoveryActionId: recoveryAction.id,
        recoveryOwnerType: recoveryAction.ownerType,
        recoveryOwnerAgentId: recoveryAction.ownerAgentId,
        previousOwnerAgentId: recoveryAction.previousOwnerAgentId,
        returnOwnerAgentId: recoveryAction.returnOwnerAgentId,
        routingPolicy:
          parseObject(recoveryAction.evidence).routingPolicy ?? null,
        sourceAssigneeBefore: {
          agentId: input.issue.assigneeAgentId,
          userId: input.issue.assigneeUserId,
        },
        sourceAssigneeAfter: {
          agentId: updated.assigneeAgentId,
          userId: updated.assigneeUserId,
        },
        sourceAssigneePreserved,
        blockerIssueIds: blockerIds,
      },
    }, publications);
    ownerFollowUps.push({ recoveryAction, recoveryCause, escalationSource });

    return updated;
  }

  async function persistAdapterFailureRecoveryClassification(
    issue: Pick<typeof issues.$inferSelect, "id" | "companyId">,
    latestRun: NonNullable<LatestIssueRun>,
    classification: NonNullable<AdapterFailureRecoveryClassification>,
  ): Promise<NonNullable<LatestIssueRun>> {
    const classifiedRun = withAdapterFailureRecoveryClassification(
      latestRun,
      classification,
    );

    const classificationMetadata = withAdapterFailureRecoveryClassification(
      { ...latestRun, resultJson: {} }, classification,
    ).resultJson;
    const [updated] = await db.transaction(async tx => {
      await notifyChatRunMilestones(tx, { companyId: issue.companyId, issueId: issue.id });
      return tx
        .update(heartbeatRuns)
        .set({
          errorCode: classifiedRun.errorCode,
          // Classification owns retry metadata, not workspace repair receipts
          // that may have committed after this run was selected.
          resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify(classificationMetadata)}::jsonb`,
          updatedAt: new Date(),
        })
        .where(and(eq(heartbeatRuns.id, latestRun.id), eq(heartbeatRuns.companyId, issue.companyId)))
        .returning({ resultJson: heartbeatRuns.resultJson, errorCode: heartbeatRuns.errorCode });
    });

    return updated ? { ...classifiedRun, ...updated } : classifiedRun;
  }

  function withAdapterFailureRecoveryClassification(
    latestRun: NonNullable<LatestIssueRun>,
    classification: NonNullable<AdapterFailureRecoveryClassification>,
  ): NonNullable<LatestIssueRun> {
    const resultJson = parseObject(latestRun.resultJson);
    const providerQuotaMetadata =
      classification.kind === "provider_quota"
        ? {
            errorFamily: "provider_quota",
            retryNotBefore: classification.retryAt.toISOString(),
            transientRetryNotBefore: classification.retryAt.toISOString(),
            providerQuotaRetryNotBefore: classification.retryAt.toISOString(),
          }
        : { errorFamily: "configuration_incomplete" };
    const errorCode = isClaudeCodeVersionFailure(latestRun) ? latestRun.errorCode : classification.kind;

    return {
      ...latestRun,
      errorCode,
      resultJson: {
        ...resultJson,
        ...providerQuotaMetadata,
        recoveryClassification: classification.kind,
      },
    };
  }

  async function scheduleProviderQuotaRecoveryMonitor(input: {
    issue: RecoveryIssue;
    latestRun: NonNullable<LatestIssueRun>;
    classification: Extract<
      NonNullable<AdapterFailureRecoveryClassification>,
      { kind: "provider_quota" }
    >;
  }) {
    if (
      input.issue.status !== "in_progress" &&
      input.issue.status !== "in_review"
    )
      return null;

    const targetAgentId = getAdapterFailureRecoveryTargetAgentId(input.issue);
    if (!targetAgentId || input.latestRun.agentId !== targetAgentId)
      return null;

    const previousPolicy = normalizeIssueExecutionPolicy(
      input.issue.executionPolicy ?? null,
    );
    const retryTargetDescription =
      input.issue.status === "in_review"
        ? "the active review participant"
        : "the original assignee";
    const policy = {
      ...(previousPolicy ?? {
        mode: "normal" as const,
        commentRequired: true,
        stages: [],
      }),
      monitor: {
        nextCheckAt: input.classification.retryAt.toISOString(),
        notes: input.classification.parsedResetTime
          ? `Provider usage quota reached; retry ${retryTargetDescription} at the provider reset time.`
          : `Provider usage quota reached; retry ${retryTargetDescription} after the default recovery backoff.`,
        scheduledBy: "assignee" as const,
        kind: "external_service" as const,
        serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
        externalRef: input.latestRun.id,
        timeoutAt: null,
        maxAttempts: null,
        recoveryPolicy: "wake_owner" as const,
      },
    };
    const transition = applyIssueMonitorPolicyTransition({
      issue: input.issue,
      policy,
      previousPolicy,
      requestedStatus: input.issue.status,
      requestedAssigneePatch: {},
      actor: { agentId: null, userId: null },
      monitorExplicitlyUpdated: true,
    });
    const updated = await issuesSvc.update(input.issue.id, {
      ...transition.patch,
      executionPolicy: policy,
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    });
    if (!updated) return null;

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: input.latestRun.id,
      action: "issue.monitor_scheduled",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        source: "recovery.provider_quota",
        latestRunId: input.latestRun.id,
        errorCode: "provider_quota",
        nextCheckAt: input.classification.retryAt.toISOString(),
        parsedResetTime: input.classification.parsedResetTime,
        targetAgentId,
      },
    });

    return updated;
  }

  function getAdapterFailureRecoveryTargetAgentId(
    issue: RecoveryIssue,
  ) {
    if (issue.status !== "in_review") return issue.assigneeAgentId;

    const pendingExecutionState = parseIssueExecutionState(
      issue.executionState,
    );
    const participant =
      pendingExecutionState?.status === "pending"
        ? pendingExecutionState.currentParticipant
        : null;
    return participant?.type === "agent" ? participant.agentId : null;
  }

  function hasPendingRecoveryMonitor(
    issue: RecoveryIssue,
    latestRun: LatestIssueRun | null,
    now: Date,
  ) {
    if (
      !latestRun ||
      !issue.monitorNextCheckAt ||
      issue.monitorNextCheckAt.getTime() <= now.getTime()
    )
      return false;
    const monitor = parseObject(parseObject(issue.executionPolicy).monitor);
    if (!monitor) return false;
    return true;
  }

  /**
   * A person's Retry or message admitted a legacy run that a graceful shutdown
   * (an upgrade) then stopped before provider work. That person already
   * authorized the work and chose a fresh session, so the task's earlier
   * session state (an unfinished goal, a superseded native session) does not
   * own it. Offer each such task to the bounded scheduler directly; its
   * admission keeps every authorization check and creates one continuation.
   * A refusal escalates the task once with a working Retry.
   */
  async function resumeShutdownStoppedRetryPreparations(
    candidates: RecoveryIssue[],
    result: { continuationRequeued: number; escalated: number; issueIds: string[] },
    onDeferredDeadline?: (at: number) => void,
  ) {
    const handled = new Set<string>();
    const waiting = candidates.filter(issue => issue.status === "in_progress" && issue.assigneeAgentId
      && !issue.executionRunId && !issue.conversationAgentId && issue.originKind !== "chat_channel");
    if (!waiting.length) return handled;
    const stopped = await db.select({ id: heartbeatRuns.id, issueId: heartbeatRuns.issueId,
      contextIssueId: sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'` }).from(heartbeatRuns).where(and(
      inArray(sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`, waiting.map(issue => issue.id)),
      eq(heartbeatRuns.status, "interrupted"), eq(heartbeatRuns.errorCode, "server_shutdown_interrupted"),
      eq(heartbeatRuns.runtimeMode, "legacy"),
      sql`${heartbeatRuns.resultJson}#>>'{executionRecovery,kind}' = 'bootstrap'`,
      sql`${heartbeatRuns.resultJson}#>>'{executionRecovery,providerWorkStarted}' = 'false'`,
      sql`jsonb_typeof(${heartbeatRuns.contextSnapshot}->'explicitUserContinuation') = 'object'`,
    ));
    for (const run of stopped) {
      const issue = waiting.find(row => row.id === run.contextIssueId);
      if (!issue?.assigneeAgentId || handled.has(issue.id)) continue;
      const latestRun = await getLatestIssueRun(issue.companyId, issue.id);
      if (latestRun?.id !== run.id || latestRun.agentId !== issue.assigneeAgentId) continue;
      const agent = await getAgent(issue.assigneeAgentId);
      if (!agent || agent.companyId !== issue.companyId || !(await isAgentInvokable(agent))
        || await hasActiveExecutionPath(issue.companyId, issue.id)
        || (await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id))?.ownerType === "board"
        || await isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id, treeControlSvc)) continue;
      // Another server is still settling the run: look again when its lease
      // lapses, since later generic skips may never reach their own check.
      const settlingUntil = await terminalRunSettlingUntil(issue.companyId, run.id, latestRun);
      if (settlingUntil) {
        onDeferredDeadline?.(settlingUntil.getTime());
        handled.add(issue.id);
        continue;
      }
      handled.add(issue.id);
      const outcome: StrandedRecoveryOutcome = {};
      const queued = await enqueueStrandedIssueRecovery({ issueId: issue.id, agentId: issue.assigneeAgentId,
        reason: "issue_continuation_needed", retryReason: "issue_continuation_needed",
        source: "issue.shutdown_stopped_retry_preparation", retryOfRunId: run.id, outcome });
      if (queued) {
        result.continuationRequeued += 1;
        result.issueIds.push(issue.id);
      } else if ((outcome.continuationRefused || outcome.retryExhausted)
        && !(await hasActiveExecutionPath(issue.companyId, issue.id))
        && await escalateStrandedAssignedIssue({ issue, previousStatus: "in_progress", latestRun,
          notice: outcome.continuationRefused ? CONTINUATION_REFUSED_NOTICE : null })) {
        result.escalated += 1;
        result.issueIds.push(issue.id);
      }
    }
    return handled;
  }

  async function reconcileStrandedAssignedIssues(opts?: {
    companyId?: string;
    issueId?: string;
    onDeferredDeadline?: (at: number) => void;
    issueCreatedAtGte?: Date | null;
    skipExternalConversationSettlement?: boolean;
    skipRelatedRecovery?: boolean;
    pass?: RecoveryPassReads;
    succeededInProgressIdleMs?: number;
    succeededInProgressMaxPerSweep?: number;
    succeededInProgressMaxAttempts?: number;
  }) {
    const candidates = await db
      .select(recoveryIssueFields)
      .from(issues)
      .where(
        and(
          opts?.companyId ? eq(issues.companyId, opts.companyId) : undefined,
          opts?.issueId ? eq(issues.id, opts.issueId) : undefined,
          isNull(issues.assigneeUserId),
          inArray(issues.status, ["todo", "in_progress", "in_review"]),
          or(
            sql`${issues.assigneeAgentId} is not null`,
            eq(issues.status, "in_review"),
            and(
              inArray(issues.status, ["todo", "in_progress"]),
              isNull(issues.assigneeAgentId),
            ),
          ),
          opts?.issueCreatedAtGte
            ? gte(issues.createdAt, opts.issueCreatedAtGte)
            : undefined,
          // SUP-18199 baseline: harness cards are not recovery candidates.
          isNull(issues.harnessKind),
          not(
            sql`exists (
              select 1
              from ${unWakeableArchives}
              where ${unWakeableArchives.issueId} = ${issues.id}
                and ${unWakeableArchives.companyId} = ${issues.companyId}
                and ${unWakeableArchives.policy} = 'stale_in_review_child'
            )`,
          ),
          not(unadmittedChatWakeupCondition(issues.id, issues.companyId)),
        ),
      )
      .orderBy(asc(issues.updatedAt), asc(issues.id));

    const strandedSucceededMaxPerSweep = readStrandedSucceededMaxPerSweep(
      opts?.succeededInProgressMaxPerSweep,
    );

    const result = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      dispositionRepairRequeued: 0,
      productiveContinuationObserved: 0,
      successfulContinuationObserved: 0,
      orphanBlockersAssigned: 0,
      successfulRunHandoffEscalated: 0,
      successfulRunHandoffRetried: 0,
      reviewParticipantRequeued: 0,
      escalated: 0,
      waitingOnReviewResolved: 0,
      providerQuotaMonitored: 0,
      recentProgressExempted: 0,
      operatorCancelExempted: 0,
      onboardingFirstTaskExempted: 0,
      skipped: 0,
      noLivePathUnowned: 0,
      reviewStageUnarmed: 0,
      reviewStageArmedStranded: 0,
      noLivePathOwnerUnavailable: 0,
      executionHoldSurfaced: 0,
      staleReplayHoldsCleared: 0,
      externalPullOwnerLiveHoldsCleared: 0,
      issueIds: [] as string[],
    };

    const pass = opts?.pass ?? (candidates.length > 1
      ? createRecoveryPassReads(candidates.filter((issue) => issue.status === "in_review").map((issue) => issue.id)) : undefined);
    const handledIssueIds = await resumeShutdownStoppedRetryPreparations(candidates, result, opts?.onDeferredDeadline);

    const candidateIssueIds = candidates.map((issue) => issue.id);
    const unfinishedGoalBindings = new Set<string>();
    if (candidateIssueIds.length > 0) {
      const pausedGoals = await db
        .select({
          companyId: agentTaskSessions.companyId,
          agentId: agentTaskSessions.agentId,
          taskKey: agentTaskSessions.taskKey,
        })
        .from(agentTaskSessions)
        .where(
          and(
            inArray(agentTaskSessions.taskKey, candidateIssueIds),
            sql`${agentTaskSessions.goalStatus} is not null`,
            sql`${agentTaskSessions.goalStatus} <> 'complete'`,
          ),
        );
      for (const goal of pausedGoals) {
        unfinishedGoalBindings.add(
          `${goal.companyId}:${goal.taskKey}:${goal.agentId}`,
        );
      }
    }

    for (const issue of candidates) {
      const completed = await runRecoverySweepIssue(issue, "recovery.reconcile_stranded_assigned_issues", async () => {
      // Upstream #13809: settle an answered Slack conversation before recovery treats
      // it as stranded. Kept inside the per-issue isolation wrapper so one refused
      // settlement cannot abort the rest of the sweep.
      if (handledIssueIds.has(issue.id)) return;
      if (await isCompanyPaused(issue.companyId)) {
        result.skipped += 1;
        return;
      }
      if (issue.originKind === "chat_channel") {
        if (opts?.skipExternalConversationSettlement) {


          if (await pendingExternalConversationSettlement(db, issue.companyId, issue.id)) {
            result.skipped += 1;
            return;
          }
        } else {
          await settleSlackConversation(db, issue.companyId, issue.id);
        }
        const [current] = await db.select({ externalConversationState: externalConversationStateSql() })
          .from(issues).where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)));
        if (current?.externalConversationState === "waiting") { result.skipped += 1; return; }
      }
      if (issue.conversationAgentId) {
        const lastRun = await getLatestIssueRun(issue.companyId, issue.id);
        if (lastRun?.status === "succeeded") {
          if (await settleConversationTurnForRun(db, issue.companyId, lastRun.id)) {
            const [current] = await db.select().from(issues).where(eq(issues.id, issue.id));
            if (current) Object.assign(issue, current);
          }
        }
        if (!(await instanceSettingsService(db).getExperimental()).enableAgentChat) { result.skipped += 1; return; }
        {
          if (await deliverConversationComments(db, issue, deps.enqueueWakeup,
            { onDeferredDeadline: opts?.onDeferredDeadline }) === "deferred") {
            result.skipped += 1;
            return;
          }
        }
      }
      if (isWaitingConversation(issue)) { result.skipped += 1; return; }
      const now = new Date();
      // Parse the persisted execution state once. `executionState`/`pendingExecutionState`
      // stay gated on `in_review` so every pre-existing status-keyed path below keeps its
      // exact historical behaviour. The armed-stage detection reads the parse directly
      // because the truthful discriminator for a live review is the execution state, not
      // `issue.status`: `deliver.sh` Phase 7b arms the stage and flips the status in two
      // separate writes, so an interruption between them leaves an armed stage on a
      // non-`in_review` card, and that shape was invisible to every recovery path
      // (SUP-15788). SUP-15486 widened the resolve matrix so an action minted against such
      // a card can still be disposed of.
      const persistedExecutionState = parseIssueExecutionState(issue.executionState);
      const executionState = issue.status === "in_review" ? persistedExecutionState : null;
      const pendingExecutionState = executionState?.status === "pending" ? executionState : null;
      const currentParticipant = pendingExecutionState
        ? pendingExecutionState.currentParticipant
        : null;
      const participantAgentId =
        currentParticipant?.type === "agent"
          ? currentParticipant.agentId
          : null;
      // A pending stage naming a *user* participant is a deliberate human wait
      // (e.g. a board approval) and keeps its existing treatment; only an armed
      // stage waiting on an *agent* whose run is gone is "wedged". Restrict to
      // `review` stages: a pending *approval* stage is a separate shape and must
      // never be relabelled as a review verdict (SUP-15788 round-1 review).
      const nonReviewArmedExecutionState =
        issue.status !== "in_review" &&
        persistedExecutionState !== null &&
        persistedExecutionState.status === "pending" &&
        persistedExecutionState.currentStageType === "review" &&
        persistedExecutionState.currentParticipant !== null &&
        persistedExecutionState.currentParticipant.type === "agent" &&
        persistedExecutionState.currentParticipant.agentId !== null
          ? persistedExecutionState
          : null;
      const armedReviewStageOnNonReviewCard = nonReviewArmedExecutionState !== null;

      // An armed *review* stage on a non-`in_review` card. The participant is
      // engaged and the stage is live, but the card carries no execution run or
      // monitor, so every status-keyed recovery path would skip it. Mint a
      // participant-owned action to re-record the verdict.
      //
      // Classified BEFORE `agentId` is resolved and before the generic
      // assignee-recovery paths below (SUP-15788 round-1): on a non-`in_review`
      // card `agentId` is still `issue.assigneeAgentId`, so a missing or
      // unavailable original assignee could otherwise mint a `no_live_path_*`
      // action — or continuation / live-path handling could `continue` — before
      // the participant-owned action is ever reached. The participant, not the
      // assignee, is the recovery target; `previousOwnerAgentId` preserves the
      // source assignment and the stage is left untouched. Do NOT re-arm,
      // re-assign, or alter the stage: rendering the verdict is the
      // participant's job and this path must never become a way to bypass a
      // review gate.
      if (armedReviewStageOnNonReviewCard) {
        const armed = nonReviewArmedExecutionState;
        if (armed === null) {
          result.skipped += 1;
          return;
        }
        const armedParticipant = armed.currentParticipant;
        const participantOwnerAgentId =
          armedParticipant?.type === "agent" ? armedParticipant.agentId ?? null : null;
        // The wedge is defined by holding NO live execution or checkout lease — the
        // acceptance criteria name it `executionRunId: null`. hasActiveExecutionPath
        // below only keys on runs still in the active set; a run that just
        // terminalized is no longer "active", but its lease pointer may not have
        // been cleared yet (the stale-lock sweeper clears terminal lease fields on a
        // separate cadence). Minting a participant action on a card that still holds
        // a lease races that checkout (SUP-15788 board rejection: "terminal checkout
        // race"). Stand down on any card still holding either lease; the next pass,
        // once the lease is released/cleared, detects the genuine wedge.
        if (issue.checkoutRunId || issue.executionRunId) {
          result.skipped += 1;
          return;
        }
        // Grace is measured from the IMMUTABLE arm anchor — `pendingSince`, the
        // moment the review stage entered its pending state — not the mutable
        // `issue.updatedAt`. Editing the card must not reset the escalation
        // clock: the wedge is defined by the armed stage, not the card's last
        // write. `pendingSince` is absent on rows armed before this shipped, so
        // fall back to `updatedAt` for legacy cards.
        const pendingSinceMs = armed.pendingSince ? Date.parse(armed.pendingSince) : null;
        const msSinceArm =
          now.getTime() - (pendingSinceMs ?? issue.updatedAt.getTime());
        if (msSinceArm < NO_LIVE_PATH_GRACE_THRESHOLD_MS) {
          result.skipped += 1;
          return;
        }
        // An operator-cancelled latest run stands down ALL automatic recovery:
        // the board deliberately stopped the agent, so re-waking the participant
        // or escalating "stranding" would fight the human. Any newer run or wake
        // supersedes the exemption (isOperatorCancelledRun keys on the latest
        // run). SUP-15788 round-1 finding: operator-cancel exemption.
        // Upstream #13038 keys its chat-control stop arm on the agent being
        // recovered; here that is the review participant, never the assignee.
        if (
          isOperatorCancelledRun(
            await getLatestIssueRun(issue.companyId, issue.id),
            participantOwnerAgentId ?? "",
          )
        ) {
          result.skipped += 1;
          return;
        }
        // The wedged-review wedge is only actionable when NO other live path already
        // owns this card. An in-flight run, a future monitor, a queued/deferred/
        // claimed wake, or a pending continuation interaction is a legitimate
        // self-resolving path; minting a participant action on top of any of them
        // would race that authority (SUP-15788 round-2 review finding: live-path
        // guard). These are the same liveness predicates the generic assignee-
        // recovery paths below are gated on (hasActiveExecutionPath,
        // hasLiveIssueWake, hasPendingWakeInteraction, hasFutureMonitorCheck);
        // checking them here preserves this detector's precedence over those
        // paths while honouring the guards those paths themselves apply.
        if (hasFutureMonitorCheck(issue.monitorNextCheckAt)) {
          result.skipped += 1;
          return;
        }
        if (await hasActiveExecutionPath(issue.companyId, issue.id, null)) {
          result.skipped += 1;
          return;
        }
        if (await hasLiveIssueWake(issue.companyId, issue.id)) {
          result.skipped += 1;
          return;
        }
        if (await hasPendingWakeInteraction(db, issue.companyId, issue.id)) {
          result.skipped += 1;
          return;
        }
        const existingAction = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
        // A board-owned recovery action is already the durable, human-owned path;
        // do not race that authority by minting a participant action on top of it.
        if (existingAction?.ownerType === "board") {
          result.skipped += 1;
          return;
        }
        // A subtree pause hold suppresses ALL automatic recovery. The participant is
        // deliberately parked, so minting a participant-owned action here would let the
        // stale-wake sweep re-fire it mid-pause and bypass the pause contract
        // (SUP-15788 round-3 finding: pause-hold guard). This mirrors the same guard
        // the generic assignee-recovery path below applies before it mints anything.
        if (
          await isAutomaticRecoverySuppressedByPauseHold(
            db,
            issue.companyId,
            issue.id,
            treeControlSvc,
          )
        ) {
          result.skipped += 1;
          return;
        }
        // SUP-22272: the guards above key on THIS card's live paths, but the
        // parent incident (SUP-21921) had the review participant heartbeating
        // on other cards while this detector re-minted its action and churned
        // attemptCount to 5/5. A participant that has run anywhere since the
        // stage was armed — max(pendingSince, now - 6h) — is live, not wedged:
        // suppress the mint. The window is the expiry; with no participant run
        // for 6h this detector mints exactly as before, so a genuinely wedged
        // reviewer still surfaces.
        if (
          participantOwnerAgentId &&
          (await participantRanSince(
            db,
            issue.companyId,
            participantOwnerAgentId,
            pendingSinceMs ?? issue.updatedAt.getTime(),
            REVIEW_PARTICIPANT_LIVE_WINDOW_MS,
          ))
        ) {
          result.skipped += 1;
          return;
        }
        // Idempotency is scoped to the exact wedge identity (stage + participant).
        // The fingerprint is globally unique among active actions, so equality
        // pins the wedge on its own — independent of the shared
        // `review_stage_unarmed` kind that the in_review detector also mints.
        // A repeat pass over the same wedged card skips; a stage or participant
        // change no longer matches, so the upsert below reconciles ownership to
        // the live participant instead of waking a prior one.
        const fingerprint = `review_stage_armed_stranded:${issue.companyId}:${issue.id}:${armed.currentStageId ?? "none"}:${participantOwnerAgentId ?? "none"}`;
        if (existingAction?.fingerprint === fingerprint) {
          result.skipped += 1;
          return;
        }
        await recoveryActionsSvc.upsertSourceScoped({
          companyId: issue.companyId,
          sourceIssueId: issue.id,
          kind: "review_stage_unarmed",
          ownerType: "agent",
          ownerAgentId: participantOwnerAgentId,
          ownerUserId: null,
          previousOwnerAgentId: issue.assigneeAgentId ?? null,
          returnOwnerAgentId: participantOwnerAgentId,
          cause: "review_stage_armed_stranded",
          fingerprint,
          evidence: {
            identifier: issue.identifier,
            status: issue.status,
            msSinceArm,
            pendingSince: armed.pendingSince ?? null,
            currentStageId: armed.currentStageId ?? null,
            currentStageType: armed.currentStageType ?? null,
            participantType: armedParticipant?.type ?? null,
            participantAgentId: participantOwnerAgentId,
            participantUserId: null,
          },
          nextAction: "Re-record the execution review stage verdict as its current participant and deliver it through the normal review path. The stage is already armed; do not re-arm, re-assign, or otherwise alter it.",
          wakePolicy: null,
          monitorPolicy: null,
          maxAttempts: null,
          lastAttemptAt: now,
          // An active agent-owned action minted by another detector/cause for this
          // card must be atomically cancelled and replaced, never clobbered in
          // place. In-place clobber leaves the old owner's pending wake and a
          // ghost audit row (SUP-15788 round-1 finding: collision). The prior
          // action is cancelled with a resolution note and a fresh row inserted.
          supersedeOnIdentityChange: true,
        });
        result.reviewStageArmedStranded += 1;
        result.issueIds.push(issue.id);
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: "system",
          actorId: "issue_graph_liveness_review_stage_armed_stranded",
          action: "issue.review_stage_armed_stranded_escalated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            source: "recovery.reconcile_review_stage_armed_stranded",
            fingerprint,
          },
        });
        return;
      }

      const agentId =
        issue.status === "in_review" && participantAgentId
          ? participantAgentId
          : issue.assigneeAgentId;
      if (!agentId) {
        if (issue.status === "in_review") {
          result.skipped += 1;
          return;
        }
        const msSinceUpdate = now.getTime() - issue.updatedAt.getTime();
        if (msSinceUpdate < NO_LIVE_PATH_GRACE_THRESHOLD_MS) {
          result.skipped += 1;
          return;
        }
        const exemptLabel = await db
          .select({ id: labels.id })
          .from(issueLabels)
          .innerJoin(labels, eq(labels.id, issueLabels.labelId))
          .where(
            and(
              eq(issueLabels.issueId, issue.id),
              eq(labels.companyId, issue.companyId),
              eq(labels.name, INTENTIONALLY_OWNERLESS_LABEL),
            ),
          )
          .limit(1);
        if (exemptLabel.length > 0) {
          const existingAction = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
          if (existingAction?.kind === "no_live_path_unowned") {
            await recoveryActionsSvc.resolveActiveForIssue({
              companyId: issue.companyId,
              sourceIssueId: issue.id,
              actionId: existingAction.id,
              status: "resolved",
              outcome: "false_positive",
              resolutionNote:
                "Issue is marked intentionally_ownerless; no_live_path_unowned action cleared as a deliberately ownerless standing tracking issue.",
            });
          }
          result.skipped += 1;
          return;
        }
        const existingAction = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
        if (existingAction?.kind === "no_live_path_unowned") {
          result.skipped += 1;
          return;
        }
        const upserted = await recoveryActionsSvc.upsertSourceScoped({
          companyId: issue.companyId,
          sourceIssueId: issue.id,
          kind: "no_live_path_unowned",
          ownerType: "board",
          previousOwnerAgentId: issue.assigneeAgentId ?? null,
          cause: "no_live_path_unowned",
          fingerprint: `no_live_path_unowned:${issue.companyId}:${issue.id}`,
          evidence: {
            identifier: issue.identifier,
            status: issue.status,
            msSinceUpdate,
          },
          nextAction: "Assign an owner agent or record an intentional manual resolution.",
          wakePolicy: null,
          monitorPolicy: null,
          maxAttempts: null,
          lastAttemptAt: now,
        });
        // A terminal action of another kind owns the card, so the upsert
        // returned it untouched. Logging an escalation anyway wrote one row per
        // scheduler tick for the same card (SUP-22165: 1,568 rows in 14h).
        if (upserted.kind !== "no_live_path_unowned") {
          result.skipped += 1;
          return;
        }
        result.noLivePathUnowned += 1;
        result.issueIds.push(issue.id);
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: "system",
          actorId: "issue_graph_liveness_no_live_path_unowned",
          action: "issue.no_live_path_unowned_escalated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            source: "recovery.reconcile_no_live_path_unowned",
            fingerprint: `no_live_path_unowned:${issue.companyId}:${issue.id}`,
          },
        });
        return;
      }

      // An unfinished durable session goal owns its continuation lifecycle.
      // A paused goal waits for explicit resume; an active goal is handled by
      // dedicated goal recovery. Generic stranded-work recovery would race
      // either authority and can replace the provider session owning the goal.
      if (
        unfinishedGoalBindings.has(`${issue.companyId}:${issue.id}:${agentId}`)
      ) {
        result.skipped += 1;
        return;
      }

      // Fork (two-fleet routing): a parked card of a live `external_pull` owner
      // is not stranded. Any other card of such an owner reaches only the
      // board-owned hold below, never the manager ladder. A dead owner, the age
      // bound and a board override divert at once; a live owner's active card
      // first passes the normal live-path guards.
      const externalPullExemption = await evaluateExternalPullRecoveryExemption(issue, agentId, now);
      if (externalPullExemption.kind === "exempt") {
        // A hold filed while the owner was silent clears once it checks in.
        if (externalPullExemption.reason === "owner_live" && (await resolveExternalPullOwnerLiveHold(issue))) {
          result.externalPullOwnerLiveHoldsCleared += 1;
        }
        result.skipped += 1;
        return;
      }
      const externalPullBoardOnly = externalPullExemption.kind === "board_only";
      const externalPullActiveCard =
        externalPullExemption.kind === "board_only" && externalPullExemption.reason === "active_card";

      let latestRun = await getLatestIssueRun(issue.companyId, issue.id);
      await deps.afterStrandedLatestRunRead?.({ issueId: issue.id, runId: latestRun?.id ?? null });
      // The run's own executor still settles it: it schedules the bounded retry
      // and releases the claim itself. Escalating in that window clears the
      // claim the retry needs. Re-check once its controller lease lapses.
      const settlingUntil = latestRun && isTerminalIssueRun(latestRun)
        ? await terminalRunSettlingUntil(issue.companyId, latestRun.id, latestRun) : null;
      if (settlingUntil) {
        opts?.onDeferredDeadline?.(settlingUntil.getTime());
        result.skipped += 1;
        return;
      }
      if (latestRun?.agentId === agentId && isInteractionDeliveryDeniedRun(latestRun)) {
        result.skipped += 1;
        return;
      }
      // Terminal run/wake rows survive a restart even if finalization never
      // reached the escalation transaction. Retry that idempotent disposition
      // before the participant-only review branch can skip pathless reviews.
      if (issue.status === "in_review" && latestRun
        && isTerminalIssueRun(latestRun)
        && isIssueReviewPathRecoveryRun(latestRun.contextSnapshot)) {
        const [repairRun] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.id, latestRun.id),
        ));
        if (repairRun && await escalateExhaustedIssueReviewPathRecovery(db, { run: repairRun, issueId: issue.id })) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
          return;
        }
      }
      // A native chat can finish between the earlier settlement read and this
      // fresh run read, before its response is materialized. Its trusted
      // finalizer owns that settlement; generic productive-work recovery must
      // not invent another conversation turn during the publication window.
      if (
        issue.conversationAgentId &&
        latestRun?.status === "succeeded" &&
        (parseObject(latestRun.resultJson).finalizationReasonCode === "conversation_turn_finished" ||
          await hasCommittedNativeConversationTurnWait(db, { companyId: issue.companyId, issueId: issue.id,
            runId: latestRun.id, agentId: latestRun.agentId }))
      ) {
        result.skipped += 1;
        return;
      }

      if (latestRun?.status === "succeeded" && issue.status !== "in_review") {
        const [source] = await db.select({ runtimeMode: heartbeatRuns.runtimeMode }).from(heartbeatRuns).where(eq(heartbeatRuns.id, latestRun.id)).limit(1);
        if (source?.runtimeMode !== "native") {
          const outcome = await reconcileLegacyContinuation(latestRun.id);
          if (outcome === "queued") {
            result.continuationRequeued += 1;
            result.dispositionRepairRequeued += 1;
            result.issueIds.push(issue.id);
          } else if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else result.skipped += 1;
          return;
        }
      }

      const agent = await readStrandedAgent(agentId);
      if (agent?.companyId === issue.companyId && isAgentAwaitingSetup(agent)) {
        result.skipped += 1;
        return;
      }
      const agentInvokability: AgentInvokability = agent && agent.companyId === issue.companyId
        ? await getAgentInvokability(agent)
        : {
          invokable: false,
          reason: "missing",
          message: "Agent is not assigned to this company",
          details: {},
          invalidOrgChain: false,
        };
      const agentInvokable = agentInvokability.invokable;
      if (
        agent?.status === "paused" &&
        agent.companyId === issue.companyId &&
        (await hasCurrentNativePassiveWait(issue, latestRun))
      ) {
        result.skipped += 1;
        return;
      }
      // A person paused this agent (or stopped its run) on purpose. Escalating its
      // assigned work to `blocked` while the pause lasts fights that decision and
      // strands the issue after resume; leave it for the resumed agent.
      // `return` not `continue`: this sweep body runs inside the per-issue isolation callback.
      if (
        agent?.status === "paused" &&
        agent.companyId === issue.companyId &&
        latestRun?.agentId === agentId &&
        latestRun.status === "cancelled" &&
        (latestRun.errorCode === "agent_paused" || isOperatorCancelledRun(latestRun, agentId))
      ) {
        result.skipped += 1;
        return;
      }

      const recoveryNow = new Date();
      const participantLatestRunForRecovery = issue.status === "in_review" && participantAgentId
        ? await getLatestIssueRunForAgent(issue.companyId, issue.id, participantAgentId)
        : null;
      const monitorRun = issue.status === "in_review"
        ? participantLatestRunForRecovery
        : latestRun;
      if (hasPendingRecoveryMonitor(issue, monitorRun, recoveryNow)) {
        result.skipped += 1;
        return;
      }
      if (
        agent?.status === "paused" &&
        agent.companyId === issue.companyId &&
        agent.lifecycleHolds.includes("manual") &&
        (issue.status === "todo" || issue.status === "in_progress") &&
        !latestRun
      ) {
        result.skipped += 1;
        return;
      }

      // FOLD 2c: compose upstream's non-invokable-owner arm with SUP-11085's.
      //
      // At the merge base -- and still upstream at 5545f6d16 -- a non-invokable
      // owner on a non-in_review card was an immediate board escalation. The
      // fork (SUP-11085 / eb383a91c, then SUP-11850 / SUP-11610) replaced that
      // whole arm with a NO_LIVE_PATH_GRACE_THRESHOLD_MS hold plus a board-owned
      // `no_live_path_owner_unavailable` action that writes no status, because a
      // paused agent is very often paused for seconds. Upstream then landed the
      // paused-passive-wait suppression above (#13239), whose fall-through was
      // written against the escalate arm the fork no longer has -- so a card
      // whose committed passive wait is no longer current silently fell into the
      // 15-minute hold and was never routed anywhere.
      //
      // Split the two populations on the one fact that actually separates them:
      // a card that finalized a native turn into an applied Board/external-chat
      // passive-wait decision was explicitly PARKED by its agent waiting for an
      // answer. That answer can never be collected once the owner is not
      // invokable, and no amount of grace makes it collectable, so upstream's
      // arm still owns it. Everything else -- every fixture in
      // recovery-no-live-path-strands.test.ts and both adapted cases in
      // heartbeat-process-recovery.test.ts, none of which finalize a native run
      // at all -- stays on SUP-11085's arm below, grace window and no-status-write
      // guarantee intact.
      if (
        !externalPullBoardOnly &&
        issue.status !== "in_review" &&
        !agentInvokable &&
        (await hasNativePassiveWaitReceipt(issue, latestRun))
      ) {
        const parkedClassification = classifyContinuationFailure(latestRun);
        if (
          parkedClassification.kind === "deliberate_wait_without_target" ||
          readDispositionRepairAttempt(latestRun)
        ) {
          const outcome = await reconcileDispositionRepair(issue, latestRun);
          if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: issue.status as StrandedPreviousStatus,
            latestRun,
            agentInvokability,
            comment:
              `${agent && agent.companyId === issue.companyId ? agent.name : "The assigned agent"} can't run right now, so Paperclip stopped this task instead of retrying it. ` +
              "It is still assigned to them. To continue, resume or fix the agent, or assign the task to someone else.",
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        }
        return;
      }

      const openOwnerUnavailableHold = async () => {
        const msSinceUpdate = now.getTime() - issue.updatedAt.getTime();
        if (msSinceUpdate < NO_LIVE_PATH_GRACE_THRESHOLD_MS) {
          result.skipped += 1;
          return;
        }
        const existingAction = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
        if (existingAction?.kind === "no_live_path_owner_unavailable") {
          result.skipped += 1;
          return;
        }
        const upserted = await recoveryActionsSvc.upsertSourceScoped({
          companyId: issue.companyId,
          sourceIssueId: issue.id,
          kind: "no_live_path_owner_unavailable",
          ownerType: "board",
          previousOwnerAgentId: issue.assigneeAgentId ?? null,
          cause: "no_live_path_owner_unavailable",
          fingerprint: `no_live_path_owner_unavailable:${issue.companyId}:${issue.id}`,
          evidence: {
            identifier: issue.identifier,
            status: issue.status,
            agentId,
            msSinceUpdate,
            agentInvokable: agentInvokable,
            agentInvokabilityReason: agentInvokability.invokable ? null : agentInvokability.reason,
            agentInvokabilityMessage: agentInvokability.invokable ? null : agentInvokability.message,
            ...(externalPullExemption.kind === "board_only"
              ? { externalPullExemptionLapsed: externalPullExemption.reason }
              : {}),
          },
          nextAction: externalPullActiveCard
            ? "The external-pull assignee still owns this card. Confirm its progress with the assignee, or record an intentional manual resolution."
            : "Restore a live execution path, reactivate or replace the assignee, or record an intentional manual resolution.",
          wakePolicy: null,
          monitorPolicy: null,
          maxAttempts: null,
          lastAttemptAt: now,
        });
        // Same guard as no_live_path_unowned above: another kind still owns it.
        if (upserted.kind !== "no_live_path_owner_unavailable") {
          result.skipped += 1;
          return;
        }
        result.noLivePathOwnerUnavailable += 1;
        result.issueIds.push(issue.id);
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: "system",
          actorId: "issue_graph_liveness_no_live_path_owner_unavailable",
          action: "issue.no_live_path_owner_unavailable_escalated",
          entityType: "issue",
          entityId: issue.id,
          details: {
            source: "recovery.reconcile_no_live_path_owner_unavailable",
            fingerprint: `no_live_path_owner_unavailable:${issue.companyId}:${issue.id}`,
          },
        });
        if (externalPullExemption.kind === "board_only" && agent) {
          await postExternalPullRecoveryNotice({
            issue,
            assignee: agent,
            reason: externalPullExemption.reason,
            episodeId: upserted.id,
          });
        }
      };

      if (
        agent?.status === "paused" &&
        agent.companyId === issue.companyId &&
        agent.lifecycleHolds.includes("manual") &&
        issue.status === "todo" &&
        !latestRun
      ) {
        result.skipped += 1;
        return;
      }

      // A task without a run whose assignee is paused by an explicit
      // non-manual hold (e.g. budget) has no run to resume into and no
      // person's pause decision to respect: upstream escalates it at once
      // instead of parking it in the grace hold below. A pause with no
      // holds at all keeps the grace hold (fork fixtures pin that wait).
      if (
        agent?.status === "paused" &&
        agent.companyId === issue.companyId &&
        agent.lifecycleHolds.length > 0 &&
        !agent.lifecycleHolds.includes("manual") &&
        (issue.status === "todo" || issue.status === "in_progress") &&
        !latestRun &&
        !agentInvokable
      ) {
        const updated = await escalateStrandedAssignedIssue({
          issue,
          previousStatus: issue.status as StrandedPreviousStatus,
          latestRun,
          agentInvokability,
          boardEscalation: true,
          comment:
            `${agent.name} can't run right now, so Paperclip stopped this task instead of retrying it. ` +
            "It is still assigned to them. To continue, resume or fix the agent, or assign the task to someone else.",
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }

      // Environment-provider waits on the in_progress lane are exempt from
      // the owner-unavailable hold: the wait is on the provider, not on the
      // assignee, so the issue falls through to stranded routing, which rests
      // it on a system-owned manual-retry action with the source assignee
      // preserved. Only that lane turns this cause into the system-owned
      // action; other statuses and other agents' runs keep the hold.
      if (
        (issue.status !== "in_review" && !agentInvokable) ||
        (externalPullBoardOnly && !externalPullActiveCard)
      ) {
        const envWaitOnOwnRun =
          issue.status === "in_progress" &&
          latestRun?.agentId === agentId &&
          resolveStrandedRecoveryCause(latestRun) === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE;
        if (!envWaitOnOwnRun) {
          await openOwnerUnavailableHold();
          return;
        }
      }

      // A Plan-mode task whose run settled before the server opened plan
      // review cards on settle (or whose card opening was interrupted) gets
      // its card here; the card is then its next action.
      if (
        issue.workMode === "planning" &&
        issue.status === "in_progress" &&
        latestRun?.status === "succeeded" &&
        latestRun.agentId === agentId &&
        // An accepted native plan waits for the user's next message; its
        // answered plan question is the review. Never ask for it again.
        parseObject(latestRun.resultJson).finalizationReasonCode !== "native_plan_accepted_waiting_for_continuation" &&
        !(await hasCommittedNativePlanWait(db, {
          companyId: issue.companyId, issueId: issue.id, runId: latestRun.id, agentId,
        })) &&
        (await ensureNativePlanReviewCard(db, {
          companyId: issue.companyId, issueId: issue.id, runId: latestRun.id, agentId,
        })).kind === "created"
      ) {
        result.skipped += 1;
        result.issueIds.push(issue.id);
        return;
      }
      if (
        await hasActiveExecutionPath(
          issue.companyId,
          issue.id,
          issue.status === "in_review" ? agentId : null,
        )
      ) {
        result.skipped += 1;
        return;
      }
      if (issue.status !== "in_review" && latestRun && !isTerminalIssueRun(latestRun)) {
        result.skipped += 1;
        return;
      }

      if (await hasPendingWakeInteraction(db, issue.companyId, issue.id)) {
        result.skipped += 1;
        return;
      }

      // SUP-16697: a `resolved` execution-reconciliation action carrying
      // `automaticRecovery.replay: "blocked"` is a deliberate no-replay hold —
      // it is cleared only by later actual evidence, so nothing auto-ages it out
      // (execution-blocker.ts). A plain assignment wake held by it is now a
      // durable deferral that `reconcileDeferredWakeupReplay` re-drives, but the
      // re-drive cannot dispatch while the hold stands, so the card still needs
      // a board surface. The board-owned stand-down below exists to protect a
      // board action that OWNS the continuation; a stale board action for a
      // condition that has since cleared (an exhausted `blocked_without_blockers`
      // whose blockers have resolved) does not own this hold and must not hide
      // it. This runs BEFORE the stand-down and names the hold itself.
      const executionHold = await db
        .select({
          id: issueRecoveryActions.id,
          cause: issueRecoveryActions.cause,
          nextAction: issueRecoveryActions.nextAction,
        })
        .from(issueRecoveryActions)
        .where(and(
          eq(issueRecoveryActions.companyId, issue.companyId),
          eq(issueRecoveryActions.sourceIssueId, issue.id),
          eq(issueRecoveryActions.status, "resolved"),
          inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES]),
          sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
          // Upstream: a restore hold the current owner already released no longer holds the task.
          not(restoreHoldReleasedForCurrentOwnerPredicate()),
        ))
        .orderBy(desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (executionHold) {
        const holdFingerprint =
          `execution_hold_unresolved:${issue.companyId}:${issue.id}:${executionHold.id}`;
        const alreadySurfaced = await db
          .select({ id: issueRecoveryActions.id })
          .from(issueRecoveryActions)
          .where(and(
            eq(issueRecoveryActions.companyId, issue.companyId),
            eq(issueRecoveryActions.sourceIssueId, issue.id),
            inArray(issueRecoveryActions.status, ["active", "escalated"]),
            eq(issueRecoveryActions.fingerprint, holdFingerprint),
          ))
          .limit(1);
        if (alreadySurfaced.length > 0) {
          result.skipped += 1;
          return;
        }
        await recoveryActionsSvc.upsertSourceScoped({
          companyId: issue.companyId,
          sourceIssueId: issue.id,
          kind: "stranded_assigned_issue",
          ownerType: "board",
          ownerAgentId: null,
          previousOwnerAgentId: issue.assigneeAgentId ?? null,
          // The stale board action the stand-down would have honored is a
          // different identity (a cleared condition). Supersede it so the live
          // hold actually gets its own action rather than being swallowed by an
          // exhausted one.
          supersedeOnIdentityChange: true,
          cause: "execution_hold_unresolved",
          fingerprint: holdFingerprint,
          evidence: {
            source: "recovery.reconcile_execution_hold_unresolved",
            identifier: issue.identifier,
            status: issue.status,
            executionHoldRecoveryActionId: executionHold.id,
            executionHoldCause: executionHold.cause,
            executionHoldNextAction: executionHold.nextAction,
          },
          nextAction:
            `The card is held by a resolved execution-reconciliation hold (${executionHold.cause}) ` +
            `that only actual evidence can clear, so no automatic wake can dispatch. Verify the ` +
            `stopped execution, then resolve or re-arm the hold: ${executionHold.nextAction}`,
          wakePolicy: null,
          monitorPolicy: null,
          maxAttempts: null,
          lastAttemptAt: now,
        });
        result.executionHoldSurfaced += 1;
        result.issueIds.push(issue.id);
        await logActivity(db, {
          companyId: issue.companyId,
          actorType: "system",
          actorId: "recovery.reconcile_execution_hold_unresolved",
          action: "issue.execution_hold_unresolved_surfaced",
          entityType: "issue",
          entityId: issue.id,
          details: {
            source: "recovery.reconcile_execution_hold_unresolved",
            identifier: issue.identifier,
            executionHoldRecoveryActionId: executionHold.id,
            fingerprint: holdFingerprint,
          },
        });
        // A retained successor (queued, or cancelled awaiting its recovery
        // retry) still needs its stranded recovery below; surfacing the hold
        // must not strand it. Hold-only issues stop here as before.
        const [successorRun] = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.companyId, issue.companyId),
            inArray(heartbeatRuns.status, ["queued", "cancelled"]),
            or(
              eq(heartbeatRuns.issueId, issue.id),
              eq(heartbeatRuns.nativeIssueId, issue.id),
              sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
            ),
          ))
          .limit(1);
        if (!successorRun) return;
      }

      // A board-owned recovery action is already the durable, human-owned
      // continuation path. Generic stranded-work recovery must not race that
      // authority by launching another provider turn (most importantly after
      // bounded native-session recovery has reached terminal exhaustion).
      const activeRecoveryAction = await recoveryActionsSvc.getActiveOwnershipForIssue(
        issue.companyId,
        issue.id,
      );
      // The execution-hold surface above owns no continuation (its wake
      // policy is null); it must not read as the board-owned continuation
      // this skip protects.
      if (activeRecoveryAction?.ownerType === "board"
        && activeRecoveryAction.cause !== "execution_hold_unresolved") {
        result.skipped += 1;
        return;
      }

      if (
        await isAutomaticRecoverySuppressedByPauseHold(
          db,
          issue.companyId,
          issue.id,
          treeControlSvc,
        )
      ) {
        result.skipped += 1;
        return;
      }

      if (externalPullActiveCard) {
        await openOwnerUnavailableHold();
        return;
      }

      latestRun = await getLatestIssueRun(issue.companyId, issue.id);
      // The live-path guard above ran before the awaits in between. A run that
      // appeared since (an occupancy successor inserted right after its
      // contender was cancelled) is a live path, and naming it as the retry
      // predecessor would coalesce the recovery wake into it (SUP-24883).
      // Same agent scope as that guard.
      if (
        latestRun &&
        (EXECUTION_PATH_HEARTBEAT_RUN_STATUSES as readonly string[]).includes(latestRun.status) &&
        (issue.status !== "in_review" || latestRun.agentId === agentId)
      ) {
        result.skipped += 1;
        return;
      }
      const executionRecoverySource =
        issue.status === "in_review"
          ? participantLatestRunForRecovery
          : latestRun;
      if (isInteractionDeliveryDeniedRun(executionRecoverySource)) {
        result.skipped += 1;
        return;
      }
      if (
        executionRecoverySource?.agentId === agentId &&
        (
          await readChatControlRecoveryStop(db, {
            companyId: issue.companyId,
            issueId: issue.id,
            agentId,
            sourceRunId: executionRecoverySource.id,
          })
        ).kind !== "clear"
      ) {
        result.skipped += 1;
        return;
      }
      if (isOperatorCancelledRun(executionRecoverySource, agentId)) {
        result.operatorCancelExempted += 1;
        return;
      }
      if (
        executionRecoverySource &&
        executionRecoverySource.agentId === agentId &&
        ["failed", "timed_out", "interrupted", "cancelled"].includes(
          executionRecoverySource.status,
        )
      ) {
        const [source] = await db
          .select(legacyReconciliationRunFields)
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.id, executionRecoverySource.id),
            ),
          );
        if (source && await legacyExecutionNeedsReconciliationWithEvidence(db, source)) {
          await terminalizeLegacyExecution({
            db,
            run: source,
            status: source.status,
            fromStatuses: [source.status],
          });
          result.escalated += 1;
          result.issueIds.push(issue.id);
          return;
        }
      }
      const budgetBlock = await readInvocationBudgetBlock(issue, agentId);
      if (budgetBlock?.cause === "company_paused") {
        result.skipped += 1;
        return;
      }
      // A temporary hold (accounting still settling) only delays the task's
      // start or continuation; it is not a reason to escalate. Leave the task
      // as it is: settling accounting wakes this recovery again, which then
      // admits it. A reached hard stop still goes to the board.
      // A pending review participant who is budget-paused cannot be waited
      // out: the board must restore or replace the participant, so that case
      // falls through to the participant escalation below instead of skipping.
      if (budgetBlock && !(await isBoardOwnedBudgetBlock(db, issue.companyId, budgetBlock))
        && !(issue.status === "in_review" && participantAgentId && pendingExecutionState)) {
        result.skipped += 1;
        return;
      }
      if (budgetBlock) {
        const budgetClassification = classifyContinuationFailure(latestRun);
        if (
          budgetClassification.kind === "deliberate_wait_without_target" ||
          readDispositionRepairAttempt(latestRun)
        ) {
          const outcome = await reconcileDispositionRepair(issue, latestRun);
          if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: issue.status as StrandedPreviousStatus,
            latestRun,
            recoveryCause:
              issue.status === "in_review"
                ? EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON
                : undefined,
            // Name the actual gate: unpriced or unrecorded usage is not spend over the limit.
            comment:
              `Paperclip cannot safely continue automatic recovery because the budget does not allow new work: ${budgetBlock.reason} ` +
              "The source assignment is unchanged and a user must choose the next action.",
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        }
        return;
      }
      const nativeUnblockAction = await nativeBlockedUnblockAction(
        issue,
        latestRun,
      );
      if (nativeUnblockAction) {
        // Older native finalizers left current-track blockers in_progress.
        // A successful provider turn is not permission to discard its pending
        // Board request and recover the original task title as a new objective.
        const updated =
          latestRun &&
          (await repairNativeBlockedWait(
            issue,
            latestRun,
            nativeUnblockAction,
          ));
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      const externalChatWait = await continueUnregisteredExternalChatWait(issue, latestRun, agentId);
      if (externalChatWait) {
        if (externalChatWait === "queued") {
          result.continuationRequeued += 1;
          result.issueIds.push(issue.id);
        } else result.skipped += 1;
        return;
      }
      if (
        latestRun?.status === "succeeded" &&
        (await hasPersistedDurableWaitPath(issue, latestRun, pass))
      ) {
        result.skipped += 1;
        return;
      }
      if (isStrandedIssueRecoveryIssue(issue) && isUnsuccessfulTerminalIssueRun(latestRun)) {
        const updated = await escalateStrandedRecoveryIssueInPlace({
          issue,
          previousStatus: issue.status as StrandedPreviousStatus,
          latestRun,
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }

      const adapterFailureClassification =
        issue.status !== "in_review" &&
        latestRun &&
        isUnsuccessfulTerminalIssueRun(latestRun)
          ? classifyAdapterFailureForRecovery(latestRun, recoveryNow)
          : null;
      if (latestRun && adapterFailureClassification) {
        const targetAgentId = getAdapterFailureRecoveryTargetAgentId(issue);
        if (!targetAgentId || latestRun.agentId !== targetAgentId) {
          result.skipped += 1;
          return;
        }

        if (adapterFailureClassification.kind === "provider_quota") {
          const monitored = await scheduleProviderQuotaRecoveryMonitor({
            issue,
            latestRun,
            classification: adapterFailureClassification,
          });
          if (monitored) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              issue,
              latestRun,
              adapterFailureClassification,
            );
            result.providerQuotaMonitored += 1;
            result.issueIds.push(issue.id);
            return;
          }
          result.skipped += 1;
          return;
        } else {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: issue.status as StrandedPreviousStatus,
            latestRun,
            recoveryCause: "configuration_incomplete",
            comment:
              "Paperclip classified the latest adapter failure as `configuration_incomplete`. " +
              "Moving the issue to `blocked` with the configuration fix recorded instead of creating a recovery takeover.",
            agentInvokability: agentInvokability,
          });
          if (updated) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              issue,
              latestRun,
              adapterFailureClassification,
            );
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }
      }

      const acceptedContinuationInteraction =
        await getLatestAcceptedContinuationInteraction(
          issue.companyId,
          issue.id,
        );
      const acceptedInteractionResolvedAt = acceptedContinuationInteraction
        ? (acceptedContinuationInteraction.resolvedAt ??
          acceptedContinuationInteraction.updatedAt)
        : null;
      if (
        acceptedContinuationInteraction &&
        acceptedInteractionResolvedAt &&
        !pendingExecutionState
      ) {
        const legacyReviewParkAttempts =
          await summarizeRecentContinuationRetries(
            issue.companyId,
            issue.id,
            agentId,
            CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE,
            acceptedInteractionResolvedAt,
          );
        const successfulRunSinceResolution = await hasSuccessfulIssueRunSince(
          issue.companyId,
          issue.id,
          agentId,
          acceptedInteractionResolvedAt,
          acceptedContinuationInteraction.id,
        );

        if (!successfulRunSinceResolution) {
          if (
            recoveryNow.getTime() - acceptedInteractionResolvedAt.getTime() <
            INTERACTION_CONTINUATION_RECOVERY_GRACE_MS
          ) {
            // Re-check at the deadline so a lost accept-time wake still recovers.
            opts?.onDeferredDeadline?.(
              acceptedInteractionResolvedAt.getTime() +
                INTERACTION_CONTINUATION_RECOVERY_GRACE_MS,
            );
            result.skipped += 1;
            return;
          }
          if (!agentInvokable) {
            result.skipped += 1;
            return;
          }

          if (await hasQueuedIssueWake(issue.companyId, issue.id, agentId)) {
            result.skipped += 1;
            return;
          }

          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }

          const latestPostResolutionRun = await getLatestIssueRunSince(
            issue.companyId,
            issue.id,
            agentId,
            acceptedInteractionResolvedAt,
          );
          if (
            classifyContinuationFailure(latestPostResolutionRun).kind ===
            "deliberate_wait_without_target"
          ) {
            const resolved = await resolveContinuationWaitingOnReview(issue);
            if (resolved) {
              result.waitingOnReviewResolved += 1;
              result.issueIds.push(issue.id);
              return;
            }
            const outcome = await reconcileDispositionRepair(
              issue,
              latestPostResolutionRun,
              {
                historicalAttemptCount: legacyReviewParkAttempts.consecutive,
              },
            );
            if (outcome === "queued") {
              result.continuationRequeued += 1;
              result.dispositionRepairRequeued += 1;
              result.issueIds.push(issue.id);
            } else if (outcome === "escalated") {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }
          const { consecutive } = legacyReviewParkAttempts;
          if (
            consecutive >= INTERACTION_CONTINUATION_REQUEUE_MAX_ATTEMPTS &&
            latestPostResolutionRun
          ) {
            const resolved = await resolveContinuationWaitingOnReview(issue);
            if (resolved) {
              result.waitingOnReviewResolved += 1;
              result.issueIds.push(issue.id);
              return;
            }

            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: issue.status as StrandedPreviousStatus,
              latestRun: latestPostResolutionRun,
              comment:
                `Paperclip stopped trying to continue this task after ${consecutive} attempts in a row were cancelled ` +
                "while it waited for review. Press Retry to start it again. " +
                `Paperclip stopped requeueing accepted interaction \`${acceptedContinuationInteraction.id}\` after ` +
                `${consecutive} consecutive continuation wakes were cancelled while waiting on review. ` +
                "Moving the issue to `blocked` so the missing execution path is visible for intervention.",
              agentInvokability: agentInvokability,
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }

          const queued = await enqueueStrandedIssueRecovery({
            issueId: issue.id,
            agentId,
            reason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.interaction_continuation_recovery",
            retryOfRunId:
              latestPostResolutionRun?.id ??
              acceptedContinuationInteraction.sourceRunId ??
              latestRun?.id ??
              null,
            extraContext: {
              mutation: "interaction",
              interactionId: acceptedContinuationInteraction.id,
              interactionKind: acceptedContinuationInteraction.kind,
              interactionStatus: acceptedContinuationInteraction.status,
              interactionContinuationPolicy:
                acceptedContinuationInteraction.continuationPolicy,
              interactionResolvedAt:
                acceptedInteractionResolvedAt.toISOString(),
            },
          });
          if (queued) {
            result.continuationRequeued += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }
      }

      if (issue.status === "in_review") {
        if (!participantAgentId || !pendingExecutionState) {
          const msSinceUpdate = now.getTime() - issue.updatedAt.getTime();
          if (msSinceUpdate < NO_LIVE_PATH_GRACE_THRESHOLD_MS) {
            result.skipped += 1;
            return;
          }
          // SUP-22272: this branch fires when no pending participant pointer
          // exists, so the recovery target is the assignee (delivery makes the
          // review participant the assignee). If that agent has run anywhere —
          // max(updatedAt, now - 6h) — the verdict is likely in flight and a
          // board mint is churn (parent SUP-21921): suppress. After 6h without
          // a run the mint proceeds exactly as before.
          if (
            issue.assigneeAgentId &&
            (await participantRanSince(
              db,
              issue.companyId,
              issue.assigneeAgentId,
              issue.updatedAt.getTime(),
              REVIEW_PARTICIPANT_LIVE_WINDOW_MS,
            ))
          ) {
            result.skipped += 1;
            return;
          }
          const existingAction = await recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id);
          // Key on this detector's own fingerprint, not just the shared kind:
          // the armed-review detector (non-in_review) also mints an agent-owned
          // `review_stage_unarmed` with a distinct fingerprint, and must not make
          // the in_review detector skip its own board escalation.
          if (
            existingAction?.kind === "review_stage_unarmed" &&
            existingAction.fingerprint === `review_stage_unarmed:${issue.companyId}:${issue.id}`
          ) {
            result.skipped += 1;
            return;
          }
          await recoveryActionsSvc.upsertSourceScoped({
            companyId: issue.companyId,
            sourceIssueId: issue.id,
            kind: "review_stage_unarmed",
            ownerType: "board",
            previousOwnerAgentId: issue.assigneeAgentId ?? null,
            cause: "review_stage_unarmed",
            fingerprint: `review_stage_unarmed:${issue.companyId}:${issue.id}`,
            evidence: {
              identifier: issue.identifier,
              status: issue.status,
              msSinceUpdate,
            },
            nextAction: "Re-arm the execution review stage by setting the current participant and state, or record an intentional manual resolution.",
            wakePolicy: null,
            monitorPolicy: null,
            maxAttempts: null,
            lastAttemptAt: now,
          });
          result.reviewStageUnarmed += 1;
          result.issueIds.push(issue.id);
          await logActivity(db, {
            companyId: issue.companyId,
            actorType: "system",
            actorId: "issue_graph_liveness_review_stage_unarmed",
            action: "issue.review_stage_unarmed_escalated",
            entityType: "issue",
            entityId: issue.id,
            details: {
              source: "recovery.reconcile_review_stage_unarmed",
              fingerprint: `review_stage_unarmed:${issue.companyId}:${issue.id}`,
            },
          });
          return;
        }
        const participantLatestRun = participantLatestRunForRecovery;

        if (
          !participantLatestRun ||
          !isTerminalIssueRun(participantLatestRun)
        ) {
          if (!agentInvokable) {
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: "in_review",
              latestRun: participantLatestRun,
              notice: buildExecutionReviewParticipantUnavailableNoticeSeed(),
              recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
              recoveryOwnerAgentId: participantAgentId,
              agentInvokability: agentInvokability,
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
          } else {
            result.skipped += 1;
          }
          return;
        }

        const participantAdapterFailureClassification =
          isUnsuccessfulTerminalIssueRun(participantLatestRun)
            ? classifyAdapterFailureForRecovery(
                participantLatestRun,
                recoveryNow,
              )
            : null;
        if (
          participantAdapterFailureClassification?.kind === "provider_quota"
        ) {
          const monitored = await scheduleProviderQuotaRecoveryMonitor({
            issue,
            latestRun: participantLatestRun,
            classification: participantAdapterFailureClassification,
          });
          if (monitored) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              issue,
              participantLatestRun,
              participantAdapterFailureClassification,
            );
            result.providerQuotaMonitored += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }
        if (
          participantAdapterFailureClassification?.kind ===
          "configuration_incomplete"
        ) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            recoveryCause: "configuration_incomplete",
            comment:
              "Paperclip classified the active review participant's latest adapter failure as " +
              "`configuration_incomplete`. Moving the issue to `blocked` with the configuration fix " +
              "recorded instead of repeatedly requeueing the reviewer.",
            agentInvokability: agentInvokability,
          });
          if (updated) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              issue,
              participantLatestRun,
              participantAdapterFailureClassification,
            );
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (!agentInvokable) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            notice: buildExecutionReviewParticipantUnavailableNoticeSeed(),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
            recoveryOwnerAgentId: participantAgentId,
            agentInvokability: agentInvokability,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (
          didAutomaticRecoveryFail(
            participantLatestRun,
            EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          )
        ) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            notice: buildExecutionReviewEscalationNotice(issue.kvLabels),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
            recoveryOwnerAgentId: participantAgentId,
            agentInvokability: agentInvokability,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (
          await hasQueuedIssueWake(
            issue.companyId,
            issue.id,
            participantAgentId,
          )
        ) {
          result.skipped += 1;
          return;
        }

        if (await isInvocationBudgetBlocked(issue, participantAgentId)) {
          result.skipped += 1;
          return;
        }

        const reviewOutcome: { retryExhausted?: boolean } = {};
        const queued = await enqueueStrandedIssueRecovery({
          issueId: issue.id,
          agentId: participantAgentId,
          reason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          source: "issue.execution_review_recovery",
          retryOfRunId: participantLatestRun.id,
          extraContext: {
            currentStageId: pendingExecutionState.currentStageId ?? null,
            currentStageType: pendingExecutionState.currentStageType ?? null,
            reviewRecoveryInstruction: reviewRecoveryInstruction(issue.kvLabels as Record<string, string> | null),
          },
          outcome: reviewOutcome,
        });
        if (queued) {
          result.reviewParticipantRequeued += 1;
          result.issueIds.push(issue.id);
        } else if (
          reviewOutcome.retryExhausted &&
          !(await hasActiveExecutionPath(issue.companyId, issue.id, null))
        ) {
          // Same exhaustion as the other lanes: the reviewer run's bounded
          // retries are spent, so escalate as the review-recovery failure it
          // is instead of skipping on every sweep with no live path. The
          // live-path re-read guards the write against a run or wake that
          // started after the loop's check — for ANY agent, not only the
          // participant: `blocked` is issue-wide, so another agent still
          // working the issue must never be blocked under.
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            notice: buildExecutionReviewEscalationNotice(issue.kvLabels),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
            boardEscalation: true,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          result.skipped += 1;
        }
        return;
      }

      if (issue.status === "todo") {
        if (!latestRun) {
          // The onboarding first task is deliberately created without a wake:
          // nothing runs and no token is spent until the user types. It is not
          // stranded work, so liveness dispatch must leave it alone until a
          // user comment exists (that comment wakes the assignee through the
          // normal comment path, and only then may recovery treat a lost wake
          // as stranded).
          if (await isAwaitingFirstUserInput(issue)) {
            if (issue.originKind === ONBOARDING_FIRST_TASK_ORIGIN_KIND) {
              result.onboardingFirstTaskExempted += 1;
            } else {
              result.skipped += 1;
            }
            return;
          }

          if (await hasQueuedIssueWake(issue.companyId, issue.id)) {
            result.skipped += 1;
            return;
          }

          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }

          const queued = await enqueueInitialAssignedTodoDispatch(
            issue,
            agentId,
          );
          if (queued) {
            result.assignmentDispatched += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (
          latestRun.status === "succeeded" &&
          !(await wasTodoHandedBackDuringOrAfterLatestRun(issue, latestRun))
        ) {
          result.skipped += 1;
          return;
        }

        if (didAutomaticRecoveryFail(latestRun, "assignment_recovery")) {
          if (assignedWorkSweepOwnsFailedRun(issue, latestRun, agentId)) {
            result.skipped += 1;
            return;
          }
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "todo",
            latestRun,
            agentInvokability: agentInvokability,
            notice: {
              body:
                "Paperclip tried to start this task again, but it still could not start. Press Retry to start it again. " +
                "Paperclip automatically retried dispatch for this assigned `todo` issue after a lost wake/run, " +
                "but it still has no live execution path. " +
                "Moving it to `blocked` so it is visible for intervention.",
              title: "No live execution path",
              tone: "danger",
            },
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        if (await isInvocationBudgetBlocked(issue, agentId)) {
          result.skipped += 1;
          return;
        }

        const dispatchOutcome: { retryExhausted?: boolean } = {};
        const queued = await enqueueStrandedIssueRecovery({
          issueId: issue.id,
          agentId,
          reason: "issue_assignment_recovery",
          retryReason: "assignment_recovery",
          source: "issue.assignment_recovery",
          retryOfRunId: latestRun.id,
          outcome: dispatchOutcome,
        });
        if (queued) {
          result.dispatchRequeued += 1;
          result.issueIds.push(issue.id);
        } else if (
          dispatchOutcome.retryExhausted &&
          !assignedWorkSweepOwnsFailedRun(issue, latestRun, agentId) &&
          !(await hasActiveExecutionPath(issue.companyId, issue.id, null))
        ) {
          // Same exhaustion as the in_progress lane: the lost dispatch's
          // bounded retries are spent, so escalate instead of skipping on
          // every sweep with no live path. The live-path re-read guards the
          // `blocked` write against a run or wake that started after the
          // loop's check.
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "todo",
            latestRun,
            boardEscalation: true,
            notice: buildNoRunningExecutionNoticeSeed({ status: "todo" }),
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          result.skipped += 1;
        }
        return;
      }

      if (!latestRun && !issue.checkoutRunId && !issue.executionRunId) {
        result.skipped += 1;
        return;
      }
      if (readDispositionRepairAttempt(latestRun)) {
        const outcome = await reconcileDispositionRepair(issue, latestRun);
        if (outcome === "queued") {
          result.continuationRequeued += 1;
          result.dispositionRepairRequeued += 1;
          result.issueIds.push(issue.id);
        } else if (outcome === "escalated") {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      const handoffEvidence = isExhaustedSuccessfulRunHandoff(latestRun);
      if (handoffEvidence) {
        if (isPluginManagedIssueLifecycle(issue)) {
          result.skipped += 1;
          return;
        }
        if (!handoffEvidence.exhausted) {
          result.skipped += 1;
          return;
        }

        // An interrupted corrective run is not evidence that the agent could
        // not choose a disposition: a graceful server shutdown (a deploy
        // restart, a lost process) ended the attempt before the agent
        // finished. The attempt cap counts attempts the agent got to finish,
        // so give the interrupted run the same bounded transient retry any
        // interrupted run gets — the retry keeps the handoff context, so it
        // is still the corrective run — and escalate only once that retry
        // budget is spent or a finished attempt still leaves no disposition.
        // Native-runtime corrective runs have no process-loss retry lane
        // (a graceful shutdown suspends their controller for reattach
        // instead of interrupting them; other native interruptions are
        // reconciled by their own finalizer), so the recovery enqueue
        // returns null for them and they escalate exactly as before.
        if (latestRun?.status === "interrupted") {
          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }
          const retried = await enqueueStrandedIssueRecovery({
            issueId: issue.id,
            agentId,
            reason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.successful_run_handoff_interrupted_retry",
            retryOfRunId: latestRun.id,
          });
          if (retried) {
            result.successfulRunHandoffRetried += 1;
            result.issueIds.push(issue.id);
            return;
          }
        }

        const updated = await escalateStrandedAssignedIssue({
          issue,
          previousStatus: "in_progress",
          latestRun,
          recoveryCause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
          successfulRunHandoffEvidence: handoffEvidence,
          agentInvokability: agentInvokability,
        });
        if (updated) {
          result.successfulRunHandoffEscalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      if (isSuccessfulInProgressContinuationRun(latestRun)) {
        const successfulRun = latestRun;

        if (successfulRun.livenessState === "blocked") {
          result.skipped += 1;
          return;
        }

        // A child with a live or durable waiting path must get a chance to use
        // the shared workspace. Repeated automatic parent continuations can
        // otherwise reacquire it before the child's resource retry is due.
        // This only gates recovery; explicit messages still follow admission.
        const workspace = parseObject(parseObject(successfulRun.contextSnapshot).paperclipWorkspace);
        if (workspace.mode === "shared_workspace" && (await healthyOpenChildIssues(issue, true)).length > 0) {
          result.productiveContinuationObserved += 1;
          result.skipped += 1;
          return;
        }

        if (!isProductiveContinuationRun(successfulRun)) {
          if (
            activeRecoveryAction ||
            isPluginManagedIssueLifecycle(issue) ||
            Boolean(issue.conversationAgentId)
          ) {
            result.skipped += 1;
            return;
          }
          const [activeRoutine, openChildren, queuedWake, pendingInteraction, recentRuns, automaticAttempts] = await Promise.all([
            db
              .select({ id: routines.id })
              .from(routines)
              .where(
                and(
                  eq(routines.companyId, issue.companyId),
                  eq(routines.parentIssueId, issue.id),
                  eq(routines.status, "active"),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null),
            openChildIssues(issue),
            hasQueuedIssueWake(issue.companyId, issue.id, agentId),
            db
              .select({ id: issueThreadInteractions.id })
              .from(issueThreadInteractions)
              .where(
                and(
                  eq(issueThreadInteractions.companyId, issue.companyId),
                  eq(issueThreadInteractions.issueId, issue.id),
                  eq(issueThreadInteractions.status, "pending"),
                  activeIssueInteractionCondition(),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null),
            db
              .select({
                source: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'source'`,
              })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, issue.companyId),
                  eq(heartbeatRuns.agentId, agentId),
                  sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`,
                ),
              )
              .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
              .limit(10),
            taskAutomaticAttempts(db, issue.companyId, issue.id, recoveryNow),
          ]);
          if (activeRoutine || openChildren.length > 0 || queuedWake || pendingInteraction) {
            result.skipped += 1;
            return;
          }

          let durableAttemptCount = 0;
          for (const row of recentRuns) {
            if (
              row.source === STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE ||
              row.source === ASSIGNED_WORK_CONTINUATION_SOURCE ||
              row.source === "issue.productive_terminal_continuation_recovery"
            ) {
              durableAttemptCount += 1;
            } else {
              break;
            }
          }

          const decision = decideStrandedSucceededInProgressRecovery({
            issueUpdatedAt: issue.updatedAt!,
            runId: successfulRun.id,
            runFinishedAt: successfulRun.finishedAt ?? null,
            runCreatedAt: successfulRun.createdAt!,
            runLivenessState: successfulRun.livenessState,
            runContextSnapshot: successfulRun.contextSnapshot,
            durableAttemptCount,
            now: recoveryNow,
            idleMs: opts?.succeededInProgressIdleMs,
            maxAttempts: opts?.succeededInProgressMaxAttempts,
          });
          if (decision.kind === "skip") {
            result.skipped += 1;
            return;
          }
          if (decision.kind === "defer") {
            opts?.onDeferredDeadline?.(decision.deferUntilMs);
            result.successfulContinuationObserved += 1;
            result.skipped += 1;
            return;
          }
          if (decision.kind === "escalate") {
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: "in_progress",
              latestRun: successfulRun,
              notice: buildNoRunningExecutionNoticeSeed({
                status: "in_progress",
                attempts: decision.attempt,
              }),
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }

          const sharedAllowance = continuationAllowance(
            automaticAttempts.started,
            recoveryNow,
            automaticAttempts.all,
          );
          if (!sharedAllowance.allowed) {
            opts?.onDeferredDeadline?.(sharedAllowance.retryAt.getTime());
            result.skipped += 1;
            return;
          }

          const sweepWindowCutoff = recoveryNow.getTime() - 60_000;
          while (
            strandedSucceededRecoveryTimes.length > 0 &&
            strandedSucceededRecoveryTimes[0]! <= sweepWindowCutoff
          ) {
            strandedSucceededRecoveryTimes.shift();
          }
          if (strandedSucceededRecoveryTimes.length >= strandedSucceededMaxPerSweep) {
            opts?.onDeferredDeadline?.(strandedSucceededRecoveryTimes[0]! + 60_000);
            result.skipped += 1;
            return;
          }

          const heldUntil = await automaticRunCreationHeldUntil(db, issue.companyId, {
            issueId: issue.id,
            sourceRunId: successfulRun.id,
          });
          if (heldUntil) {
            opts?.onDeferredDeadline?.(heldUntil.getTime());
            result.skipped += 1;
            return;
          }

          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            return;
          }

          const brakeSlot = await reserveAutomaticRunCreation(db, issue.companyId, {
            issueId: issue.id,
            sourceRunId: successfulRun.id,
          });
          if (brakeSlot.heldUntil) {
            opts?.onDeferredDeadline?.(brakeSlot.heldUntil.getTime());
            result.skipped += 1;
            return;
          }

          let queued: Awaited<ReturnType<typeof enqueueStrandedIssueRecovery>> = null;
          try {
            queued = await enqueueStrandedIssueRecovery({
              issueId: issue.id,
              agentId,
              reason: "issue_continuation_needed",
              retryReason: "issue_continuation_needed",
              source: STRANDED_SUCCEEDED_IN_PROGRESS_SOURCE,
              retryOfRunId: successfulRun.id,
              extraContext: {
                strandedSucceededAttempt: decision.nextAttempt,
                strandedSucceededMaxAttempts: decision.maxAttempts,
                strandedSucceededSourceRunId: decision.episodeSourceRunId,
              },
            });
          } catch (error) {
            await brakeSlot.release();
            throw error;
          }
          if (queued) {
            strandedSucceededRecoveryTimes.push(recoveryNow.getTime());
            result.continuationRequeued += 1;
            result.issueIds.push(issue.id);
          } else {
            await brakeSlot.release();
            result.skipped += 1;
          }
          return;
        }

        if (isRepeatedProductiveContinuationRecovery(successfulRun)) {
          // SUP-17009: a one-shot monitor that fired moments ago has null'd
          // `monitorNextCheckAt` and dispatched a continuation wake that is still
          // `queued` (its run has not reached `startedAt` yet). `hasFutureMonitorCheck`
          // and `hasActiveExecutionPath` both read that card as having no live path in
          // this window, so the escalation below would park it `blocked` and cancel the
          // run it just destroyed. A `queued` wake is a live execution path — stand down
          // the whole repeated-productive branch (no escalation, no duplicate requeue),
          // mirroring the queued-wake guard the `todo` lane applies.
          if (await hasQueuedIssueWake(issue.companyId, issue.id)) {
            result.skipped += 1;
            return;
          }
          // GGU-809: skip escalation if the assignee has shown visible progress
          // (comment or attachment) within the exemption window. Falling
          // through here lets the normal continuation-retry path enqueue the
          // next wake, which is the correct behaviour for batch workflows.
          const exempted = await hasRecentVisibleProgress(
            issue.companyId,
            issue.id,
            agentId,
            STRANDED_RECENT_PROGRESS_EXEMPTION_MS,
          );
          if (!exempted) {
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: "in_progress",
              latestRun: successfulRun,
              comment:
                "Paperclip automatically retried continuation for this assigned `in_progress` issue and the retry " +
                "made progress, but it still has no live execution path. Moving it to `blocked` so it is visible for intervention.",
              agentInvokability: agentInvokability,
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }
          result.recentProgressExempted += 1;
        }

        if (await isInvocationBudgetBlocked(issue, agentId)) {
          result.skipped += 1;
          return;
        }

        const queued = await enqueueStrandedIssueRecovery({
          issueId: issue.id,
          agentId,
          reason: "issue_continuation_needed",
          retryReason: "issue_continuation_needed",
          source: "issue.productive_terminal_continuation_recovery",
          retryOfRunId: successfulRun.id,
        });
        if (queued) {
          result.continuationRequeued += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        return;
      }
      let preparationRetry = false;
      if (isUnsuccessfulTerminalIssueRun(latestRun)) {
        const classification = classifyContinuationFailure(latestRun);

        if (
          classification.errorCode === CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE
        ) {
          const resolved = await resolveContinuationWaitingOnReview(issue);
          if (resolved) {
            result.waitingOnReviewResolved += 1;
            result.issueIds.push(issue.id);
            return;
          }

          const outcome = await reconcileDispositionRepair(issue, latestRun);
          if (outcome === "queued") {
            result.continuationRequeued += 1;
            result.dispositionRepairRequeued += 1;
            result.issueIds.push(issue.id);
          } else if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

          const databaseGrowthLimit =
            classification.errorCode === OPENCODE_DB_GROWTH_LIMIT_ERROR_CODE;
        // A failed run that stopped before provider work with a transient
        // preparation failure is continued by its own bounded retry. Its
        // executor schedules that retry after the failed write, and a slow
        // settlement or a stopped server can leave it unscheduled once the
        // settling check above lapses. Offer it to the same idempotent
        // scheduler below (one successor, the same budget); only exhaustion
        // or a refused continuation escalates it, and any other refusal
        // escalates it as before.
        preparationRetry = latestRun!.agentId === agentId
          && await failedRunOwnsPreparationRetry(issue.companyId, latestRun!.id);
        const sweepOwnsFailure = !preparationRetry && assignedWorkSweepOwnsFailedRun(issue, latestRun, agentId)
          && !(await failedRunWorkspaceHoldRefusesStart(db, { ...latestRun!, companyId: issue.companyId }));
        if (classification.kind === "non_retryable" && sweepOwnsFailure) {
          result.skipped += 1;
          return;
        }
        if (classification.kind === "non_retryable" && !preparationRetry) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_progress",
            latestRun,
            ...(databaseGrowthLimit ? { recoveryCause: "opencode_db_growth_limit" as const } : {}),
            // The growth-limit case gets the remediation spelled out: without it
            // the next owner reads "non-retryable" and re-runs the same command.
            agentInvokability: agentInvokability,
            notice: databaseGrowthLimit
              ? {
                body:
                  "Paperclip terminated this issue's run because its OpenCode database grew past the " +
                  "per-run budget. That is caused by a command whose output streams faster than the " +
                  "database can absorb it — each output chunk is written as a full snapshot — so " +
                  "retrying the same work would run the same command and fail the same way. " +
                  "Moving it to `blocked` so the offending command can be " +
                  "changed before resuming: redirect long or chatty command output to a file and " +
                  "report a bounded slice of it (`cmd > /tmp/run.log 2>&1; tail -100 /tmp/run.log`).",
                title: "OpenCode database growth limit",
                tone: "danger" as const,
              }
              : nonRetryableContinuationNotice(),
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          return;
        }

        const { consecutive, latestFinishedAt } = await summarizeRecentContinuationRetries(
          issue.companyId,
          issue.id,
          agentId,
          classification.errorCode,
        );
        // SUP-12466: apply the bounded-attempt policy to ANY unsuccessful terminal
        // run whose errorCode repeats, not only to runs already stamped
        // `retryReason === "issue_continuation_needed"`. A fresh dispatch failure
        // (consecutive === 1) still gets its one free retry; once the same errorCode
        // has repeated with zero progress (consecutive >= 2) -- or the latest run was
        // already a continuation retry -- the cap applies.
        if (!preparationRetry && (didAutomaticRecoveryFail(latestRun, "issue_continuation_needed") || consecutive >= 2)) {
          if (consecutive >= classification.maxAttempts && sweepOwnsFailure) {
            result.skipped += 1;
            return;
          }
          if (consecutive >= classification.maxAttempts) {
            const attemptCopy =
              consecutive <= 1 ? "" : ` (${consecutive}× attempts)`;
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: "in_progress",
              latestRun,
              notice: {
                body:
                  `Paperclip tried to continue this task again, but it still could not continue${consecutive > 1 ? ` after ${consecutive} tries` : ""}. ` +
                  "Press Retry to start it again from the saved work. " +
                  "Paperclip automatically retried continuation for this assigned `in_progress` issue after its live " +
                  "execution disappeared, but it still has no live execution path. " +
                  "Moving it to `blocked` so it is visible for intervention.",
                title: "No live execution path",
                tone: "danger" as const,
              },
              agentInvokability: agentInvokability,
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            return;
          }

          if (classification.baseBackoffMs > 0 && latestFinishedAt) {
            const elapsed = Date.now() - latestFinishedAt.getTime();
            const requiredDelay =
              classification.baseBackoffMs *
              Math.pow(2, Math.max(0, consecutive - 1));
            if (elapsed < requiredDelay) {
              opts?.onDeferredDeadline?.(latestFinishedAt.getTime() + requiredDelay);
              result.skipped += 1;
              return;
            }
          }
        }
      }

      if (await isInvocationBudgetBlocked(issue, agentId)) {
        result.skipped += 1;
        return;
      }

      const recoveryOutcome: StrandedRecoveryOutcome = {};
      const queued = await enqueueStrandedIssueRecovery({
        issueId: issue.id,
        agentId,
        reason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        source: "issue.continuation_recovery",
        retryOfRunId: latestRun?.id ?? issue.checkoutRunId ?? null,
        outcome: recoveryOutcome,
      });
      if (queued) {
        result.continuationRequeued += 1;
        result.issueIds.push(issue.id);
      } else if (
        (recoveryOutcome.retryExhausted || recoveryOutcome.continuationRefused || preparationRetry) &&
        !assignedWorkSweepOwnsFailedRun(issue, latestRun, agentId) &&
        !(await hasActiveExecutionPath(issue.companyId, issue.id, null))
      ) {
        // The failed run's bounded transient retries are all spent, so no
        // successor will ever be queued for it. Escalate rather than skip
        // on every sweep forever: the issue would otherwise stay
        // `in_progress` with no run and no path until a person noticed.
        // The live-path re-read guards the `blocked` write against a run or
        // wake that started after the loop's check.
        const updated = await escalateStrandedAssignedIssue({
          issue,
          previousStatus: "in_progress",
          latestRun,
          // A spent preparation retry already followed the fork's bounded
          // scheduler. Keep its source-scoped owner action and wake; only the
          // separate generic continuation exhaustion parks on the board.
          boardEscalation: !preparationRetry,
          notice: recoveryOutcome.retryExhausted ? {
              body:
                "Paperclip tried to continue this task again, but it still could not continue. " +
                "Press Retry to start it again from the saved work. " +
                "Paperclip automatically retried continuation for this assigned `in_progress` issue after its live " +
                "execution disappeared, but the bounded retry budget is spent and it still has no live execution path. " +
                "Moving it to `blocked` so it is visible for intervention.",
              title: "No live execution path",
              tone: "danger" as const,
            }
            : recoveryOutcome.continuationRefused ? CONTINUATION_REFUSED_NOTICE
            : nonRetryableContinuationNotice(),
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
      } else {
        result.skipped += 1;
      }
      });
      if (!completed) result.skipped += 1;
    }

    if (!opts?.skipRelatedRecovery) {
      const orphanBlockerRecovery = await reconcileUnassignedBlockingIssues(opts);
      result.orphanBlockersAssigned = orphanBlockerRecovery.assigned;
      result.skipped += orphanBlockerRecovery.skipped;
      result.issueIds.push(...orphanBlockerRecovery.issueIds);

      const activeRecovery = await reconcileActiveRecoveryActions(opts);
      result.continuationRequeued += activeRecovery.requeued;
      result.escalated += activeRecovery.escalated;
      result.skipped += activeRecovery.skipped;
      result.issueIds.push(...activeRecovery.issueIds);

      // SUP-16698: a no-replay hold that outlived its action has no clearing event
      // anywhere else, so clear it here on the same startup + periodic recovery pass
      // that disposes recovery actions. `reconcileActiveRecoveryActions` above covers
      // `active`/`escalated`; this covers the already-`resolved` residual.
      const staleReplayHolds = await clearStaleRecoveryReplayHolds(db, new Date(), {
        companyId: opts?.companyId ?? undefined,
        issueId: opts?.issueId ?? undefined,
      });
      result.staleReplayHoldsCleared += staleReplayHolds.cleared;
      result.issueIds.push(...staleReplayHolds.issueIds);
    }

    result.issueIds = [...new Set(result.issueIds)];

    return result;
  }

  const DEPENDENCY_WAKE_REARM_CAP_RELOG_INTERVAL_MS = 5 * 60_000;
  let lastDependencyWakeReArmCapActivityLogAt: Date | null = null;

  async function reconcileResolvedDependencyWakeBackstop(opts?: ResolvedDependencyWakeBackstopOptions) {
    const result = {
      checked: 0,
      healed: 0,
      existingWakeSkipped: 0,
      selfBlockedSkipped: 0,
      failedWakeBackoffSkipped: 0,
      livePathSkipped: 0,
      interactionSkipped: 0,
      pauseHoldSkipped: 0,
      notReadySkipped: 0,
      attributedWithheld: 0,
      candidateLimitSkipped: 0,
      reArmCapSkipped: 0,
      reArmCapEscalated: 0,
      reArmCapEscalatedIssueIds: [] as string[],
      deferredOrFailed: 0,
      enqueueFailed: 0,
      zeroBlockerObserved: 0,
      zeroBlockerHealed: 0,
      zeroBlockerActiveRecoverySkipped: 0,
      issueIds: [] as string[],
      repeatedFailureIssueIds: [] as string[],
    };

    const source = opts?.source ?? "issue_graph_liveness.backstop";
    const requestedByActorId =
      source === "workspace.finalize"
        ? "heartbeat_finalize"
        : "issue_graph_liveness_backstop";
    const payloadBackstop =
      source === "workspace.finalize"
        ? "workspace_finalize_reconciliation"
        : "issue_graph_liveness_reconciliation";
    const useCursor = !opts?.blockerIssueId && !opts?.issueId;
    const config = loadConfig();
    const windowMs = opts?.rearmWindowMs ?? config.resolvedDependencyWakeRearmWindowMs;
    const maxCount = opts?.rearmMaxCount ?? config.resolvedDependencyWakeRearmMaxCount;
    const cutoff = opts?.now ? new Date(opts.now.getTime() - windowMs) : new Date(Date.now() - windowMs);
    const reArmCapNow = opts?.now ?? new Date();
    const shouldLogReArmCap =
      !lastDependencyWakeReArmCapActivityLogAt ||
      reArmCapNow.getTime() -
        lastDependencyWakeReArmCapActivityLogAt.getTime() >=
      DEPENDENCY_WAKE_REARM_CAP_RELOG_INTERVAL_MS;

    const queryCandidates = (afterIssueId: string | null) => {
      const filters = [
        eq(issues.status, "blocked"),
        isNull(issues.conversationAgentId),
        visibleIssueCondition(),
        sql`${issues.assigneeAgentId} is not null`,
      ];
      if (opts?.companyId) filters.push(eq(issues.companyId, opts.companyId));
      if (opts?.issueId) filters.push(eq(issues.id, opts.issueId));
      if (afterIssueId) filters.push(gt(issues.id, afterIssueId));

      if (opts?.blockerIssueId) {
        filters.push(
          eq(issueRelations.companyId, issues.companyId),
          eq(issueRelations.type, "blocks"),
          eq(issueRelations.issueId, opts.blockerIssueId),
          eq(issueRelations.relatedIssueId, issues.id),
        );
        return db
          .select({
            id: issues.id,
            companyId: issues.companyId,
            identifier: issues.identifier,
            assigneeAgentId: issues.assigneeAgentId,
            blockedTransitionAt: issues.blockedTransitionAt,
            monitorNextCheckAt: issues.monitorNextCheckAt,
            executionState: issues.executionState,
            unblockDescriptor: issues.unblockDescriptor,
            totalCount: sql<number>`count(*) over()::int`,
          })
          .from(issueRelations)
          .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
          .where(and(...filters))
          .orderBy(asc(issues.id))
          .limit(RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT);
      }

      return db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          assigneeAgentId: issues.assigneeAgentId,
          blockedTransitionAt: issues.blockedTransitionAt,
          monitorNextCheckAt: issues.monitorNextCheckAt,
          executionState: issues.executionState,
          unblockDescriptor: issues.unblockDescriptor,
          totalCount: sql<number>`count(*) over()::int`,
        })
        .from(issues)
        .where(and(...filters))
        .orderBy(asc(issues.id))
        .limit(RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT);
    };

    let candidateRows = await queryCandidates(
      useCursor ? resolvedDependencyWakeBackstopCandidateCursor : null,
    );
    if (
      useCursor &&
      candidateRows.length === 0 &&
      resolvedDependencyWakeBackstopCandidateCursor
    ) {
      resolvedDependencyWakeBackstopCandidateCursor = null;
      candidateRows = await queryCandidates(null);
    }
    const totalCandidateCount = candidateRows[0]?.totalCount ?? 0;
    const candidates = candidateRows.map(
      ({ totalCount: _totalCount, ...candidate }) => candidate,
    );
    result.checked = candidates.length;
    result.candidateLimitSkipped = Math.max(
      0,
      totalCandidateCount - candidates.length,
    );
    const lastCandidate = candidates[candidates.length - 1] ?? null;
    if (useCursor) {
      resolvedDependencyWakeBackstopCandidateCursor =
        result.candidateLimitSkipped > 0 && lastCandidate
          ? lastCandidate.id
          : null;
    }
    if (result.candidateLimitSkipped > 0) {
      logger.warn(
        {
          processed: candidates.length,
          skipped: result.candidateLimitSkipped,
          limit: RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT,
          nextCursor: useCursor
            ? resolvedDependencyWakeBackstopCandidateCursor
            : null,
          source,
          blockerIssueId: opts?.blockerIssueId ?? null,
        },
        "issue graph liveness backstop deferred resolved dependency wake candidates past page limit",
      );
    }

    const candidatesByCompany = new Map<string, typeof candidates>();

    for (const candidate of candidates) {
      const companyCandidates =
        candidatesByCompany.get(candidate.companyId) ?? [];
      companyCandidates.push(candidate);
      candidatesByCompany.set(candidate.companyId, companyCandidates);
    }

    for (const [
      companyId,
      companyCandidates,
    ] of candidatesByCompany.entries()) {
      const readinessMap = await issuesSvc.listDependencyReadiness(
        companyId,
        companyCandidates.map((candidate) => candidate.id),
      );

      for (const candidate of companyCandidates) {
        const agentId = candidate.assigneeAgentId;
        if (!agentId) continue;

        const readiness = readinessMap.get(candidate.id);
        const resolvedBlockerIssueId = readiness?.blockerIssueIds[0] ?? null;
        const zeroBlockerHeal =
          readiness != null &&
          readiness.isDependencyReady &&
          readiness.blockerIssueIds.length === 0;
        if (zeroBlockerHeal) {
          result.zeroBlockerObserved += 1;
        } else if (
          !readiness ||
          !readiness.isDependencyReady ||
          readiness.blockerIssueIds.length === 0 ||
          !resolvedBlockerIssueId
        ) {
          result.notReadySkipped += 1;
          continue;
        }

        // SUP-24126: a descriptor-only ADR-072 §6 stage park is a deliberate
        // park with no blocker edge, so "zero blockers" is its steady state,
        // not stranding. Leave it for its named unblock path. Applies only to
        // the zero-blocker heal: a stage-parked card whose real blockers have
        // all resolved still takes the normal blockers-resolved wake.
        if (zeroBlockerHeal && isDescriptorOnlyStagePark(candidate)) {
          result.livePathSkipped += 1;
          continue;
        }

        // fork-specific: a self-owned descriptor park (usable descriptor naming
        // the card's own assignee agent, zero blockers) is a deliberate park by
        // that agent; do not wake it back into the park. Zero-blocker heal only.
        if (zeroBlockerHeal && isSelfOwnedDescriptorPark(candidate)) {
          result.livePathSkipped += 1;
          continue;
        }

        // Zero-blocker heal path: a live recovery action owns the issue, so
        // waking it here would race that path and re-create the re-arm ->
        // re-dead loop. Skip and count instead. An exhausted action does not
        // count as live (see hasActiveOrEscalatedRecoveryAction), so the heal
        // still runs once the sweep has given up.
        if (zeroBlockerHeal && (await hasActiveOrEscalatedRecoveryAction(companyId, candidate.id))) {
          result.zeroBlockerActiveRecoverySkipped += 1;
          continue;
        }

        // The operator's latest tree-hold release for this issue declined
        // the wake ("unpaused but will not start"); the heal must not
        // override that explicit resume decision.
        if (zeroBlockerHeal && (await latestTreeHoldReleaseDeclinedWake(companyId, candidate.id, candidate.blockedTransitionAt))) {
          result.pauseHoldSkipped += 1;
          continue;
        }

        // Level-triggered dedup: key on the full blocker set (the current ready
        // state), not on any single resolved edge. An older completed per-edge
        // wake for an earlier partial resolution has a different key, so it does
        // not suppress this wake. The shared helper still suppresses a duplicate
        // wake for the SAME ready state, which bounds reconciliation.
        //
        // The zero-blocker heal has no ready state to key on (its blocker set is
        // empty, so every state key would collide), so it keeps the fork key and
        // the any-key lookup.
        const idempotencyKey = zeroBlockerHeal
          ? buildIssueZeroBlockerHealWakeIdempotencyKey({ dependentIssueId: candidate.id })
          : buildIssueBlockersResolvedWakeStateKey({
              dependentIssueId: candidate.id,
              blockerIssueIds: readiness?.blockerIssueIds ?? [],
              blockedTransitionAt: candidate.blockedTransitionAt,
            });
        // The re-arm cap below counts consumed wakes, and must count them across
        // BOTH keyings so a wake emitted before the cutover still counts.
        const idempotencyKeys = zeroBlockerHeal
          ? [idempotencyKey]
          : [
              idempotencyKey,
              ...(resolvedBlockerIssueId
                ? [
                    buildIssueBlockersResolvedWakeIdempotencyKey({
                      dependentIssueId: candidate.id,
                      resolvedBlockerIssueId,
                    }),
                  ]
                : []),
            ];
        const existingWake = zeroBlockerHeal
          ? await findExistingIssueBlockersResolvedWakeForAnyKey(db, {
              companyId,
              idempotencyKeys,
              completedRearmCutoff: cutoff,
            })
          : await findExistingIssueBlockersResolvedWakeForReadyState(db, {
              companyId,
              dependentIssueId: candidate.id,
              blockerIssueIds: readiness?.blockerIssueIds ?? [],
              blockedTransitionAt: candidate.blockedTransitionAt,
              // Two independent cutoffs: blockedTransitionAt scopes a finished
              // canonical wake to the generation it was requested in, and the
              // re-arm-age `cutoff` lets a same-generation wake that aged out
              // re-arm so the cap and the blocked_without_blockers escalation
              // still fire.
              completedRearmCutoff: cutoff,
            });
        if (existingWake) {
          result.existingWakeSkipped += 1;
          continue;
        }
        // The assignee agent opened this blocked cycle itself, knowing its recorded
        // blockers were resolved: it is waiting on something outside the blocker
        // graph. Re-waking it here made it re-block on every sweep (each re-block
        // stamps a new cycle, so the ready-state key never repeats).
        if (await wasBlockedByAssigneeAgent(companyId, candidate.id, agentId, candidate.blockedTransitionAt, readiness.blockerIssueIds)) {
          result.selfBlockedSkipped += 1;
          continue;
        }

        // SUP-17092/A: withhold the dependent wake when the RESOLVED BLOCKER's
        // landing was attributed away to a shared carrier (ADR-091 D1). The
        // backstop is an additional issue_blockers_resolved producer; a done
        // that discharged no delivery on the shared branch must not fire a
        // phantom cascade during periodic reconciliation, even while the live
        // publishSkipped marker is still inside the grace window. This is the
        // fifth producer wired to readAttributedLandingDischarge — the other
        // four are the issue-update, issue-comment, and recovery-action-
        // resolution routes plus the native status-decision committer.
        // Level-triggered: clause 2 of the predicate reads live
        // executionState, so a later cleared publishSkipped (or a re-parked
        // non-terminal blocker) emits the wake on a subsequent pass. Deduped so
        // the backstop writes at most one durable withhold row per
        // (dependent, resolved blocker).
        if (resolvedBlockerIssueId) {
          const discharge = await readAttributedLandingDischarge(
            db,
            companyId,
            resolvedBlockerIssueId,
          );
          if (discharge.attributed) {
            const alreadyWithheldRows = await db
              .select({ id: activityLog.id })
              .from(activityLog)
              .where(
                and(
                  eq(activityLog.companyId, companyId),
                  eq(activityLog.action, "issue.dependency_wake_withheld"),
                  eq(activityLog.entityType, "issue"),
                  eq(activityLog.entityId, candidate.id),
                  sql`${activityLog.details}->>'resolvedBlockerIssueId' = ${resolvedBlockerIssueId}`,
                  sql`${activityLog.details}->>'producer' = 'issue_graph_liveness_backstop'`,
                ),
              )
              .limit(1);
            if (alreadyWithheldRows.length === 0) {
              try {
                await logActivity(
                  db,
                  buildDependencyWakeWithheldActivity({
                    companyId,
                    agentId,
                    runId: opts?.runId ?? null,
                    agentApiKeyId: null,
                    dependentIssueId: candidate.id,
                    resolvedBlockerIssueId,
                    blockerIssueIds: readiness?.blockerIssueIds ?? [],
                    producer: "issue_graph_liveness_backstop",
                    discharge,
                  }),
                );
              } catch (err) {
                logger.warn(
                  { err, issueId: candidate.id, resolvedBlockerIssueId, source },
                  "failed to audit withheld dependency wake from the resolved dependency wake backstop",
                );
              }
            }
            result.attributedWithheld += 1;
            continue;
          }
        }

        // Canonical stable-key rows represent the FULL (dependent,
        // blocker-set) ready state, so they count by idempotency key ALONE —
        // the payload's resolved-blocker edge depends on which edge a producer
        // happened to name for a multi-blocker set, and filtering on it would
        // omit same-key rows and let wakes exceed the cap. Legacy per-edge keys
        // keep edge-scoped matching: their key already embeds the resolved
        // blocker, so an unrelated edge never counts for the current one.
        const legacyWakeKeys = idempotencyKeys.slice(1);
        const stateWakeKeys = idempotencyKeys.slice(0, 1);
        const wakeKeyPredicate = resolvedBlockerIssueId
          ? or(
              ...(legacyWakeKeys.length > 0
                ? [inArray(agentWakeupRequests.idempotencyKey, legacyWakeKeys)]
                : []),
              ...(stateWakeKeys.length > 0
                ? [inArray(agentWakeupRequests.idempotencyKey, stateWakeKeys)]
                : []),
            )
          : inArray(agentWakeupRequests.idempotencyKey, idempotencyKeys);
        // Only a succeeded run with no net effect on this dependent is exempt
        // from the budget. Candidates are woken while blocked, so a run changes
        // status only if its last status write leaves the issue outside
        // `blocked` (a checkout followed by a re-park nets out). A comment or a
        // new blocker edge always counts. Failed, timed-out, cancelled, refused,
        // and run-less historical wakes stay countable.
        const wakeChangedDependent = or(
          isNull(agentWakeupRequests.runId),
          sql`not exists (
            select 1 from ${heartbeatRuns}
            where ${heartbeatRuns.id} = ${agentWakeupRequests.runId}
              and ${heartbeatRuns.status} = 'succeeded'
          )`,
          sql`exists (
            select 1 from ${activityLog}
            where ${activityLog.companyId} = ${agentWakeupRequests.companyId}
              and ${activityLog.runId} = ${agentWakeupRequests.runId}
              and ${activityLog.entityType} = 'issue'
              and ${activityLog.entityId} = ${candidate.id}
              and (
                (${activityLog.action} = 'issue.updated' and ${activityLog.details}->'changes' ? 'status'
                    and coalesce((
                      select last.details->'changes'->'status'->>'to'
                      from activity_log last
                      where last.company_id = ${agentWakeupRequests.companyId}
                        and last.run_id = ${agentWakeupRequests.runId}
                        and last.entity_type = 'issue'
                        and last.entity_id = ${candidate.id}
                        and last.action = 'issue.updated'
                        and last.details->'changes' ? 'status'
                      order by last.created_at desc, last.id desc
                      limit 1
                    ), 'blocked') <> 'blocked')
                or ${activityLog.action} = 'issue.comment_added'
                or (${activityLog.action} = 'issue.blockers_updated'
                    and jsonb_array_length(coalesce(${activityLog.details}->'addedBlockedByIssueIds', '[]'::jsonb)) > 0)
              )
          )`,
        );
        const consumedWakes = idempotencyKeys.length > 0 ? await db
          .select({ count: count() })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, companyId),
              inArray(agentWakeupRequests.status, ["completed", "failed", "timed_out"]),
              wakeKeyPredicate,
              wakeChangedDependent,
            ),
          )
          .then((rows) => rows[0]?.count ?? 0) : 0;
        if (candidate.monitorNextCheckAt) {
          result.livePathSkipped += 1;
          continue;
        }

        if (consumedWakes >= maxCount) {
          if (await hasActiveOrEscalatedRecoveryAction(companyId, candidate.id)) {
            result.reArmCapSkipped += 1;
            continue;
          }
          const reArmSvc = issueRecoveryActionService(db);
          await reArmSvc.upsertSourceScoped({
            companyId,
            sourceIssueId: candidate.id,
            kind: "blocked_without_blockers",
            ownerType: "board",
            previousOwnerAgentId: candidate.assigneeAgentId ?? null,
            cause: "dependency_wake_rearm_cap_exhausted",
            fingerprint: `drearm:${companyId}:${candidate.id}`,
            evidence: {
              identifier: candidate.identifier,
              reArmCount: consumedWakes,
              reArmMax: maxCount,
            },
            nextAction:
              "This issue has been woken multiple times after its blockers resolved. Investigate platform refusal, " +
              "all blockers terminal without a valid continuation, or an unlinked real blocker; repair the dependency " +
              "or assign the next action.",
            wakePolicy: null,
            monitorPolicy: null,
            maxAttempts: null,
            lastAttemptAt: new Date(),
          });
          result.reArmCapEscalated++;
          result.reArmCapEscalatedIssueIds.push(candidate.id);
          continue;
        }

        if (
          (await hasActiveExecutionPath(companyId, candidate.id, agentId, candidate.monitorNextCheckAt)) ||
          (await hasQueuedIssueWake(companyId, candidate.id, agentId))
        ) {
          result.livePathSkipped += 1;
          continue;
        }

        if (await hasPendingWakeInteraction(db, companyId, candidate.id)) {
          result.interactionSkipped += 1;
          continue;
        }

        if (
          await isAutomaticRecoverySuppressedByPauseHold(
            db,
            companyId,
            candidate.id,
            treeControlSvc,
          )
        ) {
          result.pauseHoldSkipped += 1;
          continue;
        }

        const rearmWindowMs = opts?.rearmWindowMs;
        const rearmMaxCount = opts?.rearmMaxCount;
        if (rearmWindowMs && rearmMaxCount) {
          const since = new Date(reArmCapNow.getTime() - rearmWindowMs);
          const wakeCount = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(agentWakeupRequests)
            .where(
              and(
                eq(agentWakeupRequests.companyId, companyId),
                eq(agentWakeupRequests.reason, ISSUE_BLOCKERS_RESOLVED_WAKE_REASON),
                wakeKeyPredicate,
                gte(agentWakeupRequests.requestedAt, since),
                wakeChangedDependent,
              ),
            )
            .then((rows) => rows[0]?.count ?? 0);
          if (wakeCount >= rearmMaxCount) {
            result.reArmCapSkipped += 1;
            logger.warn(
              {
                issueId: candidate.id,
                identifier: candidate.identifier,
                wakeCount,
                rearmMaxCount,
                rearmWindowMs,
              },
              "resolved dependency wake re-arm cap reached — dependent stuck, needs escalation",
            );
            if (shouldLogReArmCap) {
              await logActivity(db, {
                companyId,
                actorType: "system",
                actorId: "system",
                agentId: null,
                runId: null,
                action: "issue.dependency_wake_rearm_cap_reached",
                entityType: "issue",
                entityId: candidate.id,
                details: {
                  source,
                  identifier: candidate.identifier,
                  idempotencyKeys,
                  consumedCount: wakeCount,
                  maxCount: rearmMaxCount,
                  blockerIssueIds: readiness?.blockerIssueIds ?? [],
                },
              });
            }
            continue;
          }
        }

        try {
          const wake = await deps.enqueueWakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            payload: {
              issueId: candidate.id,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness?.blockerIssueIds ?? [],
              backstop: payloadBackstop,
              ...(zeroBlockerHeal ? { zeroBlockerHeal: true } : {}),
            },
            idempotencyKey,
            // Heartbeat's own canonical ready-state lookup derives the
            // generation (blockedTransitionAt) itself; hand it the same
            // re-arm-age cutoff the producer lookup used.
            completedRearmCutoff: cutoff,
            requestedByActorType: "system",
            requestedByActorId,
            contextSnapshot: {
              issueId: candidate.id,
              taskId: candidate.id,
              wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
              source,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness?.blockerIssueIds ?? [],
              blockedTransitionAt: candidate.blockedTransitionAt,
              ...(zeroBlockerHeal ? { zeroBlockerHeal: true } : {}),
            },
          });
          if (!wake) {
            // enqueueWakeup returns null for normal deferred/skipped paths
            // such as disabled wake-on-demand or concurrency gating. That is
            // not an enqueue error, but the backstop still did not heal now.
            result.deferredOrFailed += 1;
            continue;
          }

          result.healed += 1;
          if (zeroBlockerHeal) result.zeroBlockerHealed += 1;
          result.issueIds.push(candidate.id);

          await logActivity(db, {
            companyId,
            actorType: "system",
            actorId: "issue_graph_liveness_backstop",
            agentId,
            runId: wake.id,
            action: "issue.blockers_resolved_wake_emitted",
            entityType: "issue",
            entityId: candidate.id,
            details: {
              source,
              wakeupRunId: wake.id,
              ...(opts?.runId ? { triggerRunId: opts.runId } : {}),
              idempotencyKey,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness?.blockerIssueIds ?? [],
              ...(zeroBlockerHeal ? { zeroBlockerHeal: true } : {}),
            },
          });
        } catch (err) {
          result.deferredOrFailed += 1;
          result.enqueueFailed += 1;
          logger.warn(
            { err, issueId: candidate.id, agentId, idempotencyKey, source },
            "failed to enqueue dependency wake from issue graph liveness backstop",
          );
        }
      }
    }

    if (result.healed > 0) {
      logger.warn(
        {
          healed: result.healed,
          issueIds: result.issueIds,
          source,
          blockerIssueId: opts?.blockerIssueId ?? null,
        },
        "issue graph liveness backstop healed resolved blocked dependency wakes",
      );
    }
    if (result.repeatedFailureIssueIds.length > 0) {
      logger.warn(
        {
          issueIds: result.repeatedFailureIssueIds,
          source,
        },
        "issue graph liveness backstop is backing off blocked tasks whose resolved-dependency runs keep failing",
      );
    }

    if (result.zeroBlockerObserved > 0) {
      logger.warn(
        {
          observed: result.zeroBlockerObserved,
          healed: result.zeroBlockerHealed,
          activeRecoverySkipped: result.zeroBlockerActiveRecoverySkipped,
          source,
        },
        "issue graph liveness backstop swept zero-blocker blocked issues",
      );
    }

    if (result.reArmCapSkipped > 0 && shouldLogReArmCap) {
      lastDependencyWakeReArmCapActivityLogAt = reArmCapNow;
    }

    // A stalled child or blocker: tell whoever waits on it, once per stall
    // (blocker-stall-wakeups.ts). This sweep visits each blocked issue, which
    // covers a board action already resolved as "blocked".
    if (!opts?.runId && !opts?.blockerIssueId) {
      const stalls = await wakeWaitersOfStalledIssues(db, deps.enqueueWakeup as BlockerStallWakeup,
        { companyId: opts?.companyId ?? null, issueId: opts?.issueId ?? null });
      // Counted with the dependency wakes, so the worker retries a failed one.
      result.enqueueFailed += stalls.failed;
      if (stalls.retryAt !== null) opts?.onDeferredDeadline?.(stalls.retryAt);
    }
    if (opts?.blockerIssueId) {
      try {
        await wakeReadyPoolDependentsForBlocker(db, opts.blockerIssueId);
      } catch (err) {
        logger.warn(
          { err, blockerIssueId: opts.blockerIssueId, source },
          "failed to wake unassigned pool dependents after blocker finality",
        );
      }
    }
    return result;
  }

  async function reconcilePendingReviewRearm(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
    rearmWindowMs?: number;
    rearmMaxCount?: number;
  }) {
    const result = {
      checked: 0,
      reArmed: 0,
      dependencyBlockedSkipped: 0,
      livePathSkipped: 0,
      queuedWakeSkipped: 0,
      interactionSkipped: 0,
      pauseHoldSkipped: 0,
      notReadySkipped: 0,
      candidateLimitSkipped: 0,
      reArmCapSkipped: 0,
      reArmCapExhausted: 0,
      reArmCapExhaustedIssueIds: [] as string[],
      deferredOrFailed: 0,
      enqueueFailed: 0,
      issueIds: [] as string[],
    };

    const source = "issue_graph_liveness.pending_review_rearm";
    const requestedByActorId = "issue_graph_liveness_pending_review_rearm";
    const config = loadConfig();
    const windowMs = opts?.rearmWindowMs ?? config.pendingReviewRearmWindowMs;
    const maxCount = opts?.rearmMaxCount ?? config.pendingReviewRearmMaxCount;
    const now = opts?.now ?? new Date();
    const cutoff = new Date(now.getTime() - windowMs);
    const recoveryActionsSvc = issueRecoveryActionService(db);

    const filters = [
      eq(issues.status, "in_review"),
      // SUP-18199 baseline: harness cards are not rearm candidates.
      isNull(issues.harnessKind),
      sql`${issues.executionState}->>'status' = 'pending'`,
      sql`${issues.executionState}->>'currentStageType' = 'review'`,
      sql`NOT EXISTS (
        SELECT 1
        FROM ${issueExecutionDecisions}
        WHERE ${issueExecutionDecisions.issueId} = ${issues.id}
          AND ${issueExecutionDecisions.stageId}::text = ${issues.executionState}->>'currentStageId'
      )`,
      sql`${issues.executionState}->'currentParticipant'->>'type' = 'agent'`,
      sql`${issues.executionState}->'currentParticipant'->>'agentId' is not null`,
      sql`not exists (
        select 1
        from ${unWakeableArchives}
        where ${unWakeableArchives.issueId} = ${issues.id}
          and ${unWakeableArchives.companyId} = ${issues.companyId}
          and ${unWakeableArchives.policy} = 'stale_in_review_child'
      )`,
      lt(issues.updatedAt, cutoff),
    ];
    if (opts?.companyId) filters.push(eq(issues.companyId, opts.companyId));

    const rows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        executionState: issues.executionState,
        updatedAt: issues.updatedAt,
        totalCount: sql<number>`count(*) over()::int`,
      })
      .from(issues)
      .where(and(...filters))
      .orderBy(asc(issues.id))
      .limit(PENDING_REVIEW_REARM_CANDIDATE_LIMIT);

    result.checked = rows.length;
    result.candidateLimitSkipped = Math.max(0, (rows[0]?.totalCount ?? 0) - rows.length);

    const candidates = rows.map(({ totalCount: _totalCount, ...candidate }) => candidate);
    const candidatesByCompany = new Map<string, typeof candidates>();

    for (const candidate of candidates) {
      const companyCandidates = candidatesByCompany.get(candidate.companyId) ?? [];
      companyCandidates.push(candidate);
      candidatesByCompany.set(candidate.companyId, companyCandidates);
    }

    for (const [companyId, companyCandidates] of candidatesByCompany.entries()) {
      const readinessMap = await issuesSvc.listDependencyReadiness(
        companyId,
        companyCandidates.map((candidate) => candidate.id),
      );

      for (const candidate of companyCandidates) {
        try {
        const readiness = readinessMap.get(candidate.id);
        if (!readiness?.isDependencyReady) {
          result.dependencyBlockedSkipped += 1;
          continue;
        }

        const state = parseIssueExecutionState(candidate.executionState);
        const participant = state?.currentParticipant;
        if (participant?.type !== "agent" || !participant.agentId) {
          result.notReadySkipped += 1;
          continue;
        }
        const agentId = participant.agentId;

        if (await hasActiveExecutionPath(companyId, candidate.id, agentId)) {
          result.livePathSkipped += 1;
          continue;
        }

        if (await hasQueuedIssueWake(companyId, candidate.id, agentId)) {
          result.queuedWakeSkipped += 1;
          continue;
        }

        if (await hasPendingWakeInteraction(db, companyId, candidate.id)) {
          result.interactionSkipped += 1;
          continue;
        }

        if (await isAutomaticRecoverySuppressedByPauseHold(db, companyId, candidate.id, treeControlSvc)) {
          result.pauseHoldSkipped += 1;
          continue;
        }

        const consumedCount = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, companyId),
              eq(agentWakeupRequests.agentId, agentId),
              eq(agentWakeupRequests.reason, PENDING_REVIEW_REARM_REASON),
              sql`${agentWakeupRequests.payload} ->> 'rearm' = 'true'`,
              sql`${agentWakeupRequests.payload} ->> 'issueId' = ${candidate.id}`,
              gte(agentWakeupRequests.requestedAt, cutoff),
              inArray(agentWakeupRequests.status, ["completed", "failed", "timed_out"]),
            ),
          )
          .then((rows) => rows[0]?.count ?? 0);

        if (consumedCount >= maxCount) {
          result.reArmCapSkipped += 1;
          if (!(await hasActiveOrEscalatedRecoveryAction(companyId, candidate.id))) {
            await recoveryActionsSvc.upsertSourceScoped({
              companyId,
              sourceIssueId: candidate.id,
              kind: "pending_review_rearm_cap_exhausted",
              ownerType: "board",
              previousOwnerAgentId: agentId,
              cause: "pending_review_rearm_cap_exhausted",
              fingerprint: `prr:${companyId}:${candidate.id}`,
              evidence: {
                identifier: candidate.identifier,
                reArmCount: consumedCount,
                reArmMax: maxCount,
                reArmWindowMs: windowMs,
              },
              nextAction:
                "This issue's pending review was re-armed repeatedly without a decision. Review and take action.",
              wakePolicy: null,
              monitorPolicy: null,
              maxAttempts: null,
              lastAttemptAt: now,
            });
            result.reArmCapExhausted += 1;
            result.reArmCapExhaustedIssueIds.push(candidate.id);
          }
          continue;
        }

        const executionStage = buildExecutionStageWakeContextFromState(state);
        if (!executionStage) {
          result.notReadySkipped += 1;
          continue;
        }

        try {
          const wake = await deps.enqueueWakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: PENDING_REVIEW_REARM_REASON,
            payload: {
              issueId: candidate.id,
              mutation: "update",
              executionStage,
              rearm: true,
            },
            requestedByActorType: "system",
            requestedByActorId,
            contextSnapshot: {
              issueId: candidate.id,
              taskId: candidate.id,
              wakeReason: PENDING_REVIEW_REARM_REASON,
              source,
              executionStage,
              rearm: true,
            },
          });
          if (!wake) {
            result.deferredOrFailed += 1;
            continue;
          }

          result.reArmed += 1;
          result.issueIds.push(candidate.id);

          await logActivity(db, {
            companyId,
            actorType: "system",
            actorId: requestedByActorId,
            agentId,
            runId: opts?.runId ?? null,
            action: "issue.pending_review_rearm_wake_emitted",
            entityType: "issue",
            entityId: candidate.id,
            details: {
              source,
              wakeupRunId: wake.id,
              reArmCount: consumedCount + 1,
              reArmMax: maxCount,
            },
          });
        } catch (err) {
          handleRecoverySweepIssueError(candidate, "recovery.reconcile_pending_review_rearm", err);
          result.deferredOrFailed += 1;
          result.enqueueFailed += 1;
        }
        } catch (err) {
          handleRecoverySweepIssueError(candidate, "recovery.reconcile_pending_review_rearm", err);
          result.deferredOrFailed += 1;
        }
      }
    }

    if (result.reArmed > 0) {
      logger.warn(
        { reArmed: result.reArmed, issueIds: result.issueIds, source },
        "pending review re-arm sweep re-surfaced undecided review stages",
      );
    }

    return result;

    function buildExecutionStageWakeContextFromState(state: ReturnType<typeof parseIssueExecutionState>): Record<string, unknown> | null {
      if (!state) return null;
      const participant = state.currentParticipant;
      if (!participant) return null;
      return {
        wakeRole: state.currentStageType === "approval" ? "approver" : "reviewer",
        stageId: state.currentStageId,
        stageType: state.currentStageType,
        currentParticipant: participant,
        returnAssignee: state.returnAssignee,
        reviewRequest: state.reviewRequest,
        lastDecisionOutcome: state.lastDecisionOutcome,
        allowedActions: ["approve", "request_changes"],
      };
    }
  }

  // Upstream #12681 retired the experimental issue-graph liveness auto-recovery (findings ->
  // escalation issues) together with its instance settings and preview/run endpoints. The
  // fork keeps this entry point as the orchestrator of the liveness sweeps that share its
  // timer: the resolved-dependency wake backstop, the dispatch-suppression park (SUP-14881),
  // the deferred-wake replay (SUP-15552), the todo-stranded park (SUP-15553) and the
  // blocked-without-blockers heal. `force`, `lookbackHours` and `reescalationCooldownMs`
  // belonged to the retired escalation pass and are accepted only for caller compatibility;
  // `escalationsCreated` stays in the result, always 0, for the same reason.
  async function reconcileIssueGraphLiveness(opts?: {
    runId?: string | null;
    force?: boolean;
    lookbackHours?: number;
    issueCreatedAtGte?: Date | null;
    now?: Date;
    reescalationCooldownMs?: number;
  }) {
    const now = opts?.now ?? new Date();
    const result = {
      escalationsCreated: 0,
      dependencyWakeBackstopChecked: 0,
      dependencyWakesHealed: 0,
      dependencyWakeExistingSkipped: 0,
      dependencyWakeLivePathSkipped: 0,
      dependencyWakeInteractionSkipped: 0,
      dependencyWakePauseHoldSkipped: 0,
      dependencyWakeNotReadySkipped: 0,
      dependencyWakeCandidateLimitSkipped: 0,
      dependencyWakeDeferredOrFailed: 0,
      dependencyWakeEnqueueFailed: 0,
      dependencyWakeZeroBlockerObserved: 0,
      dependencyWakeZeroBlockerHealed: 0,
      dependencyWakeZeroBlockerActiveRecoverySkipped: 0,
      dependencyWakeReArmCapEscalated: 0,
      dependencyWakeReArmCapEscalatedIssueIds: [] as string[],
      dependencyWakeIssueIds: [] as string[],
      dispatchSuppressionParked: 0,
      dispatchSuppressionParkedIssueIds: [] as string[],
      dispatchSuppressionParkedLivePathSkipped: 0,
      dispatchSuppressionParkedSustainedWindowSkipped: 0,
      dispatchSuppressionParkedAlreadyActionedSkipped: 0,
      deferredWakeupReplayChecked: 0,
      deferredWakeupReplayed: 0,
      deferredWakeupReplayFailed: 0,
      deferredWakeupReplayLivePathSkipped: 0,
      deferredWakeupReplaySuppressedSkipped: 0,
      deferredWakeupReplayCutoffHeldSkipped: 0,
      deferredWakeupReplayExecutionBlockerHeldSkipped: 0,
      deferredWakeupReplayCandidateLimitApplied: false,
      deferredWakeupReplayedIssueIds: [] as string[],
      todoStrandedParked: 0,
      todoStrandedParkedIssueIds: [] as string[],
      todoStrandedParkedLivePathSkipped: 0,
      todoStrandedParkedThresholdSkipped: 0,
      todoStrandedParkedLeasedSkipped: 0,
      todoStrandedParkedAlreadyActionedSkipped: 0,
      blockedWithoutBlockersChecked: 0,
      blockedWithoutBlockersHealed: 0,
      blockedWithoutBlockersEscalated: 0,
      blockedWithoutBlockersLivePathSkipped: 0,
      blockedWithoutBlockersQueuedWakeSkipped: 0,
      blockedWithoutBlockersInteractionSkipped: 0,
      blockedWithoutBlockersPauseHoldSkipped: 0,
      blockedWithoutBlockersGraceThresholdSkipped: 0,
      blockedWithoutBlockersAlreadyActionedSkipped: 0,
      blockedWithoutBlockersCandidateLimitSkipped: 0,
      blockedWithoutBlockersDeadWorkspaceBindingSkipped: 0,
      blockedWithoutBlockersRearmCapExhaustedSkipped: 0,
      blockedWithoutBlockersDeadBindingsCleared: 0,
      blockedWithoutBlockersIssueIds: [] as string[],
    };

    const dependencyWakeBackstop = await reconcileResolvedDependencyWakeBackstop({
      runId: opts?.runId ?? null,
    });
    result.dependencyWakeBackstopChecked = dependencyWakeBackstop.checked;
    result.dependencyWakesHealed = dependencyWakeBackstop.healed;
    result.dependencyWakeExistingSkipped = dependencyWakeBackstop.existingWakeSkipped;
    result.dependencyWakeLivePathSkipped = dependencyWakeBackstop.livePathSkipped;
    result.dependencyWakeInteractionSkipped = dependencyWakeBackstop.interactionSkipped;
    result.dependencyWakePauseHoldSkipped = dependencyWakeBackstop.pauseHoldSkipped;
    result.dependencyWakeNotReadySkipped = dependencyWakeBackstop.notReadySkipped;
    result.dependencyWakeCandidateLimitSkipped = dependencyWakeBackstop.candidateLimitSkipped;
    result.dependencyWakeDeferredOrFailed = dependencyWakeBackstop.deferredOrFailed;
    result.dependencyWakeEnqueueFailed = dependencyWakeBackstop.enqueueFailed;
    result.dependencyWakeZeroBlockerObserved = dependencyWakeBackstop.zeroBlockerObserved;
    result.dependencyWakeZeroBlockerHealed = dependencyWakeBackstop.zeroBlockerHealed;
    result.dependencyWakeZeroBlockerActiveRecoverySkipped = dependencyWakeBackstop.zeroBlockerActiveRecoverySkipped;
    result.dependencyWakeReArmCapEscalated = dependencyWakeBackstop.reArmCapEscalated;
    result.dependencyWakeReArmCapEscalatedIssueIds = dependencyWakeBackstop.reArmCapEscalatedIssueIds;
    result.dependencyWakeIssueIds = dependencyWakeBackstop.issueIds;

    const dispatchSuppressionPark = await reconcileDispatchSuppressionParks({
      runId: opts?.runId ?? null,
      now,
    });
    result.dispatchSuppressionParked = dispatchSuppressionPark.parked;
    result.dispatchSuppressionParkedIssueIds = dispatchSuppressionPark.issueIds;
    result.dispatchSuppressionParkedLivePathSkipped = dispatchSuppressionPark.livePathSkipped;
    result.dispatchSuppressionParkedSustainedWindowSkipped = dispatchSuppressionPark.sustainedWindowSkipped;
    result.dispatchSuppressionParkedAlreadyActionedSkipped = dispatchSuppressionPark.alreadyActionedSkipped;

    const deferredWakeupReplay = await reconcileDeferredWakeupReplay({
      now,
      // Same value every other sweep in this reconciler receives: the armed
      // worktree-execution cutoff. Here it decides which deferred wakes are
      // still suppressed rather than which issues are in scope.
      issueCreatedAtGte: opts?.issueCreatedAtGte ?? null,
    });
    result.deferredWakeupReplayChecked = deferredWakeupReplay.checked;
    result.deferredWakeupReplayed = deferredWakeupReplay.reDriven;
    result.deferredWakeupReplayFailed = deferredWakeupReplay.reDriveFailed;
    result.deferredWakeupReplayLivePathSkipped = deferredWakeupReplay.livePathSkipped;
    result.deferredWakeupReplaySuppressedSkipped = deferredWakeupReplay.suppressedSkipped;
    result.deferredWakeupReplayCutoffHeldSkipped = deferredWakeupReplay.cutoffHeldSkipped;
    result.deferredWakeupReplayExecutionBlockerHeldSkipped = deferredWakeupReplay.executionBlockerHeldSkipped;
    result.deferredWakeupReplayCandidateLimitApplied = deferredWakeupReplay.candidateLimitApplied;
    result.deferredWakeupReplayedIssueIds = deferredWakeupReplay.issueIds;

    const todoStrandedPark = await reconcileTodoStrandedCards({
      runId: opts?.runId ?? null,
      now,
    });
    result.todoStrandedParked = todoStrandedPark.parked;
    result.todoStrandedParkedIssueIds = todoStrandedPark.issueIds;
    result.todoStrandedParkedLivePathSkipped = todoStrandedPark.livePathSkipped;
    result.todoStrandedParkedThresholdSkipped = todoStrandedPark.thresholdSkipped;
    result.todoStrandedParkedLeasedSkipped = todoStrandedPark.leasedSkipped;
    result.todoStrandedParkedAlreadyActionedSkipped = todoStrandedPark.alreadyActionedSkipped;

    const blockedWithoutBlockers = await reconcileBlockedWithoutBlockers({
      runId: opts?.runId ?? null,
    });
    result.blockedWithoutBlockersChecked = blockedWithoutBlockers.checked;
    result.blockedWithoutBlockersHealed = blockedWithoutBlockers.healed;
    result.blockedWithoutBlockersEscalated = blockedWithoutBlockers.escalated;
    result.blockedWithoutBlockersLivePathSkipped = blockedWithoutBlockers.livePathSkipped;
    result.blockedWithoutBlockersQueuedWakeSkipped = blockedWithoutBlockers.queuedWakeSkipped;
    result.blockedWithoutBlockersInteractionSkipped = blockedWithoutBlockers.interactionSkipped;
    result.blockedWithoutBlockersPauseHoldSkipped = blockedWithoutBlockers.pauseHoldSkipped;
    result.blockedWithoutBlockersGraceThresholdSkipped = blockedWithoutBlockers.graceThresholdSkipped;
    result.blockedWithoutBlockersAlreadyActionedSkipped = blockedWithoutBlockers.alreadyActionedSkipped;
    result.blockedWithoutBlockersCandidateLimitSkipped = blockedWithoutBlockers.candidateLimitSkipped;
    result.blockedWithoutBlockersDeadWorkspaceBindingSkipped = blockedWithoutBlockers.deadWorkspaceBindingSkipped;
    result.blockedWithoutBlockersRearmCapExhaustedSkipped = blockedWithoutBlockers.rearmCapExhaustedSkipped;
    result.blockedWithoutBlockersDeadBindingsCleared = blockedWithoutBlockers.deadBindingsCleared;
    result.blockedWithoutBlockersIssueIds = blockedWithoutBlockers.issueIds;

    return result;
  }

  function readRecoveryTimerIntervalMs(raw: unknown, fallback: number) {
    return Math.max(1, Math.floor(asNumber(raw, fallback)));
  }

  // Backstop reconciler: terminalizes a "running" run that can no longer reach a
  // terminal status on its own. The run finalizer writes the terminal status in
  // a step that is separate from the agent status=done PATCH. When the teardown
  // stops between the two steps, heartbeat_runs.status stays "running" forever.
  // The UI reads liveness from that row, so the task shows "Live" forever. This
  // function forces the run to a terminal status and records a run event, so the
  // state is auditable. It never overwrites a status that another path already
  // made terminal.
  //
  // A live controller lease owns execution and finalization across server
  // processes. Only after that ownership ends can either authority below
  // terminalize the run:
  //
  // - Issue-terminal authority: the run's issue already reached a terminal
  //   status (done or cancelled), but the run row is still "running". A healthy
  //   run always terminalizes its own row before or just after the issue reaches
  //   a terminal status, so a lasting "running" row under a terminal issue is
  //   orphaned. This authority does not depend on process death. It is the only
  //   authority that catches the reuse-lease path: the release stops the sandbox
  //   but keeps the server process alive, so the in-memory handle and the
  //   recorded pid can both persist.
  // - Process death: the run has no in-memory handle and the shared owner
  //   prover finds its recorded child gone. A legacy run is handed to the one
  //   lost-process settle path (heartbeat's active-execution reaper), so it
  //   gets the same failed/process_lost outcome and retry as any other lost
  //   child. A native run keeps this backstop's interrupted outcome; native
  //   recovery owns its retries.
  async function terminalizeOrphanedRunningRun(
    run: typeof heartbeatRuns.$inferSelect,
    options?: {
      // The terminal run status implied by a referencing issue. The caller
      // passes it when it already knows the issue that holds the run in a lock
      // column. It maps issue "done" to "succeeded" and issue "cancelled" to
      // "cancelled". A null value means the referencing issue is not terminal.
      referencingIssueTerminalStatus?: "succeeded" | "cancelled" | null;
      // True when an active (non-terminal) issue still holds this run in a lock
      // column. The run is live for that active issue, so the caller forbids the
      // issue-terminal authority. This flag also suppresses the context-snapshot
      // fallback below. Without it, a terminal issue named in the run context
      // snapshot would still terminalize the shared run and defeat the guard.
      runReferencedByActiveIssue?: boolean;
      onDeferredDeadline?: (at: number) => void;
    },
  ): Promise<{ terminalized: boolean; status: string }> {
    // Act only on a run in "running" status. A "queued" run has no process yet,
    // and a "scheduled_retry" run has no process on purpose because it waits to
    // retry. Neither is orphaned, so this function must not terminalize them.
    if (run.status !== "running")
      return { terminalized: false, status: run.status };
    // Authentication failure does not prove the retained provider stopped.
    // PID observations and task status edits cannot resolve its ownership.
    if (isNativeRunnerOwnershipHeld(run))
      return { terminalized: false, status: run.status };

    // Another controller may own a sandbox run whose PID has no meaning on
    // this host. Its live lease owns both execution and finalization, even if
    // the issue is already terminal or this process has no in-memory handle.
    const controllerDeadline = await liveLegacyControllerExpiresAt(db, run);
    if (controllerDeadline) {
      options?.onDeferredDeadline?.(controllerDeadline.getTime());
      return { terminalized: false, status: run.status };
    }

    const pid = run.processPid ?? null;
    const processGroupId = run.processGroupId ?? null;

    // Issue-terminal authority. When the run's issue is terminal, the run row is
    // orphaned regardless of process or handle state. Prefer the referencing
    // issue status that the caller passed, because a lock column is the direct
    // link from the stuck "Live" issue to this run. Fall back to the issue id in
    // the run context snapshot when the caller passed nothing. Skip the fallback
    // when an active issue still references the run. The run is live for that
    // active issue, so a terminal issue named in the context snapshot must not
    // terminalize it.
    const runContext = parseObject(run.contextSnapshot);
    const isTerminalSessionGoalControl =
      runContext.resumeIntent === true &&
      readNonEmptyString(runContext.goalControlRequestId) !== null;
    const issueId = issueIdFromRunContext(run.contextSnapshot);
    const preservesTerminalIssueReport = isTerminalSessionGoalControl ||
      (issueId !== null && await isCompletedOnboardingHandoffWake(db, {
        companyId: run.companyId,
        issueId,
        agentId: run.agentId,
        reason: readNonEmptyString(runContext.wakeReason),
        contextSnapshot: runContext,
      }));
    let issueTerminalStatus: "succeeded" | "cancelled" | null =
      preservesTerminalIssueReport
        ? null
        : (options?.referencingIssueTerminalStatus ?? null);
    if (
      !preservesTerminalIssueReport &&
      !issueTerminalStatus &&
      !options?.runReferencedByActiveIssue &&
      issueId
    ) {
      const issueStatus = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]?.status ?? null);
      if (issueStatus === "done") issueTerminalStatus = "succeeded";
      else if (issueStatus === "cancelled") issueTerminalStatus = "cancelled";
    }

    if (issueTerminalStatus) {
      const startedMs = (run.startedAt ?? run.createdAt).getTime();
      const ageMs = Number.isFinite(startedMs) ? Date.now() - startedMs : null;
      if (ageMs !== null && ageMs < ISSUE_TERMINAL_MIN_RUN_AGE_MS) {
        logger.warn(
          {
            runId: run.id,
            issueId,
            ageMs,
            minAgeMs: ISSUE_TERMINAL_MIN_RUN_AGE_MS,
          },
          "skipped issue-terminal terminalization: run is younger than the grace period and is most likely a fresh reassignment hand-off",
        );
        options?.onDeferredDeadline?.(startedMs + ISSUE_TERMINAL_MIN_RUN_AGE_MS);
        issueTerminalStatus = null;
      }
    }

    // Process-death authority. The run is live while either its adapter process
    // or the enclosing heartbeat execution/finalization still owns it. Check
    // that full in-process lifecycle first, then the recorded pid and process
    // group. Require recorded process metadata, so this authority never fires
    // on a run that has not yet stored its pid.
    let processGone = false;
    let legacyHostFallback = false;
    const hasLiveExecution =
      deps.liveRunExecutions?.has(run.id) ?? runningProcesses.has(run.id);
    if (!issueTerminalStatus && !hasLiveExecution && run.runtimeMode !== "native") {
      // The lost-process settle path proves the child itself and owns the
      // outcome. Without it (a bare recovery service) nothing is judged here.
      if (!deps.settleLostRunProcess) return { terminalized: false, status: run.status };
      await deps.settleLostRunProcess({ companyId: run.companyId, runId: run.id,
        onDeferredDeadline: options?.onDeferredDeadline });
      const [current] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id)));
      const status = current?.status ?? run.status;
      return { terminalized: status !== run.status && TERMINAL_HEARTBEAT_RUN_STATUSES.has(status), status };
    }
    // The shared owner prover judges a recorded PID only in the PID space that
    // recorded it (#19871). Rows saved before the space was recorded keep the
    // previous local proof for one release, on single-host servers only. An
    // unprovable child is never released here; its operator path is Stop.
    if (!hasLiveExecution) {
      const proof = await proveRunProcessGone(run, "orphaned_running_run");
      processGone = proof?.verdict === "gone";
      legacyHostFallback = proof?.legacyHostFallback === true;
    }

    // Neither authority applies. The run is still live, so leave it alone.
    if (!issueTerminalStatus && !processGone) {
      return { terminalized: false, status: run.status };
    }

    const authority = issueTerminalStatus ? "issue_terminal" : "process_gone";
    const terminalStatus = issueTerminalStatus ?? "interrupted";
    const errorCode = issueTerminalStatus
      ? "orphaned_running_run_issue_terminal"
      : "orphaned_running_run";
    const message =
      authority === "issue_terminal"
        ? "run terminalized by recovery backstop: issue reached a terminal status while heartbeat_runs.status stayed live"
        : "run terminalized by recovery backstop: process and sandbox gone while heartbeat_runs.status stayed live";

    await deps.beforeOrphanedRunTerminalWrite?.(run.id);
    const now = new Date();
    const updated = await db.transaction(async tx => {
      const eligible = and(
        eq(heartbeatRuns.id, run.id),
        eq(heartbeatRuns.status, "running"),
        eq(heartbeatRuns.runtimeMode, run.runtimeMode),
        nativeRunnerOwnershipNotHeldCondition(),
        // Provider exit is expected while the native coordinator resumes a
        // session or copies its completed workspace back. The coordinator
        // owns those retries, including expired leases and future attempts.
        // Check at the write so a newly recorded result cannot be orphaned
        // using the earlier liveness snapshot. Terminal issue status remains
        // the stronger authority.
        !issueTerminalStatus && run.runtimeMode === "native"
          ? notExists(tx.select({ runId: nativeRunFinalizations.runId })
              .from(nativeRunFinalizations).where(and(
                eq(nativeRunFinalizations.runId, heartbeatRuns.id),
                eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId),
                or(
                  and(
                    isNotNull(nativeRunFinalizations.resultId),
                    inArray(nativeRunFinalizations.phase, [
                      "observed", "workspace_finalizing", "ready_for_assessment",
                      "arbitrating", "retryable_failure",
                    ]),
                  ),
                  and(
                    isNull(nativeRunFinalizations.resultId),
                    or(
                      eq(nativeRunFinalizations.phase, "retryable_failure"),
                      and(eq(nativeRunFinalizations.phase, "observed"), gt(nativeRunFinalizations.attempt, 0)),
                    ),
                  ),
                ),
              )))
          : undefined,
        // Recheck ownership in the write: a controller can renew or claim
        // the run after the liveness read. An old snapshot cannot end a new
        // controller's run, even if that controller's lease later expires.
        run.runtimeMode === "legacy"
          ? and(
              run.controllerBootId
                ? eq(heartbeatRuns.controllerBootId, run.controllerBootId)
                : isNull(heartbeatRuns.controllerBootId),
              or(
                isNull(heartbeatRuns.controllerBootId),
                sql`${heartbeatRuns.controllerLeaseExpiresAt} <= clock_timestamp()`,
              ),
            )
          : undefined,
      );
      // Do not wake projection for a retained native finalization or a run
      // whose execution owner changed. Keep the same predicate on the write
      // to recheck finalization records committed after this lock was taken.
      const [candidate] = await tx.select().from(heartbeatRuns).where(eligible).for("update");
      if (!candidate) return null;
      await notifyInstructionCollection(tx, { companyId: candidate.companyId, runId: candidate.id });
      await notifyExternalAgentSettlement(tx, { companyId: candidate.companyId, runId: candidate.id });
      await notifyNativeEnvironmentSettlement(tx, { companyId: candidate.companyId, runId: candidate.id });
      await notifyCancelledWorkspacePreservation(tx, { companyId: candidate.companyId, runId: candidate.id });
      const boundIssueId = boundRunIssueId(candidate);
      if (boundIssueId) {
        await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: run.companyId, issueId: boundIssueId });
        await notifyChatRunMilestones(tx, { companyId: run.companyId, issueId: boundIssueId });
      }
      return tx
        .update(heartbeatRuns)
        .set({
          status: terminalStatus,
          finishedAt: run.finishedAt ?? now,
          error: run.error ?? (terminalStatus === "interrupted" ? message : null),
          errorCode:
            run.errorCode ??
            (terminalStatus === "interrupted" ? errorCode : null),
          updatedAt: now,
        })
        .where(eligible)
        .returning()
        .then((rows) => rows[0] ?? null);
    });
    if (!updated) {
      // Another path finalized the run between the read and this write. Keep
      // that terminal outcome authoritative.
      const [current] = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run.id));
      return { terminalized: false, status: current?.status ?? run.status };
    }

    // Telemetry is best-effort background work; it must not delay clearing
    // the stale lock below, so fire it and do not await it.
    void emitAgentTaskRun(db, updated);
    runningProcesses.delete(run.id);
    // The run update above already committed the terminal status. The audit
    // event is best-effort: if the insert fails, the caller must still treat
    // the run as terminalized and clear the lock in the same sweep. So catch
    // the failure, log it, and continue. A thrown error here would abort the
    // sweep and leave the stale lock in place.
    try {
      await appendRecoveryRunEvent(updated, {
        level: "warn",
        message,
        payload: {
          source: "recovery.sweep_stale_issue_locks",
          authority,
          previousStatus: run.status,
          terminalStatus,
          ...(issueId ? { issueId } : {}),
          pid,
          processGroupId,
        },
      });
    } catch (error) {
      logger.error(
        { err: error, runId: run.id, previousStatus: run.status },
        "failed to append recovery run event after terminalizing orphaned run; run stays terminal and the sweep clears the lock",
      );
    }
    // Counted by the release that removes the null-host fallback. Best-effort
    // like the audit event above: it never holds the terminal write back.
    if (authority === "process_gone" && legacyHostFallback) {
      try {
        await persistActivity(db, { companyId: run.companyId, actorType: "system", actorId: "orphan-reaper",
          action: LEGACY_HOST_FALLBACK_EVENT, entityType: "heartbeat_run", entityId: run.id, runId: run.id,
          agentId: run.agentId, details: { reason: "orphaned_running_run", source: "orphan_reaper" } });
      } catch (error) {
        logger.error({ err: error, runId: run.id }, "failed to record the legacy host fallback event");
      }
    }
    logger.warn(
      {
        runId: run.id,
        authority,
        previousStatus: run.status,
        terminalStatus,
        issueId,
        pid,
        processGroupId,
      },
      "terminalized orphaned running heartbeat run in stale-lock sweep",
    );
    return { terminalized: true, status: updated.status };
  }

  // Backstop sweeper: clears stale lock columns on issues whose checkoutRunId
  // or executionRunId points at a heartbeat_runs row that is either missing or
  // in a terminal status. Provides self-heal for stale locks that fell outside
  // releaseIssueExecutionAndPromote / clearCheckoutRunIfTerminal / adoption.
  // Before it evaluates cleanability, it terminalizes any referenced run that
  // still claims to be live but can no longer reach a terminal status on its
  // own, so a stuck "running" run can no longer block the sweep. Idempotent and
  // safe: clears at most one row's worth of lock columns per candidate.
  async function sweepStaleIssueLocks(opts?: {
    now?: Date;
    companyId?: string;
    issueId?: string;
    onDeferredDeadline?: (at: number) => void;
    beforeSilentLockClear?: (input: { runId: string; issueId: string }) => Promise<void>;
  }) {
    const result = {
      cleared: 0,
      skipped: 0,
      issueIds: [] as string[],
      terminalizedRunIds: [] as string[],
    };
    const sweepNow = opts?.now ?? new Date();

    const prepared = supportsPreparedStatements(db);
    const candidates = prepared
      ? await staleLockCandidatesStatements(
          db,
          `${opts?.companyId ? 1 : 0}:${opts?.issueId ? 1 : 0}`,
        ).execute({
          ...(opts?.companyId ? { companyId: opts.companyId } : {}),
          ...(opts?.issueId ? { issueId: opts.issueId } : {}),
        })
      : await db
          .select({
            id: issues.id,
            companyId: issues.companyId,
            status: issues.status,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(
            and(sql`(${issues.checkoutRunId} is not null or ${issues.executionRunId} is not null)`,
              opts?.companyId ? eq(issues.companyId, opts.companyId) : undefined,
              opts?.issueId ? eq(issues.id, opts.issueId) : undefined),
          );

    const referencedRunIds = [
      ...new Set(
        candidates
          .flatMap((issue) => [issue.checkoutRunId, issue.executionRunId])
          .filter((id): id is string => !!id),
      ),
    ];
    const runRows =
      referencedRunIds.length > 0
        ? (prepared
            ? await staleLockRunsStatements(db, opts?.companyId ? "1" : "0").execute({
                runIds: referencedRunIds,
                ...(opts?.companyId ? { companyId: opts.companyId } : {}),
              })
            : await db
                .select()
                .from(heartbeatRuns)
                .where(and(inArray(heartbeatRuns.id, referencedRunIds),
                  opts?.companyId ? eq(heartbeatRuns.companyId, opts.companyId) : undefined)))
        : [];
    const runStatusById = new Map<string, string>();
    for (const row of runRows) runStatusById.set(row.id, row.status);
    const runById = new Map(runRows.map(row => [row.id, row]));

    // Collect the runs that a non-terminal issue still references. Such a run is
    // the live run of an active issue. A different, terminal issue can also hold
    // the same run id in a stale lock column. The terminal reference alone must
    // not terminalize a run that an active issue still owns, so exclude these
    // runs from the issue-terminal authority below.
    const ownershipReferences = opts?.issueId && referencedRunIds.length > 0
      ? (prepared
          ? await staleLockOwnershipRefsStatements(db, opts.companyId ? "1" : "0").execute({
              runIds: referencedRunIds,
              ...(opts.companyId ? { companyId: opts.companyId } : {}),
            })
          : await db.select({ companyId: issues.companyId, status: issues.status,
              checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId }).from(issues).where(and(
              opts.companyId ? eq(issues.companyId, opts.companyId) : undefined,
              or(inArray(issues.checkoutRunId, referencedRunIds), inArray(issues.executionRunId, referencedRunIds)),
            )))
      : candidates;
    const runIdsReferencedByActiveIssue = new Set<string>();
    for (const issue of ownershipReferences) {
      if (issue.status === "done" || issue.status === "cancelled") continue;
      for (const runId of [issue.checkoutRunId, issue.executionRunId]) {
        if (runId) runIdsReferencedByActiveIssue.add(runId);
      }
    }

    // Map each referenced run to the terminal run status implied by its
    // referencing issue. When a terminal issue still holds the run in a lock
    // column, that run is orphaned: the issue is the stuck "Live" task the UI
    // shows. A "done" issue implies "succeeded"; a "cancelled" issue implies
    // "cancelled". Skip a run that an active issue also references, because that
    // run is still live for the active issue.
    const issueTerminalStatusByRunId = new Map<
      string,
      "succeeded" | "cancelled"
    >();
    for (const issue of candidates) {
      const implied =
        issue.status === "done"
          ? "succeeded"
          : issue.status === "cancelled"
            ? "cancelled"
            : null;
      if (!implied) continue;
      for (const runId of [issue.checkoutRunId, issue.executionRunId]) {
        if (runId && !runIdsReferencedByActiveIssue.has(runId)) {
          issueTerminalStatusByRunId.set(runId, implied);
        }
      }
    }

    // Pre-pass: terminalize any referenced run that still claims to be live but
    // can no longer reach a terminal status on its own. This lets the sweep
    // clear the lock in the same pass instead of waiting for the run to reach a
    // terminal status by another route.
    for (const row of runRows) {
      const outcome = await terminalizeOrphanedRunningRun(row, {
        referencingIssueTerminalStatus:
          issueTerminalStatusByRunId.get(row.id) ?? null,
        runReferencedByActiveIssue: runIdsReferencedByActiveIssue.has(row.id),
        onDeferredDeadline: opts?.onDeferredDeadline,
      });
      runStatusById.set(row.id, outcome.status);
      if (outcome.terminalized) {
        result.terminalizedRunIds.push(row.id);
        // The dead author may also hold wakes on authored cards that carry no
        // lock stamp; those cards are never cleared below, so promote here.
        const unlockedIssueIds = await listUnlockedIssuesWithDeferredWakesForRun(db, {
          companyId: row.companyId,
          runId: row.id,
          agentId: row.agentId,
        }).catch((err) => {
          logger.error({ err, runId: row.id }, "failed to list cards held behind a terminalized author");
          return [] as string[];
        });
        await promoteDeferredWakesAfterLockClear({ ...row, status: outcome.status }, unlockedIssueIds);
      }
    }

    // A stamped hold also lapses when its author has produced no output past
    // the silence bound and a wake is held behind it: the author may still
    // have a live in-memory handle, so no terminal path will ever clear it.
    // A run with recent output is active and never lapses here.
    const silentRunIds = new Set<string>();
    for (const row of runRows) {
      if (row.status !== "running") continue;
      // The lapse exists for issue-less authors: a run whose recorded
      // context names a card is that card's live worker, and its lock is
      // cleared by its own finish, never by this sweep.
      if (issueIdFromRunContext(row.contextSnapshot)) continue;
      const lastActivityAt = row.lastOutputAt ?? row.startedAt ?? row.createdAt;
      if (lastActivityAt && sweepNow.getTime() - new Date(lastActivityAt).getTime() > ISSUE_LESS_AUTHOR_HOLDER_SILENCE_BOUND_MS) {
        silentRunIds.add(row.id);
      }
    }
    const deferredWakeIssueIds = new Set<string>();
    if (candidates.length > 0) {
      const deferredRows = await db
        .select({ payload: agentWakeupRequests.payload })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.status, "deferred_issue_execution"),
          inArray(agentWakeupRequests.companyId, [...new Set(candidates.map((issue) => issue.companyId))]),
        ));
      const candidateIssueIds = new Set(candidates.map((issue) => issue.id));
      for (const row of deferredRows) {
        const wakeIssueId = readWakeIssueIdFromPayload(row.payload);
        if (wakeIssueId && candidateIssueIds.has(wakeIssueId)) deferredWakeIssueIds.add(wakeIssueId);
      }
    }
    // Waiting work behind a silent author is not only a deferred wake: a
    // successor already promoted to a queued run for the card is held the
    // same way, and the lapse must reach it too.
    const waitingIssueIds = new Set(deferredWakeIssueIds);
    if (candidates.length > 0) {
      const candidateIssueIds = [...new Set(candidates.map((issue) => issue.id))];
      const queuedRows = await db
        .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
        .from(heartbeatRuns)
        .where(and(
          inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' in (${sql.join(candidateIssueIds.map((id) => sql`${id}`), sql`, `)})`,
        ));
      for (const row of queuedRows) {
        const queuedIssueId = issueIdFromRunContext(row.contextSnapshot);
        if (queuedIssueId) waitingIssueIds.add(queuedIssueId);
      }
    }
    const isCleanable = (runId: string | null, issueId?: string) => {
      if (!runId) return true;
      const status = runStatusById.get(runId);
      if (!status) return true; // missing run row → no real claim
      if (TERMINAL_HEARTBEAT_RUN_STATUSES.has(status)) return true;
      return Boolean(issueId && silentRunIds.has(runId) && waitingIssueIds.has(issueId));
    };
    // A native failure that schedules a same-run resume marks its run failed
    // but keeps both task locks for that resume. Clearing them lets another
    // run take the task first, and then the resume can never run. Only a
    // closed task releases them here.
    const pendingResumeLock = sql<boolean>`exists (select 1 from ${nativeRunFinalizations} pending_resume
      where pending_resume.company_id = ${issues.companyId}
        and pending_resume.run_id in (${issues.checkoutRunId}, ${issues.executionRunId})
        and pending_resume.phase = 'retryable_failure'
        and pending_resume.result_id is null)`;
    // Fork (SUP-20121): a silence-lapse clear targets a holder that is still
    // `running` by definition; the transaction re-validates its silence, so
    // only the other lock runs are checked for liveness here.
    const lockRunLive = (silentRunId: string | null | undefined) => sql<boolean>`exists (select 1 from ${heartbeatRuns} lock_run
      where lock_run.id in (${issues.checkoutRunId}, ${issues.executionRunId})
        and lock_run.status not in (${sql.join([...TERMINAL_HEARTBEAT_RUN_STATUSES].map(status => sql`${status}`), sql`, `)})
        ${silentRunId ? sql`and lock_run.id <> ${silentRunId}` : sql``})`;
    const pendingResumeCandidateRunIds = [
      ...new Set(
        candidates.flatMap((issue) => {
          const taskClosed = issue.status === "done" || issue.status === "cancelled";
          if (taskClosed || !isCleanable(issue.checkoutRunId) || !isCleanable(issue.executionRunId)) {
            return [];
          }
          return [issue.checkoutRunId, issue.executionRunId].filter((id): id is string => id !== null);
        }),
      ),
    ];
    const pendingResumeRunIds = new Set(
      pendingResumeCandidateRunIds.length === 0
        ? []
        : (prepared
            ? await staleLockPendingResumeStatement(db).execute({ runIds: pendingResumeCandidateRunIds })
            : await db
                .select({ runId: nativeRunFinalizations.runId })
                .from(nativeRunFinalizations)
                .where(and(
                  inArray(nativeRunFinalizations.runId, pendingResumeCandidateRunIds),
                  eq(nativeRunFinalizations.phase, "retryable_failure"),
                  isNull(nativeRunFinalizations.resultId),
                ))).map((row) => row.runId),
    );

    for (const issue of candidates) {
      const completed = await runRecoverySweepIssue(issue, "recovery.sweep_stale_issue_locks", async () => {
      const originalOwner = issue.executionRunId ? runById.get(issue.executionRunId) : undefined;
      // The pre-pass can lose its terminal write to the executor and observe a
      // newer terminal status. Do not test claim ownership using the old status.
      const owner = originalOwner ? { ...originalOwner,
        status: runStatusById.get(originalOwner.id) ?? originalOwner.status } : undefined;
      if (owner && isExplicitContinuationRetryClaim(issue, owner)) {
        // A terminal row can still own cleanup and a pending bounded retry.
        // Re-enter the same policy rather than erasing its exact-owner proof.
        // That policy handles pending cleanup, newer input, and final denial.
        await deps.settleExplicitContinuationRetry?.(owner);
        return;
      }
      if (
        !isCleanable(issue.checkoutRunId, issue.id) ||
        !isCleanable(issue.executionRunId, issue.id)
      ) {
        return;
      }
      const taskClosed = issue.status === "done" || issue.status === "cancelled";
      if (!taskClosed && [issue.checkoutRunId, issue.executionRunId]
        .some(runId => runId !== null && pendingResumeRunIds.has(runId))) {
        return;
      }
      if (!taskClosed) {
        let settlingUntil: Date | null = null;
        for (const runId of new Set([issue.checkoutRunId, issue.executionRunId])) {
          const lockRun = runId ? runById.get(runId) : undefined;
          // A live silent author is released by the fork's silence lapse, not terminal settlement.
          if (lockRun && TERMINAL_HEARTBEAT_RUN_STATUSES.has(lockRun.status) && !settlingUntil) {
            settlingUntil = await terminalRunSettlingUntil(issue.companyId, lockRun.id, lockRun);
          }
        }
        if (settlingUntil) {
          opts?.onDeferredDeadline?.(settlingUntil.getTime());
          return;
        }
      }

      await deps.beforeStaleLockClear?.(issue.id);
      const silenceClearRunId = [issue.executionRunId, issue.checkoutRunId].find((runId) => {
        if (!runId || !silentRunIds.has(runId)) return false;
        const status = runStatusById.get(runId);
        return !status || !TERMINAL_HEARTBEAT_RUN_STATUSES.has(status);
      });
      if (silenceClearRunId) {
        await opts?.beforeSilentLockClear?.({ runId: silenceClearRunId, issueId: issue.id });
      }

      const updated = await db.transaction(async tx => {
        const [source] = await tx.select({
          id: issues.id,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        }).from(issues).where(and(
          eq(issues.id, issue.id), eq(issues.companyId, issue.companyId),
        )).for("update");
        if (!source) return null;
        if (source.checkoutRunId !== issue.checkoutRunId || source.executionRunId !== issue.executionRunId) return null;
        for (const runId of new Set([source.checkoutRunId, source.executionRunId])) {
          if (runId && await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
            { companyId: issue.companyId, runId, issueId: issue.id })) return null;
        }
        if (silenceClearRunId) {
          const [fresh] = await tx
            .select({
              status: heartbeatRuns.status,
              lastOutputAt: heartbeatRuns.lastOutputAt,
              startedAt: heartbeatRuns.startedAt,
              createdAt: heartbeatRuns.createdAt,
              contextSnapshot: heartbeatRuns.contextSnapshot,
            })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, silenceClearRunId));
          const freshActivityAt = fresh?.lastOutputAt ?? fresh?.startedAt ?? fresh?.createdAt ?? null;
          const resumed = fresh?.status === "running"
            && !issueIdFromRunContext(fresh.contextSnapshot)
            && freshActivityAt != null
            && sweepNow.getTime() - new Date(freshActivityAt).getTime() <= ISSUE_LESS_AUTHOR_HOLDER_SILENCE_BOUND_MS;
          if (resumed) return null;
        }
        await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: issue.companyId, issueId: issue.id });
        await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
        const cleared = await tx
        .update(issues)
        .set({
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(issues.id, issue.id),
            eq(issues.companyId, issue.companyId),
            issue.checkoutRunId
              ? eq(issues.checkoutRunId, issue.checkoutRunId)
              : isNull(issues.checkoutRunId),
            issue.executionRunId
              ? eq(issues.executionRunId, issue.executionRunId)
              : isNull(issues.executionRunId),
            // The reads above can be stale here. A resume claim can return a
            // referenced run to running, and a failure can schedule a resume.
            not(lockRunLive(silenceClearRunId)),
            taskClosed ? undefined : not(pendingResumeLock),
          ),
        )
        .returning({ id: issues.id })
        .then((rows) => rows[0] ?? null);
        // Releasing the lock is a hold-release event: messages saved behind it
        // are promoted through the one outbox path (section E), only when the
        // guarded clear actually released it. The promotion registers its own
        // work signals before its write.
        if (cleared) await promoteDeferredWorkIntents(tx, { companyId: issue.companyId, trigger: "lock_released", issueId: issue.id });
        return cleared;
      });

      if (!updated) return;

      result.cleared += 1;
      result.issueIds.push(updated.id);

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.stale_lock_cleared",
        entityType: "issue",
        entityId: updated.id,
        details: {
          source: "recovery.sweep_stale_issue_locks",
          clearedCheckoutRunId: issue.checkoutRunId,
          clearedExecutionRunId: issue.executionRunId,
          referencedRunStatuses: Object.fromEntries(runStatusById),
        },
      });

      // This sweep clears the lock itself, so the normal release never
      // promotes the wakes held behind the cleared run. Promote them here.
      const clearedRun = (issue.executionRunId ? runById.get(issue.executionRunId) : undefined)
        ?? (issue.checkoutRunId ? runById.get(issue.checkoutRunId) : undefined);
      if (clearedRun) {
        await promoteDeferredWakesAfterLockClear(
          { ...clearedRun, status: runStatusById.get(clearedRun.id) ?? clearedRun.status },
          [updated.id],
        );
      }
      });
      if (!completed) result.skipped += 1;
    }

    // Every lock clear does not pass through the route's promotion hook
    // (hook-less service updates, checkout, release, plugin host writes):
    // those cards are already unlocked, so the candidate pass above never
    // sees them and a held wake strands forever. Visit unlocked cards that
    // still hold a deferred wake and promote it when no live holder remains.
    const unlockedHeldCards = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        assigneeAgentId: issues.assigneeAgentId,
        originRunId: issues.originRunId,
      })
      .from(issues)
      .where(and(
        isNull(issues.executionRunId),
        isNull(issues.checkoutRunId),
        notInArray(issues.status, ["done", "cancelled"]),
        sql`exists (
          select 1 from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${issues.companyId}
            and ${agentWakeupRequests.status} = 'deferred_issue_execution'
            and ${agentWakeupRequests.payload} ->> 'issueId' = ${issues.id}::text
        )`,
      ));
    for (const card of unlockedHeldCards) {
      if (result.issueIds.includes(card.id)) continue;
      const holder = await findLiveIssueExecutionHolder(db, card.companyId, card.id).catch((err) => {
        logger.error({ err, issueId: card.id }, "failed to resolve the holder of an unlocked card with a held wake");
        return null;
      });
      if (holder) continue;
      let promotionRun = card.originRunId
        ? await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, card.originRunId)).then((rows) => rows[0] ?? null)
        : null;
      if (!promotionRun) {
        const [wake] = await db
          .select({ agentId: agentWakeupRequests.agentId })
          .from(agentWakeupRequests)
          .where(and(
            eq(agentWakeupRequests.companyId, card.companyId),
            eq(agentWakeupRequests.status, "deferred_issue_execution"),
            sql`${agentWakeupRequests.payload} ->> 'issueId' = ${card.id}::text`,
          ))
          .orderBy(asc(agentWakeupRequests.requestedAt))
          .limit(1);
        if (wake) {
          promotionRun = await db
            .select()
            .from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.companyId, card.companyId), eq(heartbeatRuns.agentId, wake.agentId)))
            .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
            .limit(1)
            .then((rows) => rows[0] ?? null);
        }
      }
      if (!promotionRun) continue;
      await promoteDeferredWakesAfterLockClear(promotionRun, [card.id]);
    }

    if (result.cleared > 0 || result.skipped > 0 || result.terminalizedRunIds.length > 0) {
      logger.warn(
        {
          cleared: result.cleared,
          skipped: result.skipped,
          issueIds: result.issueIds,
          terminalizedRunIds: result.terminalizedRunIds,
        },
        "swept stale issue lock columns",
      );
    }

    return result;
  }

  // SUP-14151: the sweep ceiling is the same default the upsert clamp holds a
  // minted action to, so the two can never disagree about what "exhausted" is.
  const MAX_RECOVERY_ACTION_SWEEP_ATTEMPTS = DEFAULT_RECOVERY_ACTION_MAX_ATTEMPTS;

  // SUP-21344: board monitor interval for exhausted actions.
  const EXHAUSTED_BOARD_MONITOR_INTERVAL_MS = 60 * 60 * 1000;
  // SUP-21344 (post-merge review): a board monitor must be claimable by
  // tickDueIssueMonitors, not re-armed forever by the drain. Cap the number
  // of monitor fires; on exhaustion dispatch clears the monitor and runs the
  // default wake_owner recovery (an assignee wake), so the card leaves the
  // scheduled state instead of advancing +1h indefinitely.
  const EXHAUSTED_BOARD_MONITOR_MAX_ATTEMPTS = 3;

  // A monitor (re)arm inside a drain pass must never be stamped already-due:
  // the drain shares the 30s scheduler tick with tickDueIssueMonitors, and a
  // check time at/before "now" lets the same pass (or the next drain pass)
  // treat the monitor as not-future and re-arm it before the claim query
  // (monitorNextCheckAt <= now, monitorWakeRequestedAt null) ever wins.
  // Floor every newly armed check strictly into the future.
  function exhaustedBoardMonitorNextCheckAt(now: Date, requested?: Date | null): Date {
    const floor = new Date(now.getTime() + EXHAUSTED_BOARD_MONITOR_INTERVAL_MS);
    if (!requested) return floor;
    return requested.getTime() > now.getTime() ? requested : floor;
  }

  // True when the drain itself armed the current board monitor and its check
  // is due (or already claimed): the drain must leave such a row for
  // tickDueIssueMonitors to claim/fire instead of re-arming over it.
  function isDueSelfArmedBoardMonitor(issue: {
    monitorNextCheckAt: Date | string | null | undefined;
    monitorScheduledBy: string | null | undefined;
    monitorWakeRequestedAt: Date | string | null | undefined;
  }, now: Date): boolean {
    if (issue.monitorScheduledBy !== "board") return false;
    if (issue.monitorWakeRequestedAt) return true;
    if (!issue.monitorNextCheckAt) return false;
    return new Date(issue.monitorNextCheckAt).getTime() <= now.getTime();
  }

  // SUP-21344: arm an exhausted-action board monitor only when the source is
  // scheduler-dispatchable (agent assignee, no user assignee, monitorable
  // status — the heartbeat claim predicate). Otherwise the flat
  // monitorNextCheckAt columns would claim a live wake the scheduler can
  // never fire; the escalated board-owned recovery action already projects
  // as the board attention/decision-queue item, so the stranded card's
  // dispatchable artifact is that item until an operator assigns an owner.
  // Preserve why no monitor was armed; a park or existing monitor is not missing ownership.
  type ExhaustedBoardMonitorInput = {
    issue: typeof issues.$inferSelect;
    recoveryActionId: string;
    nextCheckAt: Date;
    notes: string;
    now: Date;
  };

  type ExhaustedBoardMonitorOutcome =
    | typeof EXHAUSTED_RECOVERY_PARKED
    | typeof EXHAUSTED_RECOVERY_UNAVAILABLE
    | { kind: "stale_action" }
    | { kind: "live"; checkAt: Date | null; dueAwaitingClaim: boolean }
    | { kind: "armed"; checkAt: Date };
  type ExhaustedRecoveryIssueOutcome =
    | typeof EXHAUSTED_RECOVERY_PARKED
    | typeof EXHAUSTED_RECOVERY_UNAVAILABLE
    | { kind: "carrier"; issueId: string };

  async function armExhaustedBoardMonitor(input: ExhaustedBoardMonitorInput): Promise<ExhaustedBoardMonitorOutcome> {
    return db.transaction(async tx => {
      const [source] = await tx.select().from(issues).where(and(
        eq(issues.id, input.issue.id), eq(issues.companyId, input.issue.companyId),
      )).for("update");
      if (!source) return EXHAUSTED_RECOVERY_UNAVAILABLE;
      const runner = tx as unknown as Db; // Retain the source lock through monitor persistence.
      return armExhaustedBoardMonitorLocked({ ...input, issue: source }, runner);
    });
  }

  async function armExhaustedBoardMonitorLocked(input: ExhaustedBoardMonitorInput, db: Db): Promise<ExhaustedBoardMonitorOutcome> {
    const issuesSvc = issueService(db);
    if (await isRecoveryActionBoardParked(db, input.issue.companyId, input.recoveryActionId)) return EXHAUSTED_RECOVERY_PARKED;
    const [action] = await db.select({ sourceIssueId: issueRecoveryActions.sourceIssueId,
      status: issueRecoveryActions.status, outcome: issueRecoveryActions.outcome }).from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, input.issue.companyId), eq(issueRecoveryActions.id, input.recoveryActionId),
    ));
    if (!action || action.sourceIssueId !== input.issue.id || action.status !== "escalated" || action.outcome !== "exhausted") {
      return { kind: "stale_action" };
    }
    if (
      !isMonitorableIssueShape({
        status: input.issue.status,
        assigneeAgentId: input.issue.assigneeAgentId,
        assigneeUserId: input.issue.assigneeUserId,
      })
    ) {
      return EXHAUSTED_RECOVERY_UNAVAILABLE;
    }
    // A board monitor must not be armed over a valid wait or a live run:
    // a pending human reviewer is waiting on a person, and a card with a
    // live execution run already has a wake path. Both fall through to the
    // recovery-issue path, which leaves the wait and the run untouched.
    // A live run counts however it is bound to the card: the issue-row
    // pointers, or the same contextSnapshot.issueId binding the rest of
    // the recovery code uses for live runs.
    const pendingState = parseIssueExecutionState(input.issue.executionState);
    const contextLinkedLiveRun = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, input.issue.companyId),
          inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issue.id}`,
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (
      (pendingState?.status === "pending" && pendingState.currentParticipant?.type === "user") ||
      input.issue.executionRunId ||
      input.issue.checkoutRunId ||
      contextLinkedLiveRun
    ) {
      return EXHAUSTED_RECOVERY_UNAVAILABLE;
    }
    const lockedNow = new Date();
    const dueAwaitingClaim = isDueSelfArmedBoardMonitor(input.issue, lockedNow);
    if (hasFutureMonitorCheck(input.issue.monitorNextCheckAt, lockedNow.getTime()) || dueAwaitingClaim) {
      return { kind: "live", checkAt: input.issue.monitorNextCheckAt, dueAwaitingClaim };
    }
    const normalized = input.issue.executionPolicy
      ? (normalizeIssueExecutionPolicy(input.issue.executionPolicy) ?? undefined)
      : undefined;
    const policy = {
      ...(normalized ?? { mode: "normal" as const, commentRequired: true, stages: [] }),
      monitor: {
        nextCheckAt: input.nextCheckAt.toISOString(),
        notes: input.notes,
        scheduledBy: "board" as const,
        kind: null,
        serviceName: null,
        externalRef: null,
        timeoutAt: null,
        maxAttempts: EXHAUSTED_BOARD_MONITOR_MAX_ATTEMPTS,
        recoveryPolicy: null,
      },
    };
    let transition: ReturnType<typeof applyIssueMonitorPolicyTransition>;
    try {
      transition = applyIssueMonitorPolicyTransition({
        issue: input.issue,
        policy,
        previousPolicy: normalized,
        requestedStatus: input.issue.status,
        requestedAssigneePatch: {},
        actor: { agentId: null, userId: null },
        monitorExplicitlyUpdated: true,
      });
    } catch (err) {
      // A bounds-exhausted re-arm must never kill the sweep (at startup that
      // exits the server): treat it as "no monitor armed" so callers fall
      // through to their existing recovery-issue path. Anything else is a
      // real failure and must surface.
      const clearReason =
        err instanceof HttpError && err.status === 422 && typeof err.details === "object" && err.details !== null
          ? (err.details as { clearReason?: unknown }).clearReason
          : undefined;
      if (typeof clearReason !== "string" || clearReason.length === 0) throw err;
      logger.warn(
        { issueId: input.issue.id, recoveryActionId: input.recoveryActionId, clearReason },
        "exhausted recovery monitor re-arm refused: monitor bounds exhausted",
      );
      return EXHAUSTED_RECOVERY_UNAVAILABLE;
    }
    // Never claim a wake from flat columns the transition did not schedule:
    // if the policy module did not write a monitor check time, nothing was armed.
    if (transition.patch.monitorNextCheckAt === undefined || transition.patch.monitorNextCheckAt === null) {
      logger.warn(
        { issueId: input.issue.id, recoveryActionId: input.recoveryActionId },
        "exhausted recovery monitor transition scheduled no check; board action remains the decision item",
      );
      return EXHAUSTED_RECOVERY_UNAVAILABLE;
    }
    await issuesSvc.update(input.issue.id, {
      ...transition.patch,
      executionPolicy: policy,
      wikiHandoffMonitorWriteReason: "exhausted_recovery_board_monitor",
    });
    return { kind: "armed", checkAt: input.nextCheckAt };
  }

  // SUP-21344 (review round 2): a non-monitorable exhausted source cannot be
  // given a scheduler wake on the source row itself, and the escalated
  // board-owned action is only a read-time attention projection — it has no
  // wake/ageing path of its own. Mint (or reuse) a durable recovery issue
  // owned by an invokable agent, link it from the action's `recoveryIssueId`,
  // and wake the owner once, at mint only. The recovery issue is a first-class
  // non-terminal card: it ages through assignment/wake machinery, can be
  // escalated or resolved by its owner, and satisfies AC1's
  // "non-terminal recoveryIssueId" evidence. Idempotent: at most one card per
  // (source, recovery action), ever. The lookup finds it by its
  // `exhausted_recovery:<actionId>` fingerprint in any status (a card its
  // owner closed is not re-minted), else reuses an open recovery issue for
  // the source. A reused card is linked but never re-woken.
  // Returns the recovery issue's id, or null when no invokable owner exists
  // (in which case the escalation itself remains the board's item — there is
  // no agent to wake, and no wake can be honestly claimed).
  // SUP-21344 (baseline drain): the blocked-without-blockers sweep only ever
  // sees `status=blocked` rows, so already-escalated actions on `todo` /
  // `in_review` / `in_progress` sources — 18 of the 47-card baseline — are
  // reached by no sweep: the stale-wake sweep selects `status=active` only and
  // `reconcileActiveRecoveryActions` skips board-owned rows. This pass scans
  // terminal (`escalated` + `exhausted`) actions directly and gives each
  // non-terminal source the same live path the exhaustion/drain paths give:
  // a future board monitor when the source is monitor-dispatchable, else a
  // durable non-terminal `recoveryIssueId` owned by an invokable agent.
  // Idempotent: a source with a future monitor or a linked recovery issue
  // (open, or closed by its owner) is left untouched, so repeat passes mint
  // nothing, wake nothing and post nothing.
  const EXHAUSTED_RECOVERY_DRAIN_CANDIDATE_LIMIT = 500;

  async function reconcileExhaustedRecoveryDrain(opts?: {
    companyId?: string | null;
    now?: Date;
  }) {
    const now = opts?.now ?? new Date();
    const result = {
      checked: 0,
      monitorArmed: 0,
      recoveryIssueMinted: 0,
      alreadyLive: 0,
      monitorDueAwaitingClaim: 0,
      noInvokableOwner: 0,
      staleActionSkipped: 0,
      candidateLimitSkipped: 0,
      issueIds: [] as string[],
      actionIds: [] as string[],
    };

    const filters = [
      eq(issueRecoveryActions.status, "escalated"),
      eq(issueRecoveryActions.outcome, "exhausted"),
      recoveryActionNotBoardParked(sql`${issueRecoveryActions.companyId}`, sql`${issueRecoveryActions.id}`),
    ];
    if (opts?.companyId) filters.push(eq(issueRecoveryActions.companyId, opts.companyId));

    const rows = await db
      .select({
        action: issueRecoveryActions,
        issue: issues,
        totalCount: sql<number>`count(*) over()::int`,
      })
      .from(issueRecoveryActions)
      .innerJoin(
        issues,
        and(
          eq(issues.id, issueRecoveryActions.sourceIssueId),
          eq(issues.companyId, issueRecoveryActions.companyId),
        ),
      )
      .where(and(...filters, visibleIssueCondition(), notInArray(issues.status, ["done", "cancelled"])))
      .orderBy(asc(issues.createdAt), asc(issues.id))
      .limit(EXHAUSTED_RECOVERY_DRAIN_CANDIDATE_LIMIT);

    result.checked = rows.length;
    result.candidateLimitSkipped = Math.max(0, (rows[0]?.totalCount ?? 0) - rows.length);

    for (const { action, issue } of rows) {
      await runRecoverySweepIssue(issue, "recovery.reconcile_exhausted_recovery_drain", async () => {
      if (isStrandedIssueRecoveryIssue(issue)) return;

      const monitorable = isMonitorableIssueShape({
        status: issue.status,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
      });

      if (monitorable) {
        if (hasFutureMonitorCheck(issue.monitorNextCheckAt)) {
          result.alreadyLive++;
          return;
        }
        // SUP-21344 (post-merge review): a due/claimed board monitor armed by
        // this drain belongs to tickDueIssueMonitors. Re-arming here — the
        // old behaviour — phase-locked with the 30s scheduler tick and
        // advanced monitorNextCheckAt +1h forever: 43/43 cards kept a future
        // check with monitorWakeRequestedAt null and zero delivered wakes.
        // Leave the row untouched so the claim query fires it.
        if (isDueSelfArmedBoardMonitor(issue, now)) {
          result.monitorDueAwaitingClaim++;
          result.alreadyLive++;
          return;
        }
        const monitor = await armExhaustedBoardMonitor({
          issue,
          recoveryActionId: action.id,
          nextCheckAt: exhaustedBoardMonitorNextCheckAt(now),
          notes: `Board decision required: recovery action ${action.id} exhausted. Assign an invokable recovery owner, fix the agent/runtime state, or record an intentional manual resolution.`,
          now,
        });
        if (monitor.kind === "parked") return;
        if (monitor.kind === "stale_action") {
          result.staleActionSkipped++;
          return;
        }
        if (monitor.kind === "live") {
          result.alreadyLive++;
          if (monitor.dueAwaitingClaim) result.monitorDueAwaitingClaim++;
          return;
        }
        if (monitor.kind === "armed") {
          result.monitorArmed++;
          result.issueIds.push(issue.id);
          result.actionIds.push(action.id);
          return;
        }
        // The policy transition scheduled no check despite a monitorable
        // shape; fall through to the recovery-issue path rather than leave
        // the card with no live wake source.
      }

      const carrier = await ensureExhaustedRecoveryIssue({
        issue,
        recoveryActionId: action.id,
        existingRecoveryIssueId: action.recoveryIssueId ?? null,
      });
      if (carrier.kind === "parked") return;
      if (carrier.kind === "carrier") {
        if (carrier.issueId === (action.recoveryIssueId ?? null)) {
          result.alreadyLive++;
        } else {
          result.recoveryIssueMinted++;
          result.issueIds.push(issue.id);
          result.actionIds.push(action.id);
        }
      } else {
        result.noInvokableOwner++;
      }
      });
    }

    if (result.monitorArmed > 0 || result.recoveryIssueMinted > 0 || result.noInvokableOwner > 0) {
      logger.warn({ ...result }, "swept exhausted recovery actions into live wake paths");
    }

    return result;
  }

  type ExhaustedRecoveryIssueInput = {
    issue: typeof issues.$inferSelect;
    recoveryActionId: string;
    existingRecoveryIssueId?: string | null;
  };

  async function ensureExhaustedRecoveryIssue(input: ExhaustedRecoveryIssueInput): Promise<ExhaustedRecoveryIssueOutcome> {
    const postCommitActions: Array<() => Promise<void>> = [];
    const result = await db.transaction(async tx => {
      const [source] = await tx.select().from(issues).where(and(
        eq(issues.id, input.issue.id), eq(issues.companyId, input.issue.companyId),
      )).for("update");
      if (!source) return EXHAUSTED_RECOVERY_UNAVAILABLE;
      const runner = tx as unknown as Db; // Serialize carrier/action writes with board acceptance.
      return ensureExhaustedRecoveryIssueLocked({ ...input, issue: source }, runner, postCommitActions);
    });
    if (result.kind === "parked") return result;
    if (await isRecoveryActionBoardParked(db, input.issue.companyId, input.recoveryActionId)) return EXHAUSTED_RECOVERY_PARKED;
    for (const action of postCommitActions) await action();
    return result;
  }

  async function ensureExhaustedRecoveryIssueLocked(
    input: ExhaustedRecoveryIssueInput,
    db: Db,
    postCommitActions: Array<() => Promise<void>>,
  ): Promise<ExhaustedRecoveryIssueOutcome> {
    const issuesSvc = issueService(db);
    const instanceSettings = instanceSettingsService(db);
    if (await isRecoveryActionBoardParked(db, input.issue.companyId, input.recoveryActionId)) return EXHAUSTED_RECOVERY_PARKED;
    if (isStrandedIssueRecoveryIssue(input.issue)) return EXHAUSTED_RECOVERY_UNAVAILABLE;

    const findOpenRecoveryIssue = async () => {
      if (input.existingRecoveryIssueId) {
        const [existing] = await db
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.companyId, input.issue.companyId),
              eq(issues.id, input.existingRecoveryIssueId),
              visibleIssueCondition(),
            ),
          )
          .limit(1);
        if (existing && existing.status !== "done" && existing.status !== "cancelled") {
          return existing;
        }
      }

      return db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, input.issue.companyId),
            eq(issues.originKind, RECOVERY_ORIGIN_KINDS.strandedIssueRecovery),
            eq(issues.originId, input.issue.id),
            visibleIssueCondition(),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        )
        .orderBy(desc(issues.createdAt))
        .limit(1)
        .then((rows) => rows[0] ?? null);
    };

    const linkRecoveryIssue = async (recoveryIssueId: string) => {
      await db
        .update(issueRecoveryActions)
        .set({ recoveryIssueId, updatedAt: new Date() })
        .where(
          and(
            eq(issueRecoveryActions.id, input.recoveryActionId),
            eq(issueRecoveryActions.companyId, input.issue.companyId),
            recoveryActionNotBoardParked(input.issue.companyId, input.recoveryActionId),
          ),
        );
    };

    const enqueueRecoveryIssueWake = async (
      recoveryIssue: typeof issues.$inferSelect,
    ): Promise<boolean> => {
      const ownerAgentId = recoveryIssue.assigneeAgentId;
      if (!ownerAgentId || recoveryIssue.assigneeUserId) return false;
      if (await hasLiveIssueWake(input.issue.companyId, recoveryIssue.id, ownerAgentId, db)) {
        return false;
      }

      postCommitActions.push(async () => {
      await deps.enqueueWakeup(ownerAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "exhausted_recovery_issue",
        idempotencyKey: `exhausted-recovery-issue:${input.recoveryActionId}:${recoveryIssue.id}`,
        payload: withRecoveryContext(
          { issueId: recoveryIssue.id, sourceIssueId: input.issue.id, recoveryActionId: input.recoveryActionId },
          "status_only",
        ),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryContext(
          {
            issueId: recoveryIssue.id,
            sourceIssueId: input.issue.id,
            source: "recovery.exhausted_recovery_issue",
            wakeReason: "exhausted_recovery_issue",
            recoveryActionId: input.recoveryActionId,
          },
          "status_only",
        ),
      });
      });
      return true;
    };

    // At most one exhausted-recovery card per (source, recovery action), ever.
    // A card its owner closed, cancelled, or hid is that owner's disposition:
    // re-minting it handed the same board decision straight back to the same
    // owner (SUP-21999: four serial cards). Otherwise reuse any open recovery
    // card for the source. The owner is woken once, when the card is minted;
    // re-waking it on every drain pass only bought runs that re-parked the
    // card (SUP-22447: 114 runs), so a reused card gets no wake.
    const reusableRecoveryIssue =
      (await db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, input.issue.companyId),
            eq(issues.originKind, RECOVERY_ORIGIN_KINDS.strandedIssueRecovery),
            eq(issues.originId, input.issue.id),
            eq(issues.originFingerprint, `exhausted_recovery:${input.recoveryActionId}`),
          ),
        )
        .orderBy(desc(issues.createdAt))
        .limit(1)
        .then((rows) => rows[0] ?? null)) ?? (await findOpenRecoveryIssue());
    if (reusableRecoveryIssue) {
      if (reusableRecoveryIssue.id !== input.existingRecoveryIssueId) {
        await linkRecoveryIssue(reusableRecoveryIssue.id);
      }
      return { kind: "carrier", issueId: reusableRecoveryIssue.id };
    }

    // Fork (two-fleet routing): never mint a ladder-owned recovery card for a
    // source owned by an `external_pull` agent, whatever its status, age, owner
    // status or board override; the board action stays the decision item and
    // the card stays with its owner.
    const externalPullAssignee = await getExternalPullAgent(input.issue.companyId, input.issue.assigneeAgentId, db);
    if (externalPullAssignee) {
      await postExternalPullRecoveryNotice({
        issue: input.issue,
        assignee: externalPullAssignee,
        reason: "recovery_exhausted",
        episodeId: input.recoveryActionId,
      }, db);
      return EXHAUSTED_RECOVERY_UNAVAILABLE;
    }
    const ownerAgentId = await resolveStrandedIssueRecoveryOwnerAgentId(input.issue, undefined, db);
    if (!ownerAgentId) return EXHAUSTED_RECOVERY_UNAVAILABLE;

    // The issue write boundary refuses ANY explicit workspace preference on a
    // project whose policy sets allowIssueOverride=false while isolated
    // workspaces are on (SUP-13058). Naming `agent_default` there would make
    // this card un-mintable, which is worse than the inherited-workspace
    // failure it exists to avoid. Such a project keeps the policy-resolved
    // workspace (no preference) and relies on the skip flag below; the card
    // is then not the no-binding exemption shape and keeps every workspace
    // check, as before this change.
    const sourceProjectPolicy = input.issue.projectId
      ? await db
          .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects)
          .where(and(eq(projects.id, input.issue.projectId), eq(projects.companyId, input.issue.companyId)))
          .then((rows) => rows[0]?.executionWorkspacePolicy ?? null)
      : null;
    const overrideDisallowedByProject =
      gateProjectExecutionWorkspacePolicy(
        parseProjectExecutionWorkspacePolicy(sourceProjectPolicy),
        (await instanceSettings.getExperimental()).enableIsolatedWorkspaces === true,
      )?.allowIssueOverride === false;

    const titleSource = input.issue.identifier ?? input.issue.title;
    let recoveryIssue: typeof issues.$inferSelect;
    try {
      recoveryIssue = await issuesSvc.create(input.issue.companyId, {
        title: `Recover exhausted recovery for ${titleSource}`,
        description: [
          `Recovery action \`${input.recoveryActionId}\` on ${titleSource} exhausted its attempt ceiling and was escalated to the board, but the source issue is not monitor-dispatchable (status ${input.issue.status}; agent assignee ${input.issue.assigneeAgentId ? "present" : "absent"}${input.issue.assigneeUserId ? "; user assignee present" : ""}), so no board monitor could be armed on it.`,
          "",
          "Next action: assign an invokable recovery owner to the source issue, fix the agent/runtime state, or record an intentional manual resolution on the source issue. Then mark this recovery issue done (or cancelled if the source was resolved another way).",
          "",
          `Board decision item: recovery_action:${input.recoveryActionId}`,
        ].join("\n"),
        status: "todo",
        priority: "high",
        parentId: input.issue.id,
        projectId: input.issue.projectId,
        // A null projectWorkspaceId is refilled from the project default, and
        // that binding is itself a git-workspace expectation. agent_default is
        // the create-time normalization that drops it, so the board card is
        // not dispatched against the source checkout (SUP-23493). Omitted for a
        // project that disallows issue-level overrides (see above).
        ...(overrideDisallowedByProject ? {} : { executionWorkspacePreference: "agent_default" as const }),
        goalId: input.issue.goalId,
        assigneeAgentId: ownerAgentId,
        // A recovery sweep has no caller to refuse (execution-policy-seat-rules.ts).
        executionPolicySeatRules: "warn",
        originKind: RECOVERY_ORIGIN_KINDS.strandedIssueRecovery,
        originId: input.issue.id,
        originFingerprint: `exhausted_recovery:${input.recoveryActionId}`,
        // The card records a board decision and never ships code, so its owner
        // must be able to close it without a repository delivery.
        deliveryRequirement: "record_only",
        // A record-only board card has no adapter workspace of its own. Passing
        // the source as parentId would otherwise copy that issue's
        // executionWorkspaceId, including a workspace_validation failure the
        // next dispatch cannot reuse (SUP-23493). Ordinary parent-child
        // inheritance is unchanged: this flag is set only on this mint.
        skipExecutionWorkspaceInheritance: true,
        billingCode: input.issue.billingCode,
      });
    } catch (error) {
      if (!isUniqueViolation(error, "issues_active_stranded_issue_recovery_uq")) throw error;
      const winningIssue = await findOpenRecoveryIssue();
      if (!winningIssue) throw error;
      if (winningIssue.id !== input.existingRecoveryIssueId) await linkRecoveryIssue(winningIssue.id);
      return { kind: "carrier", issueId: winningIssue.id };
    }

    await linkRecoveryIssue(recoveryIssue.id);
    await enqueueRecoveryIssueWake(recoveryIssue);

    logger.info(
      {
        issueId: input.issue.id,
        identifier: input.issue.identifier,
        recoveryActionId: input.recoveryActionId,
        recoveryIssueId: recoveryIssue.id,
        ownerAgentId,
        source: "recovery.exhausted_recovery_issue",
      },
      "minted recovery issue for exhausted non-monitorable recovery action",
    );

    return { kind: "carrier", issueId: recoveryIssue.id };
  }

  async function reconcileBlockedWithoutBlockers(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
  }) {
    const result = {
      checked: 0,
      escalated: 0,
      healed: 0,
      livePathSkipped: 0,
      queuedWakeSkipped: 0,
      interactionSkipped: 0,
      pauseHoldSkipped: 0,
      graceThresholdSkipped: 0,
      alreadyActionedSkipped: 0,
      candidateLimitSkipped: 0,
      deadWorkspaceBindingSkipped: 0,
      rearmCapExhaustedSkipped: 0,
      exhaustedRecoverySuppressed: 0,
      unblockDescriptorExemptSkipped: 0,
      deadBindingsCleared: 0,
      issueIds: [] as string[],
    };

    const recoveryActionsSvc = issueRecoveryActionService(db);
    const source = "issue_graph_liveness.blocked_without_blockers";
    const now = opts?.now ?? new Date();

    const filters = [
      eq(issues.status, "blocked"),
      visibleIssueCondition(),
      // Protected work must not consume the bounded ordinary-recovery window.
      // Descendants are discovered now rather than relying on admission members.
      sql`not exists (
        with recursive park_ancestors(id, parent_id) as (
          select ${issues.id}, ${issues.parentId}
          union
          select park_parent.id, park_parent.parent_id
          from ${issues} as park_parent
          join park_ancestors on park_parent.id = park_ancestors.parent_id
          where park_parent.company_id = ${issues.companyId}
        )
        select 1 from park_ancestors
        join ${issueTreeHolds} on ${issueTreeHolds.rootIssueId} = park_ancestors.id
        where ${issueTreeHolds.companyId} = ${issues.companyId}
          and ${issueTreeHolds.status} = 'active'
          and ${issueTreeHolds.mode} = 'pause'
          and ${issueTreeHolds.recoveryCarrierPark} is not null
      )`,
      sql`not exists (
        select 1 from ${issueRecoveryActions}
        where ${issueRecoveryActions.companyId} = ${issues.companyId}
          and ${issueRecoveryActions.sourceIssueId} = ${issues.id}
          and ${issueRecoveryActions.status} in ('active', 'escalated')
          and not (${recoveryActionNotBoardParked(
            sql`${issues.companyId}`,
            sql`${issueRecoveryActions.id}`,
          )})
      )`,
    ];
    if (opts?.companyId) filters.push(eq(issues.companyId, opts.companyId));

    const rows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        updatedAt: issues.updatedAt,
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        monitorScheduledBy: issues.monitorScheduledBy,
        monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
        unblockDescriptor: issues.unblockDescriptor,
        totalCount: sql<number>`count(*) over()::int`,
      })
      .from(issues)
      .where(and(...filters))
      .orderBy(asc(issues.id))
      .limit(BLOCKED_WITHOUT_BLOCKERS_CANDIDATE_LIMIT);

    result.checked = rows.length;
    result.candidateLimitSkipped = Math.max(0, (rows[0]?.totalCount ?? 0) - rows.length);

    const candidates = rows.map(({ totalCount: _totalCount, ...candidate }) => candidate);
    const candidatesByCompany = new Map<string, typeof candidates>();

    for (const candidate of candidates) {
      const companyCandidates = candidatesByCompany.get(candidate.companyId) ?? [];
      companyCandidates.push(candidate);
      candidatesByCompany.set(candidate.companyId, companyCandidates);
    }

    const general = await instanceSettings.getGeneral();

    for (const [companyId, companyCandidates] of candidatesByCompany.entries()) {
      const readinessMap = await issuesSvc.listDependencyReadiness(
        companyId,
        companyCandidates.map((candidate) => candidate.id),
      );

      for (const candidate of companyCandidates) {
        await runRecoverySweepIssue(candidate, "recovery.reconcile_blocked_without_blockers", async () => {
        const readiness = readinessMap.get(candidate.id);
        if (!readiness || readiness.unresolvedBlockerCount !== 0) return;

        // SUP-16951 — deliberate-park exemption. A zero-blocker card that
        // carries a self-owned unblockDescriptor with a non-empty action is a
        // park the lane must not touch: do not heal it back to `todo` (which
        // would re-dispatch the assignee into the same no-op every sweep) and
        // do not mint a board escalation (the card already names its own
        // unblock path). The exemption is unconditional on the guards below —
        // it holds before the grace window, live-path, and heal/escalate
        // branches alike. Cards with no descriptor fall through unchanged.
        if (hasUsableUnblockDescriptor(candidate.unblockDescriptor)) {
          result.unblockDescriptorExemptSkipped++;
          return;
        }

        const blockedAt = candidate.updatedAt ?? new Date();
        const msInViolation = now.getTime() - blockedAt.getTime();
        if (msInViolation < BLOCKED_WITHOUT_BLOCKERS_GRACE_THRESHOLD_MS) {
          result.graceThresholdSkipped++;
          return;
        }

        if (await hasActiveExecutionPath(companyId, candidate.id, null, candidate.monitorNextCheckAt)) {
          result.livePathSkipped++;
          return;
        }

        if (await hasQueuedIssueWake(companyId, candidate.id, candidate.assigneeAgentId)) {
          result.queuedWakeSkipped++;
          return;
        }

        if (await hasPendingWakeInteraction(db, companyId, candidate.id)) {
          result.interactionSkipped++;
          return;
        }

        if (await isAutomaticRecoverySuppressedByPauseHold(db, companyId, candidate.id, treeControlSvc)) {
          result.pauseHoldSkipped++;
          return;
        }

        const existingAction = await recoveryActionsSvc.getActiveForIssue(companyId, candidate.id);
        if (existingAction && await isRecoveryActionBoardParked(db, companyId, existingAction.id)) return;
        // This park has an assignee-owned disposition path, not a generic board
        // escalation or an auto-heal into another suppressed timer run.
        if (existingAction?.kind === TIMER_DISPATCH_PARK_RECOVERY_KIND &&
            existingAction.cause === TIMER_DISPATCH_PARK_RECOVERY_CAUSE) {
          result.alreadyActionedSkipped++;
          return;
        }

        // SUP-14151 — cross-fingerprint exhaustion suppression: when the
        // issue's single active/escalated recovery row is the terminal
        // `escalated` + `outcome: "exhausted"` state, recovery for the
        // underlying condition has already been handed to the board and is
        // unrepaired until a board resolution clears it. This sweep must not
        // re-dispatch the assignee into the same failure (auto-heal) nor
        // mint/duplicate a second-fingerprint board escalation for it. The
        // skip is recorded so a board triage does not have to reconstruct it
        // from repeated rows. (The upsert's no-resurrection rule already
        // refused the row write; this guard stops the redispatch and the
        // misleading re-escalation count/activity that rode along with it.)
        if (existingAction && isTerminalRecoveryAction(existingAction)) {
          // SUP-21344 drain for baseline cards parked before the exhaustion
          // path armed a board monitor: arm one now so this card gains a live
          // wake source (future monitorNextCheckAt) instead of only a counter.
          if (
            !hasFutureMonitorCheck(candidate.monitorNextCheckAt) &&
            !isDueSelfArmedBoardMonitor(candidate, now)
          ) {
            const drainNextCheckAt = exhaustedBoardMonitorNextCheckAt(now);
            const currentIssue = await db
              .select()
              .from(issues)
              .where(eq(issues.id, candidate.id))
              .then((rows) => rows[0] ?? null);
            if (currentIssue) {
              const monitor = await armExhaustedBoardMonitor({
                issue: currentIssue,
                recoveryActionId: existingAction!.id,
                nextCheckAt: drainNextCheckAt,
                notes: `Board decision required: recovery action ${existingAction!.id} exhausted. Assign an invokable recovery owner, fix the agent/runtime state, or record an intentional manual resolution.`,
                now,
              });
              if (monitor.kind === "parked" || monitor.kind === "stale_action") return;
              if (monitor.kind === "live") {
                result.livePathSkipped++;
                return;
              }
              // SUP-21344 (review round 2): when the source cannot host a
              // scheduler monitor, the escalated action alone is not a
              // dispatchable artifact. Mint/reuse a durable recovery issue
              // owned by an invokable agent and link it from the action.
              const carrier = monitor.kind === "unavailable"
                ? await ensureExhaustedRecoveryIssue({
                    issue: currentIssue,
                    recoveryActionId: existingAction!.id,
                    existingRecoveryIssueId: existingAction.recoveryIssueId ?? null,
                  })
                : null;
              if (carrier?.kind === "parked") return;
              const armedAt = monitor.kind === "armed" ? monitor.checkAt : null;
              const recoveryIssueId = carrier?.kind === "carrier" ? carrier.issueId : null;
              // Dedupe by recovery action: once the armed monitor has fired
              // (monitorNextCheckAt cleared), a later pass re-arms it; without
              // this check every re-arm would post another identical comment
              // while the terminal action stays unresolved.
              const drainMarker = `recovery_action:${existingAction!.id}`;
              const reported = await db.transaction(async tx => {
                const [source] = await tx.select({ id: issues.id }).from(issues).where(and(
                  eq(issues.id, candidate.id), eq(issues.companyId, companyId),
                )).for("update");
                const runner = tx as unknown as Db; // Fence the notice's source recency write too.
                if (!source || await isRecoveryActionBoardParked(runner, companyId, existingAction.id)) return false;
                const alreadyCommented = await runner
                  .select({ body: issueComments.body })
                  .from(issueComments)
                  .where(and(
                    eq(issueComments.companyId, companyId),
                    eq(issueComments.issueId, candidate.id),
                    eq(issueComments.authorType, "system"),
                  ))
                  .then(rows => rows.some(row => (row.body ?? "").includes(drainMarker)));
                if (!alreadyCommented) {
                  await issuesSvc.addComment(
                    candidate.id,
                    armedAt
                      ? `Board decision item: ${drainMarker} — recovery action exhausted; board check armed for ${armedAt.toISOString()}.`
                      : recoveryIssueId
                        ? `Board decision item: ${drainMarker} — recovery action exhausted; the source is not monitor-dispatchable (status ${currentIssue.status}, agent assignee ${currentIssue.assigneeAgentId ? "present" : "absent"}), so no monitor was armed. Recovery issue ${recoveryIssueId} owns the next step.`
                        : `Board decision item: ${drainMarker} — recovery action exhausted; the source is not monitor-dispatchable (status ${currentIssue.status}, agent assignee ${currentIssue.assigneeAgentId ? "present" : "absent"}), so no monitor was armed, and no invokable recovery owner is available to own a recovery issue. Assign an invokable agent owner or record an intentional manual resolution.`,
                    {},
                    { authorType: "system" },
                    runner,
                  );
                }
                return true;
              });
              if (!reported) return;
            }
          }
          result.exhaustedRecoverySuppressed++;

          // SUP-14244 — record the skip once per (issue, recovery-action) pair.
          // Nothing clears an exhausted action without board action, so the
          // candidate stays a candidate and an unconditional row would rewrite
          // the same fact on every sweep pass, forever. The counter above stays
          // per-pass; only the activity write is deduplicated. A replacement
          // suppressor (a different suppressedBy.id) has no prior row for its
          // id, so a genuinely new terminal state is still recorded.
          const alreadyRecorded = await db
            .select({ id: activityLog.id })
            .from(activityLog)
            .where(
              and(
                eq(activityLog.companyId, companyId),
                eq(activityLog.entityType, "issue"),
                eq(activityLog.entityId, candidate.id),
                eq(activityLog.action, "issue.blocked_without_blockers_suppressed"),
                sql`${activityLog.details}->'suppressedBy'->>'id' = ${existingAction.id}`,
              ),
            )
            .limit(1)
            .then((rows) => rows.length > 0);

          if (!alreadyRecorded) {
            await logActivity(db, {
              companyId,
              actorType: "system",
              actorId: "issue_graph_liveness_blocked_without_blockers",
              runId: opts?.runId ?? null,
              action: "issue.blocked_without_blockers_suppressed",
              entityType: "issue",
              entityId: candidate.id,
              details: {
                source,
                fingerprint: `bwob:${companyId}:${candidate.id}`,
                suppressedBy: {
                  id: existingAction.id,
                  kind: existingAction.kind,
                  cause: existingAction.cause,
                  fingerprint: existingAction.fingerprint,
                  outcome: existingAction.outcome,
                  attemptCount: existingAction.attemptCount,
                  maxAttempts: existingAction.maxAttempts,
                },
              },
            });
          }
          return;
        }

        // Guard 2 — rearm-cap-exhausted: a candidate holding an active
        // `blocked_without_blockers` recovery action whose cause is
        // `dependency_wake_rearm_cap_exhausted` must not be healed. That action
        // represents a legitimately-empty blocker set that has already been
        // escalated; healing it would contend for the same shared workspace,
        // fail, and burn another attempt against reArmMax. The escalation/
        // report-only path is unchanged — only the heal-and-dispatch branch
        // skips these.
        if (
          general.enableBlockedWithoutBlockersAutoHeal &&
          candidate.assigneeAgentId &&
          existingAction?.kind === "blocked_without_blockers" &&
          existingAction?.cause === "dependency_wake_rearm_cap_exhausted"
        ) {
          result.rearmCapExhaustedSkipped++;
          return;
        }

        // Auto-heal path — setting-gated, default OFF.
        // Evaluated BEFORE the already-actioned guard so an existing action is
        // not terminal. Bounded: if the action has already hit the sweep ceiling,
        // do NOT heal — fall through to the already-actioned guard.
        if (general.enableBlockedWithoutBlockersAutoHeal && candidate.assigneeAgentId) {
          // Guard 1 — dead workspace binding: before healing a candidate that
          // has `executionWorkspacePreference = "reuse_existing"` with a non-null
          // `executionWorkspaceId`, probe the workspace's `cwd` on disk. If the
          // path is gone (ENOENT), clear the binding before healing so the
          // dispatch does not reuse a dead worktree. If the probe cannot be
          // completed (any error other than ENOENT, or no recorded cwd), skip
          // the candidate — the "never self-heal on a stat we could not complete"
          // rule is the overriding invariant.
          if (
            candidate.executionWorkspacePreference === "reuse_existing" &&
            candidate.executionWorkspaceId
          ) {
            const workspaceRow = await db
              .select({ cwd: executionWorkspaces.cwd })
              .from(executionWorkspaces)
              .where(eq(executionWorkspaces.id, candidate.executionWorkspaceId))
              .then((rows) => rows[0] ?? null);

            if (workspaceRow?.cwd) {
              try {
                await access(workspaceRow.cwd, fsConstants.F_OK);
              } catch (err: unknown) {
                const isEnoent =
                  err instanceof Error &&
                  (err as NodeJS.ErrnoException).code === "ENOENT";
                if (isEnoent) {
                  await db
                    .update(issues)
                    .set({
                      executionWorkspaceId: null,
                      executionWorkspacePreference: null,
                      updatedAt: new Date(),
                    })
                    .where(eq(issues.id, candidate.id));
                  result.deadBindingsCleared++;
                  logger.info(
                    {
                      issueId: candidate.id,
                      identifier: candidate.identifier,
                      clearedExecutionWorkspaceId: candidate.executionWorkspaceId,
                      cwd: workspaceRow.cwd,
                    },
                    "cleared dead workspace binding before blocked_without_blockers heal",
                  );
                } else {
                  result.deadWorkspaceBindingSkipped++;
                  return;
                }
              }
            } else {
              result.deadWorkspaceBindingSkipped++;
              return;
            }
          }
          const existingActionIsBwob = existingAction?.kind === "blocked_without_blockers";
          const resolvedAction = existingActionIsBwob
            ? null
            : await recoveryActionsSvc.getLatestResolvedForIssue(companyId, candidate.id, "blocked_without_blockers");
          const healAttemptCount =
            (existingActionIsBwob
              ? (existingAction?.evidence?.healAttemptCount as number | undefined)
              : (resolvedAction?.evidence?.healAttemptCount as number | undefined)) ?? 0;
          const isAtCeiling = healAttemptCount >= MAX_RECOVERY_ACTION_SWEEP_ATTEMPTS;
          if (!isAtCeiling) {
            const nextHealAttemptCount = healAttemptCount + 1;
            if (existingAction?.kind === "blocked_without_blockers") {
              await recoveryActionsSvc.resolveActiveForIssue({
                companyId,
                sourceIssueId: candidate.id,
                kind: "blocked_without_blockers",
                status: "resolved",
                outcome: "false_positive",
                resolutionNote: "Auto-healed by blocked_without_blockers sweep.",
                evidence: { ...existingAction.evidence, healAttemptCount: nextHealAttemptCount },
              });
            } else {
              // No active action — persist the heal attempt count on a new action
              // so the ceiling is tracked across heal cycles.
              const resolvedHealAction = await db
                .insert(issueRecoveryActions)
                .values({
                  companyId,
                  sourceIssueId: candidate.id,
                  kind: "blocked_without_blockers",
                  status: "resolved",
                  ownerType: "board",
                  cause: "blocked_without_blockers",
                  fingerprint: `bwob:${companyId}:${candidate.id}`,
                  evidence: {
                    identifier: candidate.identifier,
                    status: "blocked",
                    blockedAt: candidate.updatedAt,
                    msInViolation,
                    healAttemptCount: nextHealAttemptCount,
                  },
                  nextAction: "Auto-healed by blocked_without_blockers sweep.",
                  wakePolicy: null,
                  monitorPolicy: null,
                  attemptCount: 0,
                  outcome: "false_positive",
                  resolutionNote: "Auto-healed by blocked_without_blockers sweep.",
                  resolvedAt: now,
                })
                .returning();
              if (!resolvedHealAction[0]) {
                throw new Error("Failed to persist blocked_without_blockers heal attempt count");
              }
            }
            await issuesSvc.update(candidate.id, { status: "todo" });
            await enqueueInitialAssignedTodoDispatch(
              { id: candidate.id, companyId: candidate.companyId, projectId: null } as typeof issues.$inferSelect,
              candidate.assigneeAgentId,
            );
            result.healed++;
            result.issueIds.push(candidate.id);
            await logActivity(db, {
              companyId,
              actorType: "system",
              actorId: "issue_graph_liveness_blocked_without_blockers",
              runId: opts?.runId ?? null,
              action: "issue.blocked_without_blockers_healed",
              entityType: "issue",
              entityId: candidate.id,
              details: { source, fingerprint: `bwob:${companyId}:${candidate.id}` },
            });
            return;
          }
        }

        if (existingAction?.kind === "blocked_without_blockers") {
          result.alreadyActionedSkipped++;
          return;
        }

        const resolvedAction = await recoveryActionsSvc.getLatestResolvedForIssue(
          companyId,
          candidate.id,
          "blocked_without_blockers",
        );
        const healAttemptCount =
          (resolvedAction?.evidence?.healAttemptCount as number | undefined) ?? 0;

        const upserted = await recoveryActionsSvc.upsertSourceScoped({
          companyId,
          sourceIssueId: candidate.id,
          kind: "blocked_without_blockers",
          ownerType: "board",
          previousOwnerAgentId: candidate.assigneeAgentId ?? null,
          cause: "blocked_without_blockers",
          fingerprint: `bwob:${companyId}:${candidate.id}`,
          evidence: {
            identifier: candidate.identifier,
            status: "blocked",
            blockedAt: candidate.updatedAt,
            msInViolation,
            healAttemptCount,
          },
          nextAction:
            "Review this blocked issue and either (a) add valid blocker relations, (b) unblock it to resume work, or (c) close/cancel it.",
          wakePolicy: { type: "board_escalation" },
          monitorPolicy: null,
          maxAttempts: null,
          lastAttemptAt: now,
        });
        // An exhausted action of another kind that the terminal-action guard
        // above does not match still owns the card; the upsert returned it
        // untouched, so there is no escalation to count or log on this tick.
        if (upserted.kind !== "blocked_without_blockers") {
          result.alreadyActionedSkipped++;
          return;
        }

        result.escalated++;
        result.issueIds.push(candidate.id);

        await logActivity(db, {
          companyId,
          actorType: "system",
          actorId: "issue_graph_liveness_blocked_without_blockers",
          runId: opts?.runId ?? null,
          action: "issue.blocked_without_blockers_escalated",
          entityType: "issue",
          entityId: candidate.id,
          details: {
            source,
            fingerprint: `bwob:${companyId}:${candidate.id}`,
          },
        });
        });
      }
    }

    if (result.escalated > 0) {
      logger.warn(
        { escalated: result.escalated, healed: result.healed, issueIds: result.issueIds, source },
        "blocked-without-blockers escalated to board-owned recovery actions",
      );
    } else if (result.healed > 0) {
      logger.info(
        { healed: result.healed, issueIds: result.issueIds, source },
        "blocked-without-blockers auto-healed and dispatched",
      );
    }

    return result;
  }

  // Check the §2a paths except this park's own active recovery action, which
  // otherwise falsely makes the stopped card look live forever.
  async function hasRestoredTimerParkPath(
    companyId: string,
    issueId: string,
    assigneeAgentId: string | null,
    monitorNextCheckAt: Date | null,
    executionRunId: string | null,
    now: Date,
  ) {
    if (monitorNextCheckAt && monitorNextCheckAt.getTime() > now.getTime()) return true;
    if (executionRunId) {
      const [stampedRun] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.id, executionRunId),
          inArray(heartbeatRuns.status, ["queued", "running"])))
        .limit(1);
      if (stampedRun) return true;
    }
    if (await hasActiveExecutionPath(companyId, issueId, assigneeAgentId)) return true;

    const [watchdog, retry, handoff] = await Promise.all([
      db.select({ id: issueWatchdogs.id }).from(issueWatchdogs)
        .where(and(eq(issueWatchdogs.companyId, companyId), eq(issueWatchdogs.issueId, issueId),
          eq(issueWatchdogs.status, "active"))).limit(1),
      db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["scheduled_retry", "queued", "running"]),
          isNotNull(heartbeatRuns.scheduledRetryReason),
          sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issueId}`))
        .limit(1),
      db.select({ action: activityLog.action, createdAt: activityLog.createdAt })
        .from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          inArray(activityLog.action, [
            "issue.successful_run_handoff_required",
            "issue.successful_run_handoff_resolved",
            "issue.successful_run_handoff_escalated",
          ])))
        .orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1),
    ]);
    if (watchdog.length > 0 || retry.length > 0) return true;
    const latest = handoff[0];
    if (!latest || latest.action === "issue.successful_run_handoff_resolved") return false;
    const handoffs = new Map([[issueId, {
      state: latest.action === "issue.successful_run_handoff_required" ? "required" as const : "escalated" as const,
      required: latest.action === "issue.successful_run_handoff_required",
      hasLiveContinuation: false,
      sourceRunId: null,
      correctiveRunId: null,
      assigneeAgentId,
      detectedProgressSummary: null,
      createdAt: latest.createdAt,
    }]]);
    await hydrateSuccessfulRunHandoffLiveness(db, companyId, handoffs);
    return handoffs.get(issueId)?.hasLiveContinuation === true;
  }

  /**
   * ADR-093 D3 (SUP-14881): park a persistently dispatch-suppressed in_progress
   * card and open an assignee-owned recovery action. Revalidate the action
   * against paths other than itself on subsequent sweeps.
   *
   * A card qualifies when it is in_progress, has sustained suppression
   * evidence and no live execution path. Once blocked it falls out of the
   * candidate set. The active action is separately revalidated against all
   * live paths other than itself.
   */
  async function reconcileDispatchSuppressionParks(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
  }) {
    const result = {
      checked: 0,
      parked: 0,
      livePathSkipped: 0,
      sustainedWindowSkipped: 0,
      notSuppressedSkipped: 0,
      alreadyActionedSkipped: 0,
      candidateLimitSkipped: 0,
      issueIds: [] as string[],
    };

    const source = "issue_graph_liveness.dispatch_suppression_park";
    const now = opts?.now ?? new Date();
    const recoveryActionsSvc = issueRecoveryActionService(db);
    // The park action must not satisfy its own active-recovery disjunct. Check
    // the other live paths even though the source is now `blocked`.
    const activeParks = await db.select({
      actionId: issueRecoveryActions.id,
      companyId: issueRecoveryActions.companyId,
      ownerAgentId: issueRecoveryActions.ownerAgentId,
      issueId: issues.id,
      issueStatus: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      monitorNextCheckAt: issues.monitorNextCheckAt,
      executionRunId: issues.executionRunId,
    }).from(issueRecoveryActions)
      .innerJoin(issues, and(eq(issues.id, issueRecoveryActions.sourceIssueId),
        eq(issues.companyId, issueRecoveryActions.companyId)))
      .where(and(eq(issueRecoveryActions.kind, TIMER_DISPATCH_PARK_RECOVERY_KIND),
        eq(issueRecoveryActions.cause, TIMER_DISPATCH_PARK_RECOVERY_CAUSE),
        eq(issueRecoveryActions.status, "active"),
        opts?.companyId ? eq(issueRecoveryActions.companyId, opts.companyId) : sql`true`));
    for (const park of activeParks) {
      try {
      let resolutionNote: string | null = null;
      if (park.issueStatus !== "blocked") {
        resolutionNote = "The issue left blocked status.";
      } else if (park.assigneeAgentId !== park.ownerAgentId) {
        resolutionNote = "The issue was reassigned.";
      } else if (
        (await issuesSvc.listDependencyReadiness(park.companyId, [park.issueId]))
          .get(park.issueId)?.unresolvedBlockerCount
        || await hasPendingWakeInteraction(db, park.companyId, park.issueId)
      ) {
        resolutionNote = "A blocker or interaction was linked.";
      } else if (await hasRestoredTimerParkPath(
        park.companyId, park.issueId, park.assigneeAgentId,
        park.monitorNextCheckAt, park.executionRunId, now,
      )) {
        resolutionNote = "A live continuation path was restored.";
      }
      if (!resolutionNote) continue;
      const cancelled = await recoveryActionsSvc.resolveActiveForIssue({
        companyId: park.companyId,
        sourceIssueId: park.issueId,
        actionId: park.actionId,
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote,
      });
      if (cancelled) {
        await logActivity(db, {
          companyId: park.companyId,
          actorType: "system",
          actorId: source,
          runId: opts?.runId ?? null,
          action: "issue.dispatch_suppression_park_cancelled",
          entityType: "issue",
          entityId: park.issueId,
          details: { source, recoveryActionId: park.actionId, resolutionNote },
        });
      }
      } catch (err) {
        handleRecoverySweepIssueError({ id: park.issueId }, "recovery.reconcile_dispatch_suppression_parks", err);
      }
    }
    const windowStart = new Date(now.getTime() - DISPATCH_SUPPRESSED_PARK_SUSTAINED_MS);

    const suppressionFilters = [
      eq(activityLog.entityType, "issue"),
      eq(activityLog.action, TIMER_DISPATCH_SUPPRESSED_ACTION),
      gte(activityLog.createdAt, windowStart),
    ];
    if (opts?.companyId) suppressionFilters.push(eq(activityLog.companyId, opts.companyId));

    const suppressionRows = await db
      .select({
        entityId: activityLog.entityId,
        details: activityLog.details,
      })
      .from(activityLog)
      .where(and(...suppressionFilters))
      .orderBy(activityLog.entityId, desc(activityLog.createdAt));

    // Latest suppression row per issue (for its §2a disjuncts payload).
    const latestSuppressionById = new Map<string, unknown>();
    for (const row of suppressionRows) {
      if (!latestSuppressionById.has(row.entityId)) latestSuppressionById.set(row.entityId, row.details);
    }

    const candidateIds = [...latestSuppressionById.keys()];
    if (candidateIds.length === 0) return result;

    const issueFilters = [
      inArray(issues.id, candidateIds),
      eq(issues.status, "in_progress"),
      visibleIssueCondition(),
    ];
    if (opts?.companyId) issueFilters.push(eq(issues.companyId, opts.companyId));

    const issueRows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        updatedAt: issues.updatedAt,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        executionRunId: issues.executionRunId,
        totalCount: sql<number>`count(*) over()::int`,
      })
      .from(issues)
      .where(and(...issueFilters))
      .orderBy(asc(issues.id))
      .limit(DISPATCH_SUPPRESSED_PARK_CANDIDATE_LIMIT);

    result.checked = issueRows.length;
    result.candidateLimitSkipped = Math.max(0, (issueRows[0]?.totalCount ?? 0) - issueRows.length);

    if (issueRows.length === 0) return result;

    const candidateIdList = issueRows.map((row) => row.id);
    const companyId = opts?.companyId;

    // (C) batched last-real-activity anchors, excluding suppression rows.
    const commentRows = await db
      .select({
        issueId: issueComments.issueId,
        latestCommentAt: sql<Date | null>`MAX(${issueComments.createdAt})`,
      })
      .from(issueComments)
      .where(
        and(
          inArray(issueComments.issueId, candidateIdList),
          companyId ? eq(issueComments.companyId, companyId) : sql`true`,
        ),
      )
      .groupBy(issueComments.issueId);
    const commentLatestById = new Map(
      commentRows.map((row) => [row.issueId, row.latestCommentAt] as const),
    );

    const logFilters = [
      eq(activityLog.entityType, "issue"),
      inArray(activityLog.entityId, candidateIdList),
      ne(activityLog.action, TIMER_DISPATCH_SUPPRESSED_ACTION),
    ];
    if (companyId) logFilters.push(eq(activityLog.companyId, companyId));
    const logRows = await db
      .select({
        issueId: activityLog.entityId,
        latestLogAt: sql<Date | null>`MAX(${activityLog.createdAt})`,
      })
      .from(activityLog)
      .where(and(...logFilters))
      .groupBy(activityLog.entityId);
    const logLatestById = new Map(
      logRows.map((row) => [row.issueId, row.latestLogAt] as const),
    );

    const assigneeIds = [
      ...new Set(
        issueRows.map((row) => row.assigneeAgentId).filter((id): id is string => Boolean(id)),
      ),
    ];
    const assigneeRows =
      assigneeIds.length > 0
        ? await db
            .select({ id: agents.id, name: agents.name })
            .from(agents)
            .where(inArray(agents.id, assigneeIds))
        : [];
    const assigneeNameById = new Map(
      assigneeRows.map((row) => [row.id, row.name] as const),
    );

    for (const candidate of issueRows) {
      await runRecoverySweepIssue(candidate, "recovery.reconcile_dispatch_suppression_parks", async () => {
      const lastRealActivity = [
        candidate.updatedAt,
        commentLatestById.get(candidate.id) ?? null,
        logLatestById.get(candidate.id) ?? null,
      ].reduce<Date | null>((latest, value) => {
        const parsed = value ? new Date(value) : null;
        if (!parsed || Number.isNaN(parsed.getTime())) return latest;
        return latest === null || parsed.getTime() > latest.getTime() ? parsed : latest;
      }, null);

      // (C) sustained window not yet elapsed — the card is not persistently stuck.
      if (!lastRealActivity || now.getTime() - lastRealActivity.getTime() < DISPATCH_SUPPRESSED_PARK_SUSTAINED_MS) {
        result.sustainedWindowSkipped++;
        return;
      }

      // (D) any §2a live path reappeared — never park a live card.
      if (await hasRestoredTimerParkPath(
        candidate.companyId,
        candidate.id,
        candidate.assigneeAgentId,
        candidate.monitorNextCheckAt,
        candidate.executionRunId,
        now,
      )) {
        result.livePathSkipped++;
        return;
      }

      // An active action for another cause already owns this issue's recovery.
      const existingAction = await recoveryActionsSvc.getActiveForIssue(candidate.companyId, candidate.id);
      if (existingAction) {
        result.alreadyActionedSkipped++;
        return;
      }

      // (B) confirm D1 suppression and read the failing §2a disjuncts.
      const suppressionDetails = latestSuppressionById.get(candidate.id);
      if (suppressionDetails === undefined) {
        result.notSuppressedSkipped++;
        return;
      }
      const rawDisjuncts = parseObject(suppressionDetails).disjuncts;
      const disjuncts: ContinuationPathDisjuncts = {
        activeRun: asBoolean(parseObject(rawDisjuncts).activeRun, false),
        monitorNextCheckAtInFuture: asBoolean(parseObject(rawDisjuncts).monitorNextCheckAtInFuture, false),
        watchdog: asBoolean(parseObject(rawDisjuncts).watchdog, false),
        scheduledRetry: asBoolean(parseObject(rawDisjuncts).scheduledRetry, false),
        activeRecoveryAction: asBoolean(parseObject(rawDisjuncts).activeRecoveryAction, false),
        successfulRunHandoffLive: asBoolean(parseObject(rawDisjuncts).successfulRunHandoffLive, false),
      };

      // A typed source-scoped action records the owner and cures at park time.
      await recoveryActionsSvc.upsertSourceScoped({
        companyId: candidate.companyId,
        sourceIssueId: candidate.id,
        kind: TIMER_DISPATCH_PARK_RECOVERY_KIND,
        ownerType: "agent",
        ownerAgentId: candidate.assigneeAgentId,
        cause: TIMER_DISPATCH_PARK_RECOVERY_CAUSE,
        fingerprint: `timer-park:${candidate.companyId}:${candidate.id}`,
        evidence: { identifier: candidate.identifier, disjuncts },
        nextAction: "finish the issue, link a blocker or interaction, arm a monitor, or reassign it.",
        wakePolicy: null,
        monitorPolicy: null,
      });
      await issuesSvc.update(candidate.id, { status: "blocked" });

      const notice = buildDispatchSuppressionParkNotice({
        disjuncts,
        identifier: candidate.identifier,
        assignee: candidate.assigneeAgentId
          ? {
              id: candidate.assigneeAgentId,
              name: assigneeNameById.get(candidate.assigneeAgentId) ?? null,
            }
          : null,
      });
      await issuesSvc.addComment(candidate.id, notice.body, {}, {
        authorType: "system",
        presentation: notice.presentation,
        metadata: notice.metadata,
      });

      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: source,
        runId: opts?.runId ?? null,
        agentId: candidate.assigneeAgentId ?? null,
        action: "issue.dispatch_suppression_parked",
        entityType: "issue",
        entityId: candidate.id,
        details: {
          source,
          identifier: candidate.identifier,
          disjuncts,
          lastRealActivityAt: lastRealActivity.toISOString(),
          sustainedMs: now.getTime() - lastRealActivity.getTime(),
          adr: "ADR-093-D3",
        },
      });

      result.parked++;
      result.issueIds.push(candidate.id);
      });
    }

    if (result.parked > 0) {
      logger.warn(
        { parked: result.parked, issueIds: result.issueIds, source },
        "dispatch-suppressed in_progress cards parked with assignee-owned recovery actions",
      );
    }

    return result;
  }

  // SUP-15552 / D1 of SUP-15551 (ADR-096): a wake skipped for a transient,
  // instance-level dispatch suppression is recorded as a DEFERRAL rather than a
  // terminal drop — `status = 'skipped'` (unchanged) with `finishedAt IS NULL`
  // and a deferrable `reason`. This level-triggered backstop — same shape as
  // reconcileDispatchSuppressionParks / SUP-10796 — re-drives those deferred
  // wakes once the suppression that skipped them has cleared.
  //
  // The deferral is deliberately NOT a new status value: several partial unique
  // indexes and their app-level mirrors key retry-ability off
  // `status <> 'skipped'`, so a distinct status would permanently occupy the
  // idempotency slot of the very wake it is trying to save. See the write path
  // in heartbeat.ts for the full list.
  //
  // - Re-drive is gated on `resolveSchedulingSuppression()` reporting the
  //   instance as dispatchable, so a still-quiesced instance never re-fires
  //   (the skip is still in effect).
  // - The worktree-execution cutoff is the OTHER instance-level suppression
  //   that produces deferrable skips, and unlike dispatch quiesce it is
  //   per-issue (it excludes issues created before the cutoff). A candidate
  //   whose issue is still below the armed cutoff is HELD — left pending, not
  //   claimed — so it is re-driven when the cutoff moves rather than being
  //   retired into a fresh skip row on every sweep.
  // - Re-drive is idempotent: a compare-and-swap stamps `finishedAt` on the
  //   deferred row before the enqueue, so concurrent sweeps never double-drive
  //   the same wake; a card that has since been claimed, closed, or re-woken by
  //   another path is detected via hasActiveExecutionPath / hasQueuedIssueWake
  //   and left alone.
  // - Re-drive re-runs the full dispatch through enqueueWakeup (owner
  //   resolution, budget, invokability, issue state, ownership) on the
  //   ORIGINAL payload, so the resulting run carries the original
  //   payload.issueId — we re-drive the wake, not a frozen wake policy.
  const DEFERRED_WAKE_REPLAY_CANDIDATE_LIMIT = 200;
  async function reconcileDeferredWakeupReplay(opts?: {
    now?: Date;
    companyId?: string | null;
    issueCreatedAtGte?: Date | null;
  }) {
    const result = {
      checked: 0,
      reDriven: 0,
      genericReDriven: 0,
      reDriveFailed: 0,
      livePathSkipped: 0,
      suppressedSkipped: 0,
      cutoffHeldSkipped: 0,
      executionBlockerHeldSkipped: 0,
      candidateLimitApplied: false,
      wakeIds: [] as string[],
      issueIds: [] as string[],
    };
    const logSource = "issue_graph_liveness.deferred_wake_replay";
    const now = opts?.now ?? new Date();

    const suppression =
      (await deps.resolveSchedulingSuppression?.()) ?? { suppressed: false, reason: null };
    if (suppression.suppressed) {
      result.suppressedSkipped = 1;
      return result;
    }

    // A deferred wake is `status = 'skipped'` (unchanged, so the idempotency
    // indexes that exclude 'skipped' keep treating it as retryable) that has
    // NOT been finished, carrying a deferrable reason. `finishedAt IS NULL` is
    // the pending marker and the CAS target below.
    const wakeFilters = [
      eq(agentWakeupRequests.status, "skipped"),
      isNull(agentWakeupRequests.finishedAt),
      inArray(agentWakeupRequests.reason, [...DEFERRABLE_WAKE_SKIP_REASONS]),
    ];
    if (opts?.companyId) wakeFilters.push(eq(agentWakeupRequests.companyId, opts.companyId));
    const wakes = await db
      .select({
        id: agentWakeupRequests.id,
        companyId: agentWakeupRequests.companyId,
        agentId: agentWakeupRequests.agentId,
        source: agentWakeupRequests.source,
        triggerDetail: agentWakeupRequests.triggerDetail,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
        requestedAt: agentWakeupRequests.requestedAt,
      })
      .from(agentWakeupRequests)
      .where(and(...wakeFilters))
      .orderBy(asc(agentWakeupRequests.requestedAt), asc(agentWakeupRequests.id))
      .limit(DEFERRED_WAKE_REPLAY_CANDIDATE_LIMIT + 1);
    result.candidateLimitApplied = wakes.length > DEFERRED_WAKE_REPLAY_CANDIDATE_LIMIT;
    const candidates = wakes.slice(0, DEFERRED_WAKE_REPLAY_CANDIDATE_LIMIT);
    result.checked = candidates.length;
    if (candidates.length === 0) return result;

    // Which card a deferred wake names has to be derived the SAME way the write
    // path derives it, or the issue-bound guards below (open-issue, live-path,
    // cutoff hold) silently miss wakes that do name a card and treat them as
    // generic:
    //   - `payload.taskId` is an issue id — `enrichWakeContextSnapshot` accepts
    //     it interchangeably with `payload.issueId`.
    //   - `payload.heartbeatSkip.issueId` is written by the worktree-cutoff skip
    //     sites, which resolve the issue themselves and record it there even
    //     when the caller's payload never named it.
    // Reading only `payload.issueId` is the same drift-between-two-derivations
    // that let the cutoff skip stay terminal after it had been classified.
    // Shared with the write path's coalescing key and its SQL twin
    // (`WAKE_ISSUE_ID_PAYLOAD_PATHS` in wake-skip-classification.ts). This
    // derivation existed here in a second, hand-written copy; the copy in
    // heartbeat.ts read `payload.issueId` only, and the disagreement collapsed
    // two cards' deferred cutoff wakes onto one row (SUP-15552 review round 3).
    // One reader, one path list, no drift.
    const issueIdByWake = new Map<string, string | null>(
      candidates.map((wake) => [wake.id, readWakeIssueIdFromPayload(wake.payload)]),
    );
    const candidateIssueIds = [
      ...new Set(
        candidates.map((w) => issueIdByWake.get(w.id)).filter((id): id is string => Boolean(id)),
      ),
    ];

    // Open, visible issues only: a deferrable skip whose issue has since been
    // closed/cancelled/hidden has nothing left to drive.
    // Every candidate can be generic (no `payload.issueId`), in which case there
    // is nothing to look up — and an empty `inArray` is not a query worth
    // issuing.
    const openIssueFilters = [
      inArray(issues.id, candidateIssueIds),
      notInArray(issues.status, ["done", "cancelled"]),
      visibleIssueCondition(),
    ];
    if (opts?.companyId) openIssueFilters.push(eq(issues.companyId, opts.companyId));
    const openIssueRows = candidateIssueIds.length === 0
      ? []
      : await db
          .select({ id: issues.id, createdAt: issues.createdAt })
          .from(issues)
          .where(and(...openIssueFilters));
    const openIssueIds = new Set(openIssueRows.map((i) => i.id));
    const openIssueCreatedAt = new Map(openIssueRows.map((i) => [i.id, i.createdAt]));

    // SUP-16879: which of these cards currently carry a durable no-replay
    // execution hold. A `resolved` execution-reconciliation action with
    // `automaticRecovery.replay: "blocked"` (SUP-16697) is cleared only by
    // later real evidence, never by time. While it stands, re-driving the
    // execution-blocked wake re-runs the SAME admission gate in enqueueWakeup,
    // which refuses again and writes an identical deferrable receipt — so the
    // card emits one skipped wake per sweep indefinitely (~122.5/hour, zero
    // runs). One query for the whole candidate set, mirroring the predicate in
    // `reconcileIssueGraphLiveness` that surfaces the hold to the board.
    const durableNoReplayHoldIssueIds = new Set<string>();
    if (candidateIssueIds.length > 0) {
      const holdFilters = [
        inArray(issueRecoveryActions.sourceIssueId, candidateIssueIds),
        eq(issueRecoveryActions.status, "resolved"),
        inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES]),
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
        not(restoreHoldReleasedForCurrentOwnerPredicate()),
      ];
      if (opts?.companyId) holdFilters.push(eq(issueRecoveryActions.companyId, opts.companyId));
      const holdRows = await db
        .select({ issueId: issueRecoveryActions.sourceIssueId })
        .from(issueRecoveryActions)
        .where(and(...holdFilters));
      for (const holdRow of holdRows) {
        if (holdRow.issueId) durableNoReplayHoldIssueIds.add(holdRow.issueId);
      }
    }

    for (const wake of candidates) {
      const issueId = issueIdByWake.get(wake.id);

      // A wake with no `payload.issueId` — a generic timer or on-demand wake —
      // is a durable signal too, and the ruling is about the SKIP REASON, not
      // about whether the wake happened to name a card. Dropping it here was
      // the same defect one layer over: the wake would sit `finishedAt IS NULL`
      // forever, never re-driven and never retired. Generic wakes are therefore
      // re-driven as well; only the issue-state and live-execution-path guards
      // below are issue-bound, because there is no card whose state could have
      // superseded the wake. Duplicate suppression for a generic re-drive is
      // enqueueWakeup's own same-scope coalescing, which merges onto the agent's
      // existing queued/running run instead of starting a second one.
      if (issueId) {
        if (!openIssueIds.has(issueId)) continue; // issue no longer open/visible.

        // The worktree-execution cutoff is still armed over this card, so the
        // suppression that produced the skip has NOT lifted. Hold the row
        // pending (no CAS, no enqueue): re-driving now would take the same
        // cutoff branch in enqueueWakeup and simply retire this row in favour
        // of an identical new one, once per sweep, forever.
        const issueCreatedAt = openIssueCreatedAt.get(issueId);
        if (
          opts?.issueCreatedAtGte
          && issueCreatedAt
          && issueCreatedAt < opts.issueCreatedAtGte
        ) {
          result.cutoffHeldSkipped++;
          continue;
        }

        // SUP-16879: the execution blocker that produced this skip is still in
        // force as a durable no-replay hold, so the suppression has NOT lifted.
        // Hold the row pending (no CAS, no enqueue): re-driving now takes the
        // same execution-blocker branch in enqueueWakeup, which refuses and
        // writes an identical deferrable receipt, once per sweep, forever. The
        // sweep re-checks every tick and re-drives the instant the hold is
        // cleared (board restore flips `replay` to `restored`, or the action
        // leaves `resolved`). A transient execution blocker (an
        // active/escalated recovery, conversation ownership) is not a resolved
        // hold, so this guard does not match it and the prompt re-drive path is
        // unchanged.
        if (
          wake.reason === "execution_reconciliation_required"
          && durableNoReplayHoldIssueIds.has(issueId)
        ) {
          result.executionBlockerHeldSkipped++;
          continue;
        }

        // Idempotency (A): another path already owns a live execution path for
        // this card — never drive a second run.
        if (
          (await hasActiveExecutionPath(wake.companyId, issueId, wake.agentId)) ||
          (await hasQueuedIssueWake(wake.companyId, issueId, wake.agentId))
        ) {
          result.livePathSkipped++;
          continue;
        }
      }

      // Idempotency (B): compare-and-swap so two concurrent sweeps cannot both
      // claim the same deferrable wake.
      // The CAS stamps `finishedAt`, retiring the row from the deferred set
      // while leaving `status = 'skipped'` intact — so the row still does not
      // occupy any idempotency-key slot, and a caller whose own retry path is
      // gated on `status <> 'skipped'` remains free to re-enqueue.
      const claimed = await db
        .update(agentWakeupRequests)
        .set({ finishedAt: now, updatedAt: now })
        .where(
          and(
            eq(agentWakeupRequests.id, wake.id),
            eq(agentWakeupRequests.status, "skipped"),
            isNull(agentWakeupRequests.finishedAt),
          ),
        )
        .returning({ id: agentWakeupRequests.id });
      if (claimed.length === 0) continue;

      const replaySource: "timer" | "assignment" | "on_demand" | "automation" =
        wake.source === "timer" || wake.source === "on_demand" || wake.source === "automation"
          ? wake.source
          : "assignment";
      const replayTriggerDetail: "manual" | "ping" | "callback" | "system" =
        wake.triggerDetail === "manual" || wake.triggerDetail === "ping" || wake.triggerDetail === "callback"
          ? wake.triggerDetail
          : "system";

      try {
        const run = await deps.enqueueWakeup(wake.agentId, {
          source: replaySource,
          triggerDetail: replayTriggerDetail,
          reason: `wake_deferral_replay:${wake.reason ?? "unknown"}`,
          idempotencyKey: `deferred_wake_replay:${wake.id}`,
          payload: wake.payload,
          requestedByActorType: "system",
          requestedByActorId: null,
        });
        if (run) {
          result.reDriven++;
          result.wakeIds.push(wake.id);
          if (issueId) result.issueIds.push(issueId);
          else result.genericReDriven++;
        } else {
          // enqueueWakeup no-opped on a still-active gate. It wrote its own
          // skip row on the way out, so if that gate was itself deferrable the
          // replacement row is deferred too and the next cycle picks it up; if
          // it was terminal, the wake is correctly done. Either way this row
          // stays retired.
          result.reDriveFailed++;
        }
      } catch {
        // The enqueue threw (e.g. a database blip) rather than declining. The
        // row is already retired by the CAS above and is NOT rolled back: the
        // level-triggered sweeps in this file are deliberately ceilinged (see
        // MAX_RECOVERY_ACTION_SWEEP_ATTEMPTS) so a persistently failing
        // re-drive cannot re-fire the same wake forever. The cost is that a
        // wake lost to a throw here is not retried; `deferredWakeupReplayFailed`
        // is the signal that this happened, and the D2 liveness backstop is
        // what catches the resulting stranded card.
        result.reDriveFailed++;
      }
    }

    if (result.reDriven > 0) {
      logger.info(
        {
          reDriven: result.reDriven,
          genericReDriven: result.genericReDriven,
          livePathSkipped: result.livePathSkipped,
          issueIds: result.issueIds,
          source: logSource,
        },
        "deferred dispatch-suppression wakes re-driven",
      );
    }

    return result;
  }

  // ADR-093 D2 (SUP-15553) — the `todo` arm of the stranded-card detector.
  //
  // A `todo` card with an assignee agent that has had no wake or run for the
  // liveness window is stranded: the D1 dispatch path treats every unleased
  // `todo` card as actionable, so it is never dispatch-suppressed and the D3
  // in_progress park never sees it (the gap that left SUP-15460 sitting on
  // `todo`). This sweep parks those cards onto the blocked_without_blockers
  // surface so the existing escalation/heal machinery owns them. Idempotent: a
  // parked card leaves the `todo` candidate set, so a re-run adds no second
  // activity row.
  async function reconcileTodoStrandedCards(opts?: {
    runId?: string | null;
    companyId?: string | null;
    now?: Date;
  }) {
    const result = {
      checked: 0,
      parked: 0,
      leasedSkipped: 0,
      livePathSkipped: 0,
      thresholdSkipped: 0,
      externalPullSkipped: 0,
      alreadyActionedSkipped: 0,
      alreadyParkedDischargedSkipped: 0,
      candidateLimitSkipped: 0,
      issueIds: [] as string[],
    };

    const source = "issue_graph_liveness.todo_stranded_park";
    const now = opts?.now ?? new Date();

    const issueFilters = [
      eq(issues.status, "todo"),
      sql`${issues.assigneeAgentId} is not null`,
      isNull(issues.assigneeUserId),
      visibleIssueCondition(),
    ];
    if (opts?.companyId) issueFilters.push(eq(issues.companyId, opts.companyId));

    const issueRows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        updatedAt: issues.updatedAt,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        totalCount: sql<number>`count(*) over()::int`,
      })
      .from(issues)
      .where(and(...issueFilters))
      .orderBy(asc(issues.id))
      .limit(TODO_STRANDED_PARK_CANDIDATE_LIMIT);

    result.checked = issueRows.length;
    result.candidateLimitSkipped = Math.max(0, (issueRows[0]?.totalCount ?? 0) - issueRows.length);
    if (issueRows.length === 0) return result;

    const candidateIdList = issueRows.map((row) => row.id);

    // (a) live execution leases, grouped so the company-scoped resolver stays in
    //     its home company even when the sweep runs unscoped.
    const candidatesByCompany = new Map<string, string[]>();
    for (const row of issueRows) {
      const ids = candidatesByCompany.get(row.companyId) ?? [];
      ids.push(row.id);
      candidatesByCompany.set(row.companyId, ids);
    }
    const leasesByCompany = new Map<string, Map<string, LiveExecutionLease>>();
    for (const [companyId, ids] of candidatesByCompany) {
      leasesByCompany.set(companyId, await resolveLiveExecutionLeases(db, companyId, ids));
    }

    // Last wake and last run per candidate — the anchors for "last contact".
    const wakeRows = await db
      .select({
        issueId: sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`,
        latestWakeAt: sql<Date | null>`max(${agentWakeupRequests.createdAt})`,
      })
      .from(agentWakeupRequests)
      .where(
        sql`${agentWakeupRequests.payload} ->> 'issueId' in (${sql.join(
          candidateIdList.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      )
      .groupBy(sql`${agentWakeupRequests.payload} ->> 'issueId'`);
    const wakeLatestById = new Map(
      wakeRows.map((row) => [row.issueId, row.latestWakeAt] as const),
    );

    const runRows = await db
      .select({
        issueId: sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
        latestRunAt: sql<Date | null>`max(${heartbeatRuns.startedAt})`,
      })
      .from(heartbeatRuns)
      .where(
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' in (${sql.join(
          candidateIdList.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      )
      .groupBy(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId'`);
    const runLatestById = new Map(
      runRows.map((row) => [row.issueId, row.latestRunAt] as const),
    );

    const assigneeIds = [
      ...new Set(
        issueRows.map((row) => row.assigneeAgentId).filter((id): id is string => Boolean(id)),
      ),
    ];
    const assigneeRows =
      assigneeIds.length > 0
        ? await db
            .select({ id: agents.id, name: agents.name, runtimeConfig: agents.runtimeConfig })
            .from(agents)
            .where(inArray(agents.id, assigneeIds))
        : [];
    const assigneeById = new Map(assigneeRows.map((row) => [row.id, row] as const));
    const assigneeNameById = new Map(
      assigneeRows.map((row) => [row.id, row.name] as const),
    );

    // SUP-17927: a card may be parked at most once per seat. If the same
    // (issue, assigneeAgentId) seat already has a todo_stranded park row, the
    // card is "already parked" — the BWOB auto-heal will return it to todo and
    // this sweep would otherwise re-park it every threshold window, oscillating
    // todo<->blocked and re-emitting an identical notice forever. Discharge it.
    const priorParkRows = await db
      .select({
        entityId: activityLog.entityId,
        agentId: activityLog.agentId,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityType, "issue"),
          eq(activityLog.action, TODO_STRANDED_ACTION),
          inArray(activityLog.entityId, candidateIdList),
        ),
      )
      .orderBy(desc(activityLog.createdAt));
    const latestParkedAtBySeat = new Map<string, Date>();
    for (const row of priorParkRows) {
      const key = `${row.entityId}:${row.agentId ?? ""}`;
      if (!latestParkedAtBySeat.has(key)) latestParkedAtBySeat.set(key, new Date(row.createdAt));
    }

    const boardCommentRows = await db
      .select({
        issueId: issueComments.issueId,
        latestCommentAt: sql<Date | null>`MAX(${issueComments.createdAt})`,
      })
      .from(issueComments)
      .where(
        and(
          inArray(issueComments.issueId, candidateIdList),
          or(
            eq(issueComments.authorType, "user"),
            and(isNull(issueComments.authorType), isNotNull(issueComments.authorUserId)),
          ),
          isNull(issueComments.deletedAt),
        ),
      )
      .groupBy(issueComments.issueId);
    const latestBoardCommentAtById = new Map(
      boardCommentRows.map((row) => [row.issueId, row.latestCommentAt] as const),
    );

    const resolutionRows = await db
      .select({
        issueId: issueRecoveryActions.sourceIssueId,
        latestResolvedAt: sql<Date | null>`MAX(${issueRecoveryActions.resolvedAt})`,
      })
      .from(issueRecoveryActions)
      .where(
        and(
          inArray(issueRecoveryActions.sourceIssueId, candidateIdList),
          eq(issueRecoveryActions.ownerType, "board"),
          eq(issueRecoveryActions.status, "resolved"),
          isNotNull(issueRecoveryActions.resolvedAt),
        ),
      )
      .groupBy(issueRecoveryActions.sourceIssueId);
    const latestBoardResolutionAtById = new Map(
      resolutionRows.map((row) => [row.issueId, row.latestResolvedAt] as const),
    );

    for (const candidate of issueRows) {
      await runRecoverySweepIssue(candidate, "recovery.reconcile_todo_stranded_cards", async () => {
      const assignee = candidate.assigneeAgentId
        ? assigneeById.get(candidate.assigneeAgentId)
        : null;
      if (assignee && isExternalPullAgent(assignee)) {
        result.externalPullSkipped += 1;
        return;
      }

      const leased = Boolean(leasesByCompany.get(candidate.companyId)?.has(candidate.id));
      const monitorFuture = hasFutureMonitorCheck(candidate.monitorNextCheckAt);
      const activePath = await hasActiveExecutionPath(
        candidate.companyId,
        candidate.id,
        candidate.assigneeAgentId,
        candidate.monitorNextCheckAt,
      );
      const liveWake = await hasLiveIssueWake(
        candidate.companyId,
        candidate.id,
        candidate.assigneeAgentId,
      );
      const activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(
        candidate.companyId,
        candidate.id,
      );

      const contactAnchors = [
        candidate.updatedAt,
        wakeLatestById.get(candidate.id) ?? null,
        runLatestById.get(candidate.id) ?? null,
      ]
        .map((value) => (value ? new Date(value) : null))
        .filter((value): value is Date => Boolean(value && !Number.isNaN(value.getTime())));
      const lastContact =
        contactAnchors.length > 0
          ? contactAnchors.reduce((latest, value) =>
              value.getTime() > latest.getTime() ? value : latest,
            )
          : null;

      const verdict = evaluateTodoStranded(
        {
          leased,
          activeRun: activePath,
          monitorNextCheckAtInFuture: monitorFuture,
          liveWake,
          boardRecoveryAction: activeRecoveryAction !== null,
          lastContactAt: lastContact,
        },
        { now },
      );

      if (leased) {
        result.leasedSkipped += 1;
        return;
      }
      if (activeRecoveryAction !== null) {
        result.alreadyActionedSkipped += 1;
        return;
      }
      if (!verdict.stranded) {
        if (activePath || monitorFuture || liveWake) result.livePathSkipped += 1;
        else result.thresholdSkipped += 1;
        return;
      }

      const seatKey = `${candidate.id}:${candidate.assigneeAgentId ?? ""}`;
      const latestParkedAt = latestParkedAtBySeat.get(seatKey);
      const latestBoardCommentAt = latestBoardCommentAtById.get(candidate.id) ?? null;
      const latestBoardResolutionAt = latestBoardResolutionAtById.get(candidate.id) ?? null;
      const latestDischargeAt = [latestBoardCommentAt, latestBoardResolutionAt]
        .map((value) => (value ? new Date(value) : null))
        .filter((value): value is Date => Boolean(value && !Number.isNaN(value.getTime())))
        .reduce<Date | null>(
          (latest, value) => (latest === null || value.getTime() > latest.getTime() ? value : latest),
          null,
        );
      if (latestParkedAt && (!latestDischargeAt || latestDischargeAt.getTime() <= latestParkedAt.getTime())) {
        result.alreadyParkedDischargedSkipped += 1;
        return;
      }

      await issuesSvc.update(candidate.id, { status: "blocked" });

      const notice = buildTodoStrandedParkNotice({
        identifier: candidate.identifier,
        assignee: candidate.assigneeAgentId
          ? {
              id: candidate.assigneeAgentId,
              name: assigneeNameById.get(candidate.assigneeAgentId) ?? null,
            }
          : null,
      });
      await issuesSvc.addComment(candidate.id, notice.body, {}, {
        authorType: "system",
        presentation: notice.presentation,
        metadata: notice.metadata,
      });

      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: source,
        runId: opts?.runId ?? null,
        agentId: candidate.assigneeAgentId ?? null,
        action: TODO_STRANDED_ACTION,
        entityType: "issue",
        entityId: candidate.id,
        details: buildTodoStrandedDetails({
          issueId: candidate.id,
          disjuncts: verdict.disjuncts,
          lastContactAt: verdict.lastContactAt,
          elapsedMs: verdict.elapsedMs,
        }),
      });

      result.parked += 1;
      result.issueIds.push(candidate.id);
      });
    }

    if (result.parked > 0) {
      logger.warn(
        { parked: result.parked, issueIds: result.issueIds, source },
        "stranded assigned todo cards parked onto blocked_without_blockers surface",
      );
    }

    return result;
  }

  // Ceiling applied to source-scoped recovery actions so the level-triggered
  // backstop below cannot re-fire the same wake forever.
  // MAX_RECOVERY_ACTION_SWEEP_ATTEMPTS is declared above reconcileBlockedWithoutBlockers.
  // Per-action linear backoff: attempt N waits N * intervalMs before the next
  // re-fire, capped so a long-lived action still gets swept periodically.
  const RECOVERY_ACTION_WAKE_BACKOFF_MAX_MULTIPLIER = 6;

  function readRecoveryWakePolicyType(action: typeof issueRecoveryActions.$inferSelect) {
    return readNonEmptyString(parseObject(action.wakePolicy).type);
  }

  // SUP-24251 (redo of SUP-22273): bound on the live-owner hold below. A held
  // row is never written, so its `updatedAt` stays fixed and the hold lapses
  // two live windows after it even when the owner keeps running elsewhere.
  const OWNER_LIVE_HOLD_MAX_MS = 2 * REVIEW_PARTICIPANT_LIVE_WINDOW_MS;

  // SUP-24251 (redo of SUP-22273): a live owner is not a wedge. True when the
  // action is a stranded-participant kind and its owner agent (or, on a
  // board-owned row, the pending participant it was minted for) has a run that
  // started or finished after `lastAttemptAt` inside the participant live
  // window, and the hold bound has not lapsed.
  async function recoveryOwnerRanSinceLastAttempt(
    action: typeof issueRecoveryActions.$inferSelect,
    now: Date,
  ) {
    const agentId = action.ownerAgentId ?? action.previousOwnerAgentId;
    if (!agentId || !OWNER_LIVE_HOLD_RECOVERY_KINDS.has(action.kind)) return false;
    if (action.updatedAt.getTime() + OWNER_LIVE_HOLD_MAX_MS <= now.getTime()) return false;
    return participantRanSince(
      db,
      action.companyId,
      agentId,
      action.lastAttemptAt?.getTime() ?? 0,
      REVIEW_PARTICIPANT_LIVE_WINDOW_MS,
    );
  }

  // Level-triggered backstop for stranded recovery actions.
  //
  // The owner wake fires exactly once, at action creation
  // (enqueueSourceScopedStrandedRecoveryWake). If that single edge is lost
  // (worker restart mid-enqueue, queue drop, owner deactivated between creation
  // and delivery) the `active` action stays in the table forever and holds its
  // source issue with no further attempts. This sweep looks at the *state* of
  // active actions instead of at events and re-drives any action whose
  // `lastAttemptAt` is older than its backoff window:
  //
  //   - terminal/missing source issues are dropped (nothing left to recover)
  //   - `monitor_only` / `manual_repair_required` policies and non-wakeable
  //     causes are skipped without burning an attempt
  //   - SUP-24251: stranded-participant kinds whose owner (or pending
  //     participant) ran after `lastAttemptAt` are held: no attempt burn, no
  //     reroute, no ceiling escalation, until the live window or hold bound
  //     lapses
  //   - ordinary `board_escalation` actions may be rerouted to an invokable
  //     owner; pending-participant board repairs stay manual across sweeps
  //   - attemptCount/lastAttemptAt are bumped under a compare-and-swap on the
  //     pre-image, so concurrent sweeps cannot double-fire
  //   - at `maxAttempts` the action is escalated to the board with a comment on
  //     the source issue, so exhaustion is visible rather than silent; the
  //     source issue is released (status untouched) rather than parked blocked
  async function reconcileStaleRecoveryActionWakes(opts?: { intervalMs?: number }) {
    const intervalMs = opts?.intervalMs ?? RECOVERY_ACTION_WAKE_INTERVAL_MS;
    const now = new Date();
    const threshold = new Date(now.getTime() - intervalMs);

    const result = {
      checked: 0,
      reFired: 0,
      rerouted: 0,
      maxAttemptsReached: 0,
      nonWakeableSkipped: 0,
      skippedTerminalSource: 0,
      skippedBackoff: 0,
      skippedPauseHold: 0,
      skippedOwnerLive: 0,
      enqueueFailed: 0,
      issueIds: [] as string[],
      actionIds: [] as string[],
    };

    const candidates = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.status, "active"),
          or(
            isNull(issueRecoveryActions.lastAttemptAt),
            lt(issueRecoveryActions.lastAttemptAt, threshold),
          ),
        ),
      )
      .orderBy(asc(issueRecoveryActions.lastAttemptAt));

    result.checked = candidates.length;
    for (const candidate of candidates) {
      await runRecoverySweepIssue({ id: candidate.sourceIssueId, identifier: null }, "recovery.reconcile_stale_recovery_action_wakes", async () => {
      const effectiveMaxAttempts = candidate.maxAttempts ?? MAX_RECOVERY_ACTION_SWEEP_ATTEMPTS;

      const sourceIssue = await db
        .select()
        .from(issues)
        .where(eq(issues.id, candidate.sourceIssueId))
        .then((rows) => rows[0] ?? null);
      // Nothing left to recover: the source issue is gone or already terminal.
      const sourceTerminal = !sourceIssue || sourceIssue.status === "done" || sourceIssue.status === "cancelled";

      if (candidate.attemptCount >= effectiveMaxAttempts) {
        // SUP-24251: a live owner holds the ceiling instead of walking the
        // action to the board. A terminal source has nothing to hold for.
        if (!sourceTerminal && (await recoveryOwnerRanSinceLastAttempt(candidate, now))) {
          result.skippedOwnerLive += 1;
          return;
        }
        result.maxAttemptsReached += 1;
        await escalateExhaustedRecoveryAction(candidate, effectiveMaxAttempts, now);
        return;
      }

      if (sourceTerminal) {
        result.skippedTerminalSource += 1;
        return;
      }

      // A subtree pause hold suppresses ALL automatic recovery, including this
      // stale-wake sweep. Re-firing a parked participant mid-pause would bypass
      // the pause contract (SUP-15788 round-1 finding: stale-wake pause-hold
      // guard). This mirrors the mint-time guard so a hold placed AFTER the
      // action was minted also stands the sweep down. Checked before burning any
      // backoff attempt or re-resolving ownership.
      if (
        await isAutomaticRecoverySuppressedByPauseHold(
          db,
          candidate.companyId,
          candidate.sourceIssueId,
          treeControlSvc,
        )
      ) {
        result.skippedPauseHold += 1;
        return;
      }

      // Mirror the early-return guards in enqueueSourceScopedStrandedRecoveryWake
      // so we don't burn an attempt on actions that can never be re-fired.
      const wakePolicyType = readRecoveryWakePolicyType(candidate);
      if (wakePolicyType === "monitor_only" || wakePolicyType === "manual_repair_required") {
        result.nonWakeableSkipped += 1;
        return;
      }
      if (candidate.cause === "configuration_incomplete") {
        result.nonWakeableSkipped += 1;
        return;
      }
      if (isNonRetryableWorkspaceValidationAction(candidate)) {
        result.nonWakeableSkipped += 1;
        return;
      }
      if (candidate.cause === "provider_quota" && !candidate.ownerAgentId) {
        result.nonWakeableSkipped += 1;
        return;
      }
      if (!candidate.ownerAgentId && wakePolicyType !== "board_escalation") {
        result.nonWakeableSkipped += 1;
        return;
      }

      // This action was deliberately sent to the board because its pending
      // participant cannot run. A different agent may be invokable, but
      // reassigning the action to it recreates the failed recovery path.
      // Board repair must explicitly restore/re-arm or reset the workflow.
      if (
        candidate.ownerType === "board" &&
        wakePolicyType === "board_escalation" &&
        readNonEmptyString(parseObject(candidate.wakePolicy).reason) === "pending_participant_unavailable"
      ) {
        result.nonWakeableSkipped += 1;
        return;
      }

      // Per-action backoff: an action that has already been re-fired several
      // times waits proportionally longer before the next attempt.
      if (candidate.lastAttemptAt) {
        const multiplier = Math.min(
          Math.max(candidate.attemptCount, 1),
          RECOVERY_ACTION_WAKE_BACKOFF_MAX_MULTIPLIER,
        );
        const backoffBefore = new Date(now.getTime() - intervalMs * multiplier);
        if (candidate.lastAttemptAt >= backoffBefore) {
          result.skippedBackoff += 1;
          return;
        }
      }

      // SUP-24251: checked last, so every guard above keeps its precedence,
      // and before both attempt-burning writes below (the no-owner reroute burn
      // and the compare-and-swap re-fire).
      if (await recoveryOwnerRanSinceLastAttempt(candidate, now)) {
        result.skippedOwnerLive += 1;
        return;
      }

      // `board_escalation` means action creation could not find an invokable
      // owner. Re-resolve now: an agent may have become invokable since (budget
      // unblocked, reactivated, manager assigned) and should own the recovery
      // instead of the action waiting on a human indefinitely.
      let rerouteOwnerAgentId: string | null = null;
      if (wakePolicyType === "board_escalation") {
        // Fork (two-fleet routing): an external-pull assignee's card is never
        // re-homed onto another Paperclip agent, so its board escalation stays
        // with the board and only walks toward its ceiling.
        const externalPullAssignee = await getExternalPullAgent(
          sourceIssue.companyId,
          sourceIssue.assigneeAgentId,
        );
        rerouteOwnerAgentId = externalPullAssignee
          ? null
          : await resolveStrandedIssueRecoveryOwnerAgentId(
            sourceIssue,
            candidate.previousOwnerAgentId,
          );
        if (!rerouteOwnerAgentId) {
          // Still no invokable owner: burn the attempt so the action walks
          // toward its ceiling instead of re-resolving on every sweep.
          await db
            .update(issueRecoveryActions)
            .set({
              attemptCount: candidate.attemptCount + 1,
              lastAttemptAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(issueRecoveryActions.id, candidate.id),
                eq(issueRecoveryActions.status, "active"),
                eq(issueRecoveryActions.attemptCount, candidate.attemptCount),
              ),
            );
          result.nonWakeableSkipped += 1;
          return;
        }
      }

      // Compare-and-swap: bump attemptCount + lastAttemptAt only if the row
      // still matches the pre-image (status active + same attemptCount), so a
      // concurrent sweep or an event-triggered wake cannot double-fire.
      const [updated] = await db
        .update(issueRecoveryActions)
        .set({
          attemptCount: candidate.attemptCount + 1,
          lastAttemptAt: now,
          updatedAt: now,
          ...(rerouteOwnerAgentId
            ? {
              ownerType: "agent" as const,
              ownerAgentId: rerouteOwnerAgentId,
              wakePolicy: {
                type: "wake_owner",
                reason: "source_scoped_recovery_action",
                ownerAgentId: rerouteOwnerAgentId,
              },
            }
            : {}),
        })
        .where(
          and(
            eq(issueRecoveryActions.id, candidate.id),
            eq(issueRecoveryActions.status, "active"),
            eq(issueRecoveryActions.attemptCount, candidate.attemptCount),
          ),
        )
        .returning();

      if (!updated) return;

      const action = updated as unknown as IssueRecoveryAction;
      const latestRun = await getLatestIssueRun(candidate.companyId, candidate.sourceIssueId);

      try {
        const enqueued = await enqueueSourceScopedStrandedRecoveryWake({
          action,
          issue: sourceIssue,
          latestRun,
          recoveryCause: candidate.cause as StrandedRecoveryCause,
        });
        if (!enqueued) return;
        if (rerouteOwnerAgentId) result.rerouted += 1;
        else result.reFired += 1;
        result.issueIds.push(candidate.sourceIssueId);
        result.actionIds.push(candidate.id);
      } catch (err) {
        result.enqueueFailed += 1;
        logger.warn(
          { err, recoveryActionId: candidate.id, sourceIssueId: candidate.sourceIssueId },
          "failed to re-fire stale recovery action wake",
        );
      }
      });
    }

    if (result.reFired > 0 || result.rerouted > 0 || result.maxAttemptsReached > 0) {
      logger.warn({ ...result }, "swept stale recovery action wakes");
    }

    return result;
  }

  // At the attempt ceiling the backstop stops re-firing. Escalate the action to
  // the board (ownerType 'board', no owner agent) so exhaustion surfaces on the
  // board feed, and leave the source issue status untouched: writing
  // status:'blocked' here parked the issue permanently undispatchable with zero
  // blocker edges and no way to check it out. Does not bump attemptCount: the
  // attempt was never made.
  async function escalateExhaustedRecoveryAction(
    action: typeof issueRecoveryActions.$inferSelect,
    effectiveMaxAttempts: number,
    now: Date,
  ) {
    const [escalated] = await db
      .update(issueRecoveryActions)
      .set({
        status: "escalated",
        outcome: "exhausted",
        ownerType: "board",
        ownerAgentId: null,
        maxAttempts: effectiveMaxAttempts,
        updatedAt: now,
      })
      .where(
        and(
          eq(issueRecoveryActions.id, action.id),
          eq(issueRecoveryActions.status, "active"),
        ),
      )
      .returning();

    await logActivity(db, {
      companyId: action.companyId,
      actorType: "system",
      actorId: "recovery.sweep_stale_recovery_action_wakes",
      agentId: action.ownerAgentId,
      runId: null,
      action: "issue.recovery_action_max_attempts_reached",
      entityType: "issue",
      entityId: action.sourceIssueId,
      details: {
        source: "recovery.sweep_stale_recovery_action_wakes",
        recoveryActionId: action.id,
        attemptCount: action.attemptCount,
        maxAttempts: effectiveMaxAttempts,
        cause: action.cause,
      },
    });

    // Only the sweep that won the CAS comments on the source issue.
    if (!escalated) return;

    const sourceIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, action.sourceIssueId))
      .then((rows) => rows[0] ?? null);
    if (!sourceIssue) return;
    if (sourceIssue.status === "done" || sourceIssue.status === "cancelled") {
      return;
    }

    // SUP-21344: escalation alone was a terminal sink — the action parked
    // board-owned with no wake source and the blocked-without-blockers sweep
    // suppressed it forever. Arm a board decision monitor on the source issue
    // so the board is re-woken on a schedule and the card satisfies
    // `hasActiveExecutionPath` (a future monitorNextCheckAt). When the board
    // acts (assigns an invokable owner / records a manual resolution) it
    // clears or supersedes the monitor.
    const hasExistingFutureMonitor = hasFutureMonitorCheck(sourceIssue.monitorNextCheckAt);
    const dueSelfArmedBoardMonitor = isDueSelfArmedBoardMonitor(sourceIssue, now);
    const boardNextCheckAt = hasExistingFutureMonitor
      ? new Date(sourceIssue.monitorNextCheckAt!)
      : exhaustedBoardMonitorNextCheckAt(now);
    const monitor: ExhaustedBoardMonitorOutcome = hasExistingFutureMonitor || dueSelfArmedBoardMonitor
      ? { kind: "live", checkAt: sourceIssue.monitorNextCheckAt, dueAwaitingClaim: dueSelfArmedBoardMonitor }
      : await armExhaustedBoardMonitor({
          issue: sourceIssue,
          recoveryActionId: action.id,
          nextCheckAt: boardNextCheckAt,
          notes: `Board decision required: recovery action ${action.id} exhausted (${action.attemptCount}/${effectiveMaxAttempts}). Assign an invokable recovery owner, fix the agent/runtime state, or record an intentional manual resolution.`,
          now,
        });
    if (monitor.kind === "parked" || monitor.kind === "stale_action") return;
    const armedBoardCheckAt = monitor.kind === "armed" || monitor.kind === "live" ? monitor.checkAt : null;
    // A live monitor already owns the next step; only unavailability falls back to a carrier.
    const carrier = monitor.kind === "unavailable"
      ? await ensureExhaustedRecoveryIssue({
          issue: sourceIssue,
          recoveryActionId: action.id,
          existingRecoveryIssueId: action.recoveryIssueId ?? null,
        })
      : null;
    if (carrier?.kind === "parked") return;
    const exhaustedRecoveryIssueId = carrier?.kind === "carrier" ? carrier.issueId : null;

    const reported = await db.transaction(async tx => {
      const [source] = await tx.select({ id: issues.id }).from(issues).where(and(
        eq(issues.id, sourceIssue.id), eq(issues.companyId, sourceIssue.companyId),
      )).for("update");
      const runner = tx as unknown as Db; // Serialize the source comment with board acceptance.
      if (!source || await isRecoveryActionBoardParked(runner, sourceIssue.companyId, action.id)) return false;
      await issuesSvc.addComment(
        sourceIssue.id,
        `Recovery action \`${action.id}\` exhausted its attempt ceiling (${action.attemptCount}/${effectiveMaxAttempts}). ` +
          "The recovery action is escalated to the board; the source issue status was left untouched. " +
          "A board operator should assign an invokable recovery owner, fix the agent/runtime state, or record an intentional manual resolution.\n\n" +
          (armedBoardCheckAt
            ? `Board decision item: recovery_action:${action.id} — next board check at ${armedBoardCheckAt.toISOString()}.`
            : monitor.kind === "live"
              ? `Board decision item: recovery_action:${action.id} — the existing board monitor is awaiting its claim; no new monitor or recovery issue was created.`
              : exhaustedRecoveryIssueId
                ? `Board decision item: recovery_action:${action.id} — the source is not monitor-dispatchable (status ${sourceIssue.status}, agent assignee ${sourceIssue.assigneeAgentId ? "present" : "absent"}), so no monitor was armed. Recovery issue ${exhaustedRecoveryIssueId} owns the next step.`
                : `Board decision item: recovery_action:${action.id} — the source is not monitor-dispatchable (status ${sourceIssue.status}, agent assignee ${sourceIssue.assigneeAgentId ? "present" : "absent"}), so no monitor was armed, and no invokable recovery owner is available to own a recovery issue. Assign an invokable agent owner or record an intentional manual resolution.`),
        {},
        { authorType: "system" },
        runner,
      );
      return true;
    });
    if (!reported) return;
    await logActivity(db, {
      companyId: sourceIssue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: "issue.recovery_action_exhausted",
      entityType: "issue",
      entityId: sourceIssue.id,
      details: {
        identifier: sourceIssue.identifier,
        sourceIssueStatus: sourceIssue.status,
        source: "recovery.sweep_stale_recovery_action_wakes_exhausted",
        recoveryActionId: action.id,
        attemptCount: action.attemptCount,
        maxAttempts: effectiveMaxAttempts,
        boardMonitorNextCheckAt: armedBoardCheckAt?.toISOString() ?? null,
        boardMonitorDispatchable: monitor.kind === "armed" || monitor.kind === "live",
        recoveryIssueId: exhaustedRecoveryIssueId,
      },
    });
  }

  const PERMANENTLY_UNFINALIZABLE_BLOCKERS_CANDIDATE_LIMIT = 500;
  const PERMANENTLY_UNFINALIZABLE_RELOG_INTERVAL_MS = 15 * 60_000;
  let lastPermanentlyUnfinalizableLogAt: Date | null = null;

  /**
   * Report-only sweep for issues that are gated by a permanently-unfinalizable
   * blocker — a blocker whose execution workspace has permanently failed the
   * workspace_finalize barrier (latest `workspace_operations` row for the
   * blocker's `executionWorkspaceId` IS a `workspace_finalize` attempt that did
   * NOT succeed, and no live run holds that workspace).
   *
   * This sweep does NOT heal or wake anything; it only reports via activity
   * log and logger so operators can triage permanently-stuck dependency chains.
   *
   * Returns per-workspace findings: one finding per affected execution workspace,
   * each carrying the blocker issue id, its identifier, and the list of gated
   * dependent issue ids.
   */
  async function reconcileUnfinalizableWorkspaceBarriers(opts?: {
    issueCreatedAtGte?: Date | null;
    companyId?: string | null;
  }) {
    const result = {
      reported: 0,
      skipped: 0,
      findings: [] as Array<{
        executionWorkspaceId: string;
        blockerIssueId: string;
        identifier: string | null;
        gatedDependentIssueIds: string[];
      }>,
    };

    const candidateFilters = [
      inArray(issues.status, ["todo", "blocked"]),
      visibleIssueCondition(),
      sql`${issues.assigneeAgentId} is not null`,
    ];
    if (opts?.issueCreatedAtGte) candidateFilters.push(gte(issues.createdAt, opts.issueCreatedAtGte));
    if (opts?.companyId) candidateFilters.push(eq(issues.companyId, opts.companyId));

    const candidates = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        status: issues.status,
      })
      .from(issues)
      .where(and(...candidateFilters))
      .orderBy(asc(issues.id))
      .limit(PERMANENTLY_UNFINALIZABLE_BLOCKERS_CANDIDATE_LIMIT);

    const candidateIdsByCompany = new Map<string, Set<string>>();

    for (const candidate of candidates) {
      const companySet = candidateIdsByCompany.get(candidate.companyId) ?? new Set<string>();
      companySet.add(candidate.id);
      candidateIdsByCompany.set(candidate.companyId, companySet);
    }

    const now = new Date();
    const shouldLog =
      !lastPermanentlyUnfinalizableLogAt ||
      now.getTime() - lastPermanentlyUnfinalizableLogAt.getTime() >= PERMANENTLY_UNFINALIZABLE_RELOG_INTERVAL_MS;

    for (const [companyId, candidateIds] of candidateIdsByCompany.entries()) {

      const blockers = await listPermanentlyUnfinalizableBlockersFromIssues(
        db,
        companyId,
        opts ? { issueCreatedAtGte: opts.issueCreatedAtGte } : undefined,
      );

      if (blockers.length === 0) continue;

      const blockerIds = new Set<string>();
      for (const blocker of blockers) {
        blockerIds.add(blocker.blockerIssueId);
      }

      const blockerRows = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
        })
        .from(issues)
        .where(inArray(issues.id, [...blockerIds]));
      const identifierByBlocker = new Map(blockerRows.map((row) => [row.id, row.identifier]));

      for (const blocker of blockers) {
        const gatedCandidateIds = blocker.gatedDependentIssueIds.filter((dependentId) =>
          candidateIds.has(dependentId),
        );

        if (gatedCandidateIds.length === 0) {
          result.skipped += 1;
          continue;
        }

        result.reported += 1;

        const finding = {
          executionWorkspaceId: blocker.executionWorkspaceId,
          blockerIssueId: blocker.blockerIssueId,
          identifier: identifierByBlocker.get(blocker.blockerIssueId) ?? null,
          gatedDependentIssueIds: gatedCandidateIds,
        };
        result.findings.push(finding);

        if (shouldLog) {
          await logActivity(db, {
            companyId,
            actorType: "system",
            actorId: "system",
            agentId: null,
            runId: null,
            action: "issue.unfinalizable_workspace_barrier_detected",
            entityType: "execution_workspace",
            entityId: blocker.executionWorkspaceId,
            details: {
              source: "recovery.reconcile_unfinalizable_workspace_barriers",
              blockerIssueId: blocker.blockerIssueId,
              gatedDependentIssueIds: gatedCandidateIds,
              latestOp: blocker.latestOp,
            },
          });
        }
      }
    }

    if (result.reported > 0 && shouldLog) {
      lastPermanentlyUnfinalizableLogAt = now;
      logger.warn(
        { reported: result.reported, findings: result.findings },
        "swept unfinalizable workspace barriers (report-only)",
      );
    }

    return result;
  }

  const STALE_IN_REVIEW_CHILD_RELOG_INTERVAL_MS = 5 * 60_000;
  let lastStaleInReviewChildLogAt: Date | null = null;

  async function ingestStaleInReviewChildIssues() {
    const result = {
      archived: 0,
      skippedParentNotBlocked: 0,
      skippedFresh: 0,
      skippedLiveBlocker: 0,
      manual: 0,
      issueIds: [] as string[],
    };

    const dayAgoMs = Date.now() - 24 * 60 * 60 * 1000;

    const candidates = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        companyId: issues.companyId,
        parentId: issues.parentId,
        updatedAt: issues.updatedAt,
        executionState: issues.executionState,
      })
      .from(issues)
      .where(
        and(
          eq(issues.status, "in_review"),
          isNotNull(issues.parentId),
          sql`${issues.executionState}->>'currentStageType' = 'review'`,
          sql`${issues.id} not in (select ${unWakeableArchives.issueId} from ${unWakeableArchives} where ${unWakeableArchives.policy} = 'stale_in_review_child')`,
        ),
      );
    for (const candidate of candidates) {
      try {
      const parent = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, candidate.parentId!))
        .then((rows) => rows[0] ?? null);

      if (!parent || parent.status !== "blocked") {
        result.skippedParentNotBlocked += 1;
        continue;
      }

      const state = parseIssueExecutionState(candidate.executionState);
      if (!state || state.currentStageType !== "review") {
        await db.insert(issueComments).values({
          companyId: candidate.companyId,
          issueId: candidate.id,
          authorType: "system",
          body: "Manual intervention required: stale in_review child with no matching auto-archive rule. The child is in_review but not at a review stage, so it cannot be auto-archived by this sweep.",
        });
        result.manual += 1;
        continue;
      }

      // Staleness must be measured from the card's OWN current review-stage arm
      // anchor (executionState.pendingSince), not from monitorLastTriggeredAt —
      // a residue column left pointing at a previous life's monitor. Re-delivery
      // into in_review resets pendingSince, so the 24h window now runs against
      // the live stage rather than a stale artefact. When pendingSince is absent
      // (legacy arm) we fall back to the row's updatedAt.
      const ageReferenceMs = state.pendingSince
        ? Date.parse(state.pendingSince)
        : candidate.updatedAt
          ? candidate.updatedAt.getTime()
          : null;
      if (ageReferenceMs === null || Number.isNaN(ageReferenceMs) || ageReferenceMs > dayAgoMs) {
        result.skippedFresh += 1;
        continue;
      }

      // Never archive a load-bearing blocker. A live 'blocks' edge into a
      // non-terminal issue means some open card (often the parent) is blocked ON
      // this card; archiving it would dead-end the chain and keep the parent
      // blocked forever, so this leg can never clear by itself.
      const liveBlockerRows = await db
        .select({ blockedStatus: issues.status })
        .from(issueRelations)
        .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
        .where(
          and(
            eq(issueRelations.companyId, candidate.companyId),
            eq(issueRelations.issueId, candidate.id),
            eq(issueRelations.type, "blocks"),
            sql`${issues.status} not in ('done', 'cancelled')`,
          ),
        )
        .limit(1);
      if (liveBlockerRows.length > 0) {
        result.skippedLiveBlocker += 1;
        continue;
      }

      const archived = await db.transaction(async (tx) => {
        const [carrier] = await tx.select({ id: issues.id }).from(issues).where(and(
          eq(issues.id, candidate.id), eq(issues.companyId, candidate.companyId),
        )).for("update");
        const runner = tx as unknown as Db; // Serialize visibility with board park admission.
        if (!carrier || (await issueTreeControlService(runner)
          .getActivePauseHoldGate(candidate.companyId, candidate.id))?.recoveryCarrierPark) return false;
        await tx
          .update(issues)
          .set({ hiddenAt: new Date() })
          .where(eq(issues.id, candidate.id));

        await tx.insert(unWakeableArchives).values({
          companyId: candidate.companyId,
          issueId: candidate.id,
          policy: "stale_in_review_child",
        });
        return true;
      });
      if (!archived) continue;

      result.archived += 1;
      result.issueIds.push(candidate.id);

      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.auto_archived",
        entityType: "issue",
        entityId: candidate.id,
        details: {
          source: "recovery.ingest_stale_in_review_child_issues",
          parentId: candidate.parentId,
          policy: "stale_in_review_child",
          identifier: candidate.identifier,
        },
      });
      } catch (err) {
        handleRecoverySweepIssueError(candidate, "recovery.ingest_stale_in_review_child_issues", err);
      }
    }

    if (result.archived > 0) {
      const now = new Date();
      if (
        !lastStaleInReviewChildLogAt ||
        now.getTime() - lastStaleInReviewChildLogAt.getTime() >= STALE_IN_REVIEW_CHILD_RELOG_INTERVAL_MS
      ) {
        lastStaleInReviewChildLogAt = now;
        logger.warn(
          {
            archived: result.archived,
            skippedParentNotBlocked: result.skippedParentNotBlocked,
            skippedFresh: result.skippedFresh,
            skippedLiveBlocker: result.skippedLiveBlocker,
            manual: result.manual,
            issueIds: result.issueIds,
          },
          "ingested stale in_review child issues",
        );
      }
    }

    return result;
  }

  // SUP-14539: edge-trigger gate shared by recovery sweep detection records.
  // A sweep writes one detection row when an (issue, condition) pair enters the
  // reported set, or when its `details` payload changes materially — never on a
  // timer. The state-change check is derived from the durable record: the most
  // recent activity row for this entityId + action. When that row's details are
  // equivalent to the would-be details, the condition is unchanged and no row
  // is written. Because the check reads the activity_log table instead of
  // in-memory state, a control-plane restart cannot reset it.
  function stableSweepDetailsKey(value: unknown): string {
    if (value === null || value === undefined) return "null";
    if (Array.isArray(value)) return `[${value.map((v) => stableSweepDetailsKey(v)).join(",")}]`;
    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSweepDetailsKey(record[key])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
  }

  async function emitSweepDetectionRowIfChanged(params: {
    companyId: string;
    entityId: string;
    action: string;
    details: Record<string, unknown>;
  }): Promise<boolean> {
    // Compare against the value that will actually be stored: logActivity
    // redacts details before persisting, so the durable row is the redacted
    // form and the comparison must be too.
    const redactedDetails = await redactActivityDetails(db, params.details);
    const [latest] = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, params.entityId),
          eq(activityLog.action, params.action),
        ),
      )
      .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
      .limit(1);
    if (latest && stableSweepDetailsKey(latest.details) === stableSweepDetailsKey(redactedDetails)) {
      return false;
    }
    await logActivity(db, {
      companyId: params.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: params.action,
      entityType: "issue",
      entityId: params.entityId,
      details: params.details,
    });
    return true;
  }

  async function unresolvedBlockersAllCancelled(
    companyId: string,
    unresolvedBlockerIssueIds: string[],
  ) {
    if (unresolvedBlockerIssueIds.length === 0) return false;
    const statuses = await db
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, unresolvedBlockerIssueIds)))
      .then((rows) => new Map(rows.map((r) => [r.id, r.status])));
    return unresolvedBlockerIssueIds.every((blockerId) => statuses.get(blockerId) === "cancelled");
  }

  async function reconcileCancelledOnlyBlockerDependents(opts?: { issueCreatedAtGte?: Date | null; limit?: number }) {
    const result = { reported: 0, skipped: 0, issueIds: [] as string[] };
    const seen = new Set<string>();

    // Resolve board actions whose condition has cleared (edges removed or
    // replaced, blocker reopened, dependent left blocked) so the zero-blocker
    // heal wake and the blocked_without_blockers sweep are no longer
    // suppressed by a stale action.
    const openCancelledBlockerActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.cause, "cancelled_blocker_dependent"),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
        ),
      );
    for (const action of openCancelledBlockerActions) {
      try {
      const [source] = await db.select().from(issues).where(eq(issues.id, action.sourceIssueId));
      let resolutionNote: string | null = null;
      if (!source) {
        resolutionNote = "Recovery action became stale because the source issue no longer exists.";
      } else if (source.status !== "blocked") {
        resolutionNote = `Recovery action became stale because the source issue is now ${source.status}.`;
      } else {
        const readiness = (await listIssueDependencyReadinessMap(db, action.companyId, [source.id])).get(source.id);
        if (
          readiness &&
          !(await unresolvedBlockersAllCancelled(action.companyId, readiness.unresolvedBlockerIssueIds))
        ) {
          resolutionNote =
            "Recovery action became stale because the source issue no longer has only cancelled unresolved blockers.";
        }
      }
      if (!resolutionNote) continue;
      await recoveryActionsSvc.resolveActiveForIssue({
        companyId: action.companyId,
        sourceIssueId: action.sourceIssueId,
        actionId: action.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote,
      });
      } catch (err) {
        handleRecoverySweepIssueError({ id: action.sourceIssueId }, "recovery.reconcile_cancelled_only_blocker_dependents", err);
      }
    }

    const candidates = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(
        and(
          eq(issues.status, "blocked"),
          visibleIssueCondition(),
          ...(opts?.issueCreatedAtGte ? [gte(issues.createdAt, opts.issueCreatedAtGte)] : []),
          sql`exists (
            select 1 from ${issueRelations}
            where ${issueRelations.companyId} = ${issues.companyId}
              and ${issueRelations.relatedIssueId} = ${issues.id}
              and ${issueRelations.type} = 'blocks'
          )`,
        ),
      )
      .orderBy(asc(issues.id))
      .limit(opts?.limit ?? CANCELLED_ONLY_BLOCKER_DEPENDENT_SWEEP_LIMIT);

    for (const candidate of candidates) {
      try {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      const blockerIds = await db
        .select({ blockerId: issueRelations.issueId })
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.companyId, candidate.companyId),
            eq(issueRelations.relatedIssueId, candidate.id),
            eq(issueRelations.type, "blocks"),
          ),
        )
        .then((rows) => rows.map((r) => r.blockerId));

      if (blockerIds.length === 0) {
        result.skipped += 1;
        continue;
      }

      const readiness = (await listIssueDependencyReadinessMap(db, candidate.companyId, [candidate.id])).get(
        candidate.id,
      );
      if (!readiness) {
        result.skipped += 1;
        continue;
      }

      if (readiness.unresolvedBlockerCount === 0) {
        result.skipped += 1;
        continue;
      }

      if (readiness.pendingFinalizeBlockerIssueIds.length > 0) {
        result.skipped += 1;
        continue;
      }

      if (!(await unresolvedBlockersAllCancelled(candidate.companyId, readiness.unresolvedBlockerIssueIds))) {
        result.skipped += 1;
        continue;
      }

      if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.id, treeControlSvc)) {
        result.skipped += 1;
        continue;
      }

      if (await hasActiveExecutionPath(candidate.companyId, candidate.id, candidate.assigneeAgentId)) {
        result.skipped += 1;
        continue;
      }

      if (await hasPendingWakeInteraction(db, candidate.companyId, candidate.id)) {
        result.skipped += 1;
        continue;
      }

      result.reported += 1;
      result.issueIds.push(candidate.id);

      await emitSweepDetectionRowIfChanged({
        companyId: candidate.companyId,
        entityId: candidate.id,
        action: "issue.cancelled_blocker_dependent_detected",
        details: {
          identifier: candidate.identifier,
          source: "recovery.reconcile_cancelled_only_blocker_dependents",
        },
      });

      // A cancelled blocker is terminal but does not satisfy its edge. Do not
      // silently treat it as done: the board owns deciding whether to replace
      // the cancelled work or remove the edge.
      const recoveryActions = issueRecoveryActionService(db);
      if (!(await recoveryActions.getActiveForIssue(candidate.companyId, candidate.id))) {
        await recoveryActions.upsertSourceScoped({
          companyId: candidate.companyId,
          sourceIssueId: candidate.id,
          kind: "issue_graph_liveness",
          ownerType: "board",
          previousOwnerAgentId: candidate.assigneeAgentId,
          cause: "cancelled_blocker_dependent",
          fingerprint: `cancelled_blocker_dependent:${candidate.companyId}:${candidate.id}`,
          evidence: { identifier: candidate.identifier, cancelledBlockerIssueIds: readiness.unresolvedBlockerIssueIds },
          nextAction:
            "All remaining unresolved blocker edges point to cancelled issues. Board: replace the cancelled work " +
            "or remove the stale blocker edges, then resume the dependent's assignee.",
          wakePolicy: null,
          monitorPolicy: null,
          maxAttempts: null,
        });
      }
      } catch (err) {
        handleRecoverySweepIssueError(candidate, "recovery.reconcile_cancelled_only_blocker_dependents", err);
        result.skipped += 1;
      }
    }

    const shouldLog =
      result.reported > 0 &&
      (!lastCancelledOnlyBlockerDependentLogAt ||
        Date.now() - lastCancelledOnlyBlockerDependentLogAt.getTime() >= CANCELLED_ONLY_BLOCKER_DEPENDENT_RELOG_INTERVAL_MS);
    if (shouldLog) {
      logger.warn(
        { reported: result.reported, skipped: result.skipped, issueIds: result.issueIds },
        "reconcileCancelledOnlyBlockerDependents: detected blocked issues with only cancelled blockers",
      );
      lastCancelledOnlyBlockerDependentLogAt = new Date();
    }

    return result;
  }

  async function reconcileStillbornAssignedBacklog(opts?: { issueCreatedAtGte?: Date | null }) {
    const result = { reported: 0, skipped: 0, issueIds: [] as string[] };

    // SUP-14907: exclude issues younger than the grace window so the detector
    // does not fire against cards still being filed (create → assign → promote).
    const graceCutoff = new Date(Date.now() - STILLBORN_ASSIGNED_BACKLOG_GRACE_MS);

    const queryCandidates = (afterIssueId: string | null) =>
      db
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.status, "backlog"),
            sql`${issues.assigneeAgentId} is not null`,
            visibleIssueCondition(),
            opts?.issueCreatedAtGte ? gte(issues.createdAt, opts.issueCreatedAtGte) : undefined,
            lt(issues.createdAt, graceCutoff),
            afterIssueId ? gt(issues.id, afterIssueId) : undefined,
          ),
        )
        .orderBy(asc(issues.id))
        .limit(STILLBORN_ASSIGNED_BACKLOG_CANDIDATE_LIMIT);

    let candidates = await queryCandidates(stillbornAssignedBacklogScanCursor);
    if (candidates.length === 0 && stillbornAssignedBacklogScanCursor) {
      stillbornAssignedBacklogScanCursor = null;
      candidates = await queryCandidates(null);
    }
    stillbornAssignedBacklogScanCursor =
      candidates.length === STILLBORN_ASSIGNED_BACKLOG_CANDIDATE_LIMIT
        ? candidates[candidates.length - 1]!.id
        : null;

    for (const candidate of candidates) {
      const completed = await runRecoverySweepIssue(candidate, "recovery.reconcile_stillborn_assigned_backlog", async () => {
      const externalPullExemption = await evaluateExternalPullRecoveryExemption(candidate, candidate.assigneeAgentId);
      if (externalPullExemption.kind === "exempt") {
        result.skipped += 1;
        return;
      }

      if (await hasActiveExecutionPath(candidate.companyId, candidate.id, candidate.assigneeAgentId)) {
        result.skipped += 1;
        return;
      }

      if (await hasPendingWakeInteraction(db, candidate.companyId, candidate.id)) {
        result.skipped += 1;
        return;
      }

      if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.id, treeControlSvc)) {
        result.skipped += 1;
        return;
      }

      const updated = await escalateStrandedAssignedIssue({
        issue: candidate,
        previousStatus: "backlog",
        latestRun: null,
        recoveryCause: "stillborn_assigned_backlog",
        boardEscalation: externalPullExemption.kind === "board_only",
        comment:
          "Paperclip found this issue parked in `backlog` with an assignee but no live execution path, no pending " +
          "wake interaction, and no recorded recovery. Moving it to `blocked` so a human or the assignee rules on it " +
          "instead of leaving it invisible in `backlog`.",
      });
      if (!updated) {
        result.skipped += 1;
        return;
      }

      result.reported += 1;
      result.issueIds.push(candidate.id);

      // SUP-14184: the escalation above already records an `issue.updated`
      // activity row, so the sweep's own detection row is emitted only when the
      // (issue, condition) pair enters the reported set or its details change
      // materially (SUP-14539 edge trigger). The durable record is the most
      // recent detection row, so repeated detections and control-plane
      // restarts cannot re-arm it; a replaced recovery action is a material
      // details change and re-emits.
      const action = await recoveryActionsSvc.getActiveForIssue(candidate.companyId, candidate.id);
      await emitSweepDetectionRowIfChanged({
        companyId: candidate.companyId,
        entityId: candidate.id,
        action: "issue.stillborn_assigned_backlog_detected",
        details: {
          source: "recovery.reconcile_stillborn_assigned_backlog",
          identifier: candidate.identifier,
          assigneeAgentId: candidate.assigneeAgentId,
          recoveryActionId: action?.id ?? null,
        },
      });
      });
      if (!completed) result.skipped += 1;
    }

    const shouldLog =
      result.reported > 0 &&
      (!lastStillbornAssignedBacklogLogAt ||
        Date.now() - lastStillbornAssignedBacklogLogAt.getTime() >= STILLBORN_ASSIGNED_BACKLOG_RELOG_INTERVAL_MS);
    if (shouldLog) {
      logger.warn(
        { reported: result.reported, skipped: result.skipped, issueIds: result.issueIds },
        "stillborn assigned backlog sweep reported issues",
      );
      lastStillbornAssignedBacklogLogAt = new Date();
    }

    return result;
  }

  // SUP-14281: a pull-only assignee is never dispatched, so a todo/in_progress
  // card with no live continuation path will never wake on its own.
  // Report-only: detection row emitted edge-triggered (on entry into the
  // reported set or a material details change — SUP-14539), never on a timer;
  // no status writes, no reassignment.
  // The candidate window rotates with a keyset cursor (same pattern as the
  // resolved-dependency-wake backstop): report-only cards stay perpetually
  // eligible, so a fixed limit on asc(id) would permanently starve any stranded
  // card whose id sorts past the first window.
  async function reconcileUndispatchableAssignedIssues(opts?: { issueCreatedAtGte?: Date | null }) {
    const result = { reported: 0, skipped: 0, scanned: 0, escalated: 0, resolved: 0, issueIds: [] as string[] };

    // Backstop: resolve open undispatchable-assignee actions whose condition
    // has since cleared (assignee re-assigned to a dispatchable agent or a
    // user, card left todo/in_progress, or source issue gone). Driven by the
    // persisted action rows — not the in-memory sight counter — so it
    // survives control-plane restarts and also covers cards that fell outside
    // the candidate window below. Exhausted (terminal) rows are left alone:
    // only an explicit board resolution may clear those.
    const openUndispatchableActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.kind, UNDISPATCHABLE_ASSIGNEE_RECOVERY_KIND),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
        ),
      );
    for (const action of openUndispatchableActions) {
      try {
      const [source] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, action.sourceIssueId));
      let resolutionNote: string | null = null;
      if (!source) {
        resolutionNote = "Recovery action became stale because the source issue no longer exists.";
      } else if (source.status !== "todo" && source.status !== "in_progress") {
        resolutionNote = `Recovery action became stale because the source issue left the stranded set and is now ${source.status}.`;
      } else if (!source.assigneeAgentId) {
        resolutionNote = "Recovery action became stale because the source issue no longer has an agent assignee.";
      } else {
        const [assignee] = await db
          .select({ adapterType: agents.adapterType })
          .from(agents)
          .where(eq(agents.id, source.assigneeAgentId));
        if (!assignee || !isPullOnlyAdapterType(assignee.adapterType)) {
          resolutionNote = "Recovery action became stale because the source issue assignee is no longer a pull-only adapter agent.";
        }
      }
      if (!resolutionNote) continue;
      const resolvedAction = await recoveryActionsSvc.resolveActiveForIssue({
        companyId: action.companyId,
        sourceIssueId: action.sourceIssueId,
        actionId: action.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote,
      });
      if (resolvedAction) {
        result.resolved += 1;
        undispatchableAssignedSightCounts.delete(action.sourceIssueId);
      }
      } catch (err) {
        handleRecoverySweepIssueError({ id: action.sourceIssueId }, "recovery.reconcile_undispatchable_assigned", err);
      }
    }

    const queryCandidates = (afterIssueId: string | null) => {
      const filters = [
        inArray(issues.status, ["todo", "in_progress"]),
        sql`${issues.assigneeAgentId} is not null`,
        visibleIssueCondition(),
      ];
      if (afterIssueId) filters.push(gt(issues.id, afterIssueId));
      if (opts?.issueCreatedAtGte) filters.push(gte(issues.createdAt, opts.issueCreatedAtGte));

      return db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          monitorNextCheckAt: issues.monitorNextCheckAt,
          assigneeAdapterType: agents.adapterType,
          assigneeStatus: agents.status,
          assigneeRuntimeConfig: agents.runtimeConfig,
          totalCount: sql<number>`count(*) over()::int`,
        })
        .from(issues)
        .innerJoin(
          agents,
          and(eq(agents.id, issues.assigneeAgentId), eq(agents.companyId, issues.companyId)),
        )
        .where(and(...filters))
        .orderBy(asc(issues.id))
        .limit(UNDISPATCHABLE_ASSIGNED_CANDIDATE_LIMIT);
    };

    let candidateRows = await queryCandidates(undispatchableAssignedScanCursor);
    if (candidateRows.length === 0 && undispatchableAssignedScanCursor) {
      undispatchableAssignedScanCursor = null;
      candidateRows = await queryCandidates(null);
    }
    const totalCandidateCount = candidateRows[0]?.totalCount ?? 0;
    const candidates = candidateRows.map(({ totalCount: _totalCount, ...candidate }) => candidate);
    const lastCandidate = candidates[candidates.length - 1] ?? null;
    undispatchableAssignedScanCursor =
      candidates.length < totalCandidateCount && lastCandidate ? lastCandidate.id : null;
    result.scanned = candidates.length;

    for (const candidate of candidates) {
      try {
      // Every guard that clears the condition also resets the confirmation
      // counter, so a card that recovers between cycles counts first-sight
      // again from the next confirmed cycle.
      if (!isPullOnlyAdapterType(candidate.assigneeAdapterType)) {
        undispatchableAssignedSightCounts.delete(candidate.id);
        result.skipped += 1;
        continue;
      }

      // A declared `external_pull` agent is never invoked by design: it pulls
      // its queue out of band, so a pull-only adapter type is its normal
      // shape, not a missing wake path. Same declaration the strand sweeps
      // honour (strand-skip.ts). Only while its status lets it work: a paused,
      // terminated or pending-approval agent pulls nothing, so its cards stay
      // reportable. Existing actions are left to the backstop above, which
      // still keys on the adapter type alone.
      if (
        isExternalPullAgent({ runtimeConfig: candidate.assigneeRuntimeConfig }) &&
        isAgentStatusInvokable(candidate.assigneeStatus)
      ) {
        undispatchableAssignedSightCounts.delete(candidate.id);
        result.skipped += 1;
        continue;
      }

      if (
        await hasActiveExecutionPath(
          candidate.companyId,
          candidate.id,
          candidate.assigneeAgentId,
          candidate.monitorNextCheckAt,
        )
      ) {
        undispatchableAssignedSightCounts.delete(candidate.id);
        result.skipped += 1;
        continue;
      }

      if (await hasPendingWakeInteraction(db, candidate.companyId, candidate.id)) {
        undispatchableAssignedSightCounts.delete(candidate.id);
        result.skipped += 1;
        continue;
      }

      if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.id, treeControlSvc)) {
        undispatchableAssignedSightCounts.delete(candidate.id);
        result.skipped += 1;
        continue;
      }

      result.reported += 1;
      result.issueIds.push(candidate.id);

      await emitSweepDetectionRowIfChanged({
        companyId: candidate.companyId,
        entityId: candidate.id,
        action: "issue.undispatchable_assignee_detected",
        details: {
          source: "recovery.reconcile_undispatchable_assigned",
          identifier: candidate.identifier,
          assigneeAgentId: candidate.assigneeAgentId,
          status: candidate.status,
        },
      });

      // Two-cycle confirmation: the condition must hold on this sweep AND on
      // a prior one before the sweep escalates. First sight stays report-only
      // so a card mid-reassignment (assignee just set, dispatch state not yet
      // settled) cannot trip the escalation. From the second confirmed
      // cycle on, the card owns a first-class board recovery action instead
      // of being re-reported forever with activeRecoveryAction null.
      let confirmedCycles = (undispatchableAssignedSightCounts.get(candidate.id) ?? 0) + 1;
      if (confirmedCycles === 1 && undispatchableAssignedSightCounts.size >= UNDISPATCHABLE_ASSIGNED_SIGHT_COUNTS_LIMIT) {
        // Bounded-memory reset: only un-escalated cards are affected, and it
        // just delays their escalation one cycle (open actions are persisted
        // in the DB and re-confirmed idempotently, not via this counter).
        undispatchableAssignedSightCounts.clear();
      }
      undispatchableAssignedSightCounts.set(candidate.id, confirmedCycles);
      if (confirmedCycles < 2) continue;

      const openAction = await recoveryActionsSvc.getActiveForIssue(candidate.companyId, candidate.id);
      if (openAction) {
        if (openAction.kind === UNDISPATCHABLE_ASSIGNEE_RECOVERY_KIND) {
          // Idempotent: this sweep already owns an open (or terminal
          // escalated) action for the same condition. Re-confirmation must
          // not mint a second one or bump its attempt budget.
          continue;
        }
        if (isTerminalRecoveryAction(openAction)) {
          // A terminal action for a different condition blocks a new mint on
          // the same source (platform invariant). Board must resolve it first.
          continue;
        }
      }

      // Durable suppressor (SUP-14699): when the board has ruled this alarm
      // structurally invalid for the current assignee, it is recorded as a
      // resolved `false_positive` of this kind. The mint path above reads only
      // the currently-open action, so without this check the next tick re-mints
      // the alarm ~12s after the board resolved it — a ratified ruling surviving
      // exactly one sweep interval. Keying on `false_positive` (not any
      // resolution) preserves the sweep's real purpose: `restored` means the
      // condition cleared and must keep re-detecting; only a ruling-invalid
      // alarm goes quiet. Reading the persisted row — not the in-memory sight
      // counter — means the ruling survives a control-plane restart. A change of
      // assignee re-arms, because a different agent is a different claim.
      const ruledInvalid = await recoveryActionsSvc.getLatestResolvedForIssue(
        candidate.companyId,
        candidate.id,
        UNDISPATCHABLE_ASSIGNEE_RECOVERY_KIND,
      );
      if (
        ruledInvalid?.outcome === "false_positive" &&
        (ruledInvalid.evidence?.assigneeAgentId as string | null | undefined) === candidate.assigneeAgentId
      ) {
        continue;
      }

      const escalatedAction = await recoveryActionsSvc.upsertSourceScoped({
        companyId: candidate.companyId,
        sourceIssueId: candidate.id,
        kind: UNDISPATCHABLE_ASSIGNEE_RECOVERY_KIND,
        ownerType: "board",
        ownerAgentId: null,
        previousOwnerAgentId: candidate.assigneeAgentId,
        cause: UNDISPATCHABLE_ASSIGNEE_RECOVERY_CAUSE,
        fingerprint: `undispatchable_assignee:${candidate.companyId}:${candidate.id}`,
        evidence: {
          source: "recovery.reconcile_undispatchable_assigned",
          identifier: candidate.identifier,
          assigneeAgentId: candidate.assigneeAgentId,
          assigneeAdapterType: candidate.assigneeAdapterType,
          status: candidate.status,
        },
        nextAction:
          "Reassign the card to a dispatchable agent or a human owner: the current assignee is a pull-only (process) adapter agent that can never be woken, so the card has no wake path.",
        wakePolicy: null,
        monitorPolicy: null,
        maxAttempts: null,
      });
      if (escalatedAction.kind !== UNDISPATCHABLE_ASSIGNEE_RECOVERY_KIND) continue;
      result.escalated += 1;

      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: "recovery.reconcile_undispatchable_assigned",
        agentId: null,
        runId: null,
        action: "issue.undispatchable_assignee_escalated",
        entityType: "issue",
        entityId: candidate.id,
        details: {
          source: "recovery.reconcile_undispatchable_assigned",
          identifier: candidate.identifier,
          assigneeAgentId: candidate.assigneeAgentId,
          recoveryActionId: escalatedAction.id,
        },
      });
      } catch (err) {
        handleRecoverySweepIssueError(candidate, "recovery.reconcile_undispatchable_assigned", err);
        result.skipped += 1;
      }
    }

    const shouldLog =
      result.reported > 0 &&
      (!lastUndispatchableAssignedSweepLogAt ||
        Date.now() - lastUndispatchableAssignedSweepLogAt.getTime() >= UNDISPATCHABLE_ASSIGNED_RELOG_INTERVAL_MS);
    if (shouldLog) {
      logger.warn(
        {
          reported: result.reported,
          skipped: result.skipped,
          scanned: result.scanned,
          escalated: result.escalated,
          resolved: result.resolved,
          issueIds: result.issueIds,
        },
        "undispatchable-assigned sweep reported issues",
      );
      lastUndispatchableAssignedSweepLogAt = new Date();
    }

    return result;
  }

  // The assigned-work invariant: the backstop that leaves no open assigned
  // task with nothing running, nothing pending and no one else's move. The
  // stranded sweep above still decides how a known failure resumes.
  const assignedWork = assignedWorkSweep(db, {
    pacing: automaticFollowUpPacing(db),
    enqueueWakeup: (agentId, opts) => deps.enqueueWakeup(agentId, opts),
    liveRunExecutions: deps.liveRunExecutions,
    settleLostRunProcess: deps.settleLostRunProcess,
    startSavedWorkRecovery: deps.startSavedWorkRecovery,
    cancelStalledQueuedRun: deps.cancelStalledQueuedRun,
  });

  return {
    assignedWork,
    buildRunOutputSilence,
    buildRunOutputSilences,
    escalateStrandedRecoveryIssueInPlace,
    escalateStrandedAssignedIssue,
    scheduleDispositionRepairAttempt,
    recordWatchdogDecision,
    scanSilentActiveRuns,
    scanTerminableSilentActiveRuns,
    registerActiveRunSilenceWork: watchdog.registerSilenceWork,
    reconcileStrandedAssignedIssues,
    resolveExternalPullOwnerLiveHolds,
    reconcileUnassignedBlockingIssues,
    reconcileActiveRecoveryActions,
    reconcileLegacyContinuation,
    escalateExhaustedRunLivenessContinuation,
    legacyRepairDispatchBlock,
    sweepStaleIssueLocks,
    reconcileBlockedWithoutBlockers,
    reconcileDispatchSuppressionParks,
    reconcileDeferredWakeupReplay,
    reconcileTodoStrandedCards,
    reconcilePendingReviewRearm,
    reconcileStaleRecoveryActionWakes,
    reconcileExhaustedRecoveryDrain,
    reconcileUnfinalizableWorkspaceBarriers,
    ingestStaleInReviewChildIssues,
    reconcileIssueGraphLiveness,
    reconcileResolvedDependencyWakeBackstop,
    readRecoveryTimerIntervalMs,
    reconcileStillbornAssignedBacklog,
    reconcileCancelledOnlyBlockerDependents,
    reconcileUndispatchableAssignedIssues,
  };
}
