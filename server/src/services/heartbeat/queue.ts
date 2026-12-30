import { withDurableChatAdmission } from "../durable-chat-wakeup.js";
import { admitExplicitNativeContinuation } from "../explicit-native-continuation.js";
import { releaseProviderLimitWaits } from "./provider-limit-wait.js";
import { isIssueReviewPathRecoveryRun } from "../recovery/review-path-recovery.js";
import { managedSandboxRequired } from "../managed-sandbox-host-floor.js";
import { QUEUED_MESSAGES_DELIVERED_REASON } from "../../modules/wake-queue/index.js";
import { connectionIntentService } from "../connection-intents.js";
import { verifyBlockerStallWake } from "../recovery/blocker-stall-wakeups.js";
import { verifyIssueMonitorWake } from "../issue-monitors.js";
import { CONTEXT_COMPACTION_WAKE_REASON, ContextCompactionError, isContextCompactionRun, readContextCompactionRequest } from "../context-compaction.js";
import { isProcessRunAdmissionClosed, isReattachPhaseActive as isProcessReattachPhaseActive } from "./run-admission.js";
import { continueFreshInTransaction, hasPendingFreshContinuation, isFreshIsolatedContinuationWake, rearmLimitReachedFreshContinuationChecks, settleCoalescedFreshContinuationHolds } from "../fresh-continuation-fallback.js";
import { deliverContinuationAsRun, foldWaitingRetriesIntoContinuation, foldWaitingRetriesIntoRecordedContinuation, undeliveredContinuation,
  undeliveredContinuationContext } from "../fresh-continuation-retry-fold.js";
import { refreshRunStartYieldIfStale } from "../run-start-handover.js";
import { deliveredQueuedCommentIds, undeliveredLegacyUserCommentIds } from "../queued-comment-delivery.js";
import { hasAutomaticInteractionDeliveryHold, INTERACTION_DELIVERY_DENIED, recheckQueuedRunInteractions, withInteractionDeliveryOrigin } from "../agent-interaction-delivery.js";
import { deferredWorkIntentWait } from "../work-intent-outbox.js";
import { notifyIssueGraphRecovery } from "../issue-recovery-notifications.js";
import { createHeartbeatTimerPolicy } from "./timer-policy.js";
import { insertLiveRun, lockIssueForLiveRunInsert, withAlreadyHeldIssueGuard } from "./live-run-insert.js";
import { QUEUED_RUN_AGING_MS, RECOVERY_WAKE_REASONS, createQueuedRunDispatcher, hasQueuedRunAged, isPersonRequestedRun, queuedRunDispatchClass } from "./queued-run-dispatch-order.js";
import { reserveAutomaticRunStart } from "../recovery/automatic-run-brake.js";
import { queuedRunDispatchFacts } from "./queued-run-line.js";
import { QUEUED_RUN_ORDER_CONTEXT_KEYS } from "./queued-run-provenance.js";
import { notifyExecutionRunWork } from "../execution-control-notifications.js";
import { PersistedExecutionWaitRefusal, writeDeferredExecutionWait } from "../deferred-execution-wait.js";
import { assignmentWakePayloadSql, isAssignmentWakePayload, notifyDeferredExecutionWork } from "../deferred-execution-notifications.js";
import type { DeferredReceiptRecoveryOptions } from "../deferred-execution-notifications.js";
import { notifyQueuedRunDispatch, notifyRunDispatch } from "../run-dispatch-notifications.js";
import { notifyStrandedAgentStatus } from "../live-run-recovery-notifications.js";
import { notifyExternalConversationSettlement } from "../external-conversation-settlement-notifications.js";
import { notifyStatusCardIssueChange } from "../status-card-notifications.js";
import { notifyRoutineExecutionStatus } from "../routine-execution-status-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { notifyExternalAgentSettlement } from "../../modules/external-agents/index.js";
import { notifyNativeStatusReassessment } from "../native-status-reassessment-notifications.js";
import { notifyUnsafeWorkspaceExportRecovery, notifyUnsafeWorkspaceExportRunChange } from "../unsafe-workspace-export-notifications.js";
import { notifyCancelledWorkspacePreservation } from "../cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "../instruction-collection-notifications.js";
import { notifyScheduledRetryCancellation } from "../scheduled-retry-cancellation-notifications.js";
import { notifyChatResponseAvailability } from "../chat-response-availability.js";
import { notifyChatInboundWakeNotices } from "../chat-inbound-wake-notice-notifications.js";
import { notifyChatRunMilestones } from "../chat-run-milestone-notifications.js";
import { assertTaskRetryConversationAllowed, readTaskRetryIntent, readTaskRetryBoardMessageOrigin, retireSupersededTaskRetry, taskRetryMutationAllowed } from "../task-retry.js";
import { insertIssueComment } from "../issue-comment-writes.js";
import { withExternalAdmissionGuard } from "../../modules/external-agents/index.js";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import { normalizeAgentNameKey } from "./retries.js";
import { GROK_CHAT_FOLLOW_UP_RUN_KEY, publishActiveDotComment } from "../dot-assignment-follow-up.js";
import { publishActiveMuseComment } from "../muse-assignment-follow-up.js";
import {
  type WakeupOptions,
  mergeCoalescedContextSnapshot,
  enrichWakeContextSnapshot,
  hasInteractionContinuationWakeContext,
  isInteractionResolutionWakePayload,
} from "./run-preparation.js";
import { resolveExecutionWorkspaceReuseRequestForIssue } from "./workspaces.js";
import { canApplyTaskWorkspaceSelectionAtAdmission } from "../execution-workspace-policy.js";
import { inspectPendingTaskWorkspaceSelectionHold } from "../pending-task-workspace-recovery.js";
import {
  CHAT_COMPLETION_WAKE_REASON,
  isCompletedOnboardingHandoffWake,
} from "../chat-completion-delivery.js";
import {
  type SuccessfulRunHandoffState,
  hasWorkspaceRestoreFailure,
} from "@paperclipai/shared";
import { nonIdleSlackIssueCondition } from "../slack-conversation-state.js";
import { isVerifiedDependencyInteractionResponse, readQueuedInteractionResponse } from "../queued-interaction-response.js";
import { agentBlockingQuestionState } from "../blocked-question-answer.js";
import { isUnstartedTaskQuestionAnswer } from "../unstarted-task-question-answer.js";
import {
  isConversation,
  isConversationReset,
  isWaitingConversation,
} from "../agent-conversations.js";
import { preserveTaskRemoteWorkspaceWriter } from "../native-runtime/native-failed-workspace-recovery.js";
import { onboardingGreetingNeeded } from "../onboarding-chat.js";
import { ONBOARDING_CHAT_GREETING_REASON } from "../onboarding-chat-prompt.js";
import { legacyControllerClaim } from "../legacy-controller-lease.js";
import { canRetryStoppedRun } from "../cancelled-native-startup.js";
import { getExecutionBlocker, hasPendingRunCleanup } from "../execution-blocker.js";
import {
  findPendingPluginTaskLeaseCleanup,
} from "../plugin-runner-task-cleanup-pending-error.js";
import { nativeManualAdmissionHoldsExecution } from "../native-runtime/native-runner-ownership.js";
import { taskChatRetrySourceCleanupPending } from "../chat-channels/task-retry-authority.js";
import { validateNativeWorkspaceReconstruction } from "../native-runtime/native-workspace-reconstruction.js";
import { isConversationAdapter } from "../conversation-continuation.js";
import { recordExecutionWait } from "../execution-wait.js";
import {
  getNativeReviewAssignment,
  isNativeReviewRunBoundToCommitterWake,
  isNativeReviewWakeProvenance,
  readNativeReviewAssignmentContext,
  readNativeReviewCommitterWakeBinding,
} from "../native-runtime/native-review-participant.js";
import { claimQueuedNativeReviewRun } from "../native-runtime/native-review-dispatch.js";
import { nativeCleanupHoldsAdmission } from "../native-runtime/native-cleanup-admission-hold.js";
import { adapterExecutionControls } from "../adapter-execution-control.js";
import { executionFailureRetryCount } from "../execution-recovery-attempt.js";
import {
  slackMentionAllowsRunStart,
  resumeDeferredChatWake,
  recordDeferredChatWakeDecline,
  clearDeferredChatWakeRetry,
  deferredChatWakeDeclineForError,
  DEFERRED_CHAT_WAKE_RETRY_KEY,
  assertDurableChatWakeupReceipt,
  assertDurableChatWakeupRequest,
  authorizeFailedChatRunRetryWake,
  FailedChatRunRetryAuthorizationError,
  unadmittedChatWakeupCondition,
} from "../durable-chat-wakeup.js";
import { agentService } from "../agents.js";
import { normalizeLegacyRunnerProvider } from "@paperclipai/adapter-utils";
import { randomUUID } from "node:crypto";
import {
  and,
  type SQL,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  activityLog,
  budgetIncidents,
  caseHandoffs,
  cases,
  budgetPolicies,
  chatConversations,
  chatEndpoints,
  companies,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  instanceSettings as instanceSettingsTable,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
  issueThreadInteractions,
  issueWatchdogs,
} from "@paperclipai/db";
import {
  conflict,
  HttpError,
  notFound,
} from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { isUniqueViolation } from "../../db-errors.js";
import { publishLiveEvent } from "../live-events.js";
import { allocateHeartbeatRunEventSeq } from "../heartbeat-run-events.js";
import {
  DEFERRED_WAKE_CONTEXT_KEY,
  queuedCommentIdsFromWakePayload,
  queuedCommentIdsFromRunContext,
  withQueuedCommentIdsInWakePayload,
  withQueuedCommentIdsInRunContext,
} from "../../lib/queued-comment-context.js";
import { mapWithConcurrency } from "../../lib/map-with-concurrency.js";
import { parseObject } from "../../adapters/utils.js";
import { isExternalChatWaitAuthorizationContention } from "../native-runtime/chat-attachment-reuse.js";
import { emitAgentTaskRun } from "../agent-task-run-telemetry.js";
import {
  CHAT_CONTROL_RECOVERY_ADMISSION_KEY,
  CHAT_CONTROL_RECOVERY_STOP_CODE,
  CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
  chatControlRecoveryAdmission,
  readChatControlRecoveryAdmission,
  readChatControlNativeParent,
  readChatControlRecoveryStop,
} from "../chat-control-recovery-stop.js";
import {
  ISSUE_NEW_INPUT_ACTIVITY_ACTIONS,
  ISSUE_PROGRESS_ACTIVITY_ACTIONS,
  ISSUE_REWAKE_LOOKBACK_MS,
  ISSUE_REWAKE_RUN_SAMPLE_LIMIT,
  evaluateIssueRewakeThrottle,
  isThrottleCandidateIssueRewake,
  NATIVE_STATUS_COMMITTER_ACTOR_ID,
} from "../issue-rewake-throttle.js";
import { logActivity, logActivityInTransaction, publishActivity, type ActivityPublication, logActivityInTransactionBestEffort} from "../activity-log.js";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  findExistingIssueBlockersResolvedWakeForReadyState,
  isDependencyResolvedWakePayload,
  dependencyResolvedWakePayloadSql,
} from "../issue-dependency-wakeups.js";
import { resumeIfPauseAlreadyReleased } from "../issue-tree-resume.js";
import {
  ISSUE_PAUSED_ERROR_CODE,
  ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
  issueTreeControlService,
  isVerifiedIssueTreeControlInteractionWake,
  pauseSuppressionResult,
} from "../issue-tree-control.js";
import {
  buildExecutionWorkspaceAdapterConfig,
  isUnrunnableWorktreeCombo,
  parseIssueExecutionWorkspaceSettings,
  resolveEffectiveWorkspaceStrategyType,
  resolveExecutionWorkspaceMode,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
} from "../execution-workspace-policy.js";
import { isExecutionForcedToKubernetes } from "../execution-allowlist.js";
import { shouldUseIsolatedTaskDirectory } from "../isolated-task-directory.js";
import { readTaskDirectoryRetention } from "../isolated-task-directory-retention.js";
import { resolveCoreTrustPreset } from "../trust-preset-resolver.js";
import { readContinuationAttempt } from "../recovery/index.js";
import {
  AI_CONNECTION_POOL_WAIT_RETRY_REASON,
  PROVIDER_LIMIT_WAIT_RETRY_REASON,
  MAX_TURN_CONTINUATION_RETRY_REASON,
  allowsDependencyBlockedWake,
  allowsIssueInteractionWake,
  deriveCommentId,
  extractWakeCommentIds,
  isNonAssigneeWorkspaceBusyRetry,
  isResolvedInteractionContinuationWakeContext,
  wakeChatConversationsConflict,
} from "../../modules/run-dispatch/index.js";
import { dispatchForAgent, outsideAgentDispatch, withAgentStartLock } from "../agent-start-lock.js";
import { AgentRunSlotsFull, assertNoExternalOverlapAndRunSlotFree } from "./run-slot-admission.js";
import {
  evaluateAgentInvokability,
  shouldCancelRunsForNonInvokableAgent,
  type AgentOrgRow,
} from "../agent-invokability.js";
import { supportsUnscopedHeartbeat, supportsUnscopedTimerHeartbeat } from "../heartbeat-policy.js";
import { ISSUE_BLOCKER_STALLED_WAKE_REASON, isUuidLike } from "@paperclipai/shared";
import { retryChatControlAdmission } from "../chat-control-admission-retry.js";
import type { ContinuationPathEvidence, ContinuationPathResult } from "../issue-continuation-path.js";
import {
  TIMER_DISPATCH_SUPPRESSED_ACTION,
  TIMER_DISPATCH_SUPPRESSED_DEDUP_WINDOW_MS,
  buildTimerDispatchSuppressionDetails,
  evaluateIssueContinuationPath,
  isTimerCandidateActionable,
  shouldEmitTimerDispatchSuppression,
  toContinuationPathDate,
} from "../issue-continuation-path.js";
import type { EffectiveLiveRunCap, LiveRunCapClass, LiveRunCapOccupancy, LiveRunCapQueueEntry } from "../live-run-cap.js";
import {
  LIVE_RUN_CAP_CEILING,
  LIVE_RUN_CAP_RESERVED_SLOTS,
  LIVE_RUN_CAP_ROUTER_SIGNAL_SOURCE,
  LIVE_RUN_CAP_SIGNAL_FLOOR,
  classifyLiveRunCapRun,
  compareLiveRunCapPrecedence,
  computeEffectiveLiveRunCap,
  invalidateLiveRunCapSettingCache,
  isFreshLiveRunCapSignal,
  isLiveRunCapExemptAgent,
  isLiveRunCapRouterConfigured,
  listLiveRunCapSignals,
  liveRunCapAdmission,
  liveRunCapClassRank,
  readLiveRunCapSetting,
} from "../live-run-cap.js";
import {
  findLiveIssueExecutionHolder,
  releasedSilentAuthorDoesNotOccupyDispatchSlot,
  resolveLiveExecutionLeases,
  runIsIssueAuthor,
  type LiveExecutionLease,
} from "../issue-execution-lease.js";
import { RECOVERY_CARRIER_PARK_WAKE_SUPPRESSED, isRecoveryActionBoardParked } from "../recovery-carrier-park-state.js";
import { boundContextSnapshot } from "../context-snapshot-bound.js";
import { buildContextSnapshotWriteFailureEvent } from "./run-log.js";
import { continuationSummaryParksExecutor, getIssueContinuationSummaryDocument } from "../issue-continuation-summary.js";
import { getRouterRunCapGate, isRouterRunCapOptedIn } from "../router-run-cap.js";
import { hydrateSuccessfulRunHandoffLiveness } from "../successful-run-handoff-state.js";
import {
  WAKE_ISSUE_ID_PAYLOAD_PATHS,
  isDeferrableWakeSkipReason as isDeferrableWakeSkipReasonInternal,
  readWakeIssueIdFromPayload,
  type WakeSkipReason as WakeSkipReasonInternal,
} from "../wake-skip-classification.js";
import { isExternalPullAgent, runStampedLastHeartbeatAt } from "../agent-work-delivery.js";
import { isTransactionHandle } from "../db-handle.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { parseIssueExecutionState } from "../issue-execution-policy.js";
import { resolveHostBootId, withHostBootIdInRunContext } from "../host-boot-identity.js";
import {
  PRE_ADAPTER_SETUP_FAILURE_MAX_ATTEMPTS,
  countPreAdapterSetupFailureStreakForIssue,
  runContextSnapshotWriteGuarded,
} from "./fork-helpers.js";

import type { HeartbeatSchedulingSuppression, HeartbeatServiceOptions } from "../heartbeat.js";
import type { createHeartbeatRunState } from "./run-state.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import type { createHeartbeatRunPreparation } from "./run-preparation.js";
import type { HeartbeatRetryDependencies } from "./retries.js";
import type { HeartbeatRecoveryDependencies, createHeartbeatRecovery } from "./recovery.js";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./recovery.js";
import { executeIssuePostCommitActions, type IssuePostCommitAction, type issueService } from "../issues.js";
import { classifyRunAttemptTrigger, type budgetService } from "../budgets.js";
import { isBoardOwnedBudgetBlock } from "../budget-block-ownership.js";
import type { instanceSettingsService } from "../instance-settings.js";
import type { createRunDispatch } from "../../modules/run-dispatch/index.js";
import { hasRetainedExternalChatRetry, type IssueAttributionSnapshot, type PostCommitEffect as WakeQueuePostCommitEffect, type createWakeQueue } from "../../modules/wake-queue/index.js";
import { crashPoint } from "@paperclipai/shared/crash-points";
import { emitSystemTaskBlockedAfterCommit } from "../product-telemetry.js";
import { columnPlaceholder, preparedStatement, preparedStatements, supportsPreparedStatements } from "../prepared-statements.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

type DeferredScopeShape = `${"c" | "_"}${"r" | "_"}${"t" | "_"}`;
type DeferredScopeNoCutoffShape = `${"c" | "_"}${"r" | "_"}`;

function deferredScopeShape(companyId?: string, requestId?: string, cutoff?: Date | null): DeferredScopeShape {
  return `${companyId ? "c" : "_"}${requestId ? "r" : "_"}${cutoff ? "t" : "_"}`;
}

function deferredScopeNoCutoffShape(companyId?: string, requestId?: string): DeferredScopeNoCutoffShape {
  return `${companyId ? "c" : "_"}${requestId ? "r" : "_"}`;
}

const WAKEUP_PAYLOAD_ISSUE_UUID_SQL = sql`case when (${agentWakeupRequests.payload}->>'issueId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${agentWakeupRequests.payload}->>'issueId')::uuid end`;

const deferredScopedProbeStatements = preparedStatements<"request" | "company_request", any, Db>((db, shape) =>
  db
    .select({
      status: agentWakeupRequests.status,
      reason: agentWakeupRequests.reason,
      requestedByActorType: agentWakeupRequests.requestedByActorType,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
      hasExecutionWait: sql<boolean>`${agentWakeupRequests.payload}->'executionWait' is not null`,
      hasQueuedCommentInterrupt: sql<boolean>`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null`,
      hasTaskRetryChat: sql<boolean>`${agentWakeupRequests.payload}#>>'{taskRetry,chatActionId}' is not null or ${agentWakeupRequests.payload}#>>'{taskRetry,queuedChatRequestId}' is not null`,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.id, sql.placeholder("requestId")),
      shape === "company_request" ? eq(agentWakeupRequests.companyId, sql.placeholder("companyId")) : undefined,
    ))
    .limit(1)
    .prepare(`heartbeat_deferred_scoped_probe_${shape}`),
);

const deferredPendingInterruptsStatements = preparedStatements<DeferredScopeShape, any, Db>((db, shape) =>
  db
    .select({ id: agentWakeupRequests.id, companyId: agentWakeupRequests.companyId })
    .from(agentWakeupRequests)
    .innerJoin(companies, eq(companies.id, agentWakeupRequests.companyId))
    .where(and(
      shape[0] === "c" ? eq(agentWakeupRequests.companyId, sql.placeholder("companyId")) : undefined,
      shape[1] === "r" ? eq(agentWakeupRequests.id, sql.placeholder("requestId")) : undefined,
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      sql`${companies.status} = 'active'`,
      sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null`,
      lte(agentWakeupRequests.updatedAt, columnPlaceholder("staleBefore", agentWakeupRequests.updatedAt)),
      shape[2] === "t" ? gte(agentWakeupRequests.requestedAt, columnPlaceholder("cutoff", agentWakeupRequests.requestedAt)) : undefined,
    ))
    .orderBy(asc(agentWakeupRequests.updatedAt))
    .limit(50)
    .prepare(`heartbeat_deferred_pending_interrupts_${shape}`),
);

const touchDeferredWakeupStatement = preparedStatement<any, Db>((db) =>
  db
    .update(agentWakeupRequests)
    .set({ updatedAt: sql`${columnPlaceholder("now", agentWakeupRequests.updatedAt)}` })
    .where(and(
      eq(agentWakeupRequests.id, sql.placeholder("id")),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
    ))
    .prepare("heartbeat_touch_deferred_wakeup"),
);

const deferredPauseLiftedStatements = preparedStatements<DeferredScopeShape, any, Db>((db, shape) =>
  db
    .select({ wake: agentWakeupRequests })
    .from(agentWakeupRequests)
    .innerJoin(issues, and(
      eq(issues.companyId, agentWakeupRequests.companyId),
      sql`${issues.id} = ${WAKEUP_PAYLOAD_ISSUE_UUID_SQL}`,
      eq(issues.assigneeAgentId, agentWakeupRequests.agentId),
      isNull(issues.executionRunId),
      sql`${issues.status} not in ('done', 'cancelled')`,
    ))
    .innerJoin(companies, and(eq(companies.id, agentWakeupRequests.companyId), sql`${companies.status} = 'active'`))
    .where(and(
      shape[0] === "c" ? eq(agentWakeupRequests.companyId, sql.placeholder("companyId")) : undefined,
      shape[1] === "r" ? eq(agentWakeupRequests.id, sql.placeholder("requestId")) : undefined,
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      isNull(agentWakeupRequests.runId),
      sql`${agentWakeupRequests.payload}->'executionWait'->>'trigger' in ('pause_lifted', 'reconciler_backstop')`,
      sql`${agentWakeupRequests.payload}->'executionWait'->>'reason' in ('company.inactive', 'agent.not_invokable', 'wake_lost')`,
      sql`${agentWakeupRequests.requestedByActorType} = 'user'`,
      sql`(${issues.conversationAgentId} is null or ${issues.conversationUserId} = ${agentWakeupRequests.requestedByActorId} or coalesce(${agentWakeupRequests.payload}->>'mutation', '') <> 'annotation_reaction')`,
      sql`coalesce(${agentWakeupRequests.idempotencyKey}, '') not like 'chat-inbound:%'`,
      sql`exists (select 1 from agents pause_agent where pause_agent.id = ${agentWakeupRequests.agentId}
        and pause_agent.status not in ('paused', 'terminated', 'pending_approval'))`,
      sql`NOT EXISTS (SELECT 1 FROM heartbeat_runs live_issue_run
        WHERE live_issue_run.company_id = ${issues.companyId}
          AND (live_issue_run.context_snapshot->>'issueId' = ${issues.id}::text
            OR live_issue_run.native_issue_id = ${issues.id})
          AND live_issue_run.status IN ('queued', 'running', 'scheduled_retry'))`,
      shape[2] === "t" ? gte(agentWakeupRequests.requestedAt, columnPlaceholder("cutoff", agentWakeupRequests.requestedAt)) : undefined,
    ))
    .orderBy(asc(agentWakeupRequests.updatedAt))
    .limit(50)
    .prepare(`heartbeat_deferred_pause_lifted_${shape}`),
);

const deferredSavedIssueWakesStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
      eq(agentWakeupRequests.agentId, sql.placeholder("agentId")),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      isNull(agentWakeupRequests.runId),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${sql.placeholder("issueId")}`,
    ))
    .prepare("heartbeat_deferred_saved_issue_wakes"),
);

const deferredCurrentWakePayloadStatement = preparedStatement<any, Db>((db) =>
  db
    .select({ payload: agentWakeupRequests.payload })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.id, sql.placeholder("id")),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
    ))
    .prepare("heartbeat_deferred_current_wake_payload"),
);

const deferredOrphanedChatWakesStatements = preparedStatements<DeferredScopeNoCutoffShape, any, Db>((db, shape) =>
  db
    .select({
      id: agentWakeupRequests.id,
      companyId: agentWakeupRequests.companyId,
      issueId: sql<string | null>`${agentWakeupRequests.payload}->>'issueId'`,
    })
    .from(agentWakeupRequests)
    .where(and(
      shape[0] === "c" ? eq(agentWakeupRequests.companyId, sql.placeholder("companyId")) : undefined,
      shape[1] === "r" ? eq(agentWakeupRequests.id, sql.placeholder("requestId")) : undefined,
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      isNull(agentWakeupRequests.runId),
      sql`${agentWakeupRequests.idempotencyKey} like 'chat-inbound:%'`,
      sql`EXISTS (SELECT 1 FROM chat_actions chat_wake_source WHERE chat_wake_source.company_id = ${agentWakeupRequests.companyId}
        AND chat_wake_source.id = ${agentWakeupRequests.id} AND chat_wake_source.kind = 'inbound_wakeup')`,
      sql`NOT EXISTS (SELECT 1 FROM issues chat_wake_issue WHERE chat_wake_issue.company_id = ${agentWakeupRequests.companyId}
        AND chat_wake_issue.id = ${WAKEUP_PAYLOAD_ISSUE_UUID_SQL})`,
    ))
    .limit(50)
    .prepare(`heartbeat_deferred_orphaned_chat_wakes_${shape}`),
);

const deferredStrandedQueuesStatements = preparedStatements<DeferredScopeShape, any, Db>((db, shape) =>
  db
    .select({ wake: agentWakeupRequests })
    .from(agentWakeupRequests)
    .innerJoin(issues, and(
      eq(issues.companyId, agentWakeupRequests.companyId),
      sql`${issues.id} = ${WAKEUP_PAYLOAD_ISSUE_UUID_SQL}`,
      or(
        eq(issues.assigneeAgentId, agentWakeupRequests.agentId),
        sql`${agentWakeupRequests.payload} #>> '{_paperclipWakeContext,wakeReason}' = 'issue_comment_mentioned'`,
      ),
    ))
    .innerJoin(companies, and(eq(companies.id, issues.companyId), sql`${companies.status} = 'active'`))
    .where(and(
      shape[0] === "c" ? eq(agentWakeupRequests.companyId, sql.placeholder("companyId")) : undefined,
      shape[1] === "r" ? eq(agentWakeupRequests.id, sql.placeholder("requestId")) : undefined,
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      isNull(issues.executionRunId),
      or(
        and(
          sql`jsonb_typeof(${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}') = 'array'`,
          sql`${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}' <> '[]'::jsonb`,
        ),
        sql`${agentWakeupRequests.payload}->>'mutation' = 'interaction'`,
        sql`${agentWakeupRequests.payload}->>'mutation' = 'annotation_reaction'`,
        dependencyResolvedWakePayloadSql,
        assignmentWakePayloadSql,
      ),
      sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is null`,
      shape[1] === "r" ? undefined : sql`coalesce((${agentWakeupRequests.payload} #>> ${`{${DEFERRED_CHAT_WAKE_RETRY_KEY},nextAttemptAt}`})::timestamptz <= now(), true)`,
      sql`NOT EXISTS (SELECT 1 FROM heartbeat_runs live_issue_run
        WHERE live_issue_run.company_id = ${issues.companyId}
          AND (live_issue_run.context_snapshot->>'issueId' = ${issues.id}::text
            OR live_issue_run.native_issue_id = ${issues.id})
          AND live_issue_run.status IN ('queued', 'running', 'scheduled_retry'))`,
      shape[2] === "t" ? gte(agentWakeupRequests.requestedAt, columnPlaceholder("cutoff", agentWakeupRequests.requestedAt)) : undefined,
    ))
    .orderBy(asc(agentWakeupRequests.updatedAt))
    .limit(50)
    .prepare(`heartbeat_deferred_stranded_queues_${shape}`),
);

const deferredLatestIssueRunStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      status: heartbeatRuns.status,
      finishedAt: heartbeatRuns.finishedAt,
      startedAt: heartbeatRuns.startedAt,
      runtimeMode: heartbeatRuns.runtimeMode,
      errorCode: heartbeatRuns.errorCode,
      sourceVersion: sql<string>`${heartbeatRuns}.xmin::text`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${sql.placeholder("issueId")}`,
      or(isNull(heartbeatRuns.nativeIssueId), sql`${heartbeatRuns.nativeIssueId}::text = ${sql.placeholder("issueId")}`),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .prepare("heartbeat_deferred_latest_issue_run"),
);

const deferredInterruptedQueuesStatements = preparedStatements<DeferredScopeShape, any, Db>((db, shape) =>
  db
    .select({ run: heartbeatRuns })
    .from(agentWakeupRequests)
    .innerJoin(heartbeatRuns, and(
      sql`${heartbeatRuns.resultJson}->>'queuedCommentInterruptQueueId' = ${agentWakeupRequests.id}::text`,
      eq(heartbeatRuns.companyId, agentWakeupRequests.companyId),
      eq(heartbeatRuns.agentId, agentWakeupRequests.agentId),
    ))
    .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
    .where(and(
      shape[0] === "c" ? eq(agentWakeupRequests.companyId, sql.placeholder("companyId")) : undefined,
      shape[1] === "r" ? eq(agentWakeupRequests.id, sql.placeholder("requestId")) : undefined,
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      sql`${heartbeatRuns.status} = 'cancelled'`,
      sql`${heartbeatRuns.runtimeMode} = 'legacy'`,
      sql`${companies.status} = 'active'`,
      shape[2] === "t" ? gte(heartbeatRuns.createdAt, columnPlaceholder("cutoff", heartbeatRuns.createdAt)) : undefined,
    ))
    .prepare(`heartbeat_deferred_interrupted_queues_${shape}`),
);

const nativeStatusWakeCandidatesStatements = preparedStatements<DeferredScopeNoCutoffShape, any, Db>((db, shape) =>
  db
    .select()
    .from(agentWakeupRequests)
    .where(and(
      shape[0] === "c" ? eq(agentWakeupRequests.companyId, sql.placeholder("companyId")) : undefined,
      shape[1] === "r" ? eq(agentWakeupRequests.id, sql.placeholder("requestId")) : undefined,
      sql`${agentWakeupRequests.requestedByActorType} = 'system'`,
      sql`${agentWakeupRequests.requestedByActorId} = 'native-status-committer'`,
      sql`${agentWakeupRequests.status} IN ('queued', 'claimed')`,
      isNull(agentWakeupRequests.runId),
    ))
    .orderBy(asc(agentWakeupRequests.requestedAt))
    .limit(sql.placeholder("limit"))
    .prepare(`heartbeat_native_status_wake_candidates_${shape}`),
);

const nativeStatusWakeDispatchLookupStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      status: agentWakeupRequests.status,
      reason: agentWakeupRequests.reason,
      runId: agentWakeupRequests.runId,
      finishedAt: agentWakeupRequests.finishedAt,
      error: agentWakeupRequests.error,
      throttledNextAllowedAt: sql<string | null>`${agentWakeupRequests.payload}->'heartbeatSkip'->>'nextAllowedAt'`,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, sql.placeholder("companyId")),
      sql`${agentWakeupRequests.requestedByActorType} = 'system'`,
      sql`${agentWakeupRequests.requestedByActorId} LIKE 'native-status-wake-dispatch:%'`,
      eq(agentWakeupRequests.requestedByActorId, sql.placeholder("dispatchActorId")),
    ))
    .orderBy(desc(agentWakeupRequests.requestedAt))
    .limit(1)
    .prepare("heartbeat_native_status_wake_dispatch_lookup"),
);

const nativeStatusWakeClaimStatements = preparedStatements<"claimed" | "queued", any, Db>((db, shape) =>
  db
    .update(agentWakeupRequests)
    .set({
      status: "claimed",
      claimedAt: sql`${columnPlaceholder("now", agentWakeupRequests.claimedAt)}`,
      error: null,
      updatedAt: sql`${columnPlaceholder("now", agentWakeupRequests.updatedAt)}`,
    })
    .where(and(
      eq(agentWakeupRequests.id, sql.placeholder("id")),
      isNull(agentWakeupRequests.runId),
      shape === "claimed" ? sql`${agentWakeupRequests.status} = 'claimed'` : sql`${agentWakeupRequests.status} = 'queued'`,
    ))
    .returning({ id: agentWakeupRequests.id })
    .prepare(`heartbeat_native_status_wake_claim_${shape}`),
);

const nativeStatusWakeTargetIssueStatement = preparedStatement<any, Db>((db) =>
  db
    .select({
      status: issues.status,
      statusVersion: issues.statusVersion,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issues)
    .where(and(eq(issues.id, sql.placeholder("issueId")), eq(issues.companyId, sql.placeholder("companyId"))))
    .limit(1)
    .prepare("heartbeat_native_status_wake_target_issue"),
);

type HeartbeatTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const nativeStatusWakeRecoverUpdateStatement = preparedStatement<any, HeartbeatTx>((tx) =>
  tx
    .update(agentWakeupRequests)
    .set({
      status: sql`${sql.placeholder("status")}`,
      runId: sql`${sql.placeholder("runId")}::uuid`,
      finishedAt: sql`${sql.placeholder("finishedAt")}::timestamptz`,
      error: sql`${sql.placeholder("error")}`,
      updatedAt: sql`${columnPlaceholder("updatedAt", agentWakeupRequests.updatedAt)}`,
    })
    .where(and(eq(agentWakeupRequests.id, sql.placeholder("id")), isNull(agentWakeupRequests.runId)))
    .prepare("heartbeat_native_status_wake_recover_update"),
);

const nativeStatusWakePriorDeliveryUpdateStatement = preparedStatement<any, HeartbeatTx>((tx) =>
  tx
    .update(agentWakeupRequests)
    .set({
      status: "coalesced",
      runId: sql`${sql.placeholder("runId")}::uuid`,
      finishedAt: sql`${columnPlaceholder("now", agentWakeupRequests.finishedAt)}`,
      error: null,
      updatedAt: sql`${columnPlaceholder("now", agentWakeupRequests.updatedAt)}`,
    })
    .where(eq(agentWakeupRequests.id, sql.placeholder("id")))
    .prepare("heartbeat_native_status_wake_prior_delivery_update"),
);

const nativeStatusWakeSkipUpdateStatement = preparedStatement<any, HeartbeatTx>((tx) =>
  tx
    .update(agentWakeupRequests)
    .set({
      status: "skipped",
      finishedAt: sql`${columnPlaceholder("now", agentWakeupRequests.finishedAt)}`,
      error: sql`${sql.placeholder("error")}`,
      updatedAt: sql`${columnPlaceholder("now", agentWakeupRequests.updatedAt)}`,
    })
    .where(eq(agentWakeupRequests.id, sql.placeholder("id")))
    .prepare("heartbeat_native_status_wake_skip_update"),
);

const nativeStatusWakeRequeueThrottledStatement = preparedStatement<any, Db>((db) =>
  db
    .update(agentWakeupRequests)
    .set({
      status: "queued",
      claimedAt: null,
      finishedAt: null,
      error: null,
      updatedAt: sql`${columnPlaceholder("now", agentWakeupRequests.updatedAt)}`,
    })
    .where(and(eq(agentWakeupRequests.id, sql.placeholder("id")), isNull(agentWakeupRequests.runId)))
    .prepare("heartbeat_native_status_wake_requeue_throttled"),
);

const nativeStatusWakeDeliverUpdateStatement = preparedStatement<any, HeartbeatTx>((tx) =>
  tx
    .update(agentWakeupRequests)
    .set({
      status: sql`${sql.placeholder("status")}`,
      runId: sql`${sql.placeholder("runId")}::uuid`,
      finishedAt: sql`${sql.placeholder("finishedAt")}::timestamptz`,
      error: sql`${sql.placeholder("error")}`,
      updatedAt: sql`${columnPlaceholder("updatedAt", agentWakeupRequests.updatedAt)}`,
    })
    .where(eq(agentWakeupRequests.id, sql.placeholder("id")))
    .prepare("heartbeat_native_status_wake_deliver_update"),
);

const nativeStatusWakeErrorRequeueStatement = preparedStatement<any, Db>((db) =>
  db
    .update(agentWakeupRequests)
    .set({
      status: "queued",
      claimedAt: null,
      error: sql`${sql.placeholder("error")}`,
      updatedAt: sql`${columnPlaceholder("now", agentWakeupRequests.updatedAt)}`,
    })
    .where(and(
      eq(agentWakeupRequests.id, sql.placeholder("id")),
      sql`${agentWakeupRequests.status} = 'claimed'`,
      isNull(agentWakeupRequests.runId),
    ))
    .prepare("heartbeat_native_status_wake_error_requeue"),
);
type QueuedRunCandidate = Pick<HeartbeatRun, "id" | "companyId" | "agentId" | "status" | "invocationSource" | "createdAt"
  | "startedAt" | "wakeupRequestId" | "retryOfRunId" | "scheduledRetryAt" | "scheduledRetryAttempt" | "scheduledRetryReason"
  | "contextSnapshot">;
type DirectClaimHint = {
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
};
type QueuedDispatchRequest = {
  attachSetupRequest: boolean;
  fromAdmissionDrive: boolean;
  retryRefused: boolean;
  continuesChain: boolean;
  triedRunIds: ReadonlySet<string>;
  directHint?: DirectClaimHint;
};
type HeartbeatRunState = ReturnType<typeof createHeartbeatRunState>;
type RunPreparation = ReturnType<typeof createHeartbeatRunPreparation>;

/** Queue policy uses the service's lifecycle effects and process-wide ownership sets. */
export interface HeartbeatQueueDependencies extends Pick<HeartbeatRetryDependencies,
  "setWakeupStatus" | "appendRunEvent" | "finalizeAgentStatus" |
  "getAgentInvokability" | "getWorktreeExecutionCutoff" | "applyRunDispatchPostCommitEffects">,
  Pick<RunPreparation, "toAgentOrgRow" | "listCompanyAgentOrgRows" |
    "resolveResponsibleUserIdForRun" | "getIssueExecutionContext" |
    "getRoutineEnvForExecutionIssue" | "resolveResponsibleUserIdForRunSeed">,
  Pick<HeartbeatRunState, "getAgent" | "getRun" | "resolveExplicitResumeSessionOverride" |
    "resolveSessionBeforeForWakeup" | "hasResolvablePriorSessionWorkspaceForWake">,
  Pick<HeartbeatRecoveryDependencies, "setRunStatus" | "setRunStatusFromLive"> {
  sweepPendingCleanupLeases: ReturnType<typeof createHeartbeatRecovery>["sweepPendingCleanupLeases"];
  options: Pick<HeartbeatServiceOptions, "beforeChatControlRecoveryCheck" | "routerRunCapGate">;
  issuesSvc: Pick<ReturnType<typeof issueService>, "getDependencyReadiness" | "listDependencyReadiness" | "updateForCompany">;
  treeControlSvc: Pick<ReturnType<typeof issueTreeControlService>, "getActivePauseHoldGate">;
  budgets: Pick<ReturnType<typeof budgetService>, "getInvocationBlock">
    & Partial<Pick<ReturnType<typeof budgetService>, "recordRunAttempt" | "markRunAttemptPreLeaseFailed">>;
  instanceSettings: Pick<ReturnType<typeof instanceSettingsService>, "getExperimental" | "getLiveRunCapSetting">;
  runDispatch: Pick<ReturnType<typeof createRunDispatch>, "cancelStaleQueuedRun">;
  wakeQueue: Pick<ReturnType<typeof createWakeQueue>, "preflightIssueWake" | "admitIssueWake" | "admitBusyInTransaction">;
  activeRunExecutions: Set<string>;
  activeRunExecutionPromises: Set<Promise<unknown>>;
  activeWakeupPromises: Set<Promise<unknown>>;
  liveRunExecutions: { has(id: string): boolean };
  isHeartbeatRunTerminalStatus: (status: string | null | undefined) => boolean;
  isSameTaskScope: (left: string | null, right: string | null) => boolean;
  runTaskKey: (run: HeartbeatRun) => string | null;
  filterZombieCoalesceTarget: <T extends { id: string; status: string }>(run: T | null, live: { has(id: string): boolean }) => T | null;
  getSchedulingSuppression: () => Promise<HeartbeatSchedulingSuppression>;
  isRunAdmissionClosed?: () => boolean;
  isReattachPhaseActive?: () => boolean;
  /** Before a dispatch pass, refresh admission inputs that have gone stale; null when current. */
  refreshRunAdmission?: () => Promise<void> | null;
  canStartNewExternalBotWork: (agent: typeof agents.$inferSelect) => Promise<boolean>;
  executeRun: (runId: string) => Promise<unknown>;
  onClaimedRunPrefetch?: (run: typeof heartbeatRuns.$inferSelect, agent: typeof agents.$inferSelect) => void;
  // Fold D9: the fork's in-file release takes a full row or a payload-free reference it reloads,
  // and a promotion-only issue id.
  releaseIssueExecutionAndPromote: (
    run: HeartbeatRun | Pick<HeartbeatRun, "id" | "companyId">,
    options?: { suppressImmediateRecovery?: boolean; resumeStrandedQueue?: boolean; deferredPostCommitEffects?: WakeQueuePostCommitEffect[] },
    promotionIssueId?: string,
  ) => Promise<unknown>;
  applyWakeQueuePostCommitEffects: (effects: WakeQueuePostCommitEffect[]) => Promise<void>;
  publishRunLifecyclePluginEvent: (run: HeartbeatRun) => void;
  cancelRunInternal: (runId: string, reason?: string,
    options?: { errorCode?: string; resultJson?: Record<string, unknown> }) => Promise<unknown>;
  cancelActiveForAgentInternal: (agentId: string, reason: string) => Promise<unknown>;
  resumeExecutionWaitComments: (scope?: DeferredReceiptRecoveryOptions) => Promise<unknown>;
  resumeQueuedCommentInterrupt: (companyId: string, queueId: string) => Promise<unknown>;
  resumeSavedLegacyComments: (companyId: string, queueId: string) => Promise<unknown>;
  formatIssueIdentifierLink: (identifier: string | null, fallback: string) => string;
  // SUP-15284: the fork's guarded context-snapshot writes record a failure through run-lifecycle.
  recordHeartbeatRunContextSnapshotFailure: ReturnType<typeof createHeartbeatLifecycle>["recordHeartbeatRunContextSnapshotFailure"];
}




export { DEFERRED_WAKE_CONTEXT_KEY } from "../../lib/queued-comment-context.js";

export const EXECUTION_PATH_HEARTBEAT_RUN_STATUSES = [
  "queued",
  "running",
  "scheduled_retry",
] as const;

// Fork: the lease-aware timer actionability gate (timerWorkLeaseState) selects these.
const TIMER_ACTIONABLE_ISSUE_STATUSES = ["todo", "in_progress"] as const;

const STALE_RUN_HANDOFF_HOPS_KEY = "staleRunHandoffHops";
// A handoff wake that is itself cancelled as stale means issue ownership is still
// contradictory (e.g. assignee and review participant disagree). Stop after one hop
// so two agents cannot ping-pong queued runs at each other forever.
const STALE_RUN_HANDOFF_MAX_HOPS = 1;
// Why an atomic claim left a queued run in the queue (SUP-24883).
const ATOMIC_CLAIM_STALE_MESSAGES = {
  issue_not_found: "Claim skipped: the run's issue no longer exists",
  run_not_found: "Claim skipped: the run no longer exists",
  run_not_queued: "Claim skipped: the run left the queue before the claim",
  wake_not_bound: "Claim skipped: the run's wake is no longer queued for this run",
  native_replacement_lock_held: "Claim skipped: another run holds the issue lock this native replacement needs",
  chat_control_admission_invalid: "Claim skipped: the run's chat-control recovery admission is invalid",
  retry_lineage_unresolved: "Claim skipped: the run's retry lineage cannot be resolved",
  previous_owner_not_settled: "Claim skipped: the issue's previous execution owner has not settled",
} as const;
type AtomicClaimStaleReason = keyof typeof ATOMIC_CLAIM_STALE_MESSAGES;

// The SQL twin of `readWakeIssueIdFromPayload`, generated from the SAME path
// list rather than hand-written, so the coalescing predicate and the key it is
// matched against cannot disagree about which card a deferred wake names
// (SUP-15552 review round 3). Yields:
//   COALESCE(payload ->> 'issueId', payload ->> 'taskId',
//            payload -> 'heartbeatSkip' ->> 'issueId')
// Segments are bound as parameters and cast to text so Postgres resolves the
// `jsonb -> text` operator rather than the `jsonb -> integer` overload.
const wakeIssueIdFromPayloadSql = sql`COALESCE(${sql.join(
  WAKE_ISSUE_ID_PAYLOAD_PATHS.map((path) =>
    path.reduce<SQL>(
      (expr, segment, index) =>
        index === path.length - 1
          ? sql`${expr} ->> ${segment}::text`
          : sql`${expr} -> ${segment}::text`,
      sql`${agentWakeupRequests.payload}`,
    ),
  ),
  sql`, `,
)})`;

// Skip writes happen both outside and inside the issue-execution transaction,
// so the shared write helper takes the executor explicitly instead of closing
// over `db`. Same shape as `CompanyTx` in ./companies.ts.
type WakeupWriteExecutor = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export class ChatControlRecoveryUnresolvedError extends Error {
  constructor() {
    super(
      "Run admission could not acquire its database locks after bounded retries. No provider work started. Review database contention and send a fresh request; this attempt will not automatically retry.",
    );
  }
}

const RUNNING_ISSUE_WAKE_REASONS_REQUIRING_FOLLOWUP = new Set([
  CHAT_COMPLETION_WAKE_REASON,
  "approval_approved",
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  "issue_recovery_action_restored",
]);


export function shouldRequireIssueCommentForWake(
  contextSnapshot: Record<string, unknown> | null | undefined,
) {
  if (contextSnapshot?.skipIssueComment === true) return false;

  const wakeReason = readNonEmptyString(contextSnapshot?.wakeReason);
  return (
    wakeReason === "issue_assigned" ||
    wakeReason === "execution_review_requested" ||
    wakeReason === "execution_approval_requested" ||
    wakeReason === "execution_changes_requested"
  );
}

async function listUnresolvedBlockerSummaries(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  issueId: string,
  unresolvedBlockerIssueIds: string[],
) {
  const ids = [...new Set(unresolvedBlockerIssueIds.filter(Boolean))];
  if (ids.length === 0) return [];
  return dbOrTx
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
    })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.issueId, issues.id))
    .where(
      and(
        eq(issueRelations.companyId, companyId),
        eq(issueRelations.type, "blocks"),
        eq(issueRelations.relatedIssueId, issueId),
        inArray(issues.id, ids),
      ),
    )
    .orderBy(asc(issues.title));
}

export function shouldDeferFollowupWakeForSameIssue(input: {
  activeRunStatus: string | null | undefined;
  isSameExecutionAgent: boolean;
  wakeCommentId: string | null | undefined;
  forceFreshSession: boolean;
}) {
  // A comment follow-up or explicit fresh-session wake needs a new run boundary.
  if (!input.isSameExecutionAgent) return false;
  if (input.activeRunStatus !== "running") return false;
  if (input.wakeCommentId) return true;
  if (input.forceFreshSession) return true;
  return false;
}

export function shouldQueueFollowupForRunningIssueWake(input: {
  contextSnapshot: Record<string, unknown> | null | undefined;
  wakeCommentId: string | null;
}) {
  if (input.wakeCommentId) return true;
  // A structured interaction response is new input just like a comment. It
  // must run after the turn that created the interaction instead of being
  // merged into that still-running turn.
  if (
    readNonEmptyString(input.contextSnapshot?.interactionId) &&
    readNonEmptyString(input.contextSnapshot?.interactionStatus)
  ) {
    return true;
  }
  const wakeReason = readNonEmptyString(input.contextSnapshot?.wakeReason);
  if (wakeReason === "issue_children_completed" && (
    input.contextSnapshot?.onboardingCompletion === true ||
    (input.contextSnapshot?.statusDecisionSource === "native_status_decision" &&
      readNonEmptyString(input.contextSnapshot?.nativeChildCompletionDecisionId))
  )) return true;
  return Boolean(
    wakeReason && RUNNING_ISSUE_WAKE_REASONS_REQUIRING_FOLLOWUP.has(wakeReason),
  );
}

/** Agent Chat outbox receipts. The outbox, not a skipped receipt, owns a capped message. */
const CONVERSATION_COMMENT_KEY_PREFIX = "conversation-comment:";
const QUEUED_RUN_CLAIM_ATTEMPTS_PER_PASS = 24;
const QUEUED_RUN_RESUME_AGENT_CONCURRENCY = 4;
const QUEUED_RUN_CLAIM_BACKOFF_BASE_MS = 5_000;
const QUEUED_RUN_CLAIM_BACKOFF_MAX_MS = 60_000;
const QUEUED_PERSON_RUN_CLAIM_BACKOFF_MS = 2_000;
function dailyLimitConversationRefusal(cap: { reason: string; observed: number; limit: number }) {
  // No receipt is written, so the person's message stays owed in the outbox
  // until the limit resets (agent-conversations.ts conversationDeliveryHold).
  return conflict("Agent reached its daily limit", { reason: cap.reason, observed: cap.observed, limit: cap.limit });
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

// An external_pull agent's `lastHeartbeatAt` is its own check-in, so its
// timer claim lives in its metadata and never stamps `lastHeartbeatAt`.
const EXTERNAL_PULL_TIMER_CLAIMED_AT_MS_KEY = "externalPullTimerClaimedAtMs";

export async function claimDueTimerHeartbeatForAgent(
  db: Db,
  agent: typeof agents.$inferSelect,
  now: Date,
  intervalSec: number,
) {
  const dueBefore = new Date(now.getTime() - intervalSec * 1000);
  if (isExternalPullAgent(agent)) {
    const claimedAtMs = sql`case when jsonb_typeof(${agents.metadata} -> ${sql.raw(`'${EXTERNAL_PULL_TIMER_CLAIMED_AT_MS_KEY}'`)}) = 'number'
      then (${agents.metadata} ->> ${sql.raw(`'${EXTERNAL_PULL_TIMER_CLAIMED_AT_MS_KEY}'`)})::double precision end`;
    const claimedPull = await db.transaction(async tx => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
      return tx
        .update(agents)
        .set({
          metadata: sql`coalesce(${agents.metadata}, '{}'::jsonb) || ${JSON.stringify({
            [EXTERNAL_PULL_TIMER_CLAIMED_AT_MS_KEY]: now.getTime(),
          })}::jsonb`,
          updatedAt: now,
        })
        .where(
          and(
            eq(agents.id, agent.id),
            eq(agents.companyId, agent.companyId),
            sql`coalesce(${claimedAtMs}, extract(epoch from ${agents.createdAt}) * 1000) <= ${dueBefore.getTime()}`,
          ),
        )
        .returning({ id: agents.id })
        .then((rows) => rows[0] ?? null);
    });
    return claimedPull ? { wasFirstHeartbeat: false } : null;
  }
  const claimed = await db.transaction(async tx => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    return tx
      .update(agents)
      .set({ lastHeartbeatAt: now, updatedAt: now })
      .where(and(
        eq(agents.id, agent.id),
        eq(agents.companyId, agent.companyId),
        or(
          lte(agents.lastHeartbeatAt, dueBefore),
          and(isNull(agents.lastHeartbeatAt), lte(agents.createdAt, dueBefore)),
        ),
      ))
      .returning({ id: agents.id })
      .then((rows) => rows[0] ?? null);
  });
  if (!claimed) return null;
  return { wasFirstHeartbeat: !agent.lastHeartbeatAt };
}


/** Queue admission and dispatch share the service lifecycle callbacks and execution ownership. */
// Wake admissions that have not committed their wake and run yet. Process-wide, like
// the pending-wake set: a server replacement loses these, and only these, pending wakes.
/** Rolls back a claim whose server closed run admission while it was being taken. */
class RunAdmissionClosedDuringClaim extends Error {}

const unsavedWakeAdmissions = new Set<object>();
export function unsavedWakeAdmissionCount() { return unsavedWakeAdmissions.size; }

export async function notifyOtherAgentsQueuedOnSettledIssue(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect,
  "companyId" | "agentId" | "runtimeMode" | "contextSnapshot">): Promise<boolean> {
  const issueId = readNonEmptyString(parseObject(run.contextSnapshot).issueId);
  if (run.runtimeMode !== "native" || !issueId) return false;
  const [waiting] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.status, "queued"),
    ne(heartbeatRuns.agentId, run.agentId),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
  )).limit(1);
  if (!waiting) return false;
  await db.transaction(tx => notifyQueuedRunDispatch(tx, { companyId: run.companyId }));
  return true;
}

export function createHeartbeatQueue(db: Db, dependencies: HeartbeatQueueDependencies) {
  const {
    setRunStatus,
    setRunStatusFromLive,
    setWakeupStatus,
    appendRunEvent,
    releaseIssueExecutionAndPromote,
    applyWakeQueuePostCommitEffects,
    issuesSvc,
    recordHeartbeatRunContextSnapshotFailure,
    options,
    publishRunLifecyclePluginEvent,
    finalizeAgentStatus,
    getAgent,
    cancelRunInternal,
    toAgentOrgRow,
    getAgentInvokability,
    budgets,
    activeRunExecutions,
    treeControlSvc,
    runDispatch,
    applyRunDispatchPostCommitEffects,
    resolveResponsibleUserIdForRun,
    getIssueExecutionContext,
    isHeartbeatRunTerminalStatus,
    liveRunExecutions,
    getSchedulingSuppression,
    isRunAdmissionClosed: isStartAdmissionClosed = isProcessRunAdmissionClosed,
    isReattachPhaseActive = isProcessReattachPhaseActive,
    refreshRunAdmission = refreshRunStartYieldIfStale,
    resumeExecutionWaitComments,
    getWorktreeExecutionCutoff,
    resumeQueuedCommentInterrupt,
    resumeSavedLegacyComments,
    cancelActiveForAgentInternal,
    listCompanyAgentOrgRows,
    executeRun,
    onClaimedRunPrefetch,
    canStartNewExternalBotWork,
    activeRunExecutionPromises,
    activeWakeupPromises,
    instanceSettings,
    getRun,
    sweepPendingCleanupLeases,
    resolveExplicitResumeSessionOverride,
    resolveSessionBeforeForWakeup,
    hasResolvablePriorSessionWorkspaceForWake,
    getRoutineEnvForExecutionIssue,
    resolveResponsibleUserIdForRunSeed,
    formatIssueIdentifierLink,
    wakeQueue,
    isSameTaskScope,
    runTaskKey,
    filterZombieCoalesceTarget,
  } = dependencies;

  const isRunAdmissionClosed = () => isStartAdmissionClosed() || isReattachPhaseActive();

  // Fork: timer actionability is the lease-aware timerWorkLeaseState below, not hasActionableTimerWork.
  const { parseHeartbeatPolicy, getHeartbeatDailyCapBlock, nextTimerHeartbeatAt } = createHeartbeatTimerPolicy(db);

  // claimQueuedRun works from the caller's copy of a queued run. Another
  // dispatcher (an overlapping server during a swap) may have started and even
  // finished that run since, so every cancellation it makes is a
  // compare-and-set from "queued": it never overwrites a newer outcome.
  async function cancelRunIfStillQueued(runId: string, patch: Partial<typeof heartbeatRuns.$inferInsert>) {
    const write = await setRunStatusFromLive(runId, "cancelled", ["queued"], patch);
    return write.updated ? write.run : null;
  }

  async function cancelQueuedRunForHeartbeatDailyCap(
    run: typeof heartbeatRuns.$inferSelect,
    dailyCapBlock: NonNullable<
      Awaited<ReturnType<typeof getHeartbeatDailyCapBlock>>
    >,
  ) {
    const now = new Date();
    const reason =
      "Cancelled because the agent reached a per-day heartbeat budget cap before adapter invocation";
    const cancelled = await cancelRunIfStillQueued(run.id, {
      finishedAt: now,
      error: reason,
      errorCode: dailyCapBlock.reason,
      resultJson: {
        ...parseObject(run.resultJson),
        stopReason: dailyCapBlock.reason,
        observed: dailyCapBlock.observed,
        limit: dailyCapBlock.limit,
        effectiveTimeoutSec: 0,
        timeoutConfigured: false,
        timeoutSource: "heartbeat_daily_cap_gate",
        timeoutFired: false,
      },
    });
    if (!cancelled) return null;

    await setWakeupStatus(run.wakeupRequestId, "skipped", {
      finishedAt: now,
      error: reason,
    });
    await releaseConversationCommentsForDailyCap(cancelled);

    await appendRunEvent(cancelled, {
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: reason,
      payload: {
        reason: dailyCapBlock.reason,
        observed: dailyCapBlock.observed,
        limit: dailyCapBlock.limit,
      },
    });

    await releaseIssueExecutionAndPromote(cancelled, {
      suppressImmediateRecovery: true,
    });

    return cancelled;
  }

  type TimerWorkLeaseState = {
    actionable: boolean;
    allLeased: boolean;
    leased: Array<{ issueId: string; holder: LiveExecutionLease }>;
  };

  /**
   * Lease-aware actionability for a generic (unscoped) timer wake.
   *
   * An assigned `todo|in_progress` issue only counts as actionable when it is
   * NOT held by a live execution run. When every candidate is leased the agent
   * has no lease-free work, and booting a run would duplicate work that is
   * already executing (SUP-14286 / SUP-14299). `allLeased` is only true when
   * candidates exist, so "nothing assigned" (possible starvation) stays
   * distinct from "everything assigned is live elsewhere" (healthy).
   *
    * ADR-093 D1 (SUP-14880) adds a second term to the same actionability test:
    * an `in_progress` card is only actionable while it keeps a live continuation
    * path (the §2a predicate shared with the write-path guard). A card that is
    * `in_progress` with `executionRunId: null`, no live lease and no live
    * disjunct is a ghost that would otherwise keep this agent's timer actionable
    * forever (the SUP-14761 burn). A `todo` card has no continuation to have
    * lost, so it stays actionable (subject to the lease).
    *
    * Observability: each suppressed in_progress candidate emits one
    * `issue.timer_dispatch_suppressed` row (see
    * maybeLogTimerDispatchSuppressed) — but ONLY because this function is the
    * timer dispatch gate itself. This gate runs only when the assignee's timer
    * actually fires (tickTimers requires heartbeat.enabled) and reaches this
    * point (enqueue: skipTimerWhenNoActionableWork; claim: a generic timer run),
    * so the row is a side effect of the timer running, not a guaranteed sweep.
    */
  async function timerWorkLeaseState(agent: typeof agents.$inferSelect): Promise<TimerWorkLeaseState> {
    const candidates = await db
      .select({
        id: issues.id,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        executionRunId: issues.executionRunId,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, agent.companyId),
          eq(issues.assigneeAgentId, agent.id),
          isNull(issues.assigneeUserId),
          isNull(issues.hiddenAt),
          inArray(issues.status, [...TIMER_ACTIONABLE_ISSUE_STATUSES]),
          isNull(issues.conversationAgentId),
          nonIdleSlackIssueCondition(),
        ),
      );
    if (candidates.length === 0) {
      return { actionable: false, allLeased: false, leased: [] };
    }
    const leases = await resolveLiveExecutionLeases(
      db,
      agent.companyId,
      candidates.map((row) => row.id),
    );
    const leased = candidates
      .filter((row) => leases.has(row.id))
      .map((row) => ({ issueId: row.id, holder: leases.get(row.id)! }));

    // ADR-093 D1 (SUP-14880): resolve the §2a continuation-path evidence for
    // only the unleased in_progress candidates; a todo card needs none.
    const inProgressUnleased = candidates.filter(
      (row) => row.status === "in_progress" && !leases.has(row.id),
    );
    const continuationByIssueId =
      inProgressUnleased.length > 0
        ? await resolveTimerContinuationEvidence(agent, inProgressUnleased)
        : new Map<string, ContinuationPathResult>();
    for (const candidate of inProgressUnleased) {
      const path = continuationByIssueId.get(candidate.id);
      if (!path || path.ok) continue;
      await maybeLogTimerDispatchSuppressed(agent, candidate.id, path);
    }

    let actionable = false;
    for (const candidate of candidates) {
      const leasedBy = leases.has(candidate.id);
      if (leasedBy) continue;
      const candidateActionable = isTimerCandidateActionable({
        status: candidate.status,
        leased: leasedBy,
        continuationOk: candidate.status === "in_progress"
          ? continuationByIssueId.get(candidate.id)?.ok
          : undefined,
      });
      if (!candidateActionable) continue;
      actionable = true;
      break;
    }
    return {
      actionable,
      allLeased: leased.length === candidates.length,
      leased,
    };
  }

  /**
   * ADR-093 D1 (SUP-14880): resolve the §2a live-continuation-path evidence for
   * the assigned in_progress candidates a timer wake is considering, and
   * evaluate each with the shared pure predicate (services/issue-continuation-path.js).
   *
   * Mirrors the routes resolver (evaluateContinuationPathForIssue in
   * routes/issues.ts) disjunct-for-disjunct, but batched across the whole
   * candidate set in a handful of `IN` queries instead of one round-trip per
   * issue, so the per-tick gate does not fan out N+1. The activeRecoveryAction
   * disjunct uses the ADR-093 D2 live-only reader (SUP-14879): an `escalated`
   * action (ladder dead, parked on the board) is NOT a live continuation.
   */
  async function resolveTimerContinuationEvidence(
    agent: typeof agents.$inferSelect,
    candidates: Array<{
      id: string;
      assigneeAgentId: string | null;
      executionRunId: string | null;
      monitorNextCheckAt: Date | string | null;
      updatedAt: Date | string | null;
    }>,
  ): Promise<Map<string, ContinuationPathResult>> {
    const result = new Map<string, ContinuationPathResult>();
    if (candidates.length === 0) return result;
    const companyId = agent.companyId;
    const ids = candidates.map((row) => row.id);

    const issueRunContextId = sql<string>`coalesce(
      ${heartbeatRuns.contextSnapshot} ->> 'issueId',
      ${heartbeatRuns.contextSnapshot} ->> 'taskId'
    )`;

    // §2a disjunct 1 (activeRun): a queued|running run stamped on executionRunId,
    // or the assignee's live running run targeting this issue.
    const executionRunIds = candidates
      .map((row) => row.executionRunId)
      .filter((value): value is string => Boolean(value));
    const executionRunRows =
      executionRunIds.length > 0
        ? await db
            .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
            .from(heartbeatRuns)
            .where(inArray(heartbeatRuns.id, executionRunIds))
        : [];
    const executionRunStatusById = new Map(
      executionRunRows.map((row) => [row.id, row.status] as const),
    );
    const assigneeRunningRows = await db
      .select({ issueId: issueRunContextId })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.agentId, agent.id),
          eq(heartbeatRuns.status, "running"),
          inArray(issueRunContextId, ids),
        ),
      );
    const assigneeRunningIssueIds = new Set(
      assigneeRunningRows
        .map((row) => row.issueId)
        .filter((value): value is string => Boolean(value)),
    );

    // §2a disjunct 3 (watchdog): a live task watchdog on the issue.
    const watchdogRows = await db
      .select({ issueId: issueWatchdogs.issueId })
      .from(issueWatchdogs)
      .where(
        and(
          eq(issueWatchdogs.companyId, companyId),
          inArray(issueWatchdogs.issueId, ids),
          eq(issueWatchdogs.status, "active"),
        ),
      );
    const watchdogIssueIds = new Set(watchdogRows.map((row) => row.issueId));

    // §2a disjunct 4 (scheduledRetry): a scheduled_retry/queued/running run with a
    // scheduledRetryReason targeting this issue (same rule as the current-
    // scheduled-retry reader).
    const scheduledRetryRows = await db
      .select({ issueId: issueRunContextId })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["scheduled_retry", "queued", "running"]),
          isNotNull(heartbeatRuns.scheduledRetryReason),
          inArray(issueRunContextId, ids),
        ),
      );
    const scheduledRetryIssueIds = new Set(
      scheduledRetryRows
        .map((row) => row.issueId)
        .filter((value): value is string => Boolean(value)),
    );

    // §2a disjunct 5 (successfulRunHandoff): an outstanding required/escalated
    // handoff whose liveness hydrates to live.
    const handoffRows = await db
      .select({
        entityId: activityLog.entityId,
        action: activityLog.action,
        agentId: activityLog.agentId,
        runId: activityLog.runId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          inArray(activityLog.entityId, ids),
          inArray(activityLog.action, [
            "issue.successful_run_handoff_required",
            "issue.successful_run_handoff_resolved",
            "issue.successful_run_handoff_escalated",
          ]),
        ),
      )
      .orderBy(activityLog.entityId, desc(activityLog.createdAt), desc(activityLog.id));
    const handoffStates = new Map<string, SuccessfulRunHandoffState>();
    for (const row of handoffRows) {
      if (handoffStates.has(row.entityId)) continue;
      const state =
        row.action === "issue.successful_run_handoff_required"
          ? "required"
          : row.action === "issue.successful_run_handoff_resolved"
            ? "resolved"
            : row.action === "issue.successful_run_handoff_escalated"
              ? "escalated"
              : null;
      if (!state) continue;
      handoffStates.set(row.entityId, {
        state,
        required: state === "required",
        hasLiveContinuation: false,
        sourceRunId: null,
        correctiveRunId: null,
        assigneeAgentId: row.agentId ?? null,
        detectedProgressSummary: null,
        createdAt: row.createdAt,
      });
    }
    if (handoffStates.size > 0) {
      await hydrateSuccessfulRunHandoffLiveness(db, companyId, handoffStates);
    }

    // lastActivityAt (settle-window input): max(updatedAt, latest comment,
    // latest activity-log) — the same three sources the routes resolver uses.
    const commentRows = await db
      .select({
        issueId: issueComments.issueId,
        latestCommentAt: sql<Date | null>`MAX(${issueComments.createdAt})`,
      })
      .from(issueComments)
      .where(and(eq(issueComments.companyId, companyId), inArray(issueComments.issueId, ids)))
      .groupBy(issueComments.issueId);
    const commentLatestById = new Map(
      commentRows.map((row) => [row.issueId, row.latestCommentAt] as const),
    );
    const logRows = await db
      .select({
        issueId: activityLog.entityId,
        latestLogAt: sql<Date | null>`MAX(${activityLog.createdAt})`,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          inArray(activityLog.entityId, ids),
        ),
      )
      .groupBy(activityLog.entityId);
    const logLatestById = new Map(
      logRows.map((row) => [row.issueId, row.latestLogAt] as const),
    );

    const recoveryActionsSvc = issueRecoveryActionService(db);
    for (const candidate of candidates) {
      const executionRunId = candidate.executionRunId;
      const executionRunStatus = executionRunId
        ? executionRunStatusById.get(executionRunId)
        : undefined;
      const activeRun =
        executionRunStatus === "queued" ||
        executionRunStatus === "running" ||
        assigneeRunningIssueIds.has(candidate.id);
      const lastActivityAt = [
        candidate.updatedAt,
        commentLatestById.get(candidate.id) ?? null,
        logLatestById.get(candidate.id) ?? null,
      ].reduce<Date | null>((latest, value) => {
        const parsed = value ? new Date(value) : null;
        if (!parsed || Number.isNaN(parsed.getTime())) return latest;
        return latest === null || parsed.getTime() > latest.getTime() ? parsed : latest;
      }, null);
      const evidence: ContinuationPathEvidence = {
        activeRun,
        monitorNextCheckAt: candidate.monitorNextCheckAt,
        watchdog: watchdogIssueIds.has(candidate.id) ? { present: true } : null,
        scheduledRetry: scheduledRetryIssueIds.has(candidate.id) ? { present: true } : null,
        activeRecoveryAction: null,
        successfulRunHandoff: handoffStates.get(candidate.id) ?? null,
        lastActivityAt,
      };
      // §2a disjunct 6 (activeRecoveryAction): the D2 live-only reader.
      evidence.activeRecoveryAction = await recoveryActionsSvc.getLiveContinuationForIssue(
        companyId,
        candidate.id,
      );
      result.set(candidate.id, evaluateIssueContinuationPath(evidence));
    }
    return result;
  }

  /**
   * ADR-093 D1 (SUP-14880): write one observability activity row for a
   * dispatch-suppressed in_progress candidate. timerWorkLeaseState runs on both
   * the enqueue and claim paths and can run on successive ticks, so a single
   * stuck card must not emit a row per tick — at most one row per issue in the
   * trailing dedup window, decided by shouldEmitTimerDispatchSuppression (shared
   * + tested in services/issue-continuation-path.js). The row names the failing
   * disjuncts, so a suppressed card is auditable before the D3 board-visible
   * park lands.
   */
  async function maybeLogTimerDispatchSuppressed(
    agent: typeof agents.$inferSelect,
    issueId: string,
    path: ContinuationPathResult,
  ): Promise<void> {
    const [prior] = await db
      .select({
        // Raw aggregate: drizzle maps nothing here and its postgres-js driver
        // returns the timestamp as a STRING, so type it as what actually
        // arrives and coerce below. Typing it `Date` is what let a `.getTime()`
        // call crash-loop the server on 2026-09-11.
        latestSuppressedAt: sql<Date | string | null>`MAX(${activityLog.createdAt})`,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, agent.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          eq(activityLog.action, TIMER_DISPATCH_SUPPRESSED_ACTION),
        ),
      );
    if (
      !shouldEmitTimerDispatchSuppression({
        lastSuppressedAt: toContinuationPathDate(prior?.latestSuppressedAt),
        now: new Date(),
        windowMs: TIMER_DISPATCH_SUPPRESSED_DEDUP_WINDOW_MS,
      })
    ) {
      return;
    }
    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "system",
      actorId: "system",
      agentId: agent.id,
      runId: null,
      action: TIMER_DISPATCH_SUPPRESSED_ACTION,
      entityType: "issue",
      entityId: issueId,
      details: buildTimerDispatchSuppressionDetails({
        issueId,
        status: "in_progress",
        disjuncts: path.disjuncts,
        settledWithinWindow: path.settledWithinWindow,
        lastActivityAt: path.lastActivityAt,
      }),
    });
  }

  /**
   * A chat message accepted before the limit was reached must not be consumed
   * when dispatch then cancels its run at the limit. Releasing the outbox key
   * on its receipts (the run's own and any coalesced into it) makes the
   * message owed again; the outbox holds it until the limit resets.
   */
  async function releaseConversationCommentsForDailyCap(run: typeof heartbeatRuns.$inferSelect) {
    const owned = and(
      eq(agentWakeupRequests.companyId, run.companyId),
      eq(agentWakeupRequests.agentId, run.agentId),
      or(eq(agentWakeupRequests.runId, run.id),
        run.wakeupRequestId ? eq(agentWakeupRequests.id, run.wakeupRequestId) : undefined),
      sql`${agentWakeupRequests.idempotencyKey} like ${CONVERSATION_COMMENT_KEY_PREFIX + "%"}`,
    );
    await db.transaction(async tx => {
      const receipts = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(owned).for("update");
      if (!receipts.length) return;
      // Register the recovery signal before the write it announces.
      await notifyIssueGraphRecovery(tx, { companyId: run.companyId, runId: run.id });
      await tx.update(agentWakeupRequests).set({
        idempotencyKey: null,
        payload: sql`coalesce(${agentWakeupRequests.payload}, '{}'::jsonb)
          || jsonb_build_object('releasedConversationCommentKey', ${agentWakeupRequests.idempotencyKey})`,
        updatedAt: new Date(),
      }).where(and(owned, inArray(agentWakeupRequests.id, receipts.map(row => row.id))));
    });
  }

  async function markTimerHeartbeatChecked(
    agentId: string,
    source: WakeupOptions["source"],
  ) {
    if (source !== "timer") return;
    await db.transaction(async tx => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
      const now = new Date();
      await tx.update(agents).set({ lastHeartbeatAt: runStampedLastHeartbeatAt(now), updatedAt: now })
        .where(eq(agents.id, agentId));
    });
  }

  // An external_pull agent's `lastHeartbeatAt` is its own check-in, so its
  // timer runs from its metadata claim (see claimDueTimerHeartbeatForAgent).
  function timerBaselineMs(agent: typeof agents.$inferSelect) {
    if (!isExternalPullAgent(agent)) return new Date(agent.lastHeartbeatAt ?? agent.createdAt).getTime();
    const claimedAtMs = parseObject(agent.metadata)[EXTERNAL_PULL_TIMER_CLAIMED_AT_MS_KEY];
    return typeof claimedAtMs === "number" && Number.isFinite(claimedAtMs)
      ? claimedAtMs
      : new Date(agent.createdAt).getTime();
  }

  const claimDueTimerHeartbeat = (agent: typeof agents.$inferSelect, now: Date, intervalSec: number) =>
    claimDueTimerHeartbeatForAgent(db, agent, now, intervalSec);

  async function listQueuedRunDependencyReadiness(
    companyId: string,
    queuedRuns: Array<Pick<HeartbeatRun, "contextSnapshot">>,
  ) {
    const issueIds = [
      ...new Set(
        queuedRuns
          .map((run) =>
            readNonEmptyString(parseObject(run.contextSnapshot).issueId),
          )
          .filter((issueId): issueId is string => Boolean(issueId)),
      ),
    ];
    if (issueIds.length === 0) {
      return new Map<
        string,
        Awaited<ReturnType<typeof issuesSvc.getDependencyReadiness>>
      >();
    }
    return issuesSvc.listDependencyReadiness(companyId, issueIds);
  }

  /**
   * SUP-9857. Instance-wide picture of what a deploy would destroy if it swapped
   * the container now. `running` is what a drain has to wait on; `queued` cannot
   * start while dispatch is quiesced but still tells an operator there is a
   * backlog piling up behind the window.
   *
   * Deliberately DB-backed rather than counting `runningProcesses`: a run whose
   * child this server never owned (adopted after a hot restart, or executing on
   * a workspace runtime) is still in flight.
   */
  async function summarizeInFlightRuns() {
    const rows = await db
      .select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns)
      .where(inArray(heartbeatRuns.status, ["running", "queued"]));
    const runIds = rows.filter((row) => row.status === "running").map((row) => row.id);
    return {
      running: runIds.length,
      queued: rows.length - runIds.length,
      runIds,
    };
  }

  async function countRunningRunsForAgent(agentId: string) {
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.agentId, agentId),
          eq(heartbeatRuns.status, "running"),
        ),
      );
    return Number(count ?? 0);
  }

  // ─── SUP-24563 global live-run cap (see ./live-run-cap.ts) ────────────────

  async function resolveLiveRunCap(): Promise<EffectiveLiveRunCap | null> {
    const setting = await readLiveRunCapSetting(() => instanceSettings.getLiveRunCapSetting());
    return computeEffectiveLiveRunCap({
      setting,
      signals: listLiveRunCapSignals(),
      nowMs: Date.now(),
    });
  }

  /**
   * Counted live runs: `running` rows instance-wide (every company) whose agent
   * is not an external session, and how many of them are priority runs
   * (human/board, review/recovery). One query; the class and the exemption use
   * the same predicates admission uses, so the two can never disagree.
   */
  async function countLiveRunCapOccupancy(): Promise<LiveRunCapOccupancy> {
    const counted = (await listLiveRunCapCandidates(eq(heartbeatRuns.status, "running")))
      .filter((run) => !run.exempt);
    return {
      total: counted.length,
      reservedClass: counted.filter((run) => run.runClass !== "general").length,
    };
  }

  /**
   * Runs matching `where`, with their admission class and exemption. The
   * class reads only server-recorded facts: the actor type and plugin stamp on
   * the run's own wake request row, and the issue row's origin kind and
   * execution state (see `classifyLiveRunCapRun`). No wake reason (row or
   * merged context) and no issue status is read, so no caller can lift a run
   * into the reserved slots by choosing a reason or a status.
   */
  async function listLiveRunCapCandidates(where: SQL | undefined) {
    const rows = await db
      .select({
        runId: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        createdAt: heartbeatRuns.createdAt,
        adapterType: agents.adapterType,
        workDelivery: sql<string | null>`${agents.runtimeConfig} ->> 'workDelivery'`,
        requestedByActorType: agentWakeupRequests.requestedByActorType,
        wakePluginId: sql<string | null>`${agentWakeupRequests.payload} ->> 'pluginId'`,
        issueOriginKind: issues.originKind,
        issueOriginFingerprint: issues.originFingerprint,
        issueExecutionState: issues.executionState,
      })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .leftJoin(agentWakeupRequests, eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId))
      .leftJoin(issues, and(
        eq(issues.companyId, heartbeatRuns.companyId),
        sql`${issues.id}::text = ${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
      ))
      .where(where);
    return rows.map((row) => ({
      runId: row.runId,
      agentId: row.agentId,
      createdAtMs: row.createdAt.getTime(),
      runClass: classifyLiveRunCapRun(row),
      exempt: isLiveRunCapExemptAgent({
        adapterType: row.adapterType,
        runtimeConfig: { workDelivery: row.workDelivery },
      }),
    }));
  }

  /**
   * Cap-waiters of other agents that are ahead of `entry` in line, still
   * queued, and able to take a slot that is free now: a general waiter can
   * only use a general slot, so while no general slot is free it does not
   * stand in front of review, recovery or human/board work. Entries whose run
   * left `queued` meanwhile are dropped.
   */
  async function countLiveRunCapWaitersAhead(
    entry: LiveRunCapQueueEntry,
    free: { any: number; general: number },
  ) {
    const nowMs = Date.now();
    const ahead = liveRunCapAdmission
      .listWaiters(nowMs)
      .filter((waiter) => waiter.agentId !== entry.agentId && compareLiveRunCapPrecedence(waiter, entry, nowMs) < 0);
    if (ahead.length === 0) return 0;
    const stillQueued = new Set(
      (
        await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(
            inArray(heartbeatRuns.id, ahead.map((waiter) => waiter.runId)),
            eq(heartbeatRuns.status, "queued"),
          ))
      ).map((row) => row.id),
    );
    let count = 0;
    for (const waiter of ahead) {
      if (!stillQueued.has(waiter.runId)) {
        liveRunCapAdmission.removeWaiter(waiter.runId);
      } else if (waiter.runClass !== "general" || free.general > 0) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Count-and-reserve for one queued run, before it is claimed. Admitted: the
   * result carries the reservation release. Not admitted: the run is
   * recorded as a cap-waiter and stays `queued`, untouched; nothing here reads
   * or writes a running run. A decision that overruns the lock deadline is
   * refused (`timedOut`), stays queued for the next pass and records nothing.
   */
  function admitUnderLiveRunCap(entry: LiveRunCapQueueEntry, cap: EffectiveLiveRunCap) {
    return liveRunCapAdmission.admit({
      entry,
      cap,
      countLive: countLiveRunCapOccupancy,
      countAhead: (free) => countLiveRunCapWaitersAhead(entry, free),
    });
  }

  /**
   * `executeRun` claims a run that is still queued (workspace preparation for
   * a self-declared run). That claim passes the same gate as the claim loop:
   * exempt agents and a cap that is off pass at once; a counted run that does
   * not fit is not claimed. Returns the reservation release, or null when the
   * run must stay queued.
   */
  async function admitDirectClaimUnderLiveRunCap(run: typeof heartbeatRuns.$inferSelect) {
    const noReservation = () => {};
    const agent = await getAgent(run.agentId);
    if (!agent || isLiveRunCapExemptAgent(agent)) return noReservation;
    const cap = await resolveLiveRunCap();
    if (!cap) return noReservation;
    const [entry] = await listLiveRunCapCandidates(eq(heartbeatRuns.id, run.id));
    const admission = await admitUnderLiveRunCap(
      entry ?? { runId: run.id, agentId: run.agentId, runClass: "general", createdAtMs: run.createdAt.getTime() },
      cap,
    );
    return admission.admitted ? admission.release : null;
  }

  /**
   * Drives every agent's queued runs. Cap off: today's query and loop. Cap on:
   * exempt agents first (they never wait on the cap), then counted agents in
   * global admission order (class, then oldest) of their best queued run, so
   * a freed slot reaches the run that has waited longest in the first class.
   */
  async function startQueuedRunsInAdmissionOrder(cutoff: Date | null, retryRefused = false) {
    if (!(await resolveLiveRunCap())) {
      const queuedRuns = await db
        .select({ agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
        .where(
          and(
            eq(heartbeatRuns.status, "queued"),
            eq(companies.status, "active"),
            cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
          ),
        );

      const agentIds = [...new Set(queuedRuns.map((r) => r.agentId))];
      await mapWithConcurrency(agentIds, QUEUED_RUN_RESUME_AGENT_CONCURRENCY, (agentId) =>
        startNextQueuedRunForAgent(agentId, { fromAdmissionDrive: true, retryRefused }));
      return;
    }
    const candidates = await listLiveRunCapCandidates(and(
      eq(heartbeatRuns.status, "queued"),
      sql`exists (select 1 from ${companies} where ${companies.id} = ${heartbeatRuns.companyId} and ${companies.status} = 'active')`,
      cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
    ));
    const exemptAgentIds = candidates.filter((candidate) => candidate.exempt).map((candidate) => candidate.agentId);
    const countedAgentIds = candidates
      .filter((candidate) => !candidate.exempt)
      .sort((left, right) => compareLiveRunCapPrecedence(left, right, Date.now()))
      .map((candidate) => candidate.agentId);
    // Cap admission is a global ordering decision: a later agent must not
    // claim a freed slot while an earlier waiter is still committing.
    for (const agentId of new Set([...exemptAgentIds, ...countedAgentIds])) {
      await startNextQueuedRunForAgent(agentId, { fromAdmissionDrive: true, retryRefused });
    }
  }

  /**
   * A counted run ending frees a slot that may belong to another agent's
   * waiting run, not to the agent that just settled. When cap-waiters exist,
   * run one single-flight pass over the queue in admission order instead of
   * leaving them for the scheduler tick. Tracked so shutdown and tests drain it.
   */
  function scheduleLiveRunCapDrain() {
    if (liveRunCapAdmission.waiterCount() === 0) return;
    const drain = liveRunCapAdmission.scheduleDrain(async () => {
      if ((await getSchedulingSuppression()).suppressed) return;
      const cap = await resolveLiveRunCap();
      if (!cap || liveRunCapAdmission.waiterCount() === 0) return;
      const occupied = (await countLiveRunCapOccupancy()).total + liveRunCapAdmission.inFlight();
      if (occupied >= cap.effectiveCap) return;
      await startQueuedRunsInAdmissionOrder(await getWorktreeExecutionCutoff());
    });
    if (!drain) return;
    const tracked = drain.catch((err) => {
      logger.warn({ err }, "live-run cap drain failed; the scheduler tick retries");
    });
    activeRunExecutionPromises.add(tracked);
    void tracked.finally(() => {
      activeRunExecutionPromises.delete(tracked);
    });
  }

  /**
   * Applies a changed `liveRunCap` setting at once: drops the cached value and
   * drives the queue, so raising the cap (or turning it off) starts waiting
   * work without waiting for the tick. Lowering it starts nothing and touches
   * no running run.
   */
  function applyLiveRunCapSettingChange() {
    invalidateLiveRunCapSettingCache();
    return redriveQueueForLiveRunCap();
  }

  /** Detached, tracked queue drive; used by setting changes and router raises. */
  function redriveQueueForLiveRunCap() {
    const drive = (async () => {
      if ((await getSchedulingSuppression()).suppressed) return;
      await startQueuedRunsInAdmissionOrder(await getWorktreeExecutionCutoff());
    })().catch((err) => {
      logger.warn({ err }, "live-run cap re-drive failed; the scheduler tick retries");
    });
    activeRunExecutionPromises.add(drive);
    void drive.finally(() => {
      activeRunExecutionPromises.delete(drive);
    });
    return drive;
  }

  /** Read-only counts for `GET /instance/live-run-cap`. */
  async function getLiveRunCapStatus() {
    const nowMs = Date.now();
    const cap = await resolveLiveRunCap();
    const router = listLiveRunCapSignals().find((signal) => signal.source === LIVE_RUN_CAP_ROUTER_SIGNAL_SOURCE);
    const cutoff = await getWorktreeExecutionCutoff();
    const queued = (
      await listLiveRunCapCandidates(and(
        eq(heartbeatRuns.status, "queued"),
        sql`exists (select 1 from ${companies} where ${companies.id} = ${heartbeatRuns.companyId} and ${companies.status} = 'active')`,
        cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
      ))
    ).filter((candidate) => !candidate.exempt);
    const waiterIds = new Set(liveRunCapAdmission.listWaiters().map((waiter) => waiter.runId));
    const queuedByClass: Record<LiveRunCapClass, number> = { human_board: 0, review_recovery: 0, general: 0 };
    for (const candidate of queued) queuedByClass[candidate.runClass] += 1;
    return {
      enabled: cap !== null,
      setting: cap?.setting ?? null,
      ceiling: LIVE_RUN_CAP_CEILING,
      floor: LIVE_RUN_CAP_SIGNAL_FLOOR,
      reserved: LIVE_RUN_CAP_RESERVED_SLOTS,
      router: {
        configured: isLiveRunCapRouterConfigured(),
        cap: router?.cap ?? null,
        fresh: router ? isFreshLiveRunCapSignal(router, nowMs) : false,
        ageMs: router ? Math.max(0, nowMs - router.observedAtMs) : null,
      },
      effectiveCap: cap?.effectiveCap ?? null,
      generalCap: cap?.generalCap ?? null,
      liveRuns: (await countLiveRunCapOccupancy()).total,
      admissionsInFlight: liveRunCapAdmission.inFlight(),
      queuedRuns: queued.length,
      queuedByClass,
      waitingOnCap: cap ? queued.filter((candidate) => waiterIds.has(candidate.runId)).length : 0,
    };
  }

  // A lapsed issue-less author whose hold the sweep already released must not
  // keep maxConcurrentRuns=1 from starting the successor. The run stays
  // running until the no-output hard-stop. A silent issue-less run that did
  // not author a card, or that still holds one, still occupies its slot.
  async function countSlotOccupyingRunsForAgent(agentId: string) {
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.status, "running"),
        sql`not ${releasedSilentAuthorDoesNotOccupyDispatchSlot()}`,
      ));
    return Number(count ?? 0);
  }
  type ChatControlRecoveryGateContext = {
    inTransaction: boolean;
    issueOwner?: {
      assigneeAgentId: string | null;
      statusVersion: number;
      executionRunId: string | null;
      checkoutRunId: string | null;
      workspacePendingSelection?: typeof issues.$inferSelect["workspacePendingSelection"];
    };
    lockedRun?: typeof heartbeatRuns.$inferSelect;
    chatControlProfilePatch?: Record<string, unknown>;
  };

  async function withChatControlRecoveryGate(
    run: typeof heartbeatRuns.$inferSelect,
    stage: "claim" | "dispatch",
    onClear: (
      tx: Db,
      gateContext?: ChatControlRecoveryGateContext,
    ) => Promise<typeof heartbeatRuns.$inferSelect | null>,
    nativeRecovery = false,
    gateOptions?: { deferClaimProfilePatch?: boolean },
  ) {
    const issueId = readNonEmptyString(
      parseObject(run.contextSnapshot).issueId,
    );
    if (!issueId || run.invocationSource !== "automation") {
      if (stage === "claim") {
        return db.transaction((tx) => onClear(tx as unknown as Db, { inTransaction: true }));
      }
      return onClear(db, { inTransaction: false });
    }
    await options.beforeChatControlRecoveryCheck?.({
      runId: run.id,
      issueId,
      stage,
    });
    if (stage === "dispatch" && nativeRecovery) {
      // Protected historical/already-admitted owners did not previously take
      // this fence's locks. A fresh exact read keeps unrelated Board contention
      // from turning their recovery into a new admission failure.
      const [current] = await db
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, run.id),
            eq(heartbeatRuns.companyId, run.companyId),
            eq(heartbeatRuns.agentId, run.agentId),
            eq(heartbeatRuns.status, "running"),
          ),
        )
        .limit(1);
      if (
        current &&
        current.wakeupRequestId === run.wakeupRequestId &&
        parseObject(current.contextSnapshot).issueId === issueId
      ) {
        const admission = readChatControlRecoveryAdmission(current);
        const expected = readChatControlRecoveryAdmission(run);
        if (
          expected !== "invalid" &&
          (admission === "admitted" ||
            (admission === "historical" && expected === "historical"))
        )
          return onClear(db, { inTransaction: false });
      }
    }
    let terminal: typeof heartbeatRuns.$inferSelect | null = null;
    try {
      const attempt = () => db.transaction(async (tx) => {
        terminal = null;
        // Same queue-edit lock order, then the close committer's conversation
        // row. NOWAIT releases partial locks on contention. Claim defers to the
        // queue; dispatch retries this transaction before considering failure.
        const [issue] = await tx
          .select({
            id: issues.id,
            assigneeAgentId: issues.assigneeAgentId,
            statusVersion: issues.statusVersion,
            executionRunId: issues.executionRunId,
            checkoutRunId: issues.checkoutRunId,
            workspacePendingSelection: issues.workspacePendingSelection,
          })
          .from(issues)
          .where(
            and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)),
          )
          .for("update", { noWait: true })
          .limit(1);
        if (!issue) return null;
        const [wakeRows, currentRows] = await Promise.all([
          run.wakeupRequestId
            ? tx
                .select()
                .from(agentWakeupRequests)
                .where(
                  and(
                    eq(agentWakeupRequests.id, run.wakeupRequestId),
                    eq(agentWakeupRequests.companyId, run.companyId),
                    eq(agentWakeupRequests.agentId, run.agentId),
                  ),
                )
                .for("update", { noWait: true })
                .limit(1)
            : Promise.resolve([]),
          tx
            .select()
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, run.id),
                eq(heartbeatRuns.companyId, run.companyId),
                eq(heartbeatRuns.agentId, run.agentId),
              ),
            )
            .for("update", { noWait: true })
            .limit(1),
        ]);
        const wake = wakeRows[0] ?? null;
        const current = currentRows[0] ?? null;
        if (
          !current ||
          current.status !== (stage === "claim" ? "queued" : "running")
        )
          return null;
        const admission = readChatControlRecoveryAdmission(current);
        const expectedAdmission = readChatControlRecoveryAdmission(run);
        const admissionLost =
          expectedAdmission !== "historical" && admission === "historical";
        if (
          stage === "dispatch" &&
          nativeRecovery &&
          !admissionLost &&
          (admission === "historical" || admission === "admitted")
        )
          return onClear(tx as unknown as Db, {
            inTransaction: true,
            issueOwner: issue,
            lockedRun: current,
          });
        // A new warm child can inherit a prior runner's PID during preparation.
        // Those fields do not prove this run's turn was dispatched.
        // Exact admitted/historical recovery retains its existing ownership;
        // a marked, unadmitted bootstrap must earn admission even after crash.
        const proof =
          admission === "invalid" || admissionLost
            ? { kind: "unresolved" as const }
            : await readChatControlRecoveryStop(
                tx as unknown as Db,
                {
                  companyId: run.companyId,
                  issueId,
                  agentId: run.agentId,
                  sourceRunId: run.id,
                },
                true,
                {
                  lockedInTransaction: true,
                  run: current,
                  wake: wake ?? undefined,
                },
              );
        if (proof.kind === "clear") {
          const chatControlProfilePatch =
            stage === "claim" || admission === "required"
              ? {
                  [CHAT_CONTROL_RECOVERY_ADMISSION_KEY]:
                    chatControlRecoveryAdmission(
                      current,
                      stage === "dispatch"
                        ? "admitted"
                        : admission === "admitted"
                          ? "admitted"
                          : "required",
                    ),
                }
              : undefined;
          const deferPatch = Boolean(
            stage === "claim" && gateOptions?.deferClaimProfilePatch,
          );
          if (chatControlProfilePatch && !deferPatch)
            await tx
              .update(heartbeatRuns)
              .set({
                runnerProfileJson: {
                  ...parseObject(current.runnerProfileJson),
                  ...chatControlProfilePatch,
                },
                updatedAt: new Date(),
              })
              .where(eq(heartbeatRuns.id, current.id));
          return onClear(tx as unknown as Db, {
            inTransaction: true,
            issueOwner: issue,
            lockedRun: current,
            ...(deferPatch && chatControlProfilePatch ? { chatControlProfilePatch } : {}),
          });
        }
        if (proof.kind === "unresolved" && stage === "claim") return null;
        const now = new Date();
        const stopped = proof.kind === "stopped";
        const code = stopped
          ? CHAT_CONTROL_RECOVERY_STOP_CODE
          : CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE;
        const error = stopped
          ? "Automatic continuation stopped by the committed chat conversation close. Send a new request in chat or on the task to start fresh work."
          : "Automatic continuation source could not be verified before provider admission. Review the task and send a fresh request; this attempt will not automatically retry.";
        await notifyChatRunMilestones(tx, { companyId: current.companyId, issueId });
        await notifyInstructionCollection(tx, { companyId: current.companyId, runId: current.id });
        await notifyExternalAgentSettlement(tx, { companyId: current.companyId, runId: current.id });
        await notifyCancelledWorkspacePreservation(tx, { companyId: current.companyId, runId: current.id });
        await notifyExecutionRunWork(tx, { companyId: current.companyId, agentId: current.agentId, runId: current.id });
        await notifyUnsafeWorkspaceExportRunChange(tx, current);
        [terminal] = await tx
          .update(heartbeatRuns)
          .set({
            status: stopped ? "cancelled" : "failed",
            errorCode: code,
            error,
            finishedAt: now,
            resultJson: {
              ...parseObject(current.resultJson),
              automaticRecovery: {
                code,
                providerDispatched: false,
                ...(stopped
                  ? {
                      sourceRunId: proof.sourceRunId,
                      conversationId: proof.conversationId,
                      publicationId: proof.publicationId,
                    }
                  : {}),
              },
            },
            updatedAt: now,
          })
          .where(
            and(
              eq(heartbeatRuns.id, current.id),
              eq(heartbeatRuns.status, current.status),
            ),
          )
          .returning();
        if (!terminal) return null;
        if (current.wakeupRequestId)
          await tx
            .update(agentWakeupRequests)
            .set({
              status: stopped ? "skipped" : "failed",
              error,
              finishedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(agentWakeupRequests.id, current.wakeupRequestId),
                eq(agentWakeupRequests.companyId, current.companyId),
                eq(agentWakeupRequests.agentId, current.agentId),
                eq(agentWakeupRequests.runId, current.id),
                ne(agentWakeupRequests.status, "cancelled"),
              ),
            );
        await tx
          .update(issues)
          .set({
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(issues.companyId, current.companyId),
              eq(issues.id, issueId),
              eq(issues.executionRunId, current.id),
            ),
          );
        return null;
      });
      const result = stage === "dispatch"
        ? await retryChatControlAdmission(attempt)
        : await attempt();
      if (terminal) {
        const settled = terminal as typeof heartbeatRuns.$inferSelect;
        publishLiveEvent({
          companyId: settled.companyId,
          type: "heartbeat.run.status",
          payload: {
            runId: settled.id,
            agentId: settled.agentId,
            status: settled.status,
            errorCode: settled.errorCode,
            error: settled.error,
          },
        });
        publishRunLifecyclePluginEvent(settled);
        if (stage === "dispatch")
          await finalizeAgentStatus(settled.agentId, "cancelled");
      }
      return result;
    } catch (error) {
      if (!isExternalChatWaitAuthorizationContention(error)) throw error;
      if (stage === "dispatch") {
        // No effect was admitted. Let the existing setup-failure path settle
        // this attempt distinctly; it must not become a successful close.
        throw new ChatControlRecoveryUnresolvedError();
      }
      return null;
    }
  }

  /**
   * The run of `run.agentId` that is already executing `issueId`, if any.
   *
   * Only `running` counts. A sibling that is merely `queued` or
   * `scheduled_retry` is not executing anything, and treating it as a holder
   * would deadlock two queued runs against each other with no tie-break — each
   * would defer to the other and neither would ever start. `startNextQueuedRunForAgent`
   * claims sequentially under `withAgentStartLock`, so the first of a pair is
   * already `running` in the database by the time the second is evaluated here.
   */
  async function findRunningIssueRunForAgent(
    run: typeof heartbeatRuns.$inferSelect,
    issueId: string,
  ) {
    return db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        startedAt: heartbeatRuns.startedAt,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, run.companyId),
        eq(heartbeatRuns.agentId, run.agentId),
        eq(heartbeatRuns.status, "running"),
        sql`${heartbeatRuns.id} <> ${run.id}`,
        sql`(
          ${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}
          or ${heartbeatRuns.contextSnapshot} ->> 'taskId' = ${issueId}
        )`,
      ))
      .orderBy(asc(heartbeatRuns.startedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  /**
   * Leaves one board-visible record per (deferred run, holder) pair. The
   * dispatcher re-evaluates a held run on every sweep, so the existence check
   * is what keeps a long-running holder from writing a fresh row each time.
   */
  async function recordConcurrentRunDeferral(
    run: typeof heartbeatRuns.$inferSelect,
    issueId: string,
    holder: { id: string; status: string; startedAt: Date | null },
  ) {
    const alreadyRecorded = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, run.companyId),
        eq(activityLog.action, "issue.concurrent_run_deferred"),
        eq(activityLog.entityType, "heartbeat_run"),
        eq(activityLog.entityId, run.id),
        sql`${activityLog.details} ->> 'holderRunId' = ${holder.id}`,
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (alreadyRecorded) return;

    await logActivity(db, {
      companyId: run.companyId,
      actorType: "system",
      actorId: "heartbeat",
      agentId: run.agentId,
      runId: run.id,
      action: "issue.concurrent_run_deferred",
      entityType: "heartbeat_run",
      entityId: run.id,
      issueId,
      details: {
        issueId,
        deferredRunId: run.id,
        holderRunId: holder.id,
        holderStatus: holder.status,
        holderStartedAt: holder.startedAt ? new Date(holder.startedAt).toISOString() : null,
      },
    });
  }

  // SUP-24883: an atomic-claim stale return leaves the run queued with no other
  // trace, so a gate that never clears looks like a run nobody dispatches.
  // Record the reason once per run; the scheduler retries the claim every tick.
  async function recordAtomicClaimStale(
    run: typeof heartbeatRuns.$inferSelect,
    issueId: string | null,
    reason: AtomicClaimStaleReason,
  ) {
    logger.warn(
      { runId: run.id, issueId, claimStaleReason: reason },
      "claimQueuedRun: atomic claim left the run queued",
    );
    // A missing run has no row to attach an event to; a run another claimer
    // already took is a routine race, not a stuck gate.
    if (reason === "run_not_found" || reason === "run_not_queued") return;
    const alreadyRecorded = await db
      .select({ id: heartbeatRunEvents.id })
      .from(heartbeatRunEvents)
      .where(and(
        eq(heartbeatRunEvents.companyId, run.companyId),
        eq(heartbeatRunEvents.runId, run.id),
        sql`${heartbeatRunEvents.payload} ->> 'claimStaleReason' = ${reason}`,
      ))
      .limit(1)
      .then((rows) => rows.length > 0);
    if (alreadyRecorded) return;
    await appendRunEvent(run, {
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: ATOMIC_CLAIM_STALE_MESSAGES[reason],
      payload: { claimStaleReason: reason, issueId },
    });
  }

  // Run admission can close (SIGTERM drain, or the hand-over yield) while
  // claimQueuedRun awaits its checks, after its first admission check passed.
  // Checked again inside the claim's transaction, right after the write that
  // moves the run to running: throwing rolls the whole claim back, so the run,
  // its wake and the task's execution lock stay exactly as they were, queued
  // for the serving server.
  function confirmRunAdmissionStillOpen(claimedRun: unknown) {
    if (claimedRun && isRunAdmissionClosed()) throw new RunAdmissionClosedDuringClaim();
  }

  const CLOSED_TASK_CONTINUATION = { error: "The task was closed before this continuation started.",
    errorCode: "issue_closed_before_start" };
  const RECOVERY_NO_LONGER_NEEDED = { error: "The task no longer needed this recovery run when its turn came.",
    errorCode: "recovery_no_longer_needed" };

  /**
   * A system recovery run waits behind people's work, so by its turn the task
   * may have moved on. It is still needed only while its agent still owns the
   * task and no other run continues it: none started after it was queued,
   * none running, and no queued non-recovery run (a person's or an
   * assignment's). Of two queued recovery runs for one task, the newer one stays.
   */
  async function recoveryRunNoLongerNeeded(run: typeof heartbeatRuns.$inferSelect, issueId: string,
    task: { assigneeAgentId: string | null }) {
    if (run.wakeupRequestId) {
      const [request] = await db.select({ actor: agentWakeupRequests.requestedByActorType }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.id, run.wakeupRequestId)));
      // A person asked for this one (a board restore): it is theirs to keep.
      if (request?.actor === "user") return false;
    }
    if (task.assigneeAgentId !== run.agentId) return true;
    const recoveryReasons = sql.join([...RECOVERY_WAKE_REASONS].map(reason => sql`${reason}`), sql`, `);
    // The run it recovers is never newer work, whatever the two rows' timestamps say.
    const notOwnRuns = [run.id, run.retryOfRunId, readNonEmptyString(parseObject(run.contextSnapshot).previousRunId)]
      .filter((id): id is string => Boolean(id && isUuidLike(id)));
    const [other] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, run.companyId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
      notInArray(heartbeatRuns.id, notOwnRuns),
      or(
        // Ran after this one was queued: the task already continued.
        gt(heartbeatRuns.startedAt, run.createdAt),
        eq(heartbeatRuns.status, "running"),
        and(eq(heartbeatRuns.status, "queued"), or(
          sql`coalesce(${heartbeatRuns.contextSnapshot}->>'wakeReason', '') not in (${recoveryReasons})`,
          gt(heartbeatRuns.createdAt, run.createdAt))),
      ),
    )).limit(1);
    return Boolean(other);
  }

  /** System continuations that only make sense for an open task. */
  const SYSTEM_CONTINUATION_WAKE_REASONS = new Set(["issue_recovery_action_restored", "issue_continuation_needed",
    "issue_assignment_recovery", ISSUE_BLOCKER_STALLED_WAKE_REASON, "issue_children_completed"]);

  /**
   * Cancels a system continuation whose task closed while it was queued,
   * unless it carries a person's message that no run of this agent has
   * received yet (admission can attach deferred comments to a queued system
   * continuation without changing its wake reason). Its wake and run are
   * locked in the order admission's coalescing uses while the message check
   * reads them. The cancel itself goes through the run lifecycle's
   * compare-and-set, so it saves the same never-started proof as every other
   * queued-run cancel (task release needs it to promote messages saved behind
   * this run), and it is fenced on the row version the check saw: a message
   * attached after the check changes the run, the cancel matches nothing, and
   * the check runs again.
   */
  async function cancelClosedTaskContinuation(run: typeof heartbeatRuns.$inferSelect, issueId: string,
    outcome: { error: string; errorCode: string } = CLOSED_TASK_CONTINUATION) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const decision = await checkClosedTaskContinuation(run, issueId);
      if (decision.kind !== "cancel") return decision;
      const write = await setRunStatusFromLive(run.id, "cancelled", ["queued"], {
        finishedAt: new Date(), ...outcome,
      }, undefined, sql`${heartbeatRuns}.xmin::text = ${decision.rowVersion}`);
      if (write.updated && write.run) return { kind: "cancelled" as const, run: write.run };
      if (write.run?.status !== "queued") return { kind: "not_queued" as const };
    }
    // Still changing under us: leave it queued; the next dispatch pass checks again.
    return { kind: "still_queued" as const };
  }

  async function checkClosedTaskContinuation(run: typeof heartbeatRuns.$inferSelect, issueId: string) {
    return db.transaction(async (tx) => {
      if (run.wakeupRequestId) await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, run.companyId),
      )).for("update");
      const [locked] = await tx.select({ run: heartbeatRuns, rowVersion: sql<string>`${heartbeatRuns}.xmin::text` })
        .from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.status, "queued"),
        )).for("update");
      if (!locked) return { kind: "not_queued" as const };
      const current = locked.run;
      const context = parseObject(current.contextSnapshot);
      const commentIds = [...new Set([...extractWakeCommentIds(context), ...queuedCommentIdsFromRunContext(context),
        readNonEmptyString(context.wakeCommentId), readNonEmptyString(context.commentId)]
        .filter((id): id is string => Boolean(id)))];
      if (commentIds.length > 0) {
        const personComments = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
          eq(issueComments.companyId, current.companyId), eq(issueComments.issueId, issueId),
          inArray(issueComments.id, commentIds), eq(issueComments.authorType, "user"),
          isNull(issueComments.createdByRunId), isNull(issueComments.deletedAt)));
        const delivered = await deliveredQueuedCommentIds(tx as unknown as Db, { companyId: current.companyId, issueId,
          agentId: current.agentId, commentIds: personComments.map(comment => comment.id) });
        if (personComments.some(comment => !delivered.has(comment.id))) return { kind: "carries_person_message" as const };
      }
      return { kind: "cancel" as const, rowVersion: locked.rowVersion };
    });
  }

  async function claimQueuedRun(
    run: typeof heartbeatRuns.$inferSelect,
    companyAgents?: AgentOrgRow[],
    deferredPostCommitEffects?: WakeQueuePostCommitEffect[],
    deferredCancellations?: Array<() => Promise<void>>,
    slots?: { full: boolean },
    prefetched?: {
      agent?: typeof agents.$inferSelect;
    },
  ) {
    if (run.status !== "queued") return run;
    const claimStartMs = Date.now();
    const runCreatedAtMs = new Date(run.createdAt).getTime();
    const runnableSinceMs = run.scheduledRetryAt
      ? Math.max(runCreatedAtMs, new Date(run.scheduledRetryAt).getTime())
      : runCreatedAtMs;
    const queueWaitBeforeClaimMs = Math.max(0, claimStartMs - runnableSinceMs);
    const runAgeBeforeClaimMs = Math.max(0, claimStartMs - runCreatedAtMs);
    // Every start path ends here (dispatch passes, executeRun of a queued run,
    // a delivered continuation). A server whose run admission is closed (it
    // received SIGTERM and is draining) or that yields new starts to a
    // replacement already dispatching leaves the run queued for that server:
    // anything it started now would be cut off by its own exit.
    const refreshing = refreshRunAdmission();
    if (refreshing) await refreshing;
    if (isRunAdmissionClosed()) return null;
    // A system continuation queued while its task was open has nothing left to
    // do once another run finished or cancelled the task before this one
    // started. A person's message on a done task is not one of these reasons.
    const runContext = parseObject(run.contextSnapshot);
    const systemContinuationReason = readNonEmptyString(runContext.wakeReason);
    const continuedIssueId = readNonEmptyString(runContext.issueId);
    if (systemContinuationReason === ONBOARDING_CHAT_GREETING_REASON && !run.startedAt) {
      const [chat] = continuedIssueId ? await db.select().from(issues)
        .where(and(eq(issues.companyId, run.companyId), eq(issues.id, continuedIssueId))) : [];
      if (!chat || !(await onboardingGreetingNeeded(db, chat))) {
        const errorCode = "onboarding_welcome_superseded";
        const cancelled = await cancelRunIfStillQueued(run.id, { finishedAt: new Date(), errorCode,
          error: "The conversation no longer needs an opening welcome." });
        if (cancelled) {
          await setWakeupStatus(run.wakeupRequestId, "skipped", { finishedAt: cancelled.finishedAt!, error: errorCode });
          await releaseIssueExecutionAndPromote(cancelled, { suppressImmediateRecovery: true, deferredPostCommitEffects });
        }
        return null;
      }
    }
    if (systemContinuationReason && SYSTEM_CONTINUATION_WAKE_REASONS.has(systemContinuationReason) && continuedIssueId
      && runContext.onboardingCompletion !== true) {
      const [target] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
        .where(and(eq(issues.companyId, run.companyId), eq(issues.id, continuedIssueId)));
      const closedTask = Boolean(target && ["done", "cancelled"].includes(target.status));
      // Dropped quietly: the run is cancelled before it started and its wake is
      // skipped, the same as a continuation whose task closed. Nothing failed.
      const outcome = closedTask ? CLOSED_TASK_CONTINUATION
        : target && RECOVERY_WAKE_REASONS.has(systemContinuationReason)
          && await recoveryRunNoLongerNeeded(run, continuedIssueId, target) ? RECOVERY_NO_LONGER_NEEDED : null;
      if (outcome) {
        const closed = await cancelClosedTaskContinuation(run, continuedIssueId, outcome);
        if (closed.kind === "cancelled") {
          const cancelled = closed.run;
          await setWakeupStatus(run.wakeupRequestId, "skipped", { finishedAt: cancelled.finishedAt ?? new Date(), error: outcome.errorCode });
          await releaseIssueExecutionAndPromote(cancelled, { suppressImmediateRecovery: true, deferredPostCommitEffects });
        }
        // A person's undelivered message rides on this run: it runs as their
        // follow-up, which may reopen the task through the normal path.
        if (closed.kind !== "carries_person_message") return null;
      }
    }
    // A delivered case handoff is executable only at the case's current version.
    // Cancel a superseded queued wake before any interaction or adapter work.
    if (run.wakeupRequestId) {
      const [handoff] = await db.select({ version: caseHandoffs.version, currentVersion: cases.handoffVersion })
        .from(caseHandoffs)
        .innerJoin(cases, and(eq(cases.id, caseHandoffs.caseId), eq(cases.companyId, caseHandoffs.companyId)))
        .where(and(
          eq(caseHandoffs.companyId, run.companyId),
          eq(caseHandoffs.wakeupRequestId, run.wakeupRequestId),
          eq(caseHandoffs.toAgentId, run.agentId),
        ))
        .limit(1);
      if (handoff && handoff.version !== handoff.currentVersion) {
        const errorCode = "case_handoff_superseded";
        const cancelled = await cancelRunIfStillQueued(run.id, {
          finishedAt: new Date(), errorCode, error: "The case handoff was superseded before execution.",
        });
        if (cancelled) {
          await setWakeupStatus(run.wakeupRequestId, "skipped", { finishedAt: cancelled.finishedAt!, error: errorCode });
          await appendRunEvent(cancelled, { eventType: "lifecycle", stream: "system", level: "warn",
            message: "Queued case handoff was superseded.", payload: { code: errorCode } });
          await db.transaction(async (tx) => notifyChatRunMilestones(tx, {
            companyId: cancelled.companyId,
            runId: cancelled.id,
            issueId: cancelled.issueId ?? continuedIssueId ?? undefined,
          }));
          await releaseIssueExecutionAndPromote(cancelled, { suppressImmediateRecovery: true, deferredPostCommitEffects });
        }
        return null;
      }
    }
    // Overlap interaction recheck with independent read-only agent/budget checks
    // (Batch 1) in a single wave, then evaluate interaction recheck and Batch 1
    // gates in their exact original order before running Batch 2 issue-level gates.
    const initialContext = parseObject(run.contextSnapshot);
    const initialIssueId = readNonEmptyString(initialContext.issueId);
    const initialProjectId = readNonEmptyString(initialContext.projectId);
    const prefetchedAgent = prefetched?.agent ?? null;
    const prefetchedPolicy = prefetchedAgent ? parseHeartbeatPolicy(prefetchedAgent) : null;
    const prefetchedHasDailyCap = Boolean(
      prefetchedPolicy &&
      ((prefetchedPolicy.maxDailyRuns ?? 0) > 0 || (prefetchedPolicy.maxDailyCostCents ?? 0) > 0),
    );
    const prefetchedCleanupChecked = Boolean(initialIssueId && !run.startedAt && prefetchedAgent);
    const prefetchedPauseHoldChecked = Boolean(initialIssueId && prefetchedAgent && !prefetchedHasDailyCap);
    const batch1StartMs = Date.now();
    const [
      interactionDeliveryResult,
      agentResult,
      slackMentionResult,
      invokabilityResult,
      externalBotResult,
      budgetBlockResult,
      dailyCapBlockResult,
      prefetchedSettlingOwnerResult,
      prefetchedCleanupBlockResult,
      prefetchedActivePauseHoldResult,
      prefetchedDependencyReadinessResult,
      prefetchedIssueContextResult,
    ] = await Promise.allSettled([
      recheckQueuedRunInteractions(db, run).catch((err) => {
        logger.warn({ err, runId: run.id }, "queued run interaction recheck failed; leaving run queued");
        return null;
      }),
      prefetchedAgent ? Promise.resolve(prefetchedAgent) : getAgent(run.agentId),
      !run.startedAt ? slackMentionAllowsRunStart(db, run) : Promise.resolve(true),
      prefetchedAgent
        ? companyAgents
          ? Promise.resolve(evaluateAgentInvokability(toAgentOrgRow(prefetchedAgent), companyAgents))
          : getAgentInvokability(prefetchedAgent)
        : Promise.resolve(undefined),
      prefetchedAgent && !run.startedAt ? canStartNewExternalBotWork(prefetchedAgent) : Promise.resolve(undefined),
      prefetchedAgent
        ? budgets.getInvocationBlock(run.companyId, run.agentId, { issueId: initialIssueId, projectId: initialProjectId })
        : Promise.resolve(undefined),
      prefetchedAgent
        ? getHeartbeatDailyCapBlock(prefetchedAgent, prefetchedPolicy!, {
            excludeRunId: run.id,
            checkRunCap: true,
            checkCostCap: true,
          })
        : Promise.resolve(undefined),
      initialIssueId && activeRunExecutions.size > 0
        ? db
            .select({ id: heartbeatRuns.id })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, run.companyId),
                or(
                  eq(heartbeatRuns.agentId, run.agentId),
                  inArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES]),
                ),
                eq(heartbeatRuns.runtimeMode, "native"),
                inArray(heartbeatRuns.id, [...activeRunExecutions]),
                sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${initialIssueId}`,
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      prefetchedCleanupChecked && prefetchedAgent!.adapterType === "paperclip_runner"
        ? nativeCleanupHoldsAdmission(db, { companyId: run.companyId, issueId: initialIssueId! })
        : Promise.resolve(null),
      prefetchedPauseHoldChecked ? treeControlSvc.getActivePauseHoldGate(run.companyId, initialIssueId!) : Promise.resolve(null),
      initialIssueId ? issuesSvc.listDependencyReadiness(run.companyId, [initialIssueId]) : Promise.resolve(null),
      initialIssueId ? getIssueExecutionContext(run.companyId, initialIssueId) : Promise.resolve(null),
    ]);

    if (interactionDeliveryResult.status === "rejected") throw interactionDeliveryResult.reason;
    const interactionDelivery = interactionDeliveryResult.value;
    if (!interactionDelivery) return null;
    if (interactionDelivery.run.status !== "queued") return null;
    run = { ...run, contextSnapshot: interactionDelivery.run.contextSnapshot,
      resultJson: interactionDelivery.run.resultJson, updatedAt: interactionDelivery.run.updatedAt };
    if (interactionDelivery.denied) {
      const cancelled = await cancelRunIfStillQueued(run.id, {
        finishedAt: new Date(), error: "Queued agent input is no longer permitted.",
        errorCode: INTERACTION_DELIVERY_DENIED,
      });
      if (cancelled) {
        await setWakeupStatus(run.wakeupRequestId, "skipped", { finishedAt: new Date(), error: INTERACTION_DELIVERY_DENIED });
        await appendRunEvent(cancelled, { eventType: "lifecycle", stream: "system", level: "warn",
          message: "Queued agent input was refused after its interaction permission changed.", payload: { code: INTERACTION_DELIVERY_DENIED, denials: interactionDelivery.denials } });
        await releaseIssueExecutionAndPromote(cancelled, { suppressImmediateRecovery: true, deferredPostCommitEffects });
      }
      return null;
    }

    if (agentResult.status === "rejected") throw agentResult.reason;
    const agent = agentResult.value;
    const context = parseObject(run.contextSnapshot);
    const issueId = readNonEmptyString(context.issueId);
    const projectId = readNonEmptyString(context.projectId);

    if (slackMentionResult.status === "rejected") throw slackMentionResult.reason;
    const slackMentionAllowed = slackMentionResult.value;
    if (invokabilityResult.status === "rejected") throw invokabilityResult.reason;
    if (externalBotResult.status === "rejected") throw externalBotResult.reason;
    if (budgetBlockResult.status === "rejected") throw budgetBlockResult.reason;
    if (dailyCapBlockResult.status === "rejected") throw dailyCapBlockResult.reason;

    const needsAgentDependentReads = !prefetchedAgent && Boolean(agent);
    const [
      invokability,
      externalBotAllowed,
      budgetBlock,
      dailyCapBlock,
    ] = needsAgentDependentReads
      ? await Promise.all([
          companyAgents
            ? Promise.resolve(evaluateAgentInvokability(toAgentOrgRow(agent!), companyAgents))
            : getAgentInvokability(agent!),
          !run.startedAt ? canStartNewExternalBotWork(agent!) : Promise.resolve(true),
          budgets.getInvocationBlock(run.companyId, run.agentId, { issueId, projectId }),
          getHeartbeatDailyCapBlock(agent!, parseHeartbeatPolicy(agent!), {
            excludeRunId: run.id,
            checkRunCap: true,
            checkCostCap: true,
          }),
        ])
      : [
          invokabilityResult.value ?? null,
          externalBotResult.value ?? true,
          budgetBlockResult.value ?? null,
          dailyCapBlockResult.value ?? null,
        ];

    // Claim is the first execution boundary. startedAt survives same-run
    // retries; restart recovery may also enter executeRun already running.
    // Neither may reinterpret an admitted, already-started message as new work.
    if (!run.startedAt && !slackMentionAllowed) {
      const now = new Date();
      const reason = "Message did not @mention the bot";
      // This runs under the agent start lock. Do not use cancelRunInternal,
      // which recursively starts the next run and reacquires that lock.
      const cancelled = await cancelRunIfStillQueued(run.id, {
        finishedAt: now,
        error: reason,
        errorCode: "chat_mention_required",
      });
      if (cancelled) {
        await setWakeupStatus(run.wakeupRequestId, "skipped", { finishedAt: now, error: reason });
        await appendRunEvent(cancelled, {
          eventType: "lifecycle", stream: "system", level: "warn", message: reason,
        });
        await releaseIssueExecutionAndPromote(cancelled, {
          suppressImmediateRecovery: true, deferredPostCommitEffects,
        });
      }
      return null;
    }

    if (!agent) {
      await cancelRunInternal(
        run.id,
        "Cancelled because the agent no longer exists",
      );
      return null;
    }
    // Keep accepted work in the durable queue until setup completes.
    if (isAgentAwaitingSetup(agent)) return null;
    if (!invokability || !invokability.invokable) {
      await cancelRunInternal(
        run.id,
        `Cancelled because the agent is not invokable: ${invokability?.reason ?? "unknown"}`,
      );
      return null;
    }
    if (!run.startedAt && !externalBotAllowed) return null;

    if (budgetBlock) {
      // A temporary hold (accounting that is still settling) only delays
      // accepted work. Cancelling the unstarted run would drop the user's
      // message, Retry, or recovery it carries; keep it queued. Settling
      // accounting re-notifies run dispatch. A reached hard stop is the board's.
      if (!run.startedAt && !(await isBoardOwnedBudgetBlock(db, run.companyId, budgetBlock))) {
        logger.info({ runId: run.id, agentId: run.agentId, companyId: run.companyId, reason: "budget_hold_settling",
          scopeType: budgetBlock.scopeType }, "claimQueuedRun: queued run kept queued behind a temporary budget hold");
        return null;
      }
      // Record which budget stops this queued run, so Raise budget and resume
      // continues it (budget-resume-continuation.ts). Saved before the cancel
      // so a crash between them cannot lose it; the resume matches it only
      // against a recorded cancellation with this same reason.
      const budgetAdmissionStop = { scopeType: budgetBlock.scopeType, scopeId: budgetBlock.scopeId,
        reason: budgetBlock.reason.slice(0, 512) };
      const stamped = await db.transaction(async tx => {
        // The same commit touches the scope's open incident. A Raise budget
        // and resume whose repeatable-read snapshot predates this commit then
        // conflicts on that row and retries, so its resume sees the stamp
        // (a still-queued stamped run is claimed and waits for this cancel).
        const open = await tx.update(budgetIncidents).set({ updatedAt: new Date() }).where(and(
          eq(budgetIncidents.companyId, run.companyId), eq(budgetIncidents.scopeType, budgetBlock.scopeType),
          eq(budgetIncidents.scopeId, budgetBlock.scopeId), eq(budgetIncidents.status, "open")))
          .returning({ id: budgetIncidents.id });
        if (!open.length) return false;
        await tx.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb)
          || jsonb_build_object('budgetAdmissionStop', jsonb_build_object('scopeType', ${budgetAdmissionStop.scopeType}::text,
            'scopeId', ${budgetAdmissionStop.scopeId}::text, 'reason', ${budgetAdmissionStop.reason}::text))` })
          .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, run.status)));
        return true;
      });
      if (!stamped) {
        // No open incident: a resume may have just closed it and raised the
        // budget. Read the block again; resumed work stays queued.
        const current = await budgets.getInvocationBlock(run.companyId, run.agentId, {
          issueId, projectId });
        if (!current) return null;
        if (!run.startedAt && !(await isBoardOwnedBudgetBlock(db, run.companyId, current))) return null;
        await cancelRunInternal(run.id, current.reason);
        return null;
      }
      await cancelRunInternal(run.id, budgetBlock.reason, { resultJson: { budgetAdmissionStop } });
      return null;
    }

    if (dailyCapBlock) {
      await cancelQueuedRunForHeartbeatDailyCap(run, dailyCapBlock);
      return null;
    }

    const batch1Ms = Date.now() - batch1StartMs;
    const batch2StartMs = Date.now();
    const reusePrefetchedIssueReads = Boolean(issueId && issueId === initialIssueId);
    const prefetchedIssueGatesClear = Boolean(
      reusePrefetchedIssueReads &&
      prefetchedCleanupChecked &&
      prefetchedPauseHoldChecked &&
      prefetchedSettlingOwnerResult.status === "fulfilled" &&
      !prefetchedSettlingOwnerResult.value &&
      prefetchedCleanupBlockResult.status === "fulfilled" &&
      !prefetchedCleanupBlockResult.value &&
      prefetchedActivePauseHoldResult.status === "fulfilled" &&
      !prefetchedActivePauseHoldResult.value &&
      prefetchedDependencyReadinessResult.status === "fulfilled" &&
      (prefetchedDependencyReadinessResult.value?.get(issueId!)?.unresolvedBlockerCount ?? 0) === 0 &&
      prefetchedIssueContextResult.status === "fulfilled",
    );
    const runRecordAttempt = () =>
      budgets.recordRunAttempt
        ? budgets.recordRunAttempt(run.companyId, {
            agentId: run.agentId,
            projectId,
            heartbeatRunId: run.id,
            triggerKind: classifyRunAttemptTrigger({
              invocationSource: run.invocationSource,
              triggerDetail: run.triggerDetail,
              isRetry: run.status === "scheduled_retry" || Boolean(context.retryOfRunId),
            }),
          })
        : Promise.resolve(null);
    let batch2Ms: number;
    let stalenessMs: number;
    let stalenessResult: PromiseSettledResult<Awaited<ReturnType<typeof runDispatch.cancelStaleQueuedRun>> | null>;
    let responsibleUserIdResult: PromiseSettledResult<string | null>;
    const retryTaskKey = runTaskKey(run);
    if (prefetchedIssueGatesClear) {
      const prefetchedIssueContext = prefetchedIssueContextResult.status === "fulfilled"
        ? prefetchedIssueContextResult.value
        : null;
      const [attemptResultOutcome, overlappedStalenessResult, overlappedResponsibleUserIdResult] =
        await Promise.allSettled([
          runRecordAttempt(),
          issueId
            ? runDispatch.cancelStaleQueuedRun({
                runId: run.id,
                companyId: run.companyId,
                expectedStatus: "queued",
                issueId,
                skipQueueAgeExpiry: true,
              })
            : Promise.resolve(null),
          resolveResponsibleUserIdForRun({
            run,
            contextSnapshot: context,
            issueContext: prefetchedIssueContext,
            routineEnvContext: {
              routineId: null,
              env: null,
              responsibleUserId: null,
            },
          }),
        ]);
      batch2Ms = 0;
      stalenessMs = Date.now() - batch2StartMs;
      const settleCommittedStaleness = async () => {
        if (
          overlappedStalenessResult.status !== "fulfilled" ||
          !overlappedStalenessResult.value ||
          (overlappedStalenessResult.value.outcome !== "cancelled" &&
            overlappedStalenessResult.value.outcome !== "deferred")
        ) {
          return false;
        }
        applyRunDispatchPostCommitEffects(overlappedStalenessResult.value.postCommitEffects);
        if (
          overlappedStalenessResult.value.outcome === "cancelled" &&
          overlappedStalenessResult.value.errorCode !== "execution_reconciliation_required"
        ) {
          await releaseIssueExecutionAndPromote(run, { suppressImmediateRecovery: true, deferredPostCommitEffects }).catch((err) => {
            logger.warn({ err, runId: run.id, issueId }, "claimQueuedRun: new owner's wake will be promoted by recovery");
          });
        }
        return true;
      };
      if (attemptResultOutcome.status === "rejected") {
        await settleCommittedStaleness();
        throw attemptResultOutcome.reason;
      }
      const attemptResult = attemptResultOutcome.value;
      if (attemptResult && !attemptResult.allowed && attemptResult.block) {
        if (await settleCommittedStaleness()) {
          return null;
        }
        await cancelRunInternal(run.id, attemptResult.block.reason, {
          resultJson: {
            budgetAdmissionStop: {
              scopeType: attemptResult.block.scopeType,
              scopeId: attemptResult.block.scopeId,
              reason: attemptResult.block.reason.slice(0, 512),
            },
          },
        });
        return null;
      }
      stalenessResult = overlappedStalenessResult;
      responsibleUserIdResult = overlappedResponsibleUserIdResult;
    } else {
      const [
        attemptResultOutcome,
        settlingOwnerOutcome,
        cleanupBlockOutcome,
        activePauseHoldOutcome,
        dependencyReadinessOutcome,
        issueContextOutcome,
      ] = await Promise.allSettled([
        runRecordAttempt(),
        reusePrefetchedIssueReads
          ? (prefetchedSettlingOwnerResult.status === "fulfilled"
              ? Promise.resolve(prefetchedSettlingOwnerResult.value)
              : Promise.reject(prefetchedSettlingOwnerResult.reason))
          : issueId && activeRunExecutions.size > 0
            ? db
                .select({ id: heartbeatRuns.id })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.companyId, run.companyId),
                    or(
                      eq(heartbeatRuns.agentId, run.agentId),
                      inArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES]),
                    ),
                    eq(heartbeatRuns.runtimeMode, "native"),
                    inArray(heartbeatRuns.id, [...activeRunExecutions]),
                    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
                  ),
                )
                .limit(1)
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
        reusePrefetchedIssueReads && prefetchedCleanupChecked
          ? (prefetchedCleanupBlockResult.status === "fulfilled"
              ? Promise.resolve(prefetchedCleanupBlockResult.value)
              : Promise.reject(prefetchedCleanupBlockResult.reason))
          : issueId && !run.startedAt && agent.adapterType === "paperclip_runner"
            ? nativeCleanupHoldsAdmission(db, { companyId: run.companyId, issueId })
            : Promise.resolve(null),
        reusePrefetchedIssueReads && prefetchedPauseHoldChecked
          ? (prefetchedActivePauseHoldResult.status === "fulfilled"
              ? Promise.resolve(prefetchedActivePauseHoldResult.value)
              : Promise.reject(prefetchedActivePauseHoldResult.reason))
          : issueId ? treeControlSvc.getActivePauseHoldGate(run.companyId, issueId) : Promise.resolve(null),
        reusePrefetchedIssueReads
          ? (prefetchedDependencyReadinessResult.status === "fulfilled"
              ? Promise.resolve(prefetchedDependencyReadinessResult.value)
              : Promise.reject(prefetchedDependencyReadinessResult.reason))
          : issueId ? issuesSvc.listDependencyReadiness(run.companyId, [issueId]) : Promise.resolve(null),
        reusePrefetchedIssueReads
          ? (prefetchedIssueContextResult.status === "fulfilled"
              ? Promise.resolve(prefetchedIssueContextResult.value)
              : Promise.reject(prefetchedIssueContextResult.reason))
          : issueId ? getIssueExecutionContext(run.companyId, issueId) : Promise.resolve(null),
      ]);

      if (attemptResultOutcome.status === "rejected") throw attemptResultOutcome.reason;
      const attemptResult = attemptResultOutcome.value;
      if (attemptResult && !attemptResult.allowed && attemptResult.block) {
        await cancelRunInternal(run.id, attemptResult.block.reason, {
          resultJson: {
            budgetAdmissionStop: {
              scopeType: attemptResult.block.scopeType,
              scopeId: attemptResult.block.scopeId,
              reason: attemptResult.block.reason.slice(0, 512),
            },
          },
        });
        return null;
      }

    if (settlingOwnerOutcome.status === "rejected") throw settlingOwnerOutcome.reason;
    if (cleanupBlockOutcome.status === "rejected") throw cleanupBlockOutcome.reason;
    if (activePauseHoldOutcome.status === "rejected") throw activePauseHoldOutcome.reason;
    if (dependencyReadinessOutcome.status === "rejected") throw dependencyReadinessOutcome.reason;
    if (issueContextOutcome.status === "rejected") throw issueContextOutcome.reason;
    const settlingOwner = settlingOwnerOutcome.value;
    const cleanupBlock = cleanupBlockOutcome.value;
    const activePauseHold = activePauseHoldOutcome.value;
    const dependencyReadiness = dependencyReadinessOutcome.value;
    const issueContext = issueContextOutcome.value;

    if (settlingOwner) {
      logger.info({ runId: run.id, agentId: run.agentId, companyId: run.companyId, issueId,
        reason: "predecessor_settling_in_process", predecessorRunId: settlingOwner.id },
      "claimQueuedRun: queued run declined at the issue execution claim");
      return null;
    }
    if (cleanupBlock) {
      logger.info({ runId: run.id, agentId: run.agentId, companyId: run.companyId, issueId,
        reason: "native_session_cleanup_settling", cleanupBlock },
      "claimQueuedRun: queued run kept queued while the task's previous session finishes cleanup");
      return null;
    }
    batch2Ms = Date.now() - batch2StartMs;
    const stalenessStartMs = Date.now();
    if (issueId) {
      const treeHoldInteractionWake =
        activePauseHold &&
        (await isVerifiedIssueTreeControlInteractionWake(db, {
          companyId: run.companyId,
          issueId,
          agentId: run.agentId,
          contextSnapshot: context,
        }));
      if (activePauseHold && !treeHoldInteractionWake) {
        const refuse = async () => {
          await budgets.markRunAttemptPreLeaseFailed?.(run.companyId, {
            agentId: run.agentId,
            projectId,
            heartbeatRunId: run.id,
            triggerKind: "pre_lease_failed",
          });
          // Record the covering hold so its release re-dispatches this work once.
          await cancelRunInternal(
            run.id,
            "Cancelled because issue is held by an active subtree pause hold",
            { errorCode: ISSUE_PAUSED_ERROR_CODE, resultJson: pauseSuppressionResult(activePauseHold) },
          );
          await logActivity(db, {
            companyId: run.companyId,
            actorType: "system",
            actorId: "system",
            agentId: run.agentId,
            runId: run.id,
            action: "issue.tree_hold_run_interrupted",
            entityType: "heartbeat_run",
            entityId: run.id,
            issueId: issueId,
            details: {
              issueId,
              holdId: activePauseHold.holdId,
              rootIssueId: activePauseHold.rootIssueId,
              source: "heartbeat.claim_queued_run",
              securityPrinciples: [
                "Complete Mediation",
                "Fail Securely",
                "Secure Defaults",
              ],
            },
          });
          // A release that committed before this refusal did not see it.
          await resumeIfPauseAlreadyReleased(db, { companyId: run.companyId, issueId,
            holdId: activePauseHold.holdId, wakeup: (agentId, opts) => trackWakeup(agentId, opts) });
        };
        // Cancellation promotes the agent's next queued run under the agent
        // start lock, so a caller holding that lock settles it after release.
        if (deferredCancellations) deferredCancellations.push(refuse);
        else await refuse();
        return null;
      }

      const readiness = dependencyReadiness?.get(issueId);
      const unresolvedBlockerCount = readiness?.unresolvedBlockerCount ?? 0;
      // The run's wake request records who asked for it.
      const blockerStallVerified = unresolvedBlockerCount > 0 && await verifyBlockerStallWake(db, {
        companyId: run.companyId, issueId, contextSnapshot: context,
        requestedByActorType: run.wakeupRequestId
          ? (await db.select({ actor: agentWakeupRequests.requestedByActorType }).from(agentWakeupRequests)
            .where(eq(agentWakeupRequests.id, run.wakeupRequestId)).then(rows => rows[0]?.actor ?? null))
          : null,
      });
      const monitorWakeVerified = unresolvedBlockerCount > 0 && await verifyIssueMonitorWake(db, {
        companyId: run.companyId,
        issueId,
        agentId: run.agentId,
        contextSnapshot: context,
        wakeupRequestId: run.wakeupRequestId,
      });
      if (
        unresolvedBlockerCount > 0 &&
        !allowsDependencyBlockedWake(
          context,
          ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
          blockerStallVerified,
          await isVerifiedDependencyInteractionResponse(db, { companyId: run.companyId,
            issueId, agentId: run.agentId, context }),
          monitorWakeVerified,
        )
      ) {
        await cancelQueuedRunForBlockedDependencies(
          run,
          issueId,
          readiness?.unresolvedBlockerIssueIds ?? [],
        );
        logger.info(
          { runId: run.id, issueId, unresolvedBlockerCount },
          "claimQueuedRun: cancelled blocked queued run",
        );
        return null;
      }

      // Upstream's claim-time execution gate (run-dispatch cancelStaleQueuedRun), wired into the
      // fork's claim while the rest of its staleness policy stays fork-side (D9): no second
      // executor may start while the task's execution blocker (for example unrecovered workspace
      // files) holds. The gate re-checks under the issue and run locks, then withholds the run and
      // saves its wake for delivery once the blocker clears.
      if (await getExecutionBlocker(db, run.companyId, issueId, { conversationResetCommentId: deriveCommentId(context, null) })) {
        const gated = await runDispatch.cancelStaleQueuedRun({
          runId: run.id,
          companyId: run.companyId,
          expectedStatus: "queued",
          skipQueueAgeExpiry: true,
        });
        if (gated.outcome === "cancelled" || gated.outcome === "deferred") {
          applyRunDispatchPostCommitEffects(gated.postCommitEffects);
          if (gated.outcome === "cancelled" && gated.errorCode !== "execution_reconciliation_required") {
            await releaseIssueExecutionAndPromote(run, { suppressImmediateRecovery: true, deferredPostCommitEffects }).catch((err) => {
              logger.warn({ err, runId: run.id, issueId }, "claimQueuedRun: new owner's wake will be promoted by recovery");
            });
          }
          logger.info(
            {
              runId: run.id,
              issueId,
              outcome: gated.outcome,
              errorCode: gated.outcome === "cancelled" ? gated.errorCode : undefined,
            },
            "claimQueuedRun: withheld queued run at the execution gate",
          );
          return null;
        }
        if (gated.outcome === "lost_race") return null;
      }

      const staleness = await evaluateQueuedRunStaleness(run, issueId, context);
      if (staleness.stale) {
        const cancelledRun = await cancelRunForStaleIssue(run, issueId, staleness);
        logger.info(
          { runId: run.id, issueId, errorCode: staleness.errorCode },
          "claimQueuedRun: cancelled stale queued run",
        );
        if (cancelledRun) {
          const [savedOwnerWake] = staleness.handoffAgentId ? await db.select({ id: agentWakeupRequests.id })
            .from(agentWakeupRequests).where(and(
              eq(agentWakeupRequests.companyId, cancelledRun.companyId),
              eq(agentWakeupRequests.agentId, staleness.handoffAgentId),
              eq(agentWakeupRequests.status, "deferred_issue_execution"),
              isNull(agentWakeupRequests.runId),
              sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
            )).limit(1) : [];
          if (!staleness.handoffAgentId || savedOwnerWake) {
            // Without a replacement owner, the release path still has to
            // consider deferred wakes. Never synthesize a second saved wake.
            await releaseIssueExecutionAndPromote(cancelledRun, { suppressImmediateRecovery: true, deferredPostCommitEffects });
          } else {
            // Runs after the cancellation so the issue execution lock is already
            // released and enqueueWakeup can queue the replacement immediately.
            await enqueueStaleRunHandoffWake({ cancelledRun, previousContext: context, issueId, staleness });
          }
        }
        return null;
      }
      if (staleness.defer) return null;
    }

    if (issueId && isResolvedInteractionContinuationWakeContext(context)) {
      // An answer saved before the task completed is owed delivery: reopen
      // the settled card for the continuation, as upstream's release does
      // (wake-queue owedInteractionAnswer), so checkout can proceed.
      const [settled] = await db.select({ status: issues.status, completedAt: issues.completedAt })
        .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)));
      if (settled && (settled.status === "done" || settled.status === "cancelled") && settled.completedAt
        && typeof context.interactionId === "string" && isUuidLike(context.interactionId)) {
        const owed = await db.select({ resolvedAt: issueThreadInteractions.resolvedAt })
          .from(issueThreadInteractions)
          .where(and(eq(issueThreadInteractions.companyId, run.companyId), eq(issueThreadInteractions.id, context.interactionId)))
          .then((rows) => Boolean(rows[0]?.resolvedAt && rows[0].resolvedAt.getTime() <= settled.completedAt!.getTime()))
          .catch(() => false);
        if (owed) {
          await db.update(issues).set({
            status: "in_progress",
            executionState: sql`case
              when ${issues.executionState} ? 'deliveredByAgentIds'
                then jsonb_build_object('deliveredByAgentIds', ${issues.executionState}->'deliveredByAgentIds')
              else null
            end`,
            updatedAt: new Date(),
          })
            .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)));
        }
      }
    }

    if (issueId) {
      const holder = await findRunningIssueRunForAgent(run, issueId);
      if (holder) {
        await recordConcurrentRunDeferral(run, issueId, holder);
        logger.info(
          { runId: run.id, issueId, holderRunId: holder.id },
          "claimQueuedRun: deferring concurrent run for issue already running on agent",
        );
        return null;
      }
    } else if (
      run.invocationSource === "timer" &&
      !readNonEmptyString(context.taskId) &&
      !readNonEmptyString(context.taskKey)
    ) {
      // Generic timer run: the wake may have been queued minutes before a lease
      // was taken, so the enqueue-time check alone is not sufficient. Re-evaluate
      // the lease-aware predicate and decline to claim when nothing lease-free
      // remains. The run stays queued; it is re-evaluated on the next sweep and
      // starts as soon as a holder finishes.
      const leaseState = await timerWorkLeaseState(agent);
      if (leaseState.allLeased) {
        for (const entry of leaseState.leased) {
          await recordConcurrentRunDeferral(run, entry.issueId, {
            id: entry.holder.runId,
            status: entry.holder.status,
            startedAt: entry.holder.startedAt,
          });
        }
        logger.info(
          { runId: run.id, holderRunIds: leaseState.leased.map((entry) => entry.holder.runId) },
          "claimQueuedRun: deferring generic timer run; all assigned work held by live runs",
        );
        return null;
      }
    }

      [stalenessResult, responsibleUserIdResult] = await Promise.allSettled([
        issueId
          ? runDispatch.cancelStaleQueuedRun({
              runId: run.id,
              companyId: run.companyId,
              expectedStatus: "queued",
              issueId,
              skipQueueAgeExpiry: true,
            })
          : Promise.resolve(null),
        resolveResponsibleUserIdForRun({
          run,
          contextSnapshot: context,
          issueContext,
          routineEnvContext: {
            routineId: null,
            env: null,
            responsibleUserId: null,
          },
        }),
      ]);
      stalenessMs = Date.now() - stalenessStartMs;
    }

    // SUP-17429: before claiming, detect the routine-execution open-slot
    // collision that the lazy execution-lock stamp below would otherwise turn
    // into a fatal unique violation on `issues_open_routine_execution_uq`. Two
    // routine-execution issues sharing an origin
    // (company, origin_kind, origin_id, origin_fingerprint) can only ever have
    // one open execution at a time. If a sibling already holds that slot,
    // claiming this run would stamp executionRunId on this issue and activate
    // it in the partial index while the sibling's open execution is still
    // there — a unique-constraint crash that, on the startup recovery path,
    // takes the whole server down. Skip the claim instead: leave the run
    // queued so the next sweep retries once the sibling's execution settles,
    // and name both issues so an operator can see why.
    if (issueId) {
      const targetOrigin = await db
        .select({
          originKind: issues.originKind,
          originId: issues.originId,
          originFingerprint: issues.originFingerprint,
        })
        .from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
        .then((rows) => rows[0] ?? null);
      if (
        targetOrigin?.originKind === "routine_execution" &&
        targetOrigin.originId
      ) {
        const openSibling = await db
          .select({
            id: issues.id,
            title: issues.title,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, run.companyId),
              eq(issues.originKind, "routine_execution"),
              eq(issues.originId, targetOrigin.originId),
              eq(issues.originFingerprint, targetOrigin.originFingerprint),
              ne(issues.id, issueId),
              isNotNull(issues.executionRunId),
              isNull(issues.hiddenAt),
              inArray(issues.status, [
                "backlog",
                "todo",
                "in_progress",
                "in_review",
                "blocked",
              ]),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (openSibling) {
          logger.warn(
            {
              runId: run.id,
              issueId,
              siblingIssueId: openSibling.id,
              siblingExecutionRunId: openSibling.executionRunId,
              originId: targetOrigin.originId,
              originFingerprint: targetOrigin.originFingerprint,
            },
            "claimQueuedRun: skipping routine-execution run; a sibling issue already holds the open execution slot for this origin (issues_open_routine_execution_uq)",
          );
          return null;
        }
      }
    }

    if (stalenessResult.status === "rejected") throw stalenessResult.reason;
    const upstreamStaleness = stalenessResult.value;
    if (upstreamStaleness && (upstreamStaleness.outcome === "cancelled" || upstreamStaleness.outcome === "deferred")) {
      applyRunDispatchPostCommitEffects(upstreamStaleness.postCommitEffects);
      if (upstreamStaleness.outcome === "cancelled" && upstreamStaleness.errorCode !== "execution_reconciliation_required") {
        await releaseIssueExecutionAndPromote(run, { suppressImmediateRecovery: true, deferredPostCommitEffects }).catch((err) => {
          logger.warn({ err, runId: run.id, issueId }, "claimQueuedRun: new owner's wake will be promoted by recovery");
        });
      }
      logger.info(
        {
          runId: run.id,
          issueId,
          outcome: upstreamStaleness.outcome,
          errorCode: upstreamStaleness.outcome === "cancelled" ? upstreamStaleness.errorCode : undefined,
        },
        "claimQueuedRun: withheld queued run at the execution gate",
      );
      return null;
    }
    if (responsibleUserIdResult.status === "rejected") throw responsibleUserIdResult.reason;
    const responsibleUserId = responsibleUserIdResult.value;
    const claimedAt = new Date();
    let hadPredecessorExecutionRun = false;
    const hostBootId = await resolveHostBootId();
    // All ordinary and comment claims use the same company-scoped issue
    // lock. A batch may claim several runs before executeRun tracks any owner.
    async function lockIssueExecutionClaim(
      tx: Db,
      prefetchedOwner?: {
        assigneeAgentId: string | null;
        statusVersion: number;
        executionRunId: string | null;
        checkoutRunId: string | null;
        workspacePendingSelection?: typeof issues.$inferSelect["workspacePendingSelection"];
      },
    ) {
      const owner = prefetchedOwner
        ? prefetchedOwner
        : issueId
          ? (
              await tx
                .select({
                  assigneeAgentId: issues.assigneeAgentId,
                  statusVersion: issues.statusVersion,
                  executionRunId: issues.executionRunId,
                  checkoutRunId: issues.checkoutRunId,
                  workspacePendingSelection: issues.workspacePendingSelection,
                })
                .from(issues)
                .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
                .for("update")
            )[0]
          : undefined;
      const ownsIssue = owner?.assigneeAgentId === run.agentId &&
        context.wakeReason !== "source_scoped_recovery_action";
      const declined = (reason: string, predecessorRunId?: string) => {
        logger.info({ runId: run.id, agentId: run.agentId, companyId: run.companyId, issueId, reason,
          ...(predecessorRunId ? { predecessorRunId } : {}) }, "claimQueuedRun: queued run declined at the issue execution claim");
        return { ownsIssue, blocked: true };
      };
      if (ownsIssue && ["native_safe_replacement", "native_provider_overloaded"].includes(run.scheduledRetryReason ?? "") &&
          owner.checkoutRunId && owner.checkoutRunId !== run.id) {
        return declined("issue_checked_out_by_another_run", owner.checkoutRunId);
      }
      if (run.scheduledRetryReason === "native_provider_overloaded" && owner?.executionRunId &&
          owner.executionRunId !== run.id && owner.executionRunId !== run.retryOfRunId) {
        return declined("issue_execution_owned_by_another_run", owner.executionRunId);
      }
      if (ownsIssue && issueId && await taskChatRetrySourceCleanupPending(tx, run, issueId)) {
        return declined("task_chat_retry_source_cleanup_pending");
      }
      const executionOwnerId = run.scheduledRetryReason === "native_provider_overloaded"
        ? run.retryOfRunId : ownsIssue ? owner?.executionRunId : null;
      for (const previousRunId of new Set([executionOwnerId, ownsIssue ? run.retryOfRunId : null])) {
        if (!previousRunId || previousRunId === run.id) continue;
        hadPredecessorExecutionRun = true;
        const [previous] = await tx.select({ status: heartbeatRuns.status, agentId: heartbeatRuns.agentId,
          issueId: heartbeatRuns.issueId, nativeIssueId: heartbeatRuns.nativeIssueId,
          supersededByFreshContinuation: sql<boolean>`${heartbeatRuns.resultJson} ? 'freshContinuationSupersededAt'`,
          contextIssueId: sql<unknown>`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId')`,
        })
          .from(heartbeatRuns).where(and(
            eq(heartbeatRuns.id, previousRunId),
            eq(heartbeatRuns.companyId, run.companyId),
          ));
        if (previousRunId !== executionOwnerId && (previous?.agentId !== run.agentId ||
            (previous.nativeIssueId ?? previous.issueId ?? previous.contextIssueId) !== issueId)) continue;
        // A terminal result can precede workspace/lease cleanup on this or
        // another controller. Local absence alone is not a release receipt.
        if (!isHeartbeatRunTerminalStatus(previous?.status) ||
            liveRunExecutions.has(previousRunId)) {
          return declined("predecessor_still_executing", previousRunId);
        }
        // A fresh continuation replaced the predecessor: its writes are revoked
        // and it shares no workspace with this run (a fenced remote epoch or a
        // new isolated workspace), so its cleanup continues without holding it.
        if (!previous?.supersededByFreshContinuation && await hasPendingRunCleanup(tx, run.companyId, previousRunId)) {
          return declined("predecessor_cleanup_pending", previousRunId);
        }
      }
      // Regardless of the predecessor's error code, fresh-continuation
      // supersession, or whether `executionRunId` was already cleared,
      // `acquireRunLease` still blocks a replacement plugin task on
      // `(companyId, issueId, agentId)` while a retryable `pending_cleanup`
      // plugin lease without `portableTaskSuccessor` remains unsettled.
      if (issueId) {
        const pendingPluginCleanup = await findPendingPluginTaskLeaseCleanup(tx, run.companyId, issueId, run.agentId);
        if (pendingPluginCleanup) {
          return declined("predecessor_cleanup_pending", pendingPluginCleanup.heartbeatRunId ?? undefined);
        }
      }
      if (
        issueId &&
        owner?.workspacePendingSelection != null &&
        canApplyTaskWorkspaceSelectionAtAdmission({
          admittedInput: parseObject(run.runnerProfileJson).nativeExecutionInput,
          restarting: false,
          hasLeaseOwner: false,
        })
      ) {
        const selectionHold = await inspectPendingTaskWorkspaceSelectionHold(
          tx,
          { companyId: run.companyId, issueId, excludeRunId: run.id },
        );
        if (selectionHold.blocked && selectionHold.settling) {
          return declined(
            `pending_workspace_selection_${selectionHold.reason ?? "recovery_settling"}`,
          );
        }
      }
      return { ownsIssue, blocked: false };
    }
    let issueExecutionBoundInClaimTx = false;
    let wakeupAlreadyClaimedInTx = false;
    const nativeReviewContext = readNativeReviewAssignmentContext(context);
    const queuedCommentIds = queuedCommentIdsFromRunContext(context);

    type ClaimIssue = Pick<typeof issues.$inferSelect, "id" | "companyId" | "assigneeAgentId" | "executionRunId" | "status" | "executionState">;
    const isReviewParticipant = (issue: ClaimIssue) => {
      const participant = issue.status === "in_review"
        ? parseIssueExecutionState(issue.executionState)?.currentParticipant
        : null;
      return participant?.type === "agent" && participant.agentId === run.agentId;
    };
    const bindsExecution = (issue: ClaimIssue | null): issue is ClaimIssue =>
      !nativeReviewContext && issue !== null &&
      (issue.assigneeAgentId === run.agentId || isReviewParticipant(issue)) &&
      readNonEmptyString(context.wakeReason) !== "source_scoped_recovery_action";
    const deferForLiveIssueHolder = async (txDb: Db, issue: ClaimIssue | null) => {
      if (!bindsExecution(issue)) return null;
      const holder = await findLiveIssueExecutionHolder(txDb, issue.companyId, issue.id);
      if (!holder || holder.status !== "running" || holder.runId === run.id) return null;
      if (holder.agentId !== run.agentId && isReviewParticipant(issue)) {
        const [owner] = await txDb.select({ contextSnapshot: heartbeatRuns.contextSnapshot })
          .from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.id, holder.runId),
          ));
        if (
          !readNonEmptyString(owner?.contextSnapshot?.issueId) &&
          await runIsIssueAuthor(txDb, issue.companyId, issue.id, holder.runId)
        ) return null;
      }
      if (issue.executionRunId !== holder.runId) {
        await txDb.update(issues).set({
          executionRunId: holder.runId,
          executionAgentNameKey: null,
          executionLockedAt: holder.startedAt ?? claimedAt,
          updatedAt: claimedAt,
        }).where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
      }
      return { id: holder.runId, status: holder.status, startedAt: holder.startedAt };
    };
    const stampClaimedExecution = async (
      txDb: Db, issue: ClaimIssue | null, claimedRun: typeof heartbeatRuns.$inferSelect,
    ) => {
      if (!bindsExecution(issue)) return;
      await notifyStatusCardIssueChange(txDb, issue.companyId);
      await txDb.update(issues).set({
        executionRunId: claimedRun.id,
        executionAgentNameKey: normalizeAgentNameKey(agent.name),
        executionLockedAt: claimedAt,
        updatedAt: claimedAt,
      }).where(and(
        eq(issues.id, issue.id),
        eq(issues.companyId, issue.companyId),
        isReviewParticipant(issue)
          ? issue.assigneeAgentId ? eq(issues.assigneeAgentId, issue.assigneeAgentId) : isNull(issues.assigneeAgentId)
          : eq(issues.assigneeAgentId, claimedRun.agentId),
        claimedRun.scheduledRetryReason === "native_safe_replacement"
          ? and(
              or(isNull(issues.executionRunId), eq(issues.executionRunId, claimedRun.id)),
              or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, claimedRun.id)),
            )
          // Upstream #15347: a model-capacity retry never takes another run's checkout.
          : claimedRun.scheduledRetryReason === "native_provider_overloaded"
            ? or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, claimedRun.id))
            : undefined,
      ));
      issueExecutionBoundInClaimTx = true;
    };
    if (
      issueId &&
      run.invocationSource === "automation" &&
      queuedCommentIds.length > 0
    )
      await options.beforeChatControlRecoveryCheck?.({
        runId: run.id,
        issueId,
        stage: "claim",
      });
    const atomicClaim =
      !nativeReviewContext && (issueId || retryTaskKey) && run.scheduledRetryReason
        ? await db.transaction(async (tx) => {
            if (retryTaskKey && !issueId) {
              await tx.execute(
                sql`select pg_advisory_xact_lock(hashtextextended(${`heartbeat-retry:${run.companyId}:${run.agentId}:${retryTaskKey}`}, 0))`,
              );
            }
            const lockedIssue = issueId
              ? await tx
                  .select()
                  .from(issues)
                  .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
                  .for("update")
                  .limit(1)
                  .then((rows) => rows[0] ?? null)
              : null;
            const lockedWake = run.wakeupRequestId
              ? await tx
                  .select()
                  .from(agentWakeupRequests)
                  .where(and(
                    eq(agentWakeupRequests.id, run.wakeupRequestId),
                    eq(agentWakeupRequests.companyId, run.companyId),
                    eq(agentWakeupRequests.agentId, run.agentId),
                  ))
                  .for("update")
                  .limit(1)
                  .then((rows) => rows[0] ?? null)
              : null;
            const lockedRun = await tx
              .select()
              .from(heartbeatRuns)
              .where(and(
                eq(heartbeatRuns.id, run.id),
                eq(heartbeatRuns.companyId, run.companyId),
                eq(heartbeatRuns.agentId, run.agentId),
              ))
              .for("update")
              .limit(1)
              .then((rows) => rows[0] ?? null);
            if (issueId && !lockedIssue) {
              return { kind: "stale" as const, run: null, reason: "issue_not_found" as const };
            }
            if (!lockedRun) return { kind: "stale" as const, run: null, reason: "run_not_found" as const };
            if (lockedRun.status !== "queued") {
              return { kind: "stale" as const, run: null, reason: "run_not_queued" as const };
            }
            if (
              run.wakeupRequestId &&
              (!lockedWake || lockedWake.status !== "queued" || lockedWake.runId !== run.id)
            ) {
              return { kind: "stale" as const, run: null, reason: "wake_not_bound" as const };
            }
            if (
              lockedRun.scheduledRetryReason === "native_safe_replacement" && lockedIssue &&
              ((lockedIssue.executionRunId !== null && lockedIssue.executionRunId !== lockedRun.id) ||
                (lockedIssue.checkoutRunId !== null && lockedIssue.checkoutRunId !== lockedRun.id))
            ) {
              return { kind: "stale" as const, run: null, reason: "native_replacement_lock_held" as const };
            }

            const holder = issueId
              ? await tx
                  .select({
                    id: heartbeatRuns.id,
                    status: heartbeatRuns.status,
                    startedAt: heartbeatRuns.startedAt,
                  })
                  .from(heartbeatRuns)
                  .where(and(
                    eq(heartbeatRuns.companyId, run.companyId),
                    eq(heartbeatRuns.agentId, run.agentId),
                    eq(heartbeatRuns.status, "running"),
                    ne(heartbeatRuns.id, run.id),
                    sql`(
                      ${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}
                      or ${heartbeatRuns.contextSnapshot} ->> 'taskId' = ${issueId}
                    )`,
                  ))
                  .orderBy(asc(heartbeatRuns.startedAt), asc(heartbeatRuns.id))
                  .limit(1)
                  .then((rows) => rows[0] ?? null)
              : retryTaskKey
                ? await tx
                    .select({
                      id: heartbeatRuns.id,
                      status: heartbeatRuns.status,
                      startedAt: heartbeatRuns.startedAt,
                    })
                    .from(heartbeatRuns)
                    .where(and(
                      eq(heartbeatRuns.companyId, run.companyId),
                      eq(heartbeatRuns.agentId, run.agentId),
                      eq(heartbeatRuns.status, "running"),
                      ne(heartbeatRuns.id, run.id),
                      sql`coalesce(${heartbeatRuns.contextSnapshot} ->> 'taskKey', ${heartbeatRuns.contextSnapshot} ->> 'taskId', ${heartbeatRuns.contextSnapshot} ->> 'issueId') = ${retryTaskKey}`,
                    ))
                    .orderBy(asc(heartbeatRuns.startedAt), asc(heartbeatRuns.id))
                    .limit(1)
                    .then((rows) => rows[0] ?? null)
                : null;
            if (holder) return { kind: "deferred" as const, run: null, holder };
            if (lockedIssue?.executionRunId) {
              const issueHolder = await tx
                .select({
                  id: heartbeatRuns.id,
                  status: heartbeatRuns.status,
                  startedAt: heartbeatRuns.startedAt,
                })
                .from(heartbeatRuns)
                .where(and(
                  eq(heartbeatRuns.companyId, run.companyId),
                  eq(heartbeatRuns.id, lockedIssue.executionRunId),
                  eq(heartbeatRuns.status, "running"),
                ))
                .limit(1)
                .then((rows) => rows[0] ?? null);
              if (issueHolder) return { kind: "deferred" as const, run: null, holder: issueHolder };
            }
            if (lockedIssue?.checkoutRunId) {
              const checkoutHolder = await tx
                .select({
                  id: heartbeatRuns.id,
                  status: heartbeatRuns.status,
                  startedAt: heartbeatRuns.startedAt,
                })
                .from(heartbeatRuns)
                .where(and(
                  eq(heartbeatRuns.companyId, run.companyId),
                  eq(heartbeatRuns.id, lockedIssue.checkoutRunId),
                  eq(heartbeatRuns.status, "running"),
                ))
                .limit(1)
                .then((rows) => rows[0] ?? null);
              if (checkoutHolder) return { kind: "deferred" as const, run: null, holder: checkoutHolder };
            }

            let claimedContextSnapshot = withHostBootIdInRunContext(
              parseObject(lockedRun.contextSnapshot),
              hostBootId,
            );
            if (lockedRun.invocationSource === "automation" && issueId) {
              const admission = readChatControlRecoveryAdmission(lockedRun);
              if (admission === "invalid") {
                return { kind: "stale" as const, run: null, reason: "chat_control_admission_invalid" as const };
              }
              const proof = await readChatControlRecoveryStop(
                tx as unknown as Db,
                {
                  companyId: lockedRun.companyId,
                  issueId: issueId!,
                  agentId: lockedRun.agentId,
                  sourceRunId: lockedRun.id,
                },
                true,
              );
              if (proof.kind === "unresolved") {
                return { kind: "stale" as const, run: null, reason: "retry_lineage_unresolved" as const };
              }
              if (proof.kind === "stopped") {
                const error =
                  "Automatic continuation stopped by the committed chat conversation close. Send a fresh request in chat or on the Board.";
                const [cancelled] = await tx
                  .update(heartbeatRuns)
                  .set({
                    status: "cancelled",
                    errorCode: CHAT_CONTROL_RECOVERY_STOP_CODE,
                    error,
                    finishedAt: claimedAt,
                    resultJson: {
                      ...parseObject(lockedRun.resultJson),
                      automaticRecovery: {
                        code: CHAT_CONTROL_RECOVERY_STOP_CODE,
                        providerDispatched: false,
                        sourceRunId: proof.sourceRunId,
                        conversationId: proof.conversationId,
                        publicationId: proof.publicationId,
                      },
                    },
                    updatedAt: claimedAt,
                  })
                  .where(and(
                    eq(heartbeatRuns.id, lockedRun.id),
                    eq(heartbeatRuns.status, "queued"),
                  ))
                  .returning();
                if (!cancelled) return { kind: "stale" as const, run: null, reason: "run_not_queued" as const };
                if (lockedWake) {
                  await tx
                    .update(agentWakeupRequests)
                    .set({
                      status: "skipped",
                      error,
                      finishedAt: claimedAt,
                      updatedAt: claimedAt,
                    })
                    .where(eq(agentWakeupRequests.id, lockedWake.id));
                }
                return { kind: "cancelled" as const, run: cancelled };
              }
              await tx
                .update(heartbeatRuns)
                .set({
                  runnerProfileJson: {
                    ...parseObject(lockedRun.runnerProfileJson),
                    [CHAT_CONTROL_RECOVERY_ADMISSION_KEY]:
                      chatControlRecoveryAdmission(
                        lockedRun,
                        admission === "admitted" ? "admitted" : "required",
                      ),
                  },
                  updatedAt: claimedAt,
                })
                .where(eq(heartbeatRuns.id, lockedRun.id));
            }
            let liveQueuedCommentIds: string[] | null = null;
            if (issueId && queuedCommentIds.length > 0 && lockedWake) {
              const authoritativeIds = queuedCommentIdsFromWakePayload(lockedWake.payload);
              if (authoritativeIds.length > 0) {
                const commentRows = await tx
                  .select({ id: issueComments.id, deletedAt: issueComments.deletedAt })
                  .from(issueComments)
                  .where(and(
                    eq(issueComments.companyId, run.companyId),
                    eq(issueComments.issueId, issueId!),
                    inArray(issueComments.id, authoritativeIds),
                  ));
                liveQueuedCommentIds = authoritativeIds.filter((commentId) => {
                  const comment = commentRows.find((row) => row.id === commentId);
                  return Boolean(comment && !comment.deletedAt);
                });
                if (liveQueuedCommentIds.length === 0) {
                  const reason = "Queued messages were discarded before dispatch";
                  const [cancelled] = await tx
                    .update(heartbeatRuns)
                    .set({
                      status: "cancelled",
                      finishedAt: claimedAt,
                      error: reason,
                      errorCode: "queued_comment_discarded",
                      updatedAt: claimedAt,
                    })
                    .where(and(
                      eq(heartbeatRuns.id, lockedRun.id),
                      eq(heartbeatRuns.status, "queued"),
                    ))
                    .returning();
                  await tx
                    .update(agentWakeupRequests)
                    .set({
                      status: "cancelled",
                      finishedAt: claimedAt,
                      error: reason,
                      updatedAt: claimedAt,
                    })
                    .where(eq(agentWakeupRequests.id, lockedWake.id));
                  await tx
                    .update(issues)
                    .set({
                      executionRunId: null,
                      executionAgentNameKey: null,
                      executionLockedAt: null,
                      updatedAt: claimedAt,
                    })
                    .where(and(
                      eq(issues.id, issueId),
                      eq(issues.companyId, run.companyId),
                      eq(issues.executionRunId, run.id),
                    ));
                  return { kind: "cancelled" as const, run: cancelled ?? lockedRun };
                }
                claimedContextSnapshot = withQueuedCommentIdsInRunContext(
                  claimedContextSnapshot,
                  liveQueuedCommentIds,
                );
              }
            }
            const issueHolder = await deferForLiveIssueHolder(tx as unknown as Db, lockedIssue);
            if (issueHolder) return { kind: "deferred" as const, run: null, holder: issueHolder };
            // Upstream #13973: a terminal previous owner hands the issue over only
            // after its executor and durable lease/finalization cleanup settle.
            // The fork's live-holder deferral above runs first.
            if ((await lockIssueExecutionClaim(tx as unknown as Db)).blocked) {
              return { kind: "stale" as const, run: null, reason: "previous_owner_not_settled" as const };
            }

            const [claimedRun] = await tx
              .update(heartbeatRuns)
              .set({
                status: "running",
                runnerProfileJson: sql`(case when jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object' then ${heartbeatRuns.runnerProfileJson} else '{}'::jsonb end) || ${JSON.stringify({ adapterDispatch: { adapterType: agent.adapterType } })}::jsonb`,
                ...legacyControllerClaim(run.runtimeMode),
                responsibleUserId,
                startedAt: lockedRun.startedAt ?? claimedAt,
                contextSnapshot: claimedContextSnapshot,
                updatedAt: claimedAt,
              })
              .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued")))
              .returning();
            if (!claimedRun) return { kind: "stale" as const, run: null, reason: "run_not_queued" as const };

            if (lockedWake) {
              await tx
                .update(agentWakeupRequests)
                .set({
                  status: "claimed",
                  claimedAt,
                  ...(liveQueuedCommentIds
                    ? { payload: withQueuedCommentIdsInWakePayload(lockedWake.payload, liveQueuedCommentIds) }
                    : {}),
                  updatedAt: claimedAt,
                })
                .where(eq(agentWakeupRequests.id, lockedWake.id));
            }

            const bindsIssueExecution =
              !nativeReviewContext && issueId != null &&
              readNonEmptyString(context.wakeReason) !== "source_scoped_recovery_action" &&
              lockedIssue?.assigneeAgentId === run.agentId;
            if (bindsIssueExecution) {
              const [boundIssue] = await tx
                .update(issues)
                .set({
                  executionRunId: claimedRun.id,
                  executionAgentNameKey: normalizeAgentNameKey(agent.name),
                  executionLockedAt: claimedAt,
                  updatedAt: claimedAt,
                })
                .where(and(
                  eq(issues.id, issueId),
                  eq(issues.companyId, run.companyId),
                  eq(issues.assigneeAgentId, run.agentId),
                  claimedRun.scheduledRetryReason === "native_safe_replacement"
                    ? and(
                        or(isNull(issues.executionRunId), eq(issues.executionRunId, claimedRun.id)),
                        or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, claimedRun.id)),
                      )
                    // Upstream #15347: a model-capacity retry never takes another run's checkout.
                    : claimedRun.scheduledRetryReason === "native_provider_overloaded"
                      ? or(isNull(issues.checkoutRunId), eq(issues.checkoutRunId, claimedRun.id))
                      : undefined,
                ))
                .returning({ id: issues.id });
              if (!boundIssue) throw new Error("Queued run issue ownership binding failed");
            }

            const retryReason = claimedRun.scheduledRetryReason;
            if (retryReason && claimedRun.retryOfRunId && (issueId || retryTaskKey)) {
              const siblingTaskScope = issueId
                ? sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId} or ${heartbeatRuns.contextSnapshot} ->> 'taskId' = ${issueId})`
                : sql`coalesce(${heartbeatRuns.contextSnapshot} ->> 'taskKey', ${heartbeatRuns.contextSnapshot} ->> 'taskId', ${heartbeatRuns.contextSnapshot} ->> 'issueId') = ${retryTaskKey}`;
              const siblings = await tx
                .select({
                  id: heartbeatRuns.id,
                  wakeupRequestId: heartbeatRuns.wakeupRequestId,
                  resultJson: heartbeatRuns.resultJson,
                })
                .from(heartbeatRuns)
                .where(and(
                  eq(heartbeatRuns.companyId, run.companyId),
                  eq(heartbeatRuns.agentId, run.agentId),
                  eq(heartbeatRuns.scheduledRetryReason, retryReason),
                  siblingTaskScope,
                  inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
                  ne(heartbeatRuns.id, claimedRun.id),
                ))
                .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id))
                .for("update");
              const supersededReason = "retry_superseded_by_winner";
              for (const sibling of siblings) {
                await tx
                  .update(heartbeatRuns)
                  .set({
                    status: "cancelled",
                    finishedAt: claimedAt,
                    errorCode: supersededReason,
                    error: `Retry superseded by winning run ${claimedRun.id}`,
                    resultJson: {
                      ...parseObject(sibling.resultJson),
                      supersededReason,
                      supersededByRunId: claimedRun.id,
                    },
                    updatedAt: claimedAt,
                  })
                  .where(and(
                    eq(heartbeatRuns.id, sibling.id),
                    inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
                  ));
                if (sibling.wakeupRequestId) {
                  const siblingWake = await tx
                    .select({ payload: agentWakeupRequests.payload })
                    .from(agentWakeupRequests)
                    .where(eq(agentWakeupRequests.id, sibling.wakeupRequestId))
                    .for("update")
                    .limit(1)
                    .then((rows) => rows[0] ?? null);
                  if (siblingWake) {
                    await tx
                      .update(agentWakeupRequests)
                      .set({
                        status: "cancelled",
                        finishedAt: claimedAt,
                        error: `Retry superseded by winning run ${claimedRun.id}`,
                        payload: {
                          ...parseObject(siblingWake.payload),
                          supersededReason,
                          supersededByRunId: claimedRun.id,
                        },
                        updatedAt: claimedAt,
                      })
                      .where(eq(agentWakeupRequests.id, sibling.wakeupRequestId));
                  }
                }
              }
            }

            return { kind: "claimed" as const, run: claimedRun };
          })
        : null;
    if (atomicClaim?.kind === "deferred") {
      await recordConcurrentRunDeferral(run, issueId!, atomicClaim.holder);
      return null;
    }
    if (atomicClaim?.kind === "stale") {
      await recordAtomicClaimStale(run, issueId, atomicClaim.reason).catch((err) => {
        logger.warn(
          { err, runId: run.id, issueId, claimStaleReason: atomicClaim.reason },
          "claimQueuedRun: failed to record atomic claim stale event",
        );
      });
      return null;
    }
    if (atomicClaim?.kind === "cancelled") {
      await appendRunEvent(atomicClaim.run, {
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: atomicClaim.run.error ?? "Queued messages were discarded before dispatch",
      });
      publishLiveEvent({
        companyId: atomicClaim.run.companyId,
        type: "heartbeat.run.status",
        payload: {
          runId: atomicClaim.run.id,
          agentId: atomicClaim.run.agentId,
          status: atomicClaim.run.status,
          invocationSource: atomicClaim.run.invocationSource,
          triggerDetail: atomicClaim.run.triggerDetail,
          error: atomicClaim.run.error ?? null,
          errorCode: atomicClaim.run.errorCode ?? null,
          startedAt: atomicClaim.run.startedAt ? new Date(atomicClaim.run.startedAt).toISOString() : null,
          finishedAt: atomicClaim.run.finishedAt ? new Date(atomicClaim.run.finishedAt).toISOString() : null,
        },
      });
      publishRunLifecyclePluginEvent(atomicClaim.run);
      void emitAgentTaskRun(db, atomicClaim.run);
      return null;
    }
    const claimTxStartMs = Date.now();
    class StaleClaimRollback extends Error {}
    const queuedCommentClaim =
      !nativeReviewContext && issueId && run.wakeupRequestId && queuedCommentIds.length > 0
        ? await db
            .transaction(async (tx) => {
              // Match the queue-edit lock order: issue, wake, then run. Once the
              // run becomes running, a concurrent discard must observe the
              // claimed wake and return an explicit conflict; if discard wins,
              // this claim observes the cancelled queue and does no work.
              const lockedIssue = await tx
                .select({
                  id: issues.id, companyId: issues.companyId,
                  assigneeAgentId: issues.assigneeAgentId, executionRunId: issues.executionRunId,
                  status: issues.status, executionState: issues.executionState,
                })
                .from(issues)
                .where(
                  and(
                    eq(issues.id, issueId),
                    eq(issues.companyId, run.companyId),
                  ),
                )
                .for("update").then((rows) => rows[0] ?? null);
              const wake = await tx
                .select()
                .from(agentWakeupRequests)
                .where(
                  and(
                    eq(agentWakeupRequests.id, run.wakeupRequestId!),
                    eq(agentWakeupRequests.companyId, run.companyId),
                    eq(agentWakeupRequests.agentId, run.agentId),
                  ),
                )
                .for("update")
                .limit(1)
                .then((rows) => rows[0] ?? null);
              const authoritativeIds = wake
                ? queuedCommentIdsFromWakePayload(wake.payload)
                : [];
              const [lockedRun, commentRows] = await Promise.all([
                tx
                  .select()
                  .from(heartbeatRuns)
                  .where(
                    and(
                      eq(heartbeatRuns.id, run.id),
                      eq(heartbeatRuns.companyId, run.companyId),
                      eq(heartbeatRuns.agentId, run.agentId),
                    ),
                  )
                  .for("update")
                  .limit(1)
                  .then((rows) => rows[0] ?? null),
                tx
                  .select({
                    id: issueComments.id,
                    deletedAt: issueComments.deletedAt,
                  })
                  .from(issueComments)
                  .where(
                    and(
                      eq(issueComments.companyId, run.companyId),
                      eq(issueComments.issueId, issueId),
                      inArray(issueComments.id, authoritativeIds),
                    ),
                  ),
              ]);
              if (
                !wake ||
                wake.status !== "queued" ||
                wake.runId !== run.id ||
                !lockedRun ||
                lockedRun.status !== "queued" ||
                lockedRun.wakeupRequestId !== wake.id
              ) {
                return { kind: "stale" as const, run: null };
              }

              let chatControlProfilePatch: Record<string, unknown> = {};
              if (lockedRun.invocationSource === "automation") {
                const admission = readChatControlRecoveryAdmission(lockedRun);
                if (admission === "invalid")
                  return { kind: "stale" as const, run: null };
                const proof = await readChatControlRecoveryStop(
                  tx as unknown as Db,
                  {
                    companyId: lockedRun.companyId,
                    issueId,
                    agentId: lockedRun.agentId,
                    sourceRunId: lockedRun.id,
                  },
                  true,
                  { lockedInTransaction: true, run: lockedRun, wake },
                );
                if (proof.kind === "unresolved")
                  return { kind: "stale" as const, run: null };
                if (proof.kind === "stopped") {
                  const error =
                    "Automatic continuation stopped by the committed chat conversation close. Send a fresh request in chat or on the task.";
                  await notifyChatRunMilestones(tx, { companyId: run.companyId, issueId });
                  await notifyInstructionCollection(tx, { companyId: run.companyId, runId: run.id });
                  await notifyExternalAgentSettlement(tx, { companyId: run.companyId, runId: run.id });
                  await notifyCancelledWorkspacePreservation(tx, { companyId: run.companyId, runId: run.id });
                  await notifyExecutionRunWork(tx, { companyId: run.companyId, agentId: run.agentId, runId: run.id });
                  await notifyUnsafeWorkspaceExportRunChange(tx, run);
                  const [cancelled] = await tx
                    .update(heartbeatRuns)
                    .set({
                      status: "cancelled",
                      errorCode: CHAT_CONTROL_RECOVERY_STOP_CODE,
                      error,
                      finishedAt: claimedAt,
                      resultJson: {
                        ...parseObject(lockedRun.resultJson),
                        automaticRecovery: {
                          code: CHAT_CONTROL_RECOVERY_STOP_CODE,
                          providerDispatched: false,
                          sourceRunId: proof.sourceRunId,
                          conversationId: proof.conversationId,
                          publicationId: proof.publicationId,
                        },
                      },
                      updatedAt: claimedAt,
                    })
                    .where(
                      and(
                        eq(heartbeatRuns.id, lockedRun.id),
                        eq(heartbeatRuns.status, "queued"),
                      ),
                    )
                    .returning();
                  if (!cancelled) return { kind: "stale" as const, run: null };
                  await tx
                    .update(agentWakeupRequests)
                    .set({
                      status: "skipped",
                      error,
                      finishedAt: claimedAt,
                      updatedAt: claimedAt,
                    })
                    .where(eq(agentWakeupRequests.id, wake.id));
                  await tx
                    .update(issues)
                    .set({
                      executionRunId: null,
                      executionAgentNameKey: null,
                      executionLockedAt: null,
                      updatedAt: claimedAt,
                    })
                    .where(
                      and(
                        eq(issues.id, issueId),
                        eq(issues.companyId, run.companyId),
                        eq(issues.executionRunId, run.id),
                      ),
                    );
                  return { kind: "cancelled" as const, run: cancelled };
                }
                chatControlProfilePatch = {
                  [CHAT_CONTROL_RECOVERY_ADMISSION_KEY]:
                    chatControlRecoveryAdmission(
                      lockedRun,
                      admission === "admitted" ? "admitted" : "required",
                    ),
                };
              }
              const claimProfilePatchJson = JSON.stringify({
                ...chatControlProfilePatch,
                adapterDispatch: { adapterType: agent.adapterType },
              });
              if (authoritativeIds.length === 0) {
                // Legacy/direct comment wakes carry comment ids in their ordinary
                // payload and context, not in the authoritative queued-message
                // envelope. Preserve their established claim path; only an
                // explicitly bound queued-message envelope is subject to the
                // live-comment discard gate below.
                const issueHolder = await deferForLiveIssueHolder(tx as unknown as Db, lockedIssue);
                if (issueHolder) return { kind: "deferred" as const, run: null, holder: issueHolder };
                // Upstream #13973: a terminal previous owner hands the issue over only
                // after its executor and durable lease/finalization cleanup settle.
                // The fork's live-holder deferral above runs first.
                if ((await lockIssueExecutionClaim(tx as unknown as Db)).blocked) return { kind: "stale" as const, run: null };
                await withExternalAdmissionGuard(tx, run.companyId, run.agentId, async () => {
                  await assertNoExternalOverlapAndRunSlotFree(tx, run);
                });
                await notifyChatRunMilestones(tx, { companyId: run.companyId, issueId });
                const [claimedRun] = await tx
                  .update(heartbeatRuns)
                  .set({
                    status: "running",
                    runnerProfileJson: sql`(case when jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object' then ${heartbeatRuns.runnerProfileJson} else '{}'::jsonb end) || ${claimProfilePatchJson}::jsonb`,
                    ...legacyControllerClaim(run.runtimeMode),
                    responsibleUserId,
                    startedAt: lockedRun.startedAt ?? claimedAt,
                    // SUP-15580: every claim path stamps the host boot identity so a
                    // host-restart kill stays identifiable. Upstream's rewrite of this
                    // branch dropped the stamp; it is restored here.
                    contextSnapshot: withHostBootIdInRunContext(
                      parseObject(lockedRun.contextSnapshot),
                      hostBootId,
                    ),
                    updatedAt: claimedAt,
                  })
                  .where(
                    and(
                      eq(heartbeatRuns.id, lockedRun.id),
                      eq(heartbeatRuns.status, "queued"),
                    ),
                  )
                  .returning();
                if (claimedRun) await stampClaimedExecution(tx as unknown as Db, lockedIssue, claimedRun);
                confirmRunAdmissionStillOpen(claimedRun);
                return claimedRun
                  ? { kind: "claimed" as const, run: claimedRun }
                  : { kind: "stale" as const, run: null };
              }
              const liveIds = authoritativeIds.filter((commentId) => {
                const comment = commentRows.find((row) => row.id === commentId);
                return Boolean(comment && !comment.deletedAt);
              });
              if (liveIds.length === 0) {
                const reason = "Queued messages were discarded before dispatch";
                await notifyChatRunMilestones(tx, { companyId: run.companyId, issueId });
                await notifyInstructionCollection(tx, { companyId: run.companyId, runId: run.id });
                await notifyExternalAgentSettlement(tx, { companyId: run.companyId, runId: run.id });
                await notifyCancelledWorkspacePreservation(tx, { companyId: run.companyId, runId: run.id });
                await notifyExecutionRunWork(tx, { companyId: run.companyId, agentId: run.agentId, runId: run.id });
                await notifyUnsafeWorkspaceExportRunChange(tx, run);
                const [cancelled] = await tx
                  .update(heartbeatRuns)
                  .set({
                    status: "cancelled",
                    finishedAt: claimedAt,
                    error: reason,
                    errorCode: "queued_comment_discarded",
                    updatedAt: claimedAt,
                  })
                  .where(
                    and(
                      eq(heartbeatRuns.id, lockedRun.id),
                      eq(heartbeatRuns.status, "queued"),
                    ),
                  )
                  .returning();
                await tx
                  .update(agentWakeupRequests)
                  .set({
                    status: "cancelled",
                    finishedAt: claimedAt,
                    error: reason,
                    updatedAt: claimedAt,
                  })
                  .where(eq(agentWakeupRequests.id, wake.id));
                await tx
                  .update(issues)
                  .set({
                    executionRunId: null,
                    executionAgentNameKey: null,
                    executionLockedAt: null,
                    updatedAt: claimedAt,
                  })
                  .where(
                    and(
                      eq(issues.id, issueId),
                      eq(issues.companyId, run.companyId),
                      eq(issues.executionRunId, run.id),
                    ),
                  );
                return {
                  kind: "cancelled" as const,
                  run: cancelled ?? lockedRun,
                };
              }
              const issueHolder = await deferForLiveIssueHolder(tx as unknown as Db, lockedIssue);
              if (issueHolder) return { kind: "deferred" as const, run: null, holder: issueHolder };
              // Upstream #13973: a terminal previous owner hands the issue over only
              // after its executor and durable lease/finalization cleanup settle.
              // The fork's live-holder deferral above runs first.
              if ((await lockIssueExecutionClaim(tx as unknown as Db)).blocked) return { kind: "stale" as const, run: null };

              await withExternalAdmissionGuard(tx, run.companyId, run.agentId, async () => {
                await assertNoExternalOverlapAndRunSlotFree(tx, run);
              });
              const bindIssueExecution = Boolean(issueId && lockedIssue);
              await Promise.all([
                notifyChatRunMilestones(tx, { companyId: run.companyId, issueId }),
                bindIssueExecution ? notifyStatusCardIssueChange(tx, run.companyId) : Promise.resolve(),
              ]);
              const [, [claimedRun]] = await Promise.all([
                tx.update(agentWakeupRequests).set({
                  status: "claimed",
                  claimedAt,
                  payload: withQueuedCommentIdsInWakePayload(wake.payload, liveIds),
                  updatedAt: claimedAt,
                }).where(eq(agentWakeupRequests.id, wake.id)),
                tx.update(heartbeatRuns).set({
                  status: "running",
                  runnerProfileJson: sql`(case when jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object' then ${heartbeatRuns.runnerProfileJson} else '{}'::jsonb end) || ${claimProfilePatchJson}::jsonb`,
                  ...legacyControllerClaim(run.runtimeMode),
                  responsibleUserId,
                  startedAt: lockedRun.startedAt ?? claimedAt,
                  contextSnapshot: withHostBootIdInRunContext(
                    withQueuedCommentIdsInRunContext(lockedRun.contextSnapshot, liveIds),
                    hostBootId,
                  ),
                  updatedAt: claimedAt,
                }).where(and(eq(heartbeatRuns.id, lockedRun.id), eq(heartbeatRuns.status, "queued"))).returning(),
              ]);
              if (!claimedRun) throw new StaleClaimRollback();
              wakeupAlreadyClaimedInTx = true;
              if (claimedRun) await stampClaimedExecution(tx as unknown as Db, lockedIssue, claimedRun);
              confirmRunAdmissionStillOpen(claimedRun);
              return { kind: "claimed" as const, run: claimedRun };
            })
            .catch((error) => {
              if (error instanceof StaleClaimRollback || isExternalChatWaitAuthorizationContention(error) || error instanceof RunAdmissionClosedDuringClaim)
                return { kind: "stale" as const, run: null };
              if (error instanceof AgentRunSlotsFull) {
                if (slots) slots.full = true;
                return { kind: "stale" as const, run: null };
              }
              if (isUniqueViolation(error, "issues_open_routine_execution_uq")) {
                logger.error({ runId: run.id, issueId, err: error },
                  "claimQueuedRun: routine-execution open-slot collision; leaving run queued");
                return { kind: "stale" as const, run: null };
              }
              throw error;
            })
        : null;
    if (queuedCommentClaim?.kind === "deferred") {
      await recordConcurrentRunDeferral(run, issueId!, queuedCommentClaim.holder);
      return null;
    }
    if (queuedCommentClaim?.kind === "cancelled") {
      await appendRunEvent(queuedCommentClaim.run, {
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message:
          queuedCommentClaim.run.error ??
          "Queued messages were discarded before dispatch",
      });
      publishLiveEvent({
        companyId: queuedCommentClaim.run.companyId,
        type: "heartbeat.run.status",
        payload: {
          runId: queuedCommentClaim.run.id,
          agentId: queuedCommentClaim.run.agentId,
          status: queuedCommentClaim.run.status,
          invocationSource: queuedCommentClaim.run.invocationSource,
          triggerDetail: queuedCommentClaim.run.triggerDetail,
          error: queuedCommentClaim.run.error ?? null,
          errorCode: queuedCommentClaim.run.errorCode ?? null,
          startedAt: queuedCommentClaim.run.startedAt
            ? new Date(queuedCommentClaim.run.startedAt).toISOString()
            : null,
          finishedAt: queuedCommentClaim.run.finishedAt
            ? new Date(queuedCommentClaim.run.finishedAt).toISOString()
            : null,
        },
      });
      publishRunLifecyclePluginEvent(queuedCommentClaim.run);
      // Fire-and-forget: nothing else in this path depends on the emission,
      // so it must not delay the return.
      void emitAgentTaskRun(db, queuedCommentClaim.run);
      return null;
    }
    let ordinaryDeferredHolder: Awaited<ReturnType<typeof deferForLiveIssueHolder>> | undefined;
    const claimed = atomicClaim?.kind === "claimed"
      ? atomicClaim.run
      : queuedCommentClaim
        ? queuedCommentClaim.run
        : await withChatControlRecoveryGate(run, "claim", async (tx, gateContext) => {
          const claimValues = {
            status: "running",
            runnerProfileJson: sql`(case when jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object' then ${heartbeatRuns.runnerProfileJson} else '{}'::jsonb end) || ${JSON.stringify({ adapterDispatch: { adapterType: agent.adapterType }, ...gateContext?.chatControlProfilePatch })}::jsonb`,
            ...legacyControllerClaim(run.runtimeMode),
            responsibleUserId,
            startedAt: run.startedAt ?? claimedAt,
            contextSnapshot: withHostBootIdInRunContext(
              parseObject(run.contextSnapshot),
              hostBootId,
            ),
            updatedAt: claimedAt,
          };
          if (nativeReviewContext) {
            if (run.scheduledRetryReason === "native_provider_overloaded") {
              const predecessor = await lockIssueExecutionClaim(tx);
              if (predecessor.blocked) return null;
            }
            try {
              const reviewClaim = await tx.transaction(async (savepoint) => {
                const claim = await claimQueuedNativeReviewRun(savepoint as unknown as typeof tx, {
                  run, claimedAt, claimValues,
                  agentNameKey: normalizeAgentNameKey(agent.name),
                });
                confirmRunAdmissionStillOpen(claim);
                return claim;
              });
              return reviewClaim;
            } catch (error) {
              logger.warn(
                { err: error, runId: run.id },
                "claimQueuedRun: native-review claim failed; leaving run queued",
              );
              return null;
            }
          }
          const claimRow = (executor: Db) => executor.update(heartbeatRuns)
            .set(claimValues)
            .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "queued")))
            .returning().then((rows) => rows[0] ?? null);
          // Fold s3e: the fork's issue-less direct claim and its issue-row holder deferral,
          // plus upstream's wake-receipt/run locks and external-overlap guard on every claim.
          return (async () => {
            const claimTx = tx as unknown as Parameters<Parameters<Db["transaction"]>[0]>[0];
            const txDb = claimTx as unknown as Db;
            let lockedIssue: ClaimIssue | null = null;
            if (issueId) {
              lockedIssue = await claimTx.select({
                id: issues.id, companyId: issues.companyId,
                assigneeAgentId: issues.assigneeAgentId, executionRunId: issues.executionRunId,
                status: issues.status, executionState: issues.executionState,
              }).from(issues)
                .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
                .for("update").then((rows) => rows[0] ?? null);
              if (!lockedIssue) return null;
              const holder = await deferForLiveIssueHolder(txDb, lockedIssue);
              if (holder) {
                ordinaryDeferredHolder = holder;
                return null;
              }
              // Upstream #13973: a terminal previous owner hands the issue over only
              // after its executor and durable lease/finalization cleanup settle.
              // The fork's live-holder deferral above runs first.
              if ((await lockIssueExecutionClaim(txDb)).blocked) return null;
            }
            if (run.wakeupRequestId) await claimTx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
              eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
            )).for("update");
            const [lockedRun] = await claimTx.select().from(heartbeatRuns).where(and(
              eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId),
            )).for("update");
            if (!lockedRun || lockedRun.status !== "queued") return null;
            await withExternalAdmissionGuard(claimTx, run.companyId, run.agentId, async () => {
              await assertNoExternalOverlapAndRunSlotFree(claimTx, run);
            });
            await notifyChatRunMilestones(claimTx, { companyId: run.companyId, runId: run.id, issueId: issueId ?? undefined });
            const claimedRun = await claimRow(txDb);
            if (claimedRun && lockedIssue) await stampClaimedExecution(txDb, lockedIssue, claimedRun);
            if (claimedRun) {
              if (claimedRun.wakeupRequestId) {
                await claimTx.update(agentWakeupRequests).set({
                  status: "claimed",
                  claimedAt,
                  updatedAt: claimedAt,
                }).where(and(
                  eq(agentWakeupRequests.id, claimedRun.wakeupRequestId),
                  eq(agentWakeupRequests.companyId, claimedRun.companyId),
                  eq(agentWakeupRequests.agentId, claimedRun.agentId),
                  eq(agentWakeupRequests.status, "queued"),
                ));
                wakeupAlreadyClaimedInTx = true;
              }
              confirmRunAdmissionStillOpen(claimedRun);
            }
            return claimedRun;
          })();
        }, false, { deferClaimProfilePatch: true }).catch((error: unknown) => {
          if (isUniqueViolation(error, "issues_open_routine_execution_uq")) {
            logger.error({ runId: run.id, issueId, err: error },
              "claimQueuedRun: routine-execution open-slot collision; leaving run queued");
            return null;
          }
          if (error instanceof RunAdmissionClosedDuringClaim) return null;
          if (error instanceof AgentRunSlotsFull) {
            if (slots) slots.full = true;
            return null;
          }
          throw error;
        });
    if (!claimed) {
      if (issueId && ordinaryDeferredHolder) {
        await recordConcurrentRunDeferral(run, issueId, ordinaryDeferredHolder);
      }
      return null;
    }
    const claimTxMs = Date.now() - claimTxStartMs;
    logger.info({
      runId: claimed.id,
      companyId: claimed.companyId,
      agentId: claimed.agentId,
      issueId: issueId ?? null,
      claimPath: queuedCommentClaim ? "queued_comment" : nativeReviewContext ? "native_review" : "ordinary",
      hadPredecessorExecutionRun,
      queueWaitBeforeClaimMs,
      runAgeBeforeClaimMs,
      batch1Ms,
      batch2Ms,
      stalenessMs,
      claimTxMs,
      totalClaimMs: Date.now() - claimStartMs,
    }, "claimQueuedRun timing");

    publishLiveEvent({
      companyId: claimed.companyId,
      type: "heartbeat.run.status",
      payload: {
        runId: claimed.id,
        agentId: claimed.agentId,
        status: claimed.status,
        invocationSource: claimed.invocationSource,
        triggerDetail: claimed.triggerDetail,
        error: claimed.error ?? null,
        errorCode: claimed.errorCode ?? null,
        startedAt: claimed.startedAt
          ? new Date(claimed.startedAt).toISOString()
          : null,
        finishedAt: claimed.finishedAt
          ? new Date(claimed.finishedAt).toISOString()
          : null,
      },
    });
    publishRunLifecyclePluginEvent(claimed);

    if (atomicClaim?.kind === "claimed") return claimed;

    if (!nativeReviewContext) {
      crashPoint("wake.claim.after_run_running_before_wakeup_claimed");
      if (!wakeupAlreadyClaimedInTx) {
        await setWakeupStatus(claimed.wakeupRequestId, "claimed", { claimedAt });
      }
    }

    // Fix A (lazy locking): stamp executionRunId now that the run is actually running,
    // not at queue time. When bindClaimedIssueExecution already bound the issue
    // execution lock inside the claim transaction, avoid a redundant agent lookup
    // and duplicate issue update on the hot path.
    const claimedContext = parseObject(claimed.contextSnapshot);
    const claimedIssueId = readNonEmptyString(claimedContext.issueId);
    const claimedWakeReason = readNonEmptyString(claimedContext.wakeReason);
    if (
      !issueExecutionBoundInClaimTx &&
      !nativeReviewContext && claimedIssueId &&
      claimedWakeReason !== "source_scoped_recovery_action"
    ) {
      await db
        .update(issues)
        .set({
          executionRunId: claimed.id,
          executionAgentNameKey: normalizeAgentNameKey(agent.name),
          executionLockedAt: claimedAt,
          updatedAt: claimedAt,
        })
        .where(
          and(
            eq(issues.id, claimedIssueId),
            eq(issues.companyId, claimed.companyId),
            // Mention/context runs can touch an issue, but only the current assignee
            // owns the issue execution lock shown as the active run.
            eq(issues.assigneeAgentId, claimed.agentId),
            ["native_safe_replacement", "native_provider_overloaded"].includes(claimed.scheduledRetryReason ?? "")
              ? or(
                  isNull(issues.checkoutRunId),
                  eq(issues.checkoutRunId, claimed.id),
                )
              : undefined,
            or(
              isNull(issues.executionRunId),
              eq(issues.executionRunId, claimed.id),
            ),
          ),
        );
    }

    return claimed;
  }

  // startNextQueuedRunForAgent checks admission suppression once, then claims
  // runs (sets status "running"), then dispatches each to executeRun, which
  // checks suppression again before it does any work. Suppression (task
  // drain, worktree mode, a database restore) can start in the gap between
  // those two checks. When executeRun's check catches that, the run is
  // already claimed — release it back to "queued" so it does not keep a
  // running execution lock that nothing will ever process. This runs inside
  // the same promise startNextQueuedRunForAgent already tracks in
  // activeRunExecutionPromises, so getTaskDrainStatus() keeps reporting the
  // run as active until the release finishes.
  //
  // The run row, the wakeup request, and the issue execution lock all guard
  // the same claim, so one transaction commits all three writes together. A
  // partial write (for example the run flips to "queued" but the wakeup or
  // issue update then fails) would let the execution promise clear from
  // activeRunExecutionPromises while the wakeup stayed "claimed" or the
  // issue stayed locked to a queued run — task-drain status would then read
  // quiescent while the database still held part of the old claim.
  async function releaseRunClaimedJustBeforeSuppression(runId: string) {
    const now = new Date();
    await db.transaction(async (tx) => {
      const [candidate] = await tx.select({
        companyId: heartbeatRuns.companyId,
        issueId: heartbeatRuns.issueId,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
        .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "running"))).for("update");
      if (!candidate) return;
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
      const snapshot = parseObject(candidate.contextSnapshot);
      const rawBoundIssueId =
        candidate.nativeIssueId ??
        candidate.issueId ??
        readNonEmptyString(snapshot.issueId) ??
        readNonEmptyString(snapshot.taskId) ??
        undefined;
      const boundIssueId = rawBoundIssueId && isUuidLike(rawBoundIssueId)
        ? rawBoundIssueId
        : undefined;
      await notifyChatRunMilestones(tx, { companyId: candidate.companyId, runId,
        issueId: boundIssueId });
      const released = await tx
        .update(heartbeatRuns)
        .set({
          status: "queued",
          startedAt: null,
          responsibleUserId: null,
          updatedAt: now,
        })
        .where(
          and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "running")),
        )
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!released) return;

      if (released.wakeupRequestId) {
        await tx
          .update(agentWakeupRequests)
          .set({ status: "queued", claimedAt: null, updatedAt: now })
          .where(and(eq(agentWakeupRequests.id, released.wakeupRequestId), ne(agentWakeupRequests.status, "cancelled")));
      }

      const context = parseObject(released.contextSnapshot);
      const issueId = readNonEmptyString(context.issueId);
      if (issueId) {
        await tx
          .update(issues)
          .set({
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(issues.id, issueId),
              eq(issues.companyId, released.companyId),
              eq(issues.executionRunId, released.id),
            ),
          );
      }
    });
  }

  async function cancelQueuedRunForBlockedDependencies(
    run: typeof heartbeatRuns.$inferSelect,
    issueId: string,
    unresolvedBlockerIssueIds: string[],
  ) {
    const now = new Date();
    const reason =
      "Cancelled because issue dependencies are still blocked; Paperclip will wake the assignee when blockers resolve";
    const cancelled = await cancelRunIfStillQueued(run.id, {
      finishedAt: now,
      error: reason,
      errorCode: "issue_dependencies_blocked",
      resultJson: {
        ...parseObject(run.resultJson),
        stopReason: "issue_dependencies_blocked",
        effectiveTimeoutSec: 0,
        timeoutConfigured: false,
        timeoutSource: "dependency_gate",
        timeoutFired: false,
      },
    });
    if (!cancelled) return null;

    await setWakeupStatus(run.wakeupRequestId, "skipped", {
      finishedAt: now,
      error: reason,
    });

    await db.transaction(async tx => {
      await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: run.companyId, issueId });
      await notifyNativeStatusReassessment(tx, { companyId: run.companyId, issueId });
      await tx
      .update(issues)
      .set({
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(issues.companyId, run.companyId),
          eq(issues.id, issueId),
          eq(issues.executionRunId, run.id),
        ),
      );
    });

    await appendRunEvent(cancelled, {
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: reason,
      payload: {
        issueId,
        unresolvedBlockerIssueIds,
      },
    });

    return cancelled;
  }

  type QueuedRunStaleness =
    | { stale: false; defer?: boolean }
    | {
        stale: true;
        reason: string;
        errorCode:
          | "issue_not_found"
          | "issue_in_backlog"
          | "issue_assignee_changed"
          | "issue_terminal_status"
          | "issue_not_in_progress"
          | "issue_execution_lock_changed"
          | "issue_review_participant_changed"
          | "issue_continuation_waiting_on_review"
          | "native_review_assignment_already_claimed"
          | "retry_lineage_invalid";
        details: Record<string, unknown>;
        // Agent that owns the issue now and must be woken in the cancelled run's
        // place. null means this is a deliberate no-enqueue case (the issue is
        // gone, terminal, parked, or has no agent owner) — the reason string must
        // then not promise a wake.
        handoffAgentId: string | null;
      };

  // SUP-16050: whether the card's *structured* state shows the executor is
  // genuinely parked awaiting a reviewer decision — the only basis on which the
  // stale-queued-run gate may cancel a continuation wake. A parking summary is
  // prose and must never override card state. Two shapes qualify: the card is in
  // the review stage, or its review stage is pending with a current participant
  // who is not the issue's agent assignee. The SUP-15899 shape
  // (in_progress + changes_requested + returnAssignee == assignee) is
  // deliberately excluded so the executor's continuation is not cancelled from a
  // misleading summary.
  function isContinuationAwaitingReviewerDecision(
    issue: Pick<
      typeof issues.$inferSelect,
      "status" | "assigneeAgentId" | "executionState"
    >,
  ): boolean {
    if (issue.status === "in_review") return true;
    const executionState = parseIssueExecutionState(issue.executionState);
    if (!executionState || executionState.status !== "pending") return false;
    const currentParticipant = executionState.currentParticipant;
    if (!currentParticipant) return false;
    if (currentParticipant.type === "agent") {
      return Boolean(
        currentParticipant.agentId &&
          currentParticipant.agentId !== issue.assigneeAgentId,
      );
    }
    // A user holds the ball; the agent executor is never that participant.
    return true;
  }

  async function evaluateQueuedRunStaleness(
    run: typeof heartbeatRuns.$inferSelect,
    issueId: string,
    context: Record<string, unknown>,
    dbOrTx: Db = db,
  ): Promise<QueuedRunStaleness> {
    const issue = await dbOrTx
      .select({
        id: issues.id,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        executionRunId: issues.executionRunId,
        executionState: issues.executionState,
        completedAt: issues.completedAt,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
      .then((rows) => rows[0] ?? null);

    if (!issue) {
      return {
        stale: true,
        errorCode: "issue_not_found",
        reason: "Cancelled because the target issue no longer exists",
        details: { issueId },
        handoffAgentId: null,
      };
    }

    // Mirrors the self-lineage rule in decideQueuedRunStaleness (SUP-24883):
    // the atomic claim's lineage walk can never resolve a run that names itself.
    if (run.status === "queued" && run.retryOfRunId === run.id) {
      return {
        stale: true,
        errorCode: "retry_lineage_invalid",
        reason: "Cancelled because the queued run names itself as its retry predecessor",
        details: { issueId, retryOfRunId: run.retryOfRunId },
        handoffAgentId: null,
      };
    }

    const wakeCommentId = deriveCommentId(context, null);
    const isInteractionWake = allowsIssueInteractionWake(
      context,
      ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
    );
    const resumeIntent =
      context.resumeIntent === true || context.followUpRequested === true;
    const wakeReason = readNonEmptyString(context.wakeReason);
    const retryReason =
      readNonEmptyString(context.retryReason) ??
      run.scheduledRetryReason ??
      null;
    const interactionResolvedAt = readNonEmptyString(
      context.interactionResolvedAt,
    );
    const hasResolvedInteractionEvidence =
      interactionResolvedAt !== null &&
      !Number.isNaN(Date.parse(interactionResolvedAt));
    const isResolvedInteractionContinuation =
      isResolvedInteractionContinuationWakeContext(context);
    // #13063: a connection intent is answered while the task is parked in
    // review -- native waiting moves the issue to `in_review` -- so a
    // connection continuation must survive the `in_progress` requirement
    // below. This mirrors `decideQueuedRunStaleness` in
    // `modules/run-dispatch/domain/policy.ts` and the
    // `["in_progress", "in_review"]` checkout predicate the dispatch site
    // already uses, whose comment promises this gate applies "the same
    // active-status predicate". Without it the gate cancels the run
    // `issue_not_in_progress` before dispatch is ever reached.
    //
    // Slice 2d: upstream #13318 (24007a980) widened that policy from
    // `requiresInProgress: !(isConnectionContinuation && issueStatus === "in_review")`
    // to `requiresInProgress: issueStatus !== "in_review"`, so ANY resolved-interaction
    // continuation -- not just a connection intent -- now survives `in_review`. This
    // path does not call the policy module, it mirrors it, so the exemption is widened
    // here to match. Without this the folded upstream case
    // ["rejected", "request_confirmation"] cancels `issue_not_in_progress`.
    const isConnectionContinuation =
      (isResolvedInteractionContinuation &&
        context.interactionKind === "connection_intent") ||
      context.source === "connection_tools.refreshed";

    // Mirror of the policy module's remaining status exemptions: a saved
    // human response answering a dependency-blocked or agent-blocking
    // question is delivered while the issue stays `blocked`, and a question
    // answer on a never-started task survives `todo`.
    const startsUnstartedTask =
      issue.status === "todo" &&
      isResolvedInteractionContinuation &&
      (await isUnstartedTaskQuestionAnswer(db, {
        companyId: run.companyId,
        issueId,
        interactionId: context.interactionId,
      }).catch(() => false));
    const answersBlockedTask =
      issue.status === "blocked" &&
      isResolvedInteractionContinuation &&
      ((context.dependencyBlockedInteraction === true &&
        (await isVerifiedDependencyInteractionResponse(db, {
          companyId: run.companyId,
          issueId,
          agentId: run.agentId,
          context,
        }).catch(() => false))) ||
        (await agentBlockingQuestionState(db, {
          companyId: run.companyId,
          issueId,
          agentId: run.agentId,
          context,
        }).catch(() => null)) !== null);

    // An answer saved before the task completed is still owed delivery
    // (upstream's owedInteractionAnswer): the continuation runs and the
    // release reopens or keeps the card per its own rules. An answer saved
    // only after completion stays stale.
    const answersSettledTask =
      isResolvedInteractionContinuation &&
      typeof context.interactionId === "string" &&
      isUuidLike(context.interactionId) &&
      (await dbOrTx
        .select({ resolvedAt: issueThreadInteractions.resolvedAt })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, run.companyId),
          eq(issueThreadInteractions.id, context.interactionId),
        ))
        .then((rows) => {
          const resolvedAt = rows[0]?.resolvedAt;
          return Boolean(resolvedAt && issue.completedAt && resolvedAt.getTime() <= issue.completedAt.getTime());
        }).catch(() => false));

    if (
      (isResolvedInteractionContinuation || isConnectionContinuation) &&
      issue.status !== "in_review" &&
      issue.status !== "in_progress" &&
      !startsUnstartedTask &&
      !answersBlockedTask &&
      !answersSettledTask
    ) {
      return {
        stale: true,
        errorCode: "issue_not_in_progress",
        reason: `Cancelled because resolved-interaction continuation issue is no longer in_progress (current status: ${issue.status}) before the queued run could start`,
        details: { issueId, currentStatus: issue.status, requiredStatus: "in_progress" },
        handoffAgentId: null,
      };
    }

    // Mirror of the policy module's backlog gate: an assignment wake whose
    // task was moved to backlog before dispatch must not start.
    if (wakeReason === "issue_assigned" && issue.status === "backlog") {
      return {
        stale: true,
        errorCode: "issue_in_backlog",
        reason: "Cancelled because the task moved to backlog before its assignment run could start",
        details: { issueId, currentStatus: issue.status },
        handoffAgentId: null,
      };
    }

    // Deliberately NOT widened to `|| isConnectionContinuation` the way
    // upstream's policy is: upstream cancels here with no handoff, whereas a
    // `connection_tools.refreshed` wake that is not itself a resolved-interaction
    // continuation falls through to this fork's general assignee gate below,
    // which keeps SUP-10605's handoff and SUP-15237's review-participant
    // exemption. Revisit with the D9 run-dispatch port.
    if (
      isResolvedInteractionContinuation &&
      issue.assigneeAgentId !== run.agentId
    ) {
      return {
        stale: true,
        errorCode: "issue_assignee_changed",
        reason:
          "Cancelled because resolved-interaction continuation issue changed assignee before the queued run could start",
        details: {
          issueId,
          previousAssigneeAgentId: run.agentId,
          currentAssigneeAgentId: issue.assigneeAgentId,
        },
        handoffAgentId:
          issue.assigneeAgentId && issue.assigneeAgentId !== run.agentId
            ? issue.assigneeAgentId
            : null,
      };
    }

    if (
      (issue.status === "in_progress" || issue.status === "in_review") &&
      !wakeCommentId &&
      !hasResolvedInteractionEvidence &&
      (wakeReason === "issue_continuation_needed" ||
        retryReason === "issue_continuation_needed")
    ) {
      const queuedWake = parseObject(context.paperclipWake);
      const queuedContinuationSummary =
        readNonEmptyString(
          parseObject(context.paperclipContinuationSummary).body,
        ) ??
        readNonEmptyString(parseObject(queuedWake.continuationSummary).body);
      const currentContinuationSummary = queuedContinuationSummary
        ? null
        : await getIssueContinuationSummaryDocument(dbOrTx, issueId);
      const continuationSummaryBody =
        queuedContinuationSummary ?? currentContinuationSummary?.body ?? null;
      // SUP-16050: a parking summary is prose, not card state. Only cancel when
      // the structured state independently confirms the executor is parked
      // awaiting a reviewer decision; otherwise the summary overrode unambiguous
      // card state (in_progress + changes_requested + returnAssignee == assignee)
      // and destroyed the only remaining wake path for the executor.
      if (
        continuationSummaryParksExecutor(continuationSummaryBody) &&
        isContinuationAwaitingReviewerDecision(issue)
      ) {
        const executionStateStatus =
          parseIssueExecutionState(issue.executionState)?.status ?? null;
        return {
          stale: true,
          errorCode: "issue_continuation_waiting_on_review",
          reason:
            "Cancelled because the issue is awaiting a reviewer decision and the continuation summary says the executor should wait for reviewer feedback or approval before more work starts",
          details: {
            issueId,
            wakeReason,
            retryReason,
            nextAction: continuationSummaryBody,
            issueStatus: issue.status,
            executionStateStatus,
            assigneeAgentId: issue.assigneeAgentId,
          },
          handoffAgentId: null,
        };
      }
    }

    const reviewExecutionState =
      issue.status === "in_review"
        ? parseIssueExecutionState(issue.executionState)
        : null;
    const reviewParticipant = reviewExecutionState?.currentParticipant ?? null;
    const isCurrentReviewParticipant =
      reviewParticipant?.type === "agent" &&
      reviewParticipant.agentId === run.agentId;
    // A native reviewer is not the issue assignee by design; exempt only while
    // the assignment still validates and the run's creating wake carries the
    // server-set native-review provenance, so stale or forged-marker runs fall
    // to the assignee gate. A lookup error must not abort the whole sweep: log
    // it and let the claim revalidate (its own failure leaves this run queued).
    const nativeReviewContext = readNativeReviewAssignmentContext(context);
    let isNativeReviewRun = false;
    let duplicateNativeReviewRun = false;
    let nativeReviewLookupDeferred = false;
    if (nativeReviewContext) {
      try {
        const assignment = await getNativeReviewAssignment(dbOrTx, {
          companyId: run.companyId, issueId, agentId: run.agentId,
          contextSnapshot: nativeReviewContext,
        });
        if (assignment) {
          const wake = run.wakeupRequestId
            ? await dbOrTx
                .select({
                  reason: agentWakeupRequests.reason,
                  idempotencyKey: agentWakeupRequests.idempotencyKey,
                  payload: agentWakeupRequests.payload,
                  requestedByActorType: agentWakeupRequests.requestedByActorType,
                  requestedByActorId: agentWakeupRequests.requestedByActorId,
                })
                .from(agentWakeupRequests)
                .where(
                  and(
                    eq(agentWakeupRequests.id, run.wakeupRequestId),
                    eq(agentWakeupRequests.companyId, run.companyId),
                    eq(agentWakeupRequests.agentId, run.agentId),
                  ),
                )
                .then((rows) => rows[0] ?? null)
            : null;
          const hasWakeProvenance = isNativeReviewWakeProvenance(wake, {
            ...nativeReviewContext,
            issueId,
          });

          if (hasWakeProvenance) {
            // Only a sibling that is itself a provenance-bound native review
            // counts toward the single-claim rule; an ordinary run carrying
            // a copied interaction id must not block this review.
            const siblingCandidates = await dbOrTx
              .select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot })
              .from(heartbeatRuns)
              .innerJoin(
                agentWakeupRequests,
                and(
                  eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId),
                  eq(agentWakeupRequests.companyId, run.companyId),
                  eq(agentWakeupRequests.agentId, heartbeatRuns.agentId),
                ),
              )
              .where(
                and(
                  eq(heartbeatRuns.companyId, run.companyId),
                  ne(heartbeatRuns.id, run.id),
                  inArray(heartbeatRuns.status, ["running", "succeeded"]),
                  sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
                  sql`${heartbeatRuns.contextSnapshot} ->> 'nativeReviewInteractionId' = ${nativeReviewContext.nativeReviewInteractionId}`,
                  sql`${heartbeatRuns.contextSnapshot} ->> 'nativeReviewDecisionId' = ${nativeReviewContext.nativeReviewDecisionId}`,
                  inArray(agentWakeupRequests.reason, ["native_completion_review", "issue_execution_promoted"]),
                  eq(agentWakeupRequests.idempotencyKey, `native-review:${nativeReviewContext.nativeReviewInteractionId}`),
                  eq(agentWakeupRequests.requestedByActorType, "system"),
                  or(
                    eq(agentWakeupRequests.requestedByActorId, "native-status-committer"),
                    sql`${agentWakeupRequests.requestedByActorId} like 'native-status-wake-dispatch:%'`,
                  ),
                  sql`coalesce(${agentWakeupRequests.payload} ->> 'nativeReviewInteractionId', ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'nativeReviewInteractionId') = ${nativeReviewContext.nativeReviewInteractionId}`,
                  sql`coalesce(${agentWakeupRequests.payload} ->> 'nativeReviewDecisionId', ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'nativeReviewDecisionId') = ${nativeReviewContext.nativeReviewDecisionId}`,
                  sql`coalesce(${agentWakeupRequests.payload} ->> 'issueId', ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId') = ${issueId}`,
                ),
              )
              .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id))
              .limit(5);
            let sibling: { id: string } | null = null;
            for (const candidate of siblingCandidates) {
              if (
                await isNativeReviewRunBoundToCommitterWake(dbOrTx, {
                  companyId: run.companyId,
                  issueId,
                  runId: candidate.id,
                  contextSnapshot: candidate.contextSnapshot,
                })
              ) {
                sibling = candidate;
                break;
              }
            }
            if (sibling) duplicateNativeReviewRun = true;
            else {
              const binding = await readNativeReviewCommitterWakeBinding(dbOrTx, {
                companyId: run.companyId,
                issueId,
                contextSnapshot: context,
              });
              if (binding?.runId === run.id) isNativeReviewRun = true;
              // The committer intent exists but the dispatcher has not bound
              // it to any run yet (immediate start raced the assignment):
              // defer this run instead of cancelling or exempting it.
              else if (binding && binding.runId === null) nativeReviewLookupDeferred = true;
            }
          }
        }
      } catch (error) {
        // Fail closed for admission without aborting the sweep: leave this
        // run queued for a later sweep instead of exempting or cancelling it.
        logger.warn(
          { err: error, runId: run.id, issueId },
          "evaluateQueuedRunStaleness: native-review assignment lookup failed; leaving run queued",
        );
        nativeReviewLookupDeferred = true;
      }
    }
    if (nativeReviewLookupDeferred) return { stale: false, defer: true };
    if (duplicateNativeReviewRun && nativeReviewContext) {
      return {
        stale: true,
        errorCode: "native_review_assignment_already_claimed",
        reason:
          "Cancelled because another run already claimed this native-review assignment before the queued run could start",
        details: {
          issueId,
          nativeReviewInteractionId: nativeReviewContext.nativeReviewInteractionId,
        },
        handoffAgentId: null,
      };
    }
    // A run carrying native-review markers that no longer validates can never
    // be claimed as a native review, so it must not survive on a legacy
    // exemption (interaction wake, review participant, or recovery) and stay
    // queued for every sweep.
    if (nativeReviewContext && !isNativeReviewRun && !nativeReviewLookupDeferred) {
      const nextOwnerAgentId =
        (reviewParticipant?.type === "agent" ? reviewParticipant.agentId : null) ??
        issue.assigneeAgentId;
      const handoffAgentId = nextOwnerAgentId && nextOwnerAgentId !== run.agentId
        ? nextOwnerAgentId
        : null;
      return {
        stale: true,
        errorCode: "issue_assignee_changed",
        reason: handoffAgentId
          ? "Cancelled because the native-review assignment is no longer valid before the queued run could start; the current owner will be woken instead"
          : "Cancelled because the native-review assignment is no longer valid before the queued run could start; the issue has no agent owner, so no replacement run was queued",
        details: {
          issueId,
          previousAssigneeAgentId: run.agentId,
          currentAssigneeAgentId: issue.assigneeAgentId,
        },
        handoffAgentId,
      };
    }

    const recoveryActionId = readNonEmptyString(context.recoveryActionId);
    const authorizedSourceScopedRecovery =
      wakeReason === "source_scoped_recovery_action" && recoveryActionId
        ? await dbOrTx
            .select({ id: issueRecoveryActions.id })
            .from(issueRecoveryActions)
            .where(
              and(
                eq(issueRecoveryActions.id, recoveryActionId),
                eq(issueRecoveryActions.companyId, run.companyId),
                eq(issueRecoveryActions.sourceIssueId, issue.id),
                eq(issueRecoveryActions.ownerAgentId, run.agentId),
                inArray(issueRecoveryActions.status, ["active", "escalated"]),
              ),
            )
            .limit(1)
            .then((rows) => Boolean(rows[0]))
        : false;

    if (
      issue.assigneeAgentId !== run.agentId &&
      !isInteractionWake &&
      !isCurrentReviewParticipant &&
      !isNativeReviewRun &&
      !isNonAssigneeWorkspaceBusyRetry(retryReason, context) &&
      !authorizedSourceScopedRecovery
    ) {
      // Prefer the in-review participant when one is set: on an in_review issue
      // that agent is the owner the staleness gate below will actually accept,
      // so waking it converges in one hop instead of bouncing via the assignee.
      const nextOwnerAgentId =
        (reviewParticipant?.type === "agent" ? reviewParticipant.agentId : null) ??
        issue.assigneeAgentId;
      const handoffAgentId = nextOwnerAgentId && nextOwnerAgentId !== run.agentId
        ? nextOwnerAgentId
        : null;
      return {
        stale: true,
        errorCode: "issue_assignee_changed",
        reason: handoffAgentId
          ? "Cancelled because issue assignee changed before the queued run could start; the new owner will be woken instead"
          : "Cancelled because issue assignee changed before the queued run could start; the issue has no agent owner, so no replacement run was queued",
        details: {
          issueId,
          previousAssigneeAgentId: run.agentId,
          currentAssigneeAgentId: issue.assigneeAgentId,
        },
        handoffAgentId,
      };
    }

    if (issue.status === "done" || issue.status === "cancelled") {
      // Upstream #14408 (run-dispatch policy terminalBypass): a verified
      // completed onboarding report still runs on its Done parent.
      const completedOnboardingReport =
        issue.status === "done" &&
        wakeReason === "issue_children_completed" &&
        (await isCompletedOnboardingHandoffWake(dbOrTx, {
          companyId: run.companyId,
          issueId,
          agentId: run.agentId,
          reason: wakeReason,
          contextSnapshot: context,
        }));
      if (!resumeIntent && !wakeCommentId && !completedOnboardingReport && !answersSettledTask) {
        return {
          stale: true,
          errorCode: "issue_terminal_status",
          reason: `Cancelled because issue reached terminal status (${issue.status}) before the queued run could start`,
          details: { issueId, currentStatus: issue.status },
          handoffAgentId: null,
        };
      }
    }

    if (
      retryReason === MAX_TURN_CONTINUATION_RETRY_REASON &&
      issue.status !== "in_progress"
    ) {
      return {
        stale: true,
        errorCode: "issue_not_in_progress",
        reason: `Cancelled because max-turn continuation issue is no longer in_progress (current status: ${issue.status}) before the queued run could start`,
        details: { issueId, currentStatus: issue.status, requiredStatus: "in_progress" },
        handoffAgentId: null,
      };
    }

    if (
      retryReason === MAX_TURN_CONTINUATION_RETRY_REASON &&
      issue.executionRunId !== null &&
      issue.executionRunId !== run.id
    ) {
      return {
        stale: true,
        errorCode: "issue_execution_lock_changed",
        reason:
          "Cancelled because max-turn continuation no longer owns the issue execution lock before the queued run could start",
        details: {
          issueId,
          expectedExecutionRunId: run.id,
          currentExecutionRunId: issue.executionRunId,
        },
        handoffAgentId: null,
      };
    }

    if (issue.status === "in_review") {
      const currentParticipant =
        reviewExecutionState?.currentParticipant ?? null;
      if (currentParticipant) {
        const participantMatches =
          currentParticipant.type === "agent" &&
          currentParticipant.agentId === run.agentId;
        if (!participantMatches && !wakeCommentId && !isNativeReviewRun) {
          const participantAgentId =
            currentParticipant.type === "agent" ? currentParticipant.agentId ?? null : null;
          const handoffAgentId = participantAgentId && participantAgentId !== run.agentId
            ? participantAgentId
            : null;
          return {
            stale: true,
            errorCode: "issue_review_participant_changed",
            reason: handoffAgentId
              ? "Cancelled because the in-review participant changed before the queued run could start; the current participant will be woken instead"
              : "Cancelled because the in-review participant changed before the queued run could start; the current participant is not an agent, so no replacement run was queued",
            details: {
              issueId,
              currentStageType: reviewExecutionState?.currentStageType ?? null,
              currentParticipant,
            },
            handoffAgentId,
          };
        }
      }
    }

    return { stale: false };
  }

  async function cancelRunForStaleIssue(
    run: typeof heartbeatRuns.$inferSelect,
    issueId: string,
    staleness: Extract<QueuedRunStaleness, { stale: true }>,
  ) {
    const now = new Date();
    const cancelled = await setRunStatus(run.id, "cancelled", {
      finishedAt: now,
      error: staleness.reason,
      errorCode: staleness.errorCode,
      resultJson: {
        ...parseObject(run.resultJson),
        stopReason: staleness.errorCode,
        effectiveTimeoutSec: 0,
        timeoutConfigured: false,
        timeoutSource: "stale_queued_run_gate",
        timeoutFired: false,
      },
    });
    if (!cancelled) return null;

    await setWakeupStatus(run.wakeupRequestId, "skipped", {
      finishedAt: now,
      error: staleness.reason,
    });

    await db
      .update(issues)
      .set({
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(issues.companyId, run.companyId),
          eq(issues.id, issueId),
          eq(issues.executionRunId, run.id),
        ),
      );

    await appendRunEvent(cancelled, {
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: staleness.reason,
      payload: staleness.details,
    });

    // SUP-16050: this cancel used to be silent on the issue timeline — it lived
    // only in the run row and the run event. Surface it as issue activity so the
    // "why did this stop?" trail is diagnosable without reading run internals.
    if (staleness.errorCode === "issue_continuation_waiting_on_review") {
      await logActivity(db, {
        companyId: run.companyId,
        actorType: "system",
        actorId: "heartbeat",
        agentId: run.agentId,
        runId: run.id,
        action: "issue.continuation_cancelled_waiting_on_review",
        entityType: "issue",
        entityId: issueId,
        issueId,
        details: {
          runId: run.id,
          gate: "stale_queued_run_gate",
          stopReason: "issue_continuation_waiting_on_review",
          issueStatus: (staleness.details.issueStatus as string | null) ?? null,
          executionStateStatus:
            (staleness.details.executionStateStatus as string | null) ?? null,
          wakeReason: (staleness.details.wakeReason as string | null) ?? null,
        },
      });
    }

    return cancelled;
  }

  async function enqueueStaleRunHandoffWake(input: {
    cancelledRun: typeof heartbeatRuns.$inferSelect;
    previousContext: Record<string, unknown>;
    issueId: string;
    staleness: Extract<QueuedRunStaleness, { stale: true }>;
  }) {
    const { cancelledRun, previousContext, issueId, staleness } = input;
    const handoffAgentId = staleness.handoffAgentId;
    if (!handoffAgentId || handoffAgentId === cancelledRun.agentId) return null;

    const previousHopsRaw = Number(previousContext[STALE_RUN_HANDOFF_HOPS_KEY] ?? 0);
    const previousHops =
      Number.isFinite(previousHopsRaw) && previousHopsRaw > 0 ? Math.floor(previousHopsRaw) : 0;
    const hops = previousHops + 1;

    const recordOutcome = async (level: "info" | "warn", message: string, extra: Record<string, unknown>) => {
      await appendRunEvent(cancelledRun, {
        eventType: "lifecycle",
        stream: "system",
        level,
        message,
        payload: { issueId, handoffAgentId, errorCode: staleness.errorCode, hops, ...extra },
      });
    };

    if (hops > STALE_RUN_HANDOFF_MAX_HOPS) {
      logger.warn(
        { runId: cancelledRun.id, issueId, handoffAgentId, hops },
        "claimQueuedRun: stale-run handoff hop limit reached; not re-enqueueing",
      );
      await recordOutcome(
        "warn",
        "Stale-run handoff stopped at the hop limit; issue ownership is still contradictory",
        {},
      );
      return null;
    }

    // SUP-15589: bound the alternating `setup_failed` -> `issue_assignee_changed`
    // cycle. These runs die before the adapter starts, so the hop counter above never
    // advances (the handoff run is never itself re-cancelled as stale) and this path
    // would otherwise hand off forever. Once the issue has accumulated enough
    // consecutive pre-adapter setup failures, stop handing off and record the
    // exhaustion on the run.
    const preAdapterSetupFailureStreak = await countPreAdapterSetupFailureStreakForIssue(
      db,
      cancelledRun.companyId,
      issueId,
    );
    if (preAdapterSetupFailureStreak >= PRE_ADAPTER_SETUP_FAILURE_MAX_ATTEMPTS) {
      logger.warn(
        { runId: cancelledRun.id, issueId, handoffAgentId, preAdapterSetupFailureStreak },
        "claimQueuedRun: pre-adapter setup failure bound reached; not re-enqueueing stale-run handoff",
      );
      await recordOutcome(
        "warn",
        `Bounded retry exhausted after ${preAdapterSetupFailureStreak} consecutive pre-adapter setup failures on this issue; not queueing another stale-run handoff`,
        {
          preAdapterSetupFailureStreak,
          maxAttempts: PRE_ADAPTER_SETUP_FAILURE_MAX_ATTEMPTS,
        },
      );
      return null;
    }

    try {
      const handoffRun = await enqueueWakeup(handoffAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId, staleRunHandoffFromRunId: cancelledRun.id },
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: "issue_assigned",
          source: "heartbeat.stale_run_handoff",
          staleRunHandoffFromRunId: cancelledRun.id,
          staleRunHandoffFromAgentId: cancelledRun.agentId,
          staleRunHandoffErrorCode: staleness.errorCode,
          [STALE_RUN_HANDOFF_HOPS_KEY]: hops,
          // The one automatic review-path recovery must not restart through a handoff of its own run.
          ...(isIssueReviewPathRecoveryRun(previousContext) ? { reviewPathRecoveryAttempt: 1 } : {}),
        },
        idempotencyKey: `stale-run-handoff:${cancelledRun.id}:${handoffAgentId}`,
        requestedByActorType: "system",
        requestedByActorId: "heartbeat",
      });

      if (handoffRun) {
        logger.info(
          { runId: cancelledRun.id, issueId, handoffAgentId, handoffRunId: handoffRun.id },
          "claimQueuedRun: queued stale-run handoff wake for the issue's current owner",
        );
        await recordOutcome("info", "Queued a replacement run for the issue's current owner", {
          handoffRunId: handoffRun.id,
        });
      } else {
        logger.warn(
          { runId: cancelledRun.id, issueId, handoffAgentId },
          "claimQueuedRun: stale-run handoff wake was deferred or skipped",
        );
        await recordOutcome(
          "warn",
          "Stale-run handoff wake was deferred or skipped; no replacement run is queued yet",
          { handoffRunId: null },
        );
      }
      return handoffRun;
    } catch (err) {
      logger.error(
        { err, runId: cancelledRun.id, issueId, handoffAgentId },
        "claimQueuedRun: stale-run handoff wake failed",
      );
      await recordOutcome("warn", "Stale-run handoff wake failed; no replacement run is queued", {
        handoffRunId: null,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async function resumeDeferredExecutionReceipts(scope: DeferredReceiptRecoveryOptions = {}) {
    if ((await getSchedulingSuppression()).suppressed) return;
    const usePrepared = supportsPreparedStatements(db);
    let scopedProbe: {
      status: string;
      reason: string | null;
      requestedByActorType: string | null;
      idempotencyKey: string | null;
      hasExecutionWait: boolean;
      hasQueuedCommentInterrupt: boolean;
      hasTaskRetryChat: boolean;
    } | null = null;
    if (scope.requestId) {
      const [row] = usePrepared
        ? await deferredScopedProbeStatements(db, scope.companyId ? "company_request" : "request").execute({
            requestId: scope.requestId,
            ...(scope.companyId ? { companyId: scope.companyId } : {}),
          })
        : await db
            .select({
              status: agentWakeupRequests.status,
              reason: agentWakeupRequests.reason,
              requestedByActorType: agentWakeupRequests.requestedByActorType,
              idempotencyKey: agentWakeupRequests.idempotencyKey,
              hasExecutionWait: sql<boolean>`${agentWakeupRequests.payload}->'executionWait' is not null`,
              hasQueuedCommentInterrupt: sql<boolean>`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null`,
              hasTaskRetryChat: sql<boolean>`${agentWakeupRequests.payload}#>>'{taskRetry,chatActionId}' is not null or ${agentWakeupRequests.payload}#>>'{taskRetry,queuedChatRequestId}' is not null`,
            })
            .from(agentWakeupRequests)
            .where(and(
              eq(agentWakeupRequests.id, scope.requestId),
              scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
            ))
            .limit(1);
      if (!row || row.status !== "deferred_issue_execution") return;
      scopedProbe = row;
    }
    const needsExecutionWaitComments = !scopedProbe
      || scopedProbe.reason === "task_retry"
      || (scopedProbe.hasExecutionWait && !scopedProbe.hasQueuedCommentInterrupt && scopedProbe.requestedByActorType === "user");
    if (needsExecutionWaitComments) {
      await resumeExecutionWaitComments(scope);
    }
    const cutoff = await getWorktreeExecutionCutoff();
    const scopeShape = deferredScopeShape(scope.companyId, scope.requestId, cutoff);
    const scopeNoCutoffShape = deferredScopeNoCutoffShape(scope.companyId, scope.requestId);
    const scopeParams = {
      ...(scope.companyId ? { companyId: scope.companyId } : {}),
      ...(scope.requestId ? { requestId: scope.requestId } : {}),
      ...(cutoff ? { cutoff } : {}),
    };
    const staleBefore = new Date(Date.now() - 30_000);
    const pendingInterrupts: Array<{ id: string; companyId: string }> = scopedProbe && !scopedProbe.hasQueuedCommentInterrupt
      ? []
      : usePrepared
        ? await deferredPendingInterruptsStatements(db, scopeShape).execute({ ...scopeParams, staleBefore })
        : await db.select({ id: agentWakeupRequests.id, companyId: agentWakeupRequests.companyId })
            .from(agentWakeupRequests).innerJoin(companies, eq(companies.id, agentWakeupRequests.companyId))
            .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
              scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
              sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
              eq(companies.status, "active"),
              sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null`,
              lte(agentWakeupRequests.updatedAt, staleBefore),
              cutoff ? gte(agentWakeupRequests.requestedAt, cutoff) : undefined))
            .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
    for (const wake of pendingInterrupts) {
      const touchNow = new Date();
      if (usePrepared) {
        await touchDeferredWakeupStatement(db).execute({ id: wake.id, now: touchNow });
      } else {
        await db.update(agentWakeupRequests).set({ updatedAt: touchNow }).where(and(
          eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.status, "deferred_issue_execution"),
        ));
      }
      await resumeQueuedCommentInterrupt(wake.companyId, wake.id).catch(err => {
        scope.onError?.(err);
        logger.warn({ err, queueId: wake.id }, "failed to resume interrupted comment queue");
      });
    }
    // Work-intent outbox: a message refused by a pause waits for the pause to
    // lift, not behind the run. Lifting the pause is the operator's explicit
    // authorization to send what the pause refused, as Send is after a Stop:
    // when the pause stopped the task's run, the release drain never promotes
    // queued work behind that acknowledged stop, so the lifted pause issues the
    // task's next explicit wake here. It reconsiders the exact saved receipt
    // through normal admission (a refusal rewrites the receipt in place) and
    // adopts it atomically, so it is delivered once. It runs before the
    // stranded-queue pass, which touches each saved wake.
    const skipPauseLifted = scopedProbe !== null && (
      !scopedProbe.hasExecutionWait
      || scopedProbe.requestedByActorType !== "user"
      || Boolean(scopedProbe.idempotencyKey?.startsWith("chat-inbound:"))
    );
    const pauseLifted: Array<{ wake: typeof agentWakeupRequests.$inferSelect }> = skipPauseLifted
      ? []
      : usePrepared
        ? await deferredPauseLiftedStatements(db, scopeShape).execute(scopeParams)
        : await db.select({ wake: agentWakeupRequests })
            .from(agentWakeupRequests)
            .innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
              sql`${issues.id} = ${WAKEUP_PAYLOAD_ISSUE_UUID_SQL}`,
              eq(issues.assigneeAgentId, agentWakeupRequests.agentId), isNull(issues.executionRunId),
              notInArray(issues.status, ["done", "cancelled"])))
            .innerJoin(companies, and(eq(companies.id, agentWakeupRequests.companyId), eq(companies.status, "active")))
            .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
              scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
              sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`, isNull(agentWakeupRequests.runId),
              // Only messages the pause path saved (never a chat-inbound receipt,
              // which resumes through its own live authorization), and only pauses
              // this query can see lifted. A refusal by any other gate rewrites the
              // receipt's reason, so it never retries in a loop here.
              // A message the reconciler saved after its wake was lost waits on no
              // hold, so the same explicit wake sends it.
              sql`${agentWakeupRequests.payload}->'executionWait'->>'trigger' in ('pause_lifted', 'reconciler_backstop')`,
              sql`${agentWakeupRequests.payload}->'executionWait'->>'reason' in ('company.inactive', 'agent.not_invokable', 'wake_lost')`,
              eq(agentWakeupRequests.requestedByActorType, "user"),
              sql`(${issues.conversationAgentId} is null or ${issues.conversationUserId} = ${agentWakeupRequests.requestedByActorId} or coalesce(${agentWakeupRequests.payload}->>'mutation', '') <> 'annotation_reaction')`,
              sql`coalesce(${agentWakeupRequests.idempotencyKey}, '') not like 'chat-inbound:%'`,
              sql`exists (select 1 from agents pause_agent where pause_agent.id = ${agentWakeupRequests.agentId}
                and pause_agent.status not in ('paused', 'terminated', 'pending_approval'))`,
              sql`NOT EXISTS (SELECT 1 FROM heartbeat_runs live_issue_run
                WHERE live_issue_run.company_id = ${issues.companyId}
                  AND (live_issue_run.context_snapshot->>'issueId' = ${issues.id}::text
                    OR live_issue_run.native_issue_id = ${issues.id})
                  AND live_issue_run.status IN ('queued', 'running', 'scheduled_retry'))`,
              cutoff ? gte(agentWakeupRequests.requestedAt, cutoff) : undefined))
            .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
    const pauseLiftedIssues = new Set<string>();
    for (const { wake } of pauseLifted) {
      const issueKey = `${wake.companyId}:${String(wake.payload?.issueId)}`;
      if (pauseLiftedIssues.has(issueKey)) continue;
      pauseLiftedIssues.add(issueKey);
      // Consumption is per comment. The wake adopts every saved message of
      // the task for this agent, so each receipt drops the comments a
      // completed run already received; a receipt left empty is consumed.
      const issueKeyId = String(wake.payload?.issueId);
      const saved: Array<{ id: string; payload: typeof agentWakeupRequests.$inferSelect["payload"] }> = usePrepared
        ? await deferredSavedIssueWakesStatement(db).execute({
            companyId: wake.companyId, agentId: wake.agentId, issueId: issueKeyId,
          })
        : await db.select().from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.companyId, wake.companyId), eq(agentWakeupRequests.agentId, wake.agentId),
            eq(agentWakeupRequests.status, "deferred_issue_execution"), isNull(agentWakeupRequests.runId),
            sql`${agentWakeupRequests.payload}->>'issueId' = ${issueKeyId}`));
      for (const receipt of saved) {
        const commentIds = queuedCommentIdsFromWakePayload(receipt.payload);
        const delivered = await deliveredQueuedCommentIds(db, { companyId: wake.companyId, issueId: issueKeyId,
          agentId: wake.agentId, commentIds: commentIds.filter(isUuidLike) });
        if (delivered.size === 0) continue;
        const remaining = commentIds.filter(commentId => !delivered.has(commentId));
        const now = new Date();
        await db.update(agentWakeupRequests).set(remaining.length === 0
          ? { status: "cancelled", finishedAt: now, updatedAt: now, error: QUEUED_MESSAGES_DELIVERED_REASON }
          : { payload: withQueuedCommentIdsInWakePayload(parseObject(receipt.payload), remaining), updatedAt: now })
          .where(and(eq(agentWakeupRequests.id, receipt.id), eq(agentWakeupRequests.status, "deferred_issue_execution")));
      }
      const [current] = usePrepared
        ? await deferredCurrentWakePayloadStatement(db).execute({ id: wake.id })
        : await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.id, wake.id),
            eq(agentWakeupRequests.status, "deferred_issue_execution")));
      if (!current) continue;
      wake.payload = current.payload;
      const context = parseObject(parseObject(wake.payload)[DEFERRED_WAKE_CONTEXT_KEY]);
      const { executionWait: _wait, [DEFERRED_WAKE_CONTEXT_KEY]: _context, ...payload } = parseObject(wake.payload);
      await enqueueWakeup(wake.agentId, {
        source: wake.source as WakeupOptions["source"], triggerDetail: wake.triggerDetail as WakeupOptions["triggerDetail"],
        reason: wake.reason ?? undefined, payload, contextSnapshot: context,
        requestedByActorType: wake.requestedByActorType as WakeupOptions["requestedByActorType"],
        requestedByActorId: wake.requestedByActorId ?? undefined,
        ...(payload.mutation === "annotation_reaction" ? { allowRunCoalescing: false } : {}),
      }, wake.id, wake.payload?.interactionOrigin).catch(err => {
        if (err instanceof PersistedExecutionWaitRefusal) return;
        scope.onError?.(err);
        logger.warn({ err, requestId: wake.id }, "a message saved during a pause could not resume");
      });
    }

    // A server restart or a message/cleanup race can leave a deferred wake
    // after its owner has released the issue lock. Revisit it through the same
    // release admission, so recovery holds and operator Stops still apply.
    const orphanedChatWakes: Array<{ id: string; companyId: string; issueId: string | null }> = scopedProbe && !scopedProbe.idempotencyKey?.startsWith("chat-inbound:")
      ? []
      : usePrepared
        ? await deferredOrphanedChatWakesStatements(db, scopeNoCutoffShape).execute({
            ...(scope.companyId ? { companyId: scope.companyId } : {}),
            ...(scope.requestId ? { requestId: scope.requestId } : {}),
          })
        : await db.select({
            id: agentWakeupRequests.id,
            companyId: agentWakeupRequests.companyId,
            issueId: sql<string | null>`${agentWakeupRequests.payload}->>'issueId'`,
          }).from(agentWakeupRequests)
            .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
              scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
              sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`, isNull(agentWakeupRequests.runId),
              sql`${agentWakeupRequests.idempotencyKey} like 'chat-inbound:%'`,
              sql`EXISTS (SELECT 1 FROM chat_actions chat_wake_source WHERE chat_wake_source.company_id = ${agentWakeupRequests.companyId}
                AND chat_wake_source.id = ${agentWakeupRequests.id} AND chat_wake_source.kind = 'inbound_wakeup')`,
              sql`NOT EXISTS (SELECT 1 FROM issues chat_wake_issue WHERE chat_wake_issue.company_id = ${agentWakeupRequests.companyId}
                AND chat_wake_issue.id = ${WAKEUP_PAYLOAD_ISSUE_UUID_SQL})`))
            .limit(50);
    for (const wake of orphanedChatWakes) {
      await recordDeferredChatWakeDecline(db, { companyId: wake.companyId, issueId: String(wake.issueId),
        requestId: wake.id }, { settle: "task_missing" }).then(recorded => {
        if (recorded) logger.warn({ requestId: wake.id, reason: recorded.reason, outcome: recorded.outcome, attempts: recorded.attempts },
          "saved chat source could not resume after recovery");
      }).catch(err => {
        scope.onError?.(err);
        logger.warn({ err, requestId: wake.id }, "saved chat source could not record its resume outcome");
      });
    }
    const strandedQueues: Array<{ wake: typeof agentWakeupRequests.$inferSelect }> = scopedProbe && scopedProbe.hasQueuedCommentInterrupt
      ? []
      : usePrepared
        ? await deferredStrandedQueuesStatements(db, scopeShape).execute(scopeParams)
        : await db.select({ wake: agentWakeupRequests })
            .from(agentWakeupRequests)
            .innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
              sql`${issues.id} = ${WAKEUP_PAYLOAD_ISSUE_UUID_SQL}`,
              or(eq(issues.assigneeAgentId, agentWakeupRequests.agentId),
                sql`${agentWakeupRequests.payload} #>> '{_paperclipWakeContext,wakeReason}' = 'issue_comment_mentioned'`)))
            .innerJoin(companies, and(eq(companies.id, issues.companyId), eq(companies.status, "active")))
            .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
              scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
              sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
              isNull(issues.executionRunId),
              or(and(
                sql`jsonb_typeof(${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}') = 'array'`,
                sql`${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}' <> '[]'::jsonb`,
              ), sql`${agentWakeupRequests.payload}->>'mutation' = 'interaction'`,
              sql`${agentWakeupRequests.payload}->>'mutation' = 'annotation_reaction'`,
              dependencyResolvedWakePayloadSql, assignmentWakePayloadSql),
              sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is null`,
              scope.requestId ? undefined : sql`coalesce((${agentWakeupRequests.payload} #>> ${`{${DEFERRED_CHAT_WAKE_RETRY_KEY},nextAttemptAt}`})::timestamptz <= now(), true)`,
              sql`NOT EXISTS (SELECT 1 FROM heartbeat_runs live_issue_run
                WHERE live_issue_run.company_id = ${issues.companyId}
                  AND (live_issue_run.context_snapshot->>'issueId' = ${issues.id}::text
                    OR live_issue_run.native_issue_id = ${issues.id})
                  AND live_issue_run.status IN ('queued', 'running', 'scheduled_retry'))`,
              cutoff ? gte(agentWakeupRequests.requestedAt, cutoff) : undefined))
            .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
    const releasedNativeSources = new Set<string>();
    for (const { wake } of strandedQueues) {
      const ownerWake = isDependencyResolvedWakePayload(wake.payload) || isAssignmentWakePayload(wake.payload)
        || wake.payload?.mutation === "annotation_reaction";
      if (!ownerWake && !queuedCommentIdsFromWakePayload(wake.payload).length &&
          !await readQueuedInteractionResponse(db, wake.companyId, String(wake.payload?.issueId), wake.payload)) continue;
      const issueIdStr = String(wake.payload?.issueId);
      const [latest] = usePrepared
        ? await deferredLatestIssueRunStatement(db).execute({ companyId: wake.companyId, issueId: issueIdStr })
        : await db.select({
            id: heartbeatRuns.id,
            companyId: heartbeatRuns.companyId,
            status: heartbeatRuns.status,
            finishedAt: heartbeatRuns.finishedAt,
            startedAt: heartbeatRuns.startedAt,
            runtimeMode: heartbeatRuns.runtimeMode,
            errorCode: heartbeatRuns.errorCode,
            sourceVersion: sql<string>`${heartbeatRuns}.xmin::text`,
          }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, wake.companyId),
            sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueIdStr}`,
            or(isNull(heartbeatRuns.nativeIssueId), sql`${heartbeatRuns.nativeIssueId}::text = ${issueIdStr}`),
          )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
      if (!wake.idempotencyKey?.startsWith("chat-inbound:")) {
        const touchNow = new Date();
        if (usePrepared) {
          await touchDeferredWakeupStatement(db).execute({ id: wake.id, now: touchNow });
        } else {
          await db.update(agentWakeupRequests).set({ updatedAt: touchNow }).where(and(
            eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.status, "deferred_issue_execution"),
          ));
        }
      }
      if (!latest || !latest.finishedAt || !isHeartbeatRunTerminalStatus(latest.status)) continue;
      if (latest.runtimeMode !== "legacy" && latest.runtimeMode !== "native") continue;
      if (wake.idempotencyKey?.startsWith("chat-inbound:")) {
        const chatScope = { companyId: wake.companyId, issueId: issueIdStr, requestId: wake.id };
        await resumeDeferredChatWake(db, { ...chatScope, agentId: wake.agentId, recoverySweep: true })
          .then(decline => decline ?? null, err => err instanceof PersistedExecutionWaitRefusal ? null : deferredChatWakeDeclineForError(err))
          .then(async decline => {
            if (!decline) {
              if (wake.payload?.[DEFERRED_CHAT_WAKE_RETRY_KEY]) await clearDeferredChatWakeRetry(db, chatScope);
              return;
            }
            const recorded = await recordDeferredChatWakeDecline(db, chatScope, decline);
            if (!recorded) return;
            logger.warn({ requestId: wake.id, reason: recorded.reason, outcome: recorded.outcome, attempts: recorded.attempts,
              silent: "silent" in recorded ? recorded.silent : undefined }, "saved chat source could not resume after recovery");
            if (recorded.outcome === "retry") scope.onDeferredDeadline?.(recorded.nextAttemptAt);
          }).catch(err => {
            scope.onError?.(err);
            logger.warn({ err, requestId: wake.id }, "saved chat source could not record its resume outcome");
          });
        continue;
      }
      const releaseSource = `${latest.companyId}:${issueIdStr}:${latest.id}:${latest.sourceVersion}`;
      if (latest.runtimeMode === "native" && releasedNativeSources.has(releaseSource)) continue;
      if (latest.runtimeMode === "legacy") {
        const cancelledAdmission = latest.status === "cancelled" && !latest.startedAt &&
          latest.errorCode === "execution_reconciliation_required";
        if ((latest.status !== "cancelled" || cancelledAdmission) && await getExecutionBlocker(db, wake.companyId, issueIdStr)) {
          await resumeSavedLegacyComments(wake.companyId, wake.id).catch(err => {
            scope.onError?.(err);
            logger.warn({ err, queueId: wake.id }, "failed to deliver saved legacy comment after recovery stopped");
          });
        }
      }
      await releaseIssueExecutionAndPromote(latest, { suppressImmediateRecovery: true, resumeStrandedQueue: true }).then(() => {
        if (latest.runtimeMode === "native") releasedNativeSources.add(releaseSource);
      }).catch(err => {
        scope.onError?.(err);
        logger.warn({ err, queueId: wake.id }, "failed to promote stranded comments");
      });
    }

    // The cancellation marker is durable intent. Retry while its exact queue
    // is still deferred, including after a failed cleanup promotion or restart.
    // Normal admission still checks process ownership, leases, pauses, and scope.
    // Fold D9: select the whole run row; the fork's in-file releaseIssueExecutionAndPromote needs
    // more than upstream's { id, companyId }.
    const interruptedQueues = usePrepared
      ? await deferredInterruptedQueuesStatements(db, scopeShape).execute(scopeParams)
      : await db
        .select({ run: heartbeatRuns })
        .from(agentWakeupRequests)
        .innerJoin(heartbeatRuns, and(
          sql`${heartbeatRuns.resultJson}->>'queuedCommentInterruptQueueId' = ${agentWakeupRequests.id}::text`,
          eq(heartbeatRuns.companyId, agentWakeupRequests.companyId),
          eq(heartbeatRuns.agentId, agentWakeupRequests.agentId),
        ))
        .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
        .where(and(
          scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
          scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
          sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
          sql`${heartbeatRuns.status} = 'cancelled'`,
          sql`${heartbeatRuns.runtimeMode} = 'legacy'`,
          eq(companies.status, "active"),
          cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
        ));
    for (const { run } of interruptedQueues) {
      await releaseIssueExecutionAndPromote(run, { suppressImmediateRecovery: true }).catch((err) => {
        scope.onError?.(err);
        logger.error({ err, runId: run.id }, "failed to retry interrupted comment queue");
      });
    }

  }

  async function resumeQueuedRuns() {
    if (isRunAdmissionClosed()) return;
    await resumeDeferredExecutionReceipts();
    await resumeQueuedRunsAfterDrain();
  }

  // Release admission promptly without first scanning unrelated recovery work.
  // Every run still passes the ordinary per-agent claim and dispatch gates.
  // Fork: the drive stays instance-wide even for a company `scope`, because the
  // live-run cap orders admission across companies (startQueuedRunsInAdmissionOrder).
  async function resumeQueuedRunsAfterDrain(_scope?: { companyId: string }) {
    const refreshing = refreshRunAdmission();
    if (refreshing) await refreshing;
    if (isRunAdmissionClosed() || (await getSchedulingSuppression()).suppressed) return;
    const cutoff = await getWorktreeExecutionCutoff();
    if (cutoff) {
      const legacyQueuedRuns = await db
        .select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId })
        .from(heartbeatRuns)
        .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
        .where(
          and(
            eq(heartbeatRuns.status, "queued"),
            eq(companies.status, "active"),
            lt(heartbeatRuns.createdAt, cutoff),
          ),
        );
      for (const run of legacyQueuedRuns) {
        const result = await runDispatch.cancelStaleQueuedRun({
          runId: run.id,
          companyId: run.companyId,
          expectedStatus: "queued",
          worktreeExecutionCutoff: cutoff,
        });
        if (result.outcome === "cancelled") {
          applyRunDispatchPostCommitEffects(result.postCommitEffects);
        }
      }
    }

    await startQueuedRunsInAdmissionOrder(cutoff, true);
  }

  // Startup fast path: start queued turns that never executed, on agents with
  // no run left `running` by the previous process and no queued retry or
  // continuation. Those agents' runs depend on restart recovery and wait for
  // the full queued-run pass. Every run still passes the ordinary per-agent
  // claim and dispatch gates, exactly as a new wakeup during startup would.
  async function resumeFreshQueuedRunsAtStartup() {
    if (isRunAdmissionClosed() || (await getSchedulingSuppression()).suppressed) return { agents: 0 };
    const cutoff = await getWorktreeExecutionCutoff();
    const rows = await db
      .selectDistinct({ agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
      .where(
        and(
          eq(heartbeatRuns.status, "queued"),
          eq(companies.status, "active"),
          cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
          sql`not exists (
            select 1 from heartbeat_runs prior
            where prior.agent_id = ${heartbeatRuns.agentId}
              and (prior.status = 'running' or (prior.status = 'queued' and (
                prior.started_at is not null or prior.retry_of_run_id is not null
                or coalesce(prior.process_loss_retry_count, 0) > 0
                or coalesce(prior.continuation_attempt, 0) > 0)))
          )`,
        ),
      );
    for (const { agentId } of rows) {
      await startNextQueuedRunForAgent(agentId, true);
    }
    return { agents: rows.length };
  }

  // A 403 from claimQueuedRun comes from the run's own persisted identity
  // (an unverifiable interrupt receipt, a manual wake with no user). Those rows
  // do not change, so the claim fails the same way on every pass and restart.
  function isPermanentClaimRejection(err: unknown): err is HttpError {
    return err instanceof HttpError && err.status === 403;
  }

  // Other 4xx rejections can clear later (a responsible user gets assigned, a
  // conflicting claim finishes). Keep the run queued, but do not let it stop
  // the rest of the queue or startup recovery.
  function isDeferrableClaimRejection(err: unknown): err is HttpError {
    return err instanceof HttpError && err.status >= 400 && err.status < 500;
  }

  // Settle runs that can never be claimed. Letting the error escape stalls the
  // agent's queue and, during startup recovery, stops the server from booting.
  async function cancelRejectedQueuedRuns(
    rejected: Array<{ run: typeof heartbeatRuns.$inferSelect; err: HttpError }>,
  ) {
    for (const { run, err } of rejected) {
      logger.warn(
        { err, runId: run.id, agentId: run.agentId, companyId: run.companyId },
        "cancelling queued heartbeat run whose claim was rejected",
      );
      try {
        await cancelRunInternal(
          run.id,
          `Cancelled because the queued run cannot be claimed: ${err.message}`,
          { errorCode: "queued_run_claim_rejected" },
        );
      } catch (cancelErr) {
        logger.error(
          { err: cancelErr, runId: run.id },
          "failed to cancel queued heartbeat run whose claim was rejected; it stays queued for the next recovery pass",
        );
      }
    }
  }

  async function attachQueuedSetupRequest(agent: typeof agents.$inferSelect) {
    if (isAgentAwaitingSetup(agent)) await connectionIntentService(db)
      .requestForQueuedAgentSetup(agent.companyId, agent.id)
      .catch(() => logger.warn({ agentId: agent.id }, "Could not attach queued agent setup connection request"));
  }

  const declinedAgedClaimAt = new Map<string, number>();

  function noteDeclinedAgedClaim(run: QueuedRunCandidate, reason: string) {
    const now = Date.now();
    if (!hasQueuedRunAged(run, new Date(now))) return;
    declinedAgedClaimAt.set(run.id, now);
    logger.warn({ runId: run.id, agentId: run.agentId, companyId: run.companyId, reason,
      queuedForMs: now - run.createdAt.getTime() },
    "long-queued heartbeat run was offered a free slot but could not be claimed; it stays queued and the next oldest run takes its turn");
  }

  const claimBackoffs = new Map<string, { agentId: string; issueId: string | null; attempts: number; until: number;
    taskStamp: string | null }>();

  function claimBackedOff(runId: string, now: Date, taskStamp: string | null) {
    const backoff = claimBackoffs.get(runId);
    return Boolean(backoff && backoff.until > now.getTime() && backoff.taskStamp === taskStamp);
  }

  function backOffClaim(run: QueuedRunCandidate, personRun: boolean, taskStamp: string | null) {
    if (!hasQueuedRunAged(run, new Date())) return;
    const attempts = (claimBackoffs.get(run.id)?.attempts ?? 0) + 1;
    const delayMs = personRun ? QUEUED_PERSON_RUN_CLAIM_BACKOFF_MS
      : Math.min(QUEUED_RUN_CLAIM_BACKOFF_BASE_MS * 2 ** (attempts - 1), QUEUED_RUN_CLAIM_BACKOFF_MAX_MS);
    claimBackoffs.set(run.id, { agentId: run.agentId, issueId: readNonEmptyString(parseObject(run.contextSnapshot).issueId),
      attempts, until: Date.now() + delayMs, taskStamp });
  }

  function releaseClaimBackoffsForTask(run: Pick<HeartbeatRun, "issueId" | "contextSnapshot">) {
    const issueId = run.issueId ?? readNonEmptyString(parseObject(run.contextSnapshot).issueId);
    if (!issueId) return;
    for (const [runId, backoff] of claimBackoffs) {
      if (backoff.issueId === issueId) claimBackoffs.delete(runId);
    }
  }

  function queuedRunTaskStamp(run: QueuedRunCandidate,
    issueById: Map<string, { status: string; updatedAt: Date; executionRunId: string | null }>) {
    const issueId = readNonEmptyString(parseObject(run.contextSnapshot).issueId);
    const issue = issueId ? issueById.get(issueId) : null;
    return issue ? `${issue.status}:${issue.updatedAt.getTime()}:${issue.executionRunId ?? ""}` : null;
  }

  function forgetSettledClaimBackoffs(agentId: string, queuedRuns: QueuedRunCandidate[]) {
    const queued = new Set(queuedRuns.map(run => run.id));
    for (const [runId, backoff] of claimBackoffs) {
      if (backoff.agentId === agentId && !queued.has(runId)) claimBackoffs.delete(runId);
    }
  }

  function pruneDeclinedAgedClaims(now: Date) {
    for (const [id, at] of declinedAgedClaimAt) {
      if (now.getTime() - at >= QUEUED_RUN_AGING_MS) declinedAgedClaimAt.delete(id);
    }
  }

  async function queuedRunDispatcherForAgent<R extends QueuedRunCandidate>(
    agent: typeof agents.$inferSelect,
    queuedRuns: R[],
    dependencyReadiness: Map<string, { isDependencyReady: boolean }>,
    issueById: Map<string, { status: string; priority: string | null; updatedAt: Date; executionRunId: string | null;
      createdByUserId: string | null }>,
  ) {
    const now = new Date();
    pruneDeclinedAgedClaims(now);
    const runById = new Map(queuedRuns.map(run => [run.id, run]));
    const { facts, dispatchInput, personOriginChecked } = await queuedRunDispatchFacts(db, {
      agent, queuedRuns, dependencyReadiness, issueById, now,
      shareDeferred: runId => declinedAgedClaimAt.has(runId) || claimBackedOff(runId, now, queuedRunTaskStamp(runById.get(runId)!, issueById)) });
    const dispatcher = createQueuedRunDispatcher(facts, dispatchInput);
    const byRun = new Map(facts.map(entry => [entry.run, entry]));
    return {
      next: () => dispatcher.next()?.run ?? null,
      claimed: (run: R) => { const entry = byRun.get(run); if (entry) dispatcher.claimed(entry); },
      personRun: (run: R) => {
        const entry = byRun.get(run);
        return Boolean(entry && queuedRunDispatchClass(entry, now) === "person" && isPersonRequestedRun(entry));
      },
      personOrigin: (run: R) => personOriginChecked ? byRun.get(run)?.requestedByUser ?? false : undefined,
    };
  }

  function startClaimedRun(
    claimedRun: typeof heartbeatRuns.$inferSelect,
    claimedAgent: typeof agents.$inferSelect,
  ) {
    onClaimedRunPrefetch?.(claimedRun, claimedAgent);
    const execution = outsideAgentDispatch(() => executeRun(claimedRun.id)).catch((err) => {
      logger.error(
        { err, runId: claimedRun.id },
        "queued heartbeat execution failed",
      );
    });
    activeRunExecutionPromises.add(execution);
    void execution.finally(() => {
      activeRunExecutionPromises.delete(execution);
    });
  }

  function startNextQueuedRunForAgent(
    agentId: string,
    startOptions: { fromAdmissionDrive?: boolean; retryRefused?: boolean; triedRunIds?: ReadonlySet<string> } | boolean = {},
    retryRefusedArgument = false,
    _directHint?: DirectClaimHint,
  ) {
    const fromAdmissionDrive = typeof startOptions === "object" && startOptions.fromAdmissionDrive === true;
    // The admission drive is the recovery path that restores inline setup
    // cards for retained queued turns; attach the setup request there too.
    const attachSetupRequest = startOptions === true || fromAdmissionDrive;
    const retryRefused = typeof startOptions === "object" ? startOptions.retryRefused === true : retryRefusedArgument;
    const triedRunIds = (typeof startOptions === "object" && startOptions.triedRunIds) || new Set<string>();
    return requestQueuedDispatch(agentId, {
      attachSetupRequest, fromAdmissionDrive, retryRefused, triedRunIds,
      continuesChain: typeof startOptions === "object" && startOptions.triedRunIds !== undefined,
    });
  }

  // Upstream #21433: one dispatch pass per agent at a time. Triggers that
  // arrive during a pass merge into one follow-up pass.
  function requestQueuedDispatch(agentId: string, request: QueuedDispatchRequest) {
    return dispatchForAgent<QueuedDispatchRequest, Array<typeof heartbeatRuns.$inferSelect>>(agentId, {
      request,
      idle: [],
      merge: (current, next) => ({
        attachSetupRequest: current.attachSetupRequest || next.attachSetupRequest,
        fromAdmissionDrive: current.fromAdmissionDrive && next.fromAdmissionDrive,
        retryRefused: current.retryRefused || next.retryRefused,
        continuesChain: current.continuesChain && next.continuesChain,
        triedRunIds: current.continuesChain && next.continuesChain
          ? new Set([...current.triedRunIds, ...next.triedRunIds]) : new Set<string>(),
        directHint: undefined,
      }),
      run: (pass, signal) => runQueuedDispatchPass(agentId, pass, signal),
      track: (pass) => {
        const tracked = pass.then(() => undefined);
        activeRunExecutionPromises.add(tracked);
        void tracked.finally(() => activeRunExecutionPromises.delete(tracked));
      },
    });
  }

  async function runQueuedDispatchPass(
    agentId: string,
    { attachSetupRequest, fromAdmissionDrive, retryRefused, triedRunIds }: QueuedDispatchRequest,
    signal: AbortSignal,
  ): Promise<{ value: Array<typeof heartbeatRuns.$inferSelect>; settle: () => Promise<void> }> {
    const noWork = { value: [] as Array<typeof heartbeatRuns.$inferSelect>, settle: async () => {} };
    if (isRunAdmissionClosed() || (await getSchedulingSuppression()).suppressed) return noWork;
    const cutoff = await getWorktreeExecutionCutoff();
    // Cancelled after the start lock is released: cancelRunInternal promotes the
    // agent's next queued run, which takes this same lock.
    const rejectedClaims: Array<{ run: typeof heartbeatRuns.$inferSelect; err: HttpError }> = [];
    // SUP-24563: runs this evaluation leaves queued because of the global
    // live-run cap. They replace the agent's cap-waiter entries when it ends.
    const liveRunCapDeferred: LiveRunCapQueueEntry[] = [];
    const deferredPostCommitEffects: WakeQueuePostCommitEffect[] = [];
    const deferredCancellations: Array<() => Promise<void>> = [];
    let cancellationReason: string | undefined;
    // A claim failure that is neither a permanent nor a deferrable rejection
    // (a failed claim write, not a refused claim) must surface to the caller
    // instead of being settled by the per-agent sweep guard below.
    let claimFailure: unknown;
    let capStoppedWithWorkRemaining = false;
    const triedThisPass: string[] = [];

    const settle = async () => {
      // Dispatch promoted inputs after the agent's pass has ended.
      try {
        await applyWakeQueuePostCommitEffects(deferredPostCommitEffects);
      } finally {
        try {
          if (cancellationReason) await cancelActiveForAgentInternal(agentId, cancellationReason);
          await cancelRejectedQueuedRuns(rejectedClaims);
          for (const cancel of deferredCancellations) {
            await cancel().catch((err) => logger.warn({ err, agentId },
              "queued heartbeat run refused by a pause hold could not be cancelled; the next claim retries it"));
          }
        } finally {
          // A counted run that just ended (settle, cancel and reap all land
          // here) may free a slot owed to another agent's cap-waiter.
          if (!fromAdmissionDrive) scheduleLiveRunCapDrain();
        }
      }
    };
    let claimedResult: Array<typeof heartbeatRuns.$inferSelect>;
    try {
      claimedResult = await withAgentStartLock(agentId, () => liveRunCapAdmission.evaluateAgent(agentId, liveRunCapDeferred, async () => {
     try {
      const agent = await getAgent(agentId);
      if (!agent) return [];
      // Shutdown may close admission while the queue scan is in flight; a run
      // not yet claimed stays queued for the next server (upstream #19238).
      if (isRunAdmissionClosed()) return [];
      const companyAgents = await listCompanyAgentOrgRows(agent.companyId);
      const invokability = evaluateAgentInvokability(toAgentOrgRow(agent), companyAgents);
      if (!invokability.invokable) {
        if (attachSetupRequest) await attachQueuedSetupRequest(agent);
        if (shouldCancelRunsForNonInvokableAgent(invokability)) {
          cancellationReason = `Cancelled because the agent is not invokable: ${invokability.reason}`;
        }
        return [];
      }
      const policy = parseHeartbeatPolicy(agent);
      const runningCount = await countSlotOccupyingRunsForAgent(agentId);
      const availableSlots = Math.max(
        0,
        policy.maxConcurrentRuns - runningCount,
      );
      if (availableSlots <= 0) return [];

      const queuedRuns = await db
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.agentId, agentId),
            eq(heartbeatRuns.status, "queued"),
            cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
          ),
        )
        .orderBy(asc(heartbeatRuns.createdAt));
      forgetSettledClaimBackoffs(agentId, queuedRuns);
      if (queuedRuns.length === 0) return [];
      if (queuedRuns.every(run => !run.startedAt) && !(await canStartNewExternalBotWork(agent))) return [];

      // One candidate needs no batch ordering read: claimQueuedRun performs
      // the fresh authoritative dependency check before any start.
      const dependencyReadiness: Awaited<ReturnType<typeof listQueuedRunDependencyReadiness>> = queuedRuns.length === 1
        ? new Map()
        : await listQueuedRunDependencyReadiness(agent.companyId, queuedRuns);
      const queuedIssueIds = [
        ...new Set(
          queuedRuns
            .map((run) =>
              readNonEmptyString(parseObject(run.contextSnapshot).issueId),
            )
            .filter((issueId): issueId is string => Boolean(issueId)),
        ),
      ];
      const issueRows = await db
        .select({
          id: issues.id,
          status: issues.status,
          priority: issues.priority,
          updatedAt: issues.updatedAt,
          executionRunId: issues.executionRunId,
          createdByUserId: issues.createdByUserId,
        })
        .from(issues)
        .where(
          queuedIssueIds.length > 0
            ? and(
                eq(issues.companyId, agent.companyId),
                inArray(issues.id, queuedIssueIds),
              )
            : sql`false`,
        );
      const issueById = new Map(issueRows.map((row) => [row.id, row]));
      const dispatcher = await queuedRunDispatcherForAgent(agent, queuedRuns, dependencyReadiness, issueById);
      // SUP-24563: a counted agent admits through the global live-run cap; an
      // external session (exempt) and a cap that is off take today's path.
      const liveRunCap = isLiveRunCapExemptAgent(agent) ? null : await resolveLiveRunCap();
      const liveRunCapEntries = liveRunCap
        ? new Map(
            (await listLiveRunCapCandidates(inArray(heartbeatRuns.id, queuedRuns.map((run) => run.id))))
              .map((candidate) => [candidate.runId, candidate]),
          )
        : null;
      const liveRunCapEntryFor = (run: typeof heartbeatRuns.$inferSelect): LiveRunCapQueueEntry =>
        liveRunCapEntries?.get(run.id) ?? {
          runId: run.id,
          agentId: run.agentId,
          runClass: "general",
          createdAtMs: run.createdAt.getTime(),
        };
      // Router run-cap start gate, for opted-in agents only (router-run-cap.ts).
      // The reservation is held until the claimed runs are `running` in the
      // database, so another agent's claim loop counts them either way.
      const routerRunCapGate = isRouterRunCapOptedIn(agent.adapterConfig)
        ? options.routerRunCapGate !== undefined
          ? options.routerRunCapGate
          : getRouterRunCapGate()
        : null;
      const routerRunCapAdmission = routerRunCapGate
        ? await routerRunCapGate.admit({
            agentId,
            companyId: agent.companyId,
            requested: Math.min(availableSlots, queuedRuns.length),
          })
        : null;
      const startSlots = routerRunCapAdmission
        ? Math.min(availableSlots, routerRunCapAdmission.granted)
        : availableSlots;

      const claimedRuns: Array<typeof heartbeatRuns.$inferSelect> = [];
      const startedClaimIds = new Set<string>();
      // Upstream: a claimed run starts inside the claim loop, before the next
      // claim is attempted (the resolved-run lease clock starts at once).
      const startClaimedNow = (claimedRun: typeof heartbeatRuns.$inferSelect) => {
        if (startedClaimIds.has(claimedRun.id)) return;
        startedClaimIds.add(claimedRun.id);
        onClaimedRunPrefetch?.(claimedRun, agent);
        const execution = outsideAgentDispatch(() => executeRun(claimedRun.id)).catch((err) => {
          logger.error(
            { err, runId: claimedRun.id },
            "queued heartbeat execution failed",
          );
        });
        activeRunExecutionPromises.add(execution);
        void execution.finally(() => {
          activeRunExecutionPromises.delete(execution);
        });
      };
      const slots = { full: false };
      let claimAttempts = 0;
      try {
        for (let queuedRun = dispatcher.next(); queuedRun; queuedRun = dispatcher.next()) {
          if (isRunAdmissionClosed()) break;
          if (claimedRuns.length >= startSlots) break;
          if (slots.full || signal.aborted) break;
          const taskStamp = queuedRunTaskStamp(queuedRun, issueById);
          if (triedRunIds.has(queuedRun.id) || (!retryRefused && claimBackedOff(queuedRun.id, new Date(), taskStamp))) continue;
          // Cap-waiters are full: only a higher cap class than every waiter can still be admitted.
          if (liveRunCapDeferred.length > 0 && claimedRuns.length + liveRunCapDeferred.length >= availableSlots) {
            const rank = liveRunCapClassRank(liveRunCapEntryFor(queuedRun).runClass);
            if (liveRunCapDeferred.some((entry) => liveRunCapClassRank(entry.runClass) <= rank)) continue;
          }
          if (claimAttempts >= QUEUED_RUN_CLAIM_ATTEMPTS_PER_PASS) {
            capStoppedWithWorkRemaining = liveRunCapDeferred.length === 0;
            break;
          }
          const start = await reserveAutomaticRunStart(db, queuedRun, { personOrigin: dispatcher.personOrigin(queuedRun) });
          if (start.held) continue;
          claimAttempts += 1;
          triedThisPass.push(queuedRun.id);
          let releaseLiveRunCapSlot: (() => void) | null = null;
          if (liveRunCap) {
            // Gate BEFORE the claim: a run that does not fit is never claimed,
            // so it is never claimed-then-released; it simply stays queued.
            const entry = liveRunCapEntryFor(queuedRun);
            const admission = await admitUnderLiveRunCap(entry, liveRunCap);
            if (!admission.admitted) {
              // A decision that overran the lock deadline (a stuck read) leaves
              // the run queued and out of line; stop this pass for the agent so
              // one stuck read costs one deadline, not one per queued run.
              if (admission.timedOut) break;
              liveRunCapDeferred.push(entry);
              continue;
            }
            releaseLiveRunCapSlot = admission.release;
          }
          let claimed: typeof heartbeatRuns.$inferSelect | null;
          try {
            claimed = await claimQueuedRun(queuedRun, companyAgents, deferredPostCommitEffects, deferredCancellations, slots, { agent });
          } catch (err) {
            await start.release();
            if (isPermanentClaimRejection(err)) {
              rejectedClaims.push({ run: queuedRun, err });
              continue;
            }
            if (!isDeferrableClaimRejection(err)) { claimFailure ??= err; throw err; }
            logger.warn(
              { err, runId: queuedRun.id, agentId: queuedRun.agentId, companyId: queuedRun.companyId },
              "queued heartbeat run claim was rejected; leaving it queued for the next recovery pass",
            );
            noteDeclinedAgedClaim(queuedRun, err instanceof Error ? err.message : String(err));
            backOffClaim(queuedRun, dispatcher.personRun(queuedRun), taskStamp);
            continue;
          } finally {
            // Claimed: the running row now counts. Not claimed: the slot frees.
            releaseLiveRunCapSlot?.();
          }
          if (!claimed) {
            await start.release();
            if (slots.full) break;
            noteDeclinedAgedClaim(queuedRun, "claim_declined");
            backOffClaim(queuedRun, dispatcher.personRun(queuedRun), taskStamp);
            continue;
          }
          claimedRuns.push(claimed);
          dispatcher.claimed(queuedRun);
          startClaimedNow(claimed);
          declinedAgedClaimAt.delete(queuedRun.id);
          claimBackoffs.delete(queuedRun.id);
        }
      } finally {
        routerRunCapAdmission?.release();
        // A cap-deferred run keeps its per-agent slot in line, so one agent
        // never registers more cap-waiters than it could start.
        liveRunCapDeferred
          .sort((left, right) => liveRunCapClassRank(left.runClass) - liveRunCapClassRank(right.runClass))
          .splice(availableSlots - claimedRuns.length);
      }
      if (claimedRuns.length === 0) return [];

      for (const claimedRun of claimedRuns) startClaimedNow(claimedRun);
      return claimedRuns;
     } catch (err) {
        if (claimFailure !== undefined) throw claimFailure;
        // One agent's failed claim pass must not abort the sweep; its runs
        // stay queued for the next pass.
        logger.error({ err, agentId }, "queued run claim pass failed; leaving runs queued");
        return [];
     }
    }));
    } catch (err) {
      await settle();
      throw err;
    }
    // Upstream continuation pass: when the per-pass attempt cap stops a pass
    // with unattempted candidates left, ask for one follow-up pass that skips
    // every run this chain already tried. It merges into the agent's pending
    // follow-up, so a burst of triggers still costs one extra pass.
    if (capStoppedWithWorkRemaining && !isRunAdmissionClosed() && !signal.aborted) {
      void requestQueuedDispatch(agentId, {
        attachSetupRequest: false,
        fromAdmissionDrive,
        retryRefused,
        continuesChain: true,
        triedRunIds: new Set([...triedRunIds, ...triedThisPass]),
      }).catch((err) => logger.warn(
        { err, agentId }, "queued claim continuation pass failed; the next recovery pass retries"));
    }
    return { value: claimedResult, settle };
  }

  // Public wakeup entry point. Callers dispatch it fire-and-forget, so register
  // the promise in activeWakeupPromises before it starts its asynchronous
  // prologue. drainActiveRunExecutions can then await a wake that is still before
  // run registration. Internal callers reference enqueueWakeup directly and
  // already await it, so they do not need this registration.
  function trackWakeup(
    agentId: string,
    opts: WakeupOptions = {},
  ): ReturnType<typeof enqueueWakeup> {
    // Until its wake and run commit, this admission exists only in this process.
    const unsaved = {};
    unsavedWakeAdmissions.add(unsaved);
    const promise = enqueueWakeup(agentId, opts, opts.executionWaitRequestId, undefined, { saved: () => { unsavedWakeAdmissions.delete(unsaved); } });
    activeWakeupPromises.add(promise);
    void promise
      .catch(() => {})
      .finally(() => {
        unsavedWakeAdmissions.delete(unsaved);
        activeWakeupPromises.delete(promise);
      });
    return promise;
  }

  async function suppressParkedNativeStatusWakeIntent(runner: Db, companyId: string, agentId: string, opts: WakeupOptions) {
    const intentId = readNonEmptyString(opts.contextSnapshot?.nativeStatusWakeIntentId);
    if (!intentId || !isUuidLike(intentId) || opts.requestedByActorType !== "system" ||
        opts.requestedByActorId !== `native-status-wake-dispatch:${intentId}`) return;
    const now = new Date();
    await runner.update(agentWakeupRequests).set({
      status: "skipped", finishedAt: now, updatedAt: now, error: RECOVERY_CARRIER_PARK_WAKE_SUPPRESSED,
    }).where(and(
      eq(agentWakeupRequests.id, intentId), eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.requestedByActorType, "system"),
      eq(agentWakeupRequests.requestedByActorId, "native-status-committer"),
      eq(sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`, readNonEmptyString(opts.contextSnapshot?.issueId) ?? ""),
      inArray(agentWakeupRequests.status, ["queued", "claimed"]), isNull(agentWakeupRequests.runId),
    ));
  }

  /** Caller retains these locks through either queue insertion or run coalescing. */
  async function lockRecoveryActionWakeGate(runner: Db, companyId: string, actionId: string) {
    const [action] = await runner.select({
      sourceIssueId: issueRecoveryActions.sourceIssueId, recoveryIssueId: issueRecoveryActions.recoveryIssueId,
    }).from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.id, actionId), eq(issueRecoveryActions.companyId, companyId),
    )).limit(1);
    if (action) {
      await runner.select({ id: issues.id }).from(issues).where(and(
        eq(issues.id, action.sourceIssueId), eq(issues.companyId, companyId),
      )).for("update");
      if (action.recoveryIssueId && action.recoveryIssueId !== action.sourceIssueId) {
        await runner.select({ id: issues.id }).from(issues).where(and(
          eq(issues.id, action.recoveryIssueId), eq(issues.companyId, companyId),
        )).for("update");
      }
    }
    return await isRecoveryActionBoardParked(runner, companyId, actionId) ||
      Boolean(action?.recoveryIssueId && (await issueTreeControlService(runner)
        .getActivePauseHoldGate(companyId, action.recoveryIssueId))?.recoveryCarrierPark);
  }

  async function enqueueWakeup(agentId: string, opts: WakeupOptions = {}, executionWaitRequestId?: string, savedInteractionOrigin?: unknown,
    admission?: { saved(): void }) {
    const source = opts.source ?? "on_demand";
    const triggerDetail = opts.triggerDetail ?? null;
    const contextSnapshot: Record<string, unknown> = {
      ...(opts.contextSnapshot ?? {}),
    };
    const reason = opts.reason ?? null;
    let payload = opts.payload ? { ...opts.payload } : null;
    if (payload) delete payload[GROK_CHAT_FOLLOW_UP_RUN_KEY];
    // Only the board queue route can record interruption authority on an
    // existing receipt. Never accept this internal marker from a wake caller.
    if (payload) {
      delete payload.queuedCommentInterrupt;
      delete payload.manualUserWake;
      delete payload.taskRetry;
    }
    if (opts.manualUserWake) {
      if (opts.requestedByActorType !== "user" || !opts.requestedByActorId || opts.failedRunId) {
        throw new HttpError(403, "Manual wake requires an authenticated user");
      }
      payload = { ...payload, manualUserWake: true };
    }
    const executionReconciliationWake =
      contextSnapshot.source === "execution.reconciled" ||
      opts.idempotencyKey?.startsWith("execution-reconciliation:") === true;
    const {
      contextSnapshot: enrichedContextSnapshot,
      issueIdFromPayload,
      taskKey,
      wakeCommentId,
    } = enrichWakeContextSnapshot({
      contextSnapshot,
      reason,
      source,
      triggerDetail,
      payload,
    });
    const isManualContextCompactionWake = () => Boolean(
      reason === CONTEXT_COMPACTION_WAKE_REASON && source === "on_demand" && triggerDetail === "manual"
      && opts.manualUserWake === true && opts.requestedByActorType === "user"
      && Boolean(opts.requestedByActorId) && opts.allowRunCoalescing === false
      && payload?.intent === CONTEXT_COMPACTION_WAKE_REASON
      && readNonEmptyString(payload.requestId) !== null
      && readContextCompactionRequest(enrichedContextSnapshot)?.requestId === payload.requestId,
    );
    const isHumanAnnotationQuestionWake = () => Boolean(
      reason === "issue_commented"
      && opts.requestedByActorType === "user"
      && Boolean(opts.requestedByActorId)
      && opts.allowRunCoalescing === false
      && readNonEmptyString(enrichedContextSnapshot.annotationCommentId) !== null
      && readNonEmptyString(enrichedContextSnapshot.annotationReaction) === "question"
      && readNonEmptyString(enrichedContextSnapshot.annotationReactionUserId) === opts.requestedByActorId
      && readNonEmptyString(enrichedContextSnapshot.source) === "issue.document_annotation_reaction",
    );
    const hasIndependentConversationWakeCause = () => Boolean(
      wakeCommentId || opts.taskRetryRequestId ||
      (reason === "onboarding_chat_greeting" && opts.manualUserWake === true
        && opts.requestedByActorType === "user" && source === "on_demand") ||
      hasInteractionContinuationWakeContext(enrichedContextSnapshot) ||
      reason === CHAT_COMPLETION_WAKE_REASON || isManualContextCompactionWake() ||
      isHumanAnnotationQuestionWake(),
    );
    // Keep each request's own server-derived origin, including coalesced wakes.
    // A run's merged context cannot establish which caller authored one receipt.
    // Overwrite caller-supplied nested context rather than trusting it.
    payload = withInteractionDeliveryOrigin(
      { ...payload, [DEFERRED_WAKE_CONTEXT_KEY]: { ...enrichedContextSnapshot } },
      opts.requestedByActorType, opts.requestedByActorId, savedInteractionOrigin, opts.requestedByActorCompanyId,
    );
    let issueId =
      readNonEmptyString(enrichedContextSnapshot.issueId) ?? issueIdFromPayload;
    if (executionReconciliationWake && !issueId) return null;
    const durableRequest = opts.durableChatRequest;
    let taskRetryActorId: string | null = null;
    delete enrichedContextSnapshot.boardMessageRetry;
    if (opts.taskRetryRequestId) {
      const [receipt] = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.id, opts.taskRetryRequestId), eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        eq(agentWakeupRequests.requestedByActorType, "user"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId ?? ""}`,
      ));
      const retry = readTaskRetryIntent(receipt?.payload);
      if (!receipt || retry?.generationId !== receipt.id || retry.canonicalIntentId || retry.queuedChatRequestId ||
          retry.actorId !== receipt.requestedByActorId) return null;
      const chatRetry = retry.chatActionId && durableRequest?.id === retry.chatActionId &&
        durableRequest.failedRunRetry?.failedRunId === retry.sourceRunId;
      if (retry.chatActionId ? !chatRetry :
          opts.requestedByActorType !== "user" || retry.actorId !== opts.requestedByActorId) return null;
      taskRetryActorId = retry.actorId;
      enrichedContextSnapshot.forceFreshSession = true;
      enrichedContextSnapshot.previousRunId = retry.sourceRunId;
      enrichedContextSnapshot.taskRetryRequestId = receipt.id;
      if (retry.boardMessageOrigin) enrichedContextSnapshot.boardMessageRetry = true;
    }


    let agent = await getAgent(agentId);
    if (!agent) throw notFound("Agent not found");
    const recoveryActionId = readNonEmptyString(enrichedContextSnapshot.recoveryActionId) ?? readNonEmptyString(payload?.recoveryActionId);
    if (recoveryActionId && await isRecoveryActionBoardParked(db, agent.companyId, recoveryActionId)) {
      await suppressParkedNativeStatusWakeIntent(db, agent.companyId, agentId, opts);
      return null;
    }
    if (issueId && await hasAutomaticInteractionDeliveryHold(db, {
      companyId: agent.companyId, issueId, agentId, payload, context: enrichedContextSnapshot,
      actorType: opts.requestedByActorType, actorId: opts.requestedByActorId,
    })) return null;
    // Mentions only annotate comments. Ignore legacy callers before creating
    // a run or deferred request; assignment and review have their own wakes.
    const isMentionOnlyWake =
      reason === "issue_comment_mentioned" ||
      enrichedContextSnapshot.wakeReason === "issue_comment_mentioned";
    if (isMentionOnlyWake) return null;

    const initialIssueId = issueId;
    const initialProjectId = readNonEmptyString(enrichedContextSnapshot.projectId);
    const prefetchedIssueIdForPauseHold =
      initialIssueId && isUuidLike(initialIssueId) ? initialIssueId : null;
    const directClaimHeartbeatPolicy = parseHeartbeatPolicy(agent);
    const isInteractiveDirectClaimCandidate = Boolean(
      prefetchedIssueIdForPauseHold &&
      opts.requestedByActorType === "user" &&
      Boolean(opts.requestedByActorId) &&
      (directClaimHeartbeatPolicy.maxDailyRuns ?? 0) <= 0 &&
      (directClaimHeartbeatPolicy.maxDailyCostCents ?? 0) <= 0 &&
      !durableRequest &&
      !opts.durableDotRequest &&
      !opts.durableMuseRequest &&
      !executionWaitRequestId &&
      !opts.failedRunId &&
      !opts.taskRetryRequestId &&
      !opts.queuedCommentInterruptId &&
      !opts.queuedCommentRequestId &&
      !executionReconciliationWake &&
      (source === "assignment" ||
        (source === "automation" &&
          (reason === "issue_commented" || reason === "issue_reopened_via_comment"))) &&
      !readNativeReviewAssignmentContext(enrichedContextSnapshot) &&
      !isAgentAwaitingSetup(agent) &&
      !options.beforeChatControlRecoveryCheck &&
      activeRunExecutions.size === 0,
    );
    const startWakeReadWave = () => Promise.all([
      getSchedulingSuppression(),
      opts.requestedByActorType === "user"
        ? Promise.resolve(null)
        : getWorktreeExecutionCutoff(),
      db
        .select({ status: companies.status })
        .from(companies)
        .where(eq(companies.id, agent.companyId))
        .then((rows) => rows[0] ?? null),
      resolveExplicitResumeSessionOverride(agent, payload, taskKey),
      !initialProjectId && initialIssueId
        ? (() => {
            const lookupIsUuid = isUuidLike(initialIssueId);
            const idMatch = lookupIsUuid
              ? or(
                  eq(issues.id, initialIssueId),
                  eq(issues.identifier, initialIssueId.toUpperCase()),
                )
              : eq(issues.identifier, initialIssueId.toUpperCase());
            return db
              .select({
                id: issues.id,
                projectId: issues.projectId,
                createdAt: issues.createdAt,
              })
              .from(issues)
              .where(and(eq(issues.companyId, agent.companyId), idMatch))
              .then((rows) => rows[0] ?? null);
          })()
        : Promise.resolve(null),
      initialIssueId ? instanceSettings.getExperimental() : Promise.resolve(null),
      getAgentInvokability(isAgentAwaitingSetup(agent) ? { ...agent, status: "idle" } : agent),
      prefetchedIssueIdForPauseHold
        ? treeControlSvc.getActivePauseHoldGate(agent.companyId, prefetchedIssueIdForPauseHold)
        : Promise.resolve(null),
      initialIssueId && initialProjectId
        ? budgets.getInvocationBlock(agent.companyId, agentId, {
            issueId: initialIssueId,
            projectId: initialProjectId,
          })
        : Promise.resolve(undefined),
      isInteractiveDirectClaimCandidate
        ? issuesSvc.listDependencyReadiness(agent.companyId, [prefetchedIssueIdForPauseHold!])
        : Promise.resolve(null),
      isInteractiveDirectClaimCandidate && agent.adapterType === "paperclip_runner"
        ? Promise.all([
            nativeCleanupHoldsAdmission(db, { companyId: agent.companyId, issueId: prefetchedIssueIdForPauseHold! }),
            findPendingPluginTaskLeaseCleanup(db, agent.companyId, prefetchedIssueIdForPauseHold!, agentId),
          ]).then(([nativeBlock, pluginCleanup]) => nativeBlock ?? (pluginCleanup ? "pending" : null))
        : Promise.resolve(null),
      isInteractiveDirectClaimCandidate
        ? canStartNewExternalBotWork(agent)
        : Promise.resolve(false),
      isInteractiveDirectClaimCandidate
        ? db
            .select({ id: budgetPolicies.id })
            .from(budgetPolicies)
            .where(
              and(
                eq(budgetPolicies.companyId, agent.companyId),
                eq(budgetPolicies.isActive, true),
                eq(budgetPolicies.metric, "attempted_runs"),
                sql`${budgetPolicies.amount} > 0`,
              ),
            )
            .limit(1)
            .then((rows) => rows.length > 0)
        : Promise.resolve(true),
      isInteractiveDirectClaimCandidate
        ? (refreshRunAdmission?.() ?? Promise.resolve())
        : Promise.resolve(),
    ]);

    // Overlap read-only wake prechecks with preflightIssueWake on the normal hot path
    // (no failedRunId retry or durable receipt replay).
    const canOverlapWakeReadWave = Boolean(
      issueId && !opts.failedRunId && !durableRequest && !opts.durableDotRequest && !opts.durableMuseRequest,
    );
    const overlappedWakeReadWave = canOverlapWakeReadWave ? startWakeReadWave() : null;
    overlappedWakeReadWave?.catch(() => {});

    if (issueId) {
      let deliveryHeld: boolean;
      let preflight: Awaited<ReturnType<typeof wakeQueue.preflightIssueWake>>;
      try {
        [deliveryHeld, preflight] = await Promise.all([
          hasAutomaticInteractionDeliveryHold(db, {
            companyId: agent.companyId, issueId, agentId, payload, context: enrichedContextSnapshot,
            actorType: opts.requestedByActorType, actorId: opts.requestedByActorId,
          }),
          wakeQueue.preflightIssueWake({
            companyId: agent.companyId,
            issueId,
            agentId: agent.id,
            reason,
            wakeReason: readNonEmptyString(enrichedContextSnapshot.wakeReason),
            requestedByActorId: opts.requestedByActorId,
            manualUserWake: opts.manualUserWake,
            taskRetryActorId,
            hasIndependentConversationWakeCause: hasIndependentConversationWakeCause(),
            annotationQuestionReaction: isHumanAnnotationQuestionWake(),
          }),
        ]);
      } catch (err) {
        if (overlappedWakeReadWave) await overlappedWakeReadWave.catch(() => {});
        throw err;
      }
      if (deliveryHeld || preflight.kind === "skipped") {
        if (overlappedWakeReadWave) await overlappedWakeReadWave.catch(() => {});
        return null;
      }
      if (preflight.onboardingCompletion) enrichedContextSnapshot.onboardingCompletion = true;
    }
    if (agent.adapterType === "paperclip_runner") {
      const oldConfig = parseObject(agent.adapterConfig);
      const nextConfig = normalizeLegacyRunnerProvider(oldConfig);
      if (nextConfig !== oldConfig) {
        await agentService(db).update(
          agent.id,
          { adapterConfig: nextConfig },
          {
            recordRevision: {
              source: "normalize_runner_provider",
              createdByAgentId: null,
              createdByUserId: null,
            },
          },
        );
        await logActivity(db, {
          companyId: agent.companyId,
          actorType: "system",
          actorId: "heartbeat",
          action: "agent.updated",
          entityType: "agent",
          entityId: agent.id,
          details: { provider: "codex", reason: "native_codex_provider" },
        });
        agent = (await getAgent(agentId))!;
      }
    }

    if (opts.failedRunId) {
      const failed = await getRun(opts.failedRunId, { includeExecutionEvidence: true });
      if (opts.requestedByActorType !== "user" || !opts.requestedByActorId ||
          reason !== "retry_failed_run" || source !== "on_demand" || triggerDetail !== "manual" ||
          !failed || failed.companyId !== agent.companyId || failed.agentId !== agentId ||
          !(await canRetryStoppedRun(db, failed)) ||
          (failed.nativeIssueId ?? readNonEmptyString(failed.contextSnapshot?.issueId)) !== issueId) {
        throw conflict("The selected failed run cannot be retried for this task.");
      }
      if (!activeRunExecutions.has(failed.id) && !adapterExecutionControls.has(failed.id)) {
        await sweepPendingCleanupLeases({ explicitRetry: {
          companyId: failed.companyId, runId: failed.id, actorId: opts.requestedByActorId, boardApiKeyId: opts.boardApiKeyId,
        } });
      }
      if (isConversationAdapter(agent.adapterType) || agent.adapterType === "paperclip_runner") {
        enrichedContextSnapshot.previousRunId = failed.id;
        enrichedContextSnapshot.forceFreshSession = true;
      }
    }

    if (durableRequest) {
      assertDurableChatWakeupRequest(durableRequest, {
        agentId,
        companyId: agent.companyId,
        issueId,
        commentId: wakeCommentId ?? null,
        requestedByActorType: opts.requestedByActorType,
        requestedByActorId: opts.requestedByActorId,
      });
      opts = { ...opts, idempotencyKey: durableRequest.idempotencyKey };
    }
    if (
      Object.hasOwn(enrichedContextSnapshot, "chatFailedRunRetry") &&
      !durableRequest?.failedRunRetry
    ) {
      throw new FailedChatRunRetryAuthorizationError();
    }
    if (durableRequest?.failedRunRetry) {
      opts = { ...opts, allowRunCoalescing: false };
    }
    const dotRequest = opts.durableDotRequest;
    const museRequest = opts.durableMuseRequest;
    if (dotRequest && (durableRequest || museRequest || dotRequest.agentId !== agentId ||
        dotRequest.companyId !== agent.companyId || dotRequest.issueId !== issueId ||
        dotRequest.requestId !== payload?.dotRequestId || source !== "assignment" ||
        opts.requestedByActorType !== "agent" || opts.requestedByActorId !== agentId ||
        agent.adapterType !== "paperclip_runner" || !["openai_dot", "grok_bot"].includes(String(parseObject(agent.adapterConfig).provider)) ||
        opts.idempotencyKey !== dotRequest.idempotencyKey)) {
      throw conflict("Dot work request does not match its admission authority.");
    }
    if (museRequest && (durableRequest || dotRequest || museRequest.agentId !== agentId ||
        museRequest.companyId !== agent.companyId || museRequest.issueId !== issueId ||
        museRequest.requestId !== payload?.museRequestId || source !== "assignment" ||
        opts.requestedByActorType !== "agent" || opts.requestedByActorId !== agentId ||
        agent.adapterType !== "paperclip_runner" || parseObject(agent.adapterConfig).provider !== "muse" ||
        parseObject(agent.adapterConfig).museBindingId !== museRequest.bindingId ||
        !Number.isSafeInteger(museRequest.bindingGeneration) || museRequest.bindingGeneration < 1 ||
        payload?.museBindingId !== museRequest.bindingId || payload?.museBindingGeneration !== museRequest.bindingGeneration ||
        payload?.museRequestDigest !== museRequest.requestDigest || !/^sha256:[a-f0-9]{64}$/.test(museRequest.requestDigest) ||
        opts.idempotencyKey !== museRequest.idempotencyKey)) {
      throw conflict("Muse work request does not match its admission authority.");
    }
    const receiptRequest = durableRequest ?? dotRequest ?? museRequest;
    const durableReceiptFields = receiptRequest
      ? { id: receiptRequest.id, requestedAt: receiptRequest.requestedAt }
      : {};
    const existingDurableReceipt = async (queryDb: Db) => {
      if (!receiptRequest) return null;
      const receipt = await queryDb
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, receiptRequest.id))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (receipt && durableRequest) assertDurableChatWakeupReceipt(durableRequest, receipt);
      if (receipt && dotRequest && (receipt.companyId !== dotRequest.companyId ||
          receipt.agentId !== dotRequest.agentId || receipt.source !== "assignment" ||
          receipt.requestedByActorType !== "agent" || receipt.requestedByActorId !== dotRequest.agentId ||
          receipt.idempotencyKey !== dotRequest.idempotencyKey || receipt.payload?.issueId !== dotRequest.issueId ||
          receipt.payload?.dotRequestId !== dotRequest.requestId)) {
        throw conflict("requestId was reused for another task.");
      }
      if (receipt && museRequest && (receipt.companyId !== museRequest.companyId ||
          receipt.agentId !== museRequest.agentId || receipt.source !== "assignment" ||
          receipt.requestedByActorType !== "agent" || receipt.requestedByActorId !== museRequest.agentId ||
          receipt.idempotencyKey !== museRequest.idempotencyKey || receipt.payload?.issueId !== museRequest.issueId ||
          receipt.payload?.museRequestId !== museRequest.requestId || receipt.payload?.museBindingId !== museRequest.bindingId ||
          receipt.payload?.museBindingGeneration !== museRequest.bindingGeneration || receipt.payload?.museRequestDigest !== museRequest.requestDigest)) {
        throw conflict("Request ID reused with changed input.");
      }
      if (receipt && durableRequest && receipt.status === "deferred_issue_execution" && !receipt.runId &&
          ((durableRequest.failedRunRetry && opts.taskRetryRequestId &&
            receipt.payload?.taskRetryRequestId === opts.taskRetryRequestId) ||
           (durableRequest.resumeDeferred && !durableRequest.failedRunRetry &&
            receipt.payload?.issueId === durableRequest.issueId &&
            queuedCommentIdsFromWakePayload(receipt.payload).includes(durableRequest.commentId)))) {
        // The live inbound owner or a bound Retry may reconsider the same saved receipt.
        // The issue lock, live chat authority and execution holds below still
        // decide whether it can dispatch; this never creates another wake.
        executionWaitRequestId = receipt.id;
        return null;
      }
      return receipt;
    };
    const priorReceipt = await existingDurableReceipt(db);
    if (priorReceipt) {
      // Replaying an admission receipt is not fresh authority to dispatch it.
      // The normal queue owns dispatch and its current execution-policy checks.
      return priorReceipt.runId ? getRun(priorReceipt.runId) : null;
    }

    const agentDebug = parseObject(parseObject(agent.runtimeConfig).debug);
    const runDebug = parseObject(enrichedContextSnapshot.debug);
    if (
      agentDebug.providerTrace === "raw" &&
      runDebug.providerTrace !== "raw"
    ) {
      enrichedContextSnapshot.debug = {
        ...runDebug,
        providerTrace: "raw",
      };
      enrichedContextSnapshot.providerTraceRequestedBy = `agent:${agent.id}:debug-setting`;
      enrichedContextSnapshot.providerTraceRequestSource =
        "agent_debug_setting";
    }

    // Automatic signals are replaceable; user input and interaction delivery
    // retain distinct durable receipts even when the same gate blocks them.
    const coalesceExecutionWait =
      opts.requestedByActorType === "system" &&
      opts.allowRunCoalescing !== false &&
      !receiptRequest &&
      !wakeCommentId &&
      queuedCommentIdsFromRunContext(enrichedContextSnapshot).length === 0 &&
      !isInteractionResolutionWakePayload(payload ?? {}) &&
      !hasInteractionContinuationWakeContext(enrichedContextSnapshot);
    // Some skip decisions are taken inside the issue-execution transaction
    // below (which holds `select … for update` on the issue row), so the skip
    // write has to be able to run on that transaction rather than on a second
    // connection. Every skip write therefore goes through this one helper with
    // an explicit executor — a skip site that hand-rolls its own insert is how
    // `heartbeat.worktree_execution_cutoff` stayed terminal after it had been
    // classified deferrable (SUP-15552 review round 2).
    const writeSkippedRequest = async (
      skipReason: WakeSkipReasonInternal,
      patch: Partial<typeof agentWakeupRequests.$inferInsert> = {},
      waitCondition?: Record<string, unknown>,
      executor: WakeupWriteExecutor = db,
    ): Promise<{ created: boolean; waitSaved?: boolean }> => {
      opts.onSkip?.(skipReason);
      // Upstream #13270: a saved user message waiting on execution is updated in place with the
      // current wait reason; it never becomes a skipped row, so it precedes the fork's SUP-15552
      // write-time coalescing of skipped rows.
      if (executionWaitRequestId) {
        // Fork: write on the caller's executor (it may hold the issue/wake locks).
        const waitSaved = await writeDeferredExecutionWait(executor as unknown as Db, { companyId: agent.companyId, requestId: executionWaitRequestId }, {
          reason: skipReason, message: patch.error ?? (skipReason === "issue_tree_hold_active"
            ? "This task is paused. Resume it to send your saved message."
            : "Waiting for task execution to be enabled. Your message is saved."),
        });
        return { created: false, waitSaved };
      }
      const deferrable = isDeferrableWakeSkipReasonInternal(skipReason);
      const idempotencyKey = opts.idempotencyKey ?? null;
      // The payload this call actually stores: `patch.payload` when the caller
      // overrode it (every `writeSkippedHeartbeatRequest` does, to attach
      // `heartbeatSkip`), otherwise the wake's own payload. Deriving the
      // coalescing key from anything else keys the lookup off a value the row
      // does not contain.
      const storedPayload = patch.payload !== undefined ? patch.payload : payload;
      const coalescingIssueId = readWakeIssueIdFromPayload(storedPayload);
      if (deferrable && (recoveryActionId || coalescingIssueId || issueId)) {
        if (!isTransactionHandle(executor)) {
          return db.transaction(tx => writeSkippedRequest(skipReason, patch, waitCondition, tx));
        }
        const runner = executor as unknown as Db;
        if (recoveryActionId && await lockRecoveryActionWakeGate(runner, agent.companyId, recoveryActionId)) {
          await suppressParkedNativeStatusWakeIntent(runner, agent.companyId, agentId, opts);
          return { created: false };
        }
        const scopedIssueId = coalescingIssueId ?? issueId;
        if (scopedIssueId && isUuidLike(scopedIssueId)) {
          await executor.execute(sql`select id from issues where id = ${scopedIssueId} and company_id = ${agent.companyId} for update`);
          const hold = await issueTreeControlService(runner).getActivePauseHoldGate(agent.companyId, scopedIssueId);
          if (hold?.recoveryCarrierPark) {
            await suppressParkedNativeStatusWakeIntent(runner, agent.companyId, agentId, opts);
            return { created: false };
          }
        }
      }
      if (deferrable) {
        // Write-time coalescing (SUP-15552): while the transient condition
        // persists an agent can be skipped repeatedly (timer, assignment and
        // comment-driven wakes). Coalesce a repeat deferrable skip of the SAME
        // reason for the same (agent, issue) onto the existing pending row
        // instead of inserting a fresh row, so the recovery sweep's candidate
        // set stays bounded and per-reason blast-radius counts stay meaningful.
        //
        // A wake with no `payload.issueId` — a generic timer or on-demand wake —
        // coalesces on (agent, reason, key) with `issueId` absent on both sides.
        // Generic skips are re-driven by the sweep exactly like issue-bound
        // ones, so leaving them uncoalesced would let a single agent under a
        // long suppression accumulate one pending row per timer tick and crowd
        // every other card out of the sweep's bounded candidate set. A generic
        // wake carries no card-specific payload, so merging two of them loses
        // nothing that the single re-drive does not deliver.
        //
        // Keyed on the card as recorded in the payload THIS WRITE STORES, not
        // on the enriched context snapshot: the predicate below reads the
        // stored `payload`, and the enriched snapshot can name a card the
        // payload itself never carries, which would make the lookup and the row
        // it is meant to find disagree.
        //
        // Both the key and the predicate derive from
        // `WAKE_ISSUE_ID_PAYLOAD_PATHS` — the same list the replay sweep walks.
        // Reading only `payload ->> 'issueId'` here was a live defect (SUP-15552
        // review round 3): both worktree-cutoff sites resolve the issue
        // themselves and record it under `heartbeatSkip.issueId`, so when the
        // caller passed the card through `contextSnapshot` rather than
        // `payload` the key was null on both sides and the predicate degraded
        // to `payload ->> 'issueId' IS NULL`. Two cutoff skips for DIFFERENT
        // cards then matched each other, the second coalesced onto the first —
        // which does not replace `payload` — and the second card's id was lost
        // with the only wake that carried it. Exactly this card's defect,
        // reintroduced by the fix for it.
        //
        // Coalescing is keyed on `idempotencyKey` as well as (agent, issue,
        // reason). A wake that carries an idempotency key is a DISTINCT durable
        // signal — a question-response continuation, a review-path recovery, a
        // disposition repair — whose payload (interactionId, recoveryActionId,
        // …) is the thing being delivered. Merging it into an unrelated generic
        // wake for the same card would discard that payload and its key, and
        // the delivery would be lost exactly as this card's own defect lost a
        // wake. Only like-for-like keys coalesce.
        const existing = await executor
          .select({ id: agentWakeupRequests.id, coalescedCount: agentWakeupRequests.coalescedCount })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, agent.companyId),
              eq(agentWakeupRequests.agentId, agentId),
              eq(agentWakeupRequests.status, "skipped"),
              isNull(agentWakeupRequests.finishedAt),
              eq(agentWakeupRequests.reason, skipReason),
              idempotencyKey === null
                ? isNull(agentWakeupRequests.idempotencyKey)
                : eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
              coalescingIssueId
                ? sql`${wakeIssueIdFromPayloadSql} = ${coalescingIssueId}`
                : sql`${wakeIssueIdFromPayloadSql} IS NULL`,
            ),
          )
          .limit(1);
        if (existing[0]) {
          await executor
            .update(agentWakeupRequests)
            .set({
              coalescedCount: existing[0].coalescedCount + 1,
              requestedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(agentWakeupRequests.id, existing[0].id));
          return { created: false };
        }
      }
      const request = {
        ...durableReceiptFields,
        companyId: agent.companyId,
        agentId,
        source,
        triggerDetail,
        reason: skipReason,
        payload,
        // A deferrable skip stays `status: "skipped"`. The deferral is carried
        // by `finishedAt IS NULL` (not finished — the recovery sweep may still
        // re-drive it) plus the deferrable `reason`, NOT by a new status value.
        //
        // This is load-bearing. Three partial unique indexes on
        // agent_wakeup_requests, and the app-level guards that mirror them,
        // deliberately exclude `status = 'skipped'` so that a wake which was
        // skipped can be re-enqueued under the same idempotency key:
        //   agent_wakeup_requests_review_path_recovery_idempotency_uq
        //     … WHERE idempotency_key LIKE 'issue_review_path_lost:%'
        //           AND status <> 'skipped'
        //   agent_wakeup_requests_disposition_repair_idempotency_uq
        //     … WHERE idempotency_key LIKE 'issue_disposition_repair:%'
        //           AND status <> 'skipped'
        //   agent_wakeup_requests_question_response_delivery_idempotency_uq
        //     … WHERE idempotency_key LIKE 'question-response:%'
        //           AND status NOT IN ('skipped', 'failed', 'cancelled')
        // A distinct status such as `skipped_deferrable` satisfies every one of
        // those predicates, so a deferrably-skipped wake would occupy the
        // idempotency slot permanently: the retry path either sees a live wake
        // that will never run and stands down forever, or inserts and takes a
        // 23505 unique violation. Keeping the value `skipped` preserves all
        // three contracts unchanged.
        status: "skipped",
        requestedByActorType: opts.requestedByActorType ?? null,
        requestedByActorId: opts.requestedByActorId ?? null,
        idempotencyKey,
        finishedAt: deferrable ? null : new Date(),
        ...patch,
      };
      if (waitCondition && issueId && isUuidLike(issueId)) {
        const waitIssueId = issueId;
        const recordWait = async (tx: WakeupWriteExecutor) => {
          await tx.execute(sql`select id from issues where id = ${waitIssueId} and company_id = ${agent.companyId} for update`);
          if (durableRequest) await notifyChatInboundWakeNotices(tx, {
            companyId: durableRequest.companyId, issueId: durableRequest.issueId,
          });
          return recordExecutionWait(tx as unknown as Db, {
            issueId: waitIssueId, request, condition: waitCondition, coalesce: coalesceExecutionWait,
          });
        };
        return isTransactionHandle(executor) ? recordWait(executor) : db.transaction(recordWait);
      }
      if (durableRequest) {
        const insertDurable = async (tx: WakeupWriteExecutor) => {
          await notifyChatInboundWakeNotices(tx, {
            companyId: durableRequest.companyId, issueId: durableRequest.issueId,
          });
          await tx.insert(agentWakeupRequests).values(request);
        };
        await (isTransactionHandle(executor) ? insertDurable(executor) : db.transaction(insertDurable));
      } else {
        await executor.insert(agentWakeupRequests).values(request);
      }
      return { created: true };
    };
    const writeSkippedHeartbeatRequest = async (
      skipReason: WakeSkipReasonInternal,
      details: Record<string, unknown>,
      executor: WakeupWriteExecutor = db,
    ) => {
      await writeSkippedRequest(skipReason, {
        payload: {
          ...(payload ?? {}),
          heartbeatSkip: details,
        },
      }, undefined, executor);
    };

    // Work-intent outbox (invariant 4): a user's message refused by a
    // temporary hold is saved as a deferred intent that names the refusal and
    // the hold-release event that promotes it, never written as a terminal
    // skip. Promotion runs normal admission again, once.
    // The release drain promotes a saved message behind the task's latest run,
    // once that run is terminal; a run still stopping after a pause commits is
    // that run. A task that never ran has none: its message stays in the task,
    // and stranded-work recovery starts the task once the hold lifts.
    const canSaveDeferredMessage = async () => {
      if (executionWaitRequestId || durableRequest || !issueId || !isUuidLike(issueId) ||
          opts.requestedByActorType !== "user" || !wakeCommentId) return false;
      const [latest] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, agent.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`))
        .limit(1);
      return Boolean(latest);
    };
    const saveDeferredMessage = async (refusal: string, message: string, details: Record<string, unknown> = {}) => {
      const savedIssueId = issueId!;
      const condition = deferredWorkIntentWait(refusal, `${message} Your message is saved.`, details);
      await db.transaction(async tx => {
        await tx.execute(sql`select id from issues where id = ${savedIssueId} and company_id = ${agent.companyId} for update`);
        await notifyDeferredExecutionWork(tx, { companyId: agent.companyId });
        await tx.insert(agentWakeupRequests).values({
          companyId: agent.companyId, agentId, source, triggerDetail, reason,
          payload: withQueuedCommentIdsInWakePayload({
            ...payload, issueId: savedIssueId, [DEFERRED_WAKE_CONTEXT_KEY]: enrichedContextSnapshot, executionWait: condition,
          }, [...new Set([...queuedCommentIdsFromRunContext(enrichedContextSnapshot), wakeCommentId!])]),
          status: "deferred_issue_execution",
          requestedByActorType: opts.requestedByActorType ?? null,
          requestedByActorId: opts.requestedByActorId ?? null,
          idempotencyKey: opts.idempotencyKey ?? null,
        });
      });
      return new PersistedExecutionWaitRefusal(message, details);
    };

    const [
      schedulingSuppression,
      worktreeExecutionCutoff,
      company,
      explicitResumeSession,
      prefetchedResolvedIssue,
      prefetchedExperimentalSettings,
      invokability,
      prefetchedPauseHold,
      prefetchedBudgetBlock,
      prefetchedDirectClaimDependencyReadiness,
      prefetchedDirectClaimCleanupBlock,
      prefetchedDirectClaimExternalBotAllowed,
      prefetchedDirectClaimHasRunCapPolicy,
    ] = await (overlappedWakeReadWave ?? startWakeReadWave());

    // A task drain holds ADMISSION, not the request. The drain is a
    // process-local pre-restart hold, so a wake that arrives while it is
    // active still names real work that must run once the process comes
    // back: leave it in the durable queue and let the dispatch-side checks
    // (startNextQueuedRunForAgent / executeRun) keep it from starting until
    // the drain lifts or the restart clears it. Writing it as `skipped`
    // here dropped the wake permanently — an accepted plan whose
    // continuation wake landed mid-drain left its issue in `todo` with no
    // run and no path until a person noticed.
    if (
      schedulingSuppression.suppressed &&
      schedulingSuppression.reason !== "task_drain"
    ) {
      await writeSkippedHeartbeatRequest("heartbeat.scheduling_suppressed", {
        reason: schedulingSuppression.reason,
      });
      return null;
    }

    if (!company || company.status !== "active") {
      const companyStatus = company?.status ?? "missing";
      if (opts.requestedByActorType === "user") {
        // A paused company is a temporary hold; an archived one is not.
        if (companyStatus === "paused" && (await canSaveDeferredMessage()))
          throw await saveDeferredMessage("company.inactive", "Company is not active", { status: companyStatus });
        throw conflict("Company is not active", { status: companyStatus });
      }
      await writeSkippedRequest("company.inactive", {
        error: `Wake suppressed because company status is ${companyStatus}`,
      }, { companyStatus });
      return null;
    }

    if (explicitResumeSession) {
      enrichedContextSnapshot.resumeFromRunId =
        explicitResumeSession.resumeFromRunId;
      enrichedContextSnapshot.resumeSessionDisplayId =
        explicitResumeSession.sessionDisplayId;
      enrichedContextSnapshot.resumeSessionParams =
        explicitResumeSession.sessionParams;
      if (
        !readNonEmptyString(enrichedContextSnapshot.issueId) &&
        explicitResumeSession.issueId
      ) {
        enrichedContextSnapshot.issueId = explicitResumeSession.issueId;
      }
      if (
        !readNonEmptyString(enrichedContextSnapshot.taskId) &&
        explicitResumeSession.taskId
      ) {
        enrichedContextSnapshot.taskId = explicitResumeSession.taskId;
      }
      if (
        !readNonEmptyString(enrichedContextSnapshot.taskKey) &&
        explicitResumeSession.taskKey
      ) {
        enrichedContextSnapshot.taskKey = explicitResumeSession.taskKey;
      }
      issueId = readNonEmptyString(enrichedContextSnapshot.issueId) ?? issueId;
    }
    const effectiveTaskKey =
      readNonEmptyString(enrichedContextSnapshot.taskKey) ?? taskKey;
    const hasTaskScope = Boolean(
      issueId ||
      readNonEmptyString(enrichedContextSnapshot.taskId) ||
      effectiveTaskKey,
    );
    const genericTimerWake = source === "timer" && !hasTaskScope && !wakeCommentId;
    // Old or direct timer producers cannot create a doomed taskless Runner
    // run. Explicit session restoration above can supply a real task scope.
    if (genericTimerWake && !supportsUnscopedTimerHeartbeat(agent)) {
      opts.onSkip?.("heartbeat.task_required");
      return null;
    }
    if (!hasTaskScope && !supportsUnscopedHeartbeat(agent)) {
      await writeSkippedHeartbeatRequest("heartbeat.task_required", {
        reason:
          "Paperclip Runner requires a task to run. Assign or open a task for this agent instead of starting a standalone heartbeat.",
        adapterType: agent.adapterType,
        source,
      });
      return null;
    }
    const resolveSessionBefore = async (tx: Db) =>
      explicitResumeSession?.sessionDisplayId ??
      resolveSessionBeforeForWakeup(agent, effectiveTaskKey, tx);
    let hasResolvablePriorSessionWorkspace: boolean | null = null;
    // SUP-17978: both lazy resolvers below run inside a transaction that holds
    // an issue or agent row lock. They must read through that transaction: a
    // read on the pool needs a second connection, and once every connection is
    // held by such a transaction (or by one queued on its row lock) the pool
    // waits on itself forever. The executor is required so no call site can
    // fall back to the pool by omission.
    const resolveHasResolvablePriorSessionWorkspace = async (executor: Db) => {
      if (hasResolvablePriorSessionWorkspace !== null)
        return hasResolvablePriorSessionWorkspace;
          hasResolvablePriorSessionWorkspace = issueId
        ? await hasResolvablePriorSessionWorkspaceForWake({
            reader: executor,
            agent,
            contextSnapshot: enrichedContextSnapshot,
            taskKey: effectiveTaskKey,
            explicitResumeSession,
            executor,
          })
        : false;
      return hasResolvablePriorSessionWorkspace;
    };
    const continuationAttempt = readContinuationAttempt(
      enrichedContextSnapshot.livenessContinuationAttempt,
    );

    let projectId = readNonEmptyString(enrichedContextSnapshot.projectId);
    if (!projectId && issueId) {
      const resolvedIssue =
        issueId === initialIssueId && !initialProjectId
          ? prefetchedResolvedIssue
          : await (() => {
              const lookupIsUuid = isUuidLike(issueId);
              const idMatch = lookupIsUuid
                ? or(
                    eq(issues.id, issueId),
                    eq(issues.identifier, issueId.toUpperCase()),
                  )
                : eq(issues.identifier, issueId.toUpperCase());
              return db
                .select({
                  id: issues.id,
                  projectId: issues.projectId,
                  createdAt: issues.createdAt,
                })
                .from(issues)
                .where(and(eq(issues.companyId, agent.companyId), idMatch))
                .then((rows) => rows[0] ?? null);
            })();
      if (resolvedIssue) {
        if (
          worktreeExecutionCutoff &&
          resolvedIssue.createdAt < worktreeExecutionCutoff
        ) {
          await writeSkippedHeartbeatRequest(
            "heartbeat.worktree_execution_cutoff",
            {
              reason: "worktree_execution_cutoff",
              cutoff: worktreeExecutionCutoff.toISOString(),
              issueId: resolvedIssue.id,
            },
          );
          return null;
        }
        projectId = resolvedIssue.projectId ?? null;
        // Canonicalize context to the UUID so downstream lookups always use UUID
        if (resolvedIssue.id !== issueId) {
          issueId = resolvedIssue.id;
          enrichedContextSnapshot.issueId = issueId;
          if (readNonEmptyString(enrichedContextSnapshot.taskId)) {
            enrichedContextSnapshot.taskId = issueId;
          }
        }
      }
    }
    // Propagate projectId into context so resolveWorkspaceForRun can bind the
    // project workspace even when context.projectId wasn't set by the caller.
    if (projectId && !readNonEmptyString(enrichedContextSnapshot.projectId)) {
      enrichedContextSnapshot.projectId = projectId;
    }
    const experimentalSettings = issueId
      ? initialIssueId
        ? prefetchedExperimentalSettings
        : await instanceSettings.getExperimental()
      : null;
    const isolatedWorkspacesEnabled =
      experimentalSettings?.enableIsolatedWorkspaces === true;
    let operatorResponsibleUserId: string | null = opts.manualUserWake ? opts.requestedByActorId! : null;
    let queuedResponsibleUserIdPromise: Promise<string> | null = null;
    const resolveQueuedResponsibleUserId = (executor: Db, issueContext: IssueAttributionSnapshot | null) => {
      if (operatorResponsibleUserId) return Promise.resolve(operatorResponsibleUserId);
      queuedResponsibleUserIdPromise ??= (async () => {
        const queuedIssueContext = issueId
          ? issueContext ?? await getIssueExecutionContext(agent.companyId, issueId, executor)
          : null;
        const queuedRoutineEnvContext = await getRoutineEnvForExecutionIssue(
          agent.companyId,
          queuedIssueContext,
          executor,
        );
        const queuedResponsibleUserId =
          await resolveResponsibleUserIdForRunSeed({
            companyId: agent.companyId,
            contextSnapshot: enrichedContextSnapshot,
            issueContext: queuedIssueContext,
            routineEnvContext: queuedRoutineEnvContext,
            requestedByActorType: opts.requestedByActorType ?? null,
            requestedByActorId: opts.requestedByActorId ?? null,
            source,
            triggerDetail,
            executor,
          });
        if (!queuedResponsibleUserId) {
          throw new HttpError(
            422,
            "Unable to resolve responsible user for heartbeat run dispatch",
            {
              code: "responsible_user_unresolved",
              agentId,
              companyId: agent.companyId,
              issueId: issueId ?? null,
              source,
              triggerDetail,
              wakeReason: readNonEmptyString(
                enrichedContextSnapshot.wakeReason,
              ),
            },
          );
        }
        return queuedResponsibleUserId;
      })();
      return queuedResponsibleUserIdPromise;
    };

    const budgetBlock =
      prefetchedBudgetBlock !== undefined &&
      issueId === initialIssueId &&
      projectId === initialProjectId
        ? prefetchedBudgetBlock
        : await budgets.getInvocationBlock(
            agent.companyId,
            agentId,
            {
              issueId,
              projectId,
            },
          );
    if (budgetBlock) {
      // A budget block that is not a reached hard stop is an explicit pause.
      if ((await canSaveDeferredMessage()) && !(await isBoardOwnedBudgetBlock(db, agent.companyId, budgetBlock)))
        throw await saveDeferredMessage("budget.blocked", budgetBlock.reason,
          { scopeType: budgetBlock.scopeType, scopeId: budgetBlock.scopeId });
      const wait = await writeSkippedRequest("budget.blocked", { error: budgetBlock.reason }, {
        scopeType: budgetBlock.scopeType, scopeId: budgetBlock.scopeId,
      });
      const details = { scopeType: budgetBlock.scopeType, scopeId: budgetBlock.scopeId };
      throw wait.waitSaved ? new PersistedExecutionWaitRefusal(budgetBlock.reason, details)
        : conflict(budgetBlock.reason, details);
    }

    if (!invokability.invokable) {
      // Only a pause defers through the release drain (wake-queue policy); a
      // pending approval still fails a promoted wake, so it is not saved here.
      if (invokability.reason === "paused" && (await canSaveDeferredMessage()))
        throw await saveDeferredMessage("agent.not_invokable", invokability.message,
          { status: agent.status, reason: invokability.reason });
      let waitSaved = false;
      if (opts.requestedByActorType !== "user" || executionWaitRequestId) {
        const wait = await writeSkippedRequest("agent.not_invokable", {
          error: invokability.message,
        }, { status: agent.status, reason: invokability.reason });
        waitSaved = wait.waitSaved === true;
      }
      const details = { status: agent.status, reason: invokability.reason,
        invalidOrgChain: invokability.invalidOrgChain, ...invokability.details };
      throw waitSaved ? new PersistedExecutionWaitRefusal(invokability.message, details)
        : conflict(invokability.message, details);
    }

    const policy = parseHeartbeatPolicy(agent);

    if (source === "timer" && !policy.enabled) {
      await writeSkippedRequest("heartbeat.disabled", {}, { enabled: false });
      return null;
    }
    if (source !== "timer" && !policy.wakeOnDemand) {
      await writeSkippedRequest("heartbeat.wakeOnDemand.disabled", {}, { wakeOnDemand: false });
      return null;
    }

    if (policy.skipTimerWhenNoActionableWork && genericTimerWake) {
      const leaseState = await timerWorkLeaseState(agent);
      if (!leaseState.actionable) {
        // Distinct reasons keep telemetry apart: "nothing assigned" (possible
        // starvation) vs "everything assigned is live elsewhere" (healthy).
        await writeSkippedHeartbeatRequest(
          leaseState.allLeased ? "heartbeat.timer.all_work_leased" : "heartbeat.timer.no_actionable_work",
          leaseState.allLeased
            ? {
                reason:
                  "Every assigned todo or in_progress issue is held by a live execution run; skipping to avoid a duplicate run.",
                leasedIssueIds: leaseState.leased.map((entry) => entry.issueId),
                holderRunIds: leaseState.leased.map((entry) => entry.holder.runId),
              }
            : {
                reason: "No assigned todo or in_progress issue requires this agent before timer adapter invocation.",
              },
        );
        await markTimerHeartbeatChecked(agentId, source);
        return null;
      }
    }

    if (issueId) {
      const activePauseHold =
        issueId === prefetchedIssueIdForPauseHold
          ? prefetchedPauseHold
          : await treeControlSvc.getActivePauseHoldGate(
              agent.companyId,
              issueId,
            );
      if (activePauseHold) {
        if (activePauseHold.recoveryCarrierPark) {
          await suppressParkedNativeStatusWakeIntent(db, agent.companyId, agentId, opts);
          return null;
        }
        const treeHoldInteractionWake =
          await isVerifiedIssueTreeControlInteractionWake(db, {
            companyId: agent.companyId,
            issueId,
            agentId,
            contextSnapshot: enrichedContextSnapshot,
            requestedByActorType: opts.requestedByActorType,
            requestedByActorId: opts.requestedByActorId,
          });

        if (!treeHoldInteractionWake) {
          const wait = await writeSkippedRequest("issue_tree_hold_active", {}, {
            holdId: activePauseHold.holdId,
          });
          if (wait.created) await logActivity(db, {
            companyId: agent.companyId,
            actorType: "system",
            actorId: "system",
            agentId,
            runId: null,
            action: "issue.tree_hold_wakeup_deferred",
            entityType: "issue",
            entityId: issueId,
            details: {
              holdId: activePauseHold.holdId,
              rootIssueId: activePauseHold.rootIssueId,
              requestedReason: reason,
              source,
              triggerDetail,
              securityPrinciples: [
                "Complete Mediation",
                "Fail Securely",
                "Secure Defaults",
              ],
            },
          });
          return null;
        }

        enrichedContextSnapshot.treeHoldInteraction = true;
        enrichedContextSnapshot.activeTreeHold = {
          holdId: activePauseHold.holdId,
          rootIssueId: activePauseHold.rootIssueId,
          mode: activePauseHold.mode,
          reason: activePauseHold.reason,
          releasePolicy: activePauseHold.releasePolicy,
          interaction: true,
        };
      }
    }

    /**
     * A user's wake folded into a usage wait rechecks it now instead of at its
     * scheduled time. The recheck reads saved evidence only and holds the work
     * again, without provider work, while the same account is still limited.
     */
    const recheckUsageWaitOnReply = async <Run extends { id: string; status: string; scheduledRetryReason: string | null }>(run: Run | null) => {
      if (run?.status === "scheduled_retry" &&
        (run.scheduledRetryReason === PROVIDER_LIMIT_WAIT_RETRY_REASON || run.scheduledRetryReason === AI_CONNECTION_POOL_WAIT_RETRY_REASON) &&
        opts.requestedByActorType === "user") {
        await releaseProviderLimitWaits(db, {
          companyId: agent.companyId, runId: run.id, reason: "user_reply",
          ...(opts.requestedByActorId ? { actor: { actorType: "user" as const, actorId: opts.requestedByActorId } } : {}),
        }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to recheck a usage wait after a reply"));
      }
      return run;
    };

    if (issueId) {
      // Wakes for a non-assignee agent (for example a review or interaction request)
      // must still respect the issue execution lock so a second agent cannot start on
      // the same issue workspace while the assignee already has a live run.
      const agentNameKey = normalizeAgentNameKey(agent.name);

      const cancelledRunsToEmit: (typeof heartbeatRuns.$inferSelect)[] = [];
      const issueActivityPublications: ActivityPublication[] = [];
      const issuePostCommitActions: IssuePostCommitAction[] = [];
      let newlyQueuedRun: typeof heartbeatRuns.$inferSelect | null = null;
      const canDirectClaimInteractiveRun = Boolean(
        isInteractiveDirectClaimCandidate &&
        !isRunAdmissionClosed() &&
        !schedulingSuppression.suppressed &&
        issueId === prefetchedIssueIdForPauseHold &&
        prefetchedDirectClaimExternalBotAllowed === true &&
        !prefetchedDirectClaimCleanupBlock &&
        !prefetchedDirectClaimHasRunCapPolicy &&
        (prefetchedDirectClaimDependencyReadiness?.get(prefetchedIssueIdForPauseHold!)?.unresolvedBlockerCount ?? 0) === 0 &&
        activeRunExecutions.size === 0,
      );

      const outcome = await db
        .transaction(withDurableChatAdmission(durableRequest, async (tx) => {
          const runner = tx as unknown as Db;
          if (recoveryActionId && await lockRecoveryActionWakeGate(runner, agent.companyId, recoveryActionId)) {
            await suppressParkedNativeStatusWakeIntent(runner, agent.companyId, agentId, opts);
            return { kind: "deferred" as const };
          }
          await tx.execute(
            sql`select id from issues where id = ${issueId} and company_id = ${agent.companyId} for update`,
          );
          if ((await issueTreeControlService(runner).getActivePauseHoldGate(agent.companyId, issueId))?.recoveryCarrierPark) {
            await suppressParkedNativeStatusWakeIntent(runner, agent.companyId, agentId, opts);
            return { kind: "deferred" as const };
          }

          if (executionWaitRequestId) {
            const [pending] = await tx.select().from(agentWakeupRequests).where(and(
              eq(agentWakeupRequests.id, executionWaitRequestId), eq(agentWakeupRequests.companyId, agent.companyId),
              eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
              // A user message can join a queue originally created by a
              // system wake. Admission validates the saved user comment or board click.
              (opts.queuedCommentInterruptId ?? opts.queuedCommentRequestId) === executionWaitRequestId
                ? undefined : eq(agentWakeupRequests.requestedByActorType,
                    durableRequest ? opts.requestedByActorType ?? "" : "user"),
              opts.queuedCommentInterruptId === executionWaitRequestId
                ? sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt'->>'actorId' = ${opts.requestedByActorId ?? ""}`
                : opts.queuedCommentRequestId === executionWaitRequestId ? undefined
                  : eq(agentWakeupRequests.requestedByActorId, opts.requestedByActorId ?? ""),
              sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
            ));
            // The issue lock serializes cleanup callbacks and periodic workers.
            // An adopted, discarded, or edited receipt is no longer authority.
            const isAnnotationQuestionReceipt = isHumanAnnotationQuestionWake()
              && pending?.payload?.mutation === "annotation_reaction"
              && readNonEmptyString(pending.payload.annotationCommentId) === readNonEmptyString(enrichedContextSnapshot.annotationCommentId);
            if (!pending || (!opts.taskRetryRequestId && !isAnnotationQuestionReceipt && !(wakeCommentId && queuedCommentIdsFromWakePayload(pending.payload).includes(wakeCommentId)) &&
                !(opts.queuedCommentInterruptId && await readQueuedInteractionResponse(tx as unknown as Db,
                  agent.companyId, issueId, pending.payload)))) {
              return { kind: "deferred" as const };
            }
            if (opts.taskRetryRequestId && durableRequest?.failedRunRetry) {
              if (pending.id !== durableRequest.id || pending.payload?.taskRetryRequestId !== opts.taskRetryRequestId)
                return { kind: "deferred" as const };
              // The parent board Retry is checked separately below after the
              // connected conversation reauthorizes this exact child receipt.
            } else if (opts.taskRetryRequestId) {
              const retry = readTaskRetryIntent(pending.payload);
              if (pending.id !== opts.taskRetryRequestId || retry?.generationId !== pending.id || retry.chatActionId ||
                  retry.actorId !== opts.requestedByActorId || retry.sourceRunId !== enrichedContextSnapshot.previousRunId)
                return { kind: "deferred" as const };
              // A declined Retry stays saved, but never silently: name the gate
              // so the task explains it and a new click can replace this intent.
              const declineRetry = async (reason: string, message: string) => {
                await writeDeferredExecutionWait(tx as unknown as Db, { companyId: agent.companyId,
                  requestId: pending.id }, { reason, message }, { replace: true, publications: issueActivityPublications });
                logger.warn({ requestId: pending.id, issueId, reason }, "Task Retry could not start");
                return { kind: "deferred" as const };
              };
              if (!await taskRetryMutationAllowed(tx as unknown as Db, { companyId: agent.companyId, issueId,
                actorId: retry.actorId, actorSource: retry.actorSource }))
                return declineRetry("retry_authority_denied", "The user who requested Retry can no longer change this task.");
              if (retry.boardMessageOrigin) {
                const origin = await readTaskRetryBoardMessageOrigin(tx as unknown as Db, { companyId: agent.companyId,
                  issueId, agentId, sourceRunId: retry.sourceRunId, actorId: retry.actorId });
                if (!origin || origin.commentId !== retry.boardMessageOrigin.commentId ||
                    origin.identityContextId !== retry.boardMessageOrigin.identityContextId)
                  return declineRetry("retry_source_changed", "The saved message this Retry continues has changed.");
              }
            }
            if (opts.queuedCommentRequestId) {
              const ids = await undeliveredLegacyUserCommentIds(tx as unknown as Db,
                agent.companyId, issueId, agentId, queuedCommentIdsFromWakePayload(pending.payload));
              if (!wakeCommentId || !ids.includes(wakeCommentId)) return { kind: "deferred" as const };
              pending.payload = withQueuedCommentIdsInWakePayload(parseObject(pending.payload), ids);
              await tx.update(agentWakeupRequests).set({ payload: pending.payload }).where(and(
                eq(agentWakeupRequests.id, pending.id), eq(agentWakeupRequests.companyId, agent.companyId),
              ));
            }
            if (!opts.queuedCommentInterruptId && !opts.queuedCommentRequestId && pending.payload?.manualUserWake === true) {
              // A persisted manual wake keeps its actor when an execution wait
              // resumes. The locked receipt above has revalidated that actor.
              payload = { ...payload, manualUserWake: true };
              operatorResponsibleUserId = opts.requestedByActorId!;
            }
            if (opts.queuedCommentInterruptId) {
              // The locked board receipt supplies execution authority even when
              // another user authored the messages. Dispatch revalidates the receipt.
              operatorResponsibleUserId = opts.requestedByActorId!;
            }
            if (opts.queuedCommentInterruptId || opts.queuedCommentRequestId) {
              // Edits/discards between the click and dispatch remain authoritative.
              Object.assign(enrichedContextSnapshot, withQueuedCommentIdsInRunContext(
                enrichedContextSnapshot, queuedCommentIdsFromWakePayload(pending.payload),
              ));
            }
          }
          let automaticParentRunId: string | null = null;
          if (
            source === "automation" &&
            opts.requestedByActorType === "system"
          ) {
            const nativeParent = await readChatControlNativeParent(
              tx as unknown as Db,
              { companyId: agent.companyId, issueId, agentId },
              opts.requestedByActorId ?? null,
            );
            const genericParent =
              !opts.requestedByActorId && reason === "issue_continuation_needed"
                ? readNonEmptyString(enrichedContextSnapshot.retryOfRunId)
                : null;
            automaticParentRunId =
              nativeParent.kind === "parent"
                ? nativeParent.runId
                : genericParent;
            if (automaticParentRunId) {
              const [parent] = await tx
                .select({
                  agentId: heartbeatRuns.agentId,
                  context: heartbeatRuns.contextSnapshot,
                })
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.companyId, agent.companyId),
                    eq(heartbeatRuns.id, automaticParentRunId),
                  ),
                )
                .limit(1);
              if (
                parent &&
                (parseObject(parent.context).issueId ??
                  parseObject(parent.context).taskId) === issueId &&
                parent.agentId !== agentId
              )
                automaticParentRunId = null;
            }
            const proof =
              nativeParent.kind === "unresolved"
                ? { kind: "unresolved" as const }
                : automaticParentRunId
                  ? await readChatControlRecoveryStop(
                      tx as unknown as Db,
                      {
                        companyId: agent.companyId,
                        issueId,
                        agentId,
                        sourceRunId: automaticParentRunId,
                      },
                      true,
                    )
                  : { kind: "clear" as const };
            if (proof.kind !== "clear") {
              await tx
                .insert(agentWakeupRequests)
                .values({
                  companyId: agent.companyId,
                  agentId,
                  source,
                  triggerDetail,
                  reason:
                    proof.kind === "stopped"
                      ? CHAT_CONTROL_RECOVERY_STOP_CODE
                      : CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
                  payload: { issueId },
                  status: "skipped",
                  requestedByActorType: "system",
                  requestedByActorId: opts.requestedByActorId ?? null,
                  idempotencyKey: opts.idempotencyKey ?? null,
                  finishedAt: new Date(),
                });
              return { kind: "skipped" as const };
            }
          }

          const durableReceipt = await existingDurableReceipt(
            tx as unknown as Db,
          );
          if (durableReceipt)
            return { kind: "durable" as const, receipt: durableReceipt };

          const rawDependencyBlockerIds = reason === ISSUE_BLOCKERS_RESOLVED_WAKE_REASON
            ? payload?.blockerIssueIds
            : null;
          const dependencyBlockerIds = Array.isArray(rawDependencyBlockerIds) &&
            rawDependencyBlockerIds.length > 0 &&
            rawDependencyBlockerIds.every((id) => typeof id === "string" && id.length > 0)
              ? rawDependencyBlockerIds as string[]
              : null;
          if (dependencyBlockerIds) {
            const nativeStatusWakeIntentId = readNonEmptyString(
              enrichedContextSnapshot.nativeStatusWakeIntentId,
            );
            const snapshotBlockedTransitionAt = readNonEmptyString(
              enrichedContextSnapshot.blockedTransitionAt,
            );
            // Producers do not always stamp blockedTransitionAt into the
            // context snapshot (the liveness backstop is one). Without the
            // generation timestamp a COMPLETED canonical or old-key wake from
            // any earlier blocked generation would suppress the enqueue, so
            // fall back to the dependent issue's live generation timestamp —
            // the same information the producer's own pre-check used.
            const dependencyBlockedTransitionAt = snapshotBlockedTransitionAt ??
              (await tx
                .select({ blockedTransitionAt: issues.blockedTransitionAt })
                .from(issues)
                .where(and(
                  eq(issues.companyId, agent.companyId),
                  eq(issues.id, issueId),
                ))
                .limit(1)
                .then((rows) => rows[0]?.blockedTransitionAt ?? null));
            const existingDependencyWake = await findExistingIssueBlockersResolvedWakeForReadyState(
              tx as unknown as Db,
              {
                companyId: agent.companyId,
                dependentIssueId: issueId,
                blockerIssueIds: dependencyBlockerIds,
                blockedTransitionAt: dependencyBlockedTransitionAt,
                completedRearmCutoff: opts.completedRearmCutoff,
                excludeWakeupRequestIds: [nativeStatusWakeIntentId, executionWaitRequestId]
                  .filter((id): id is string => Boolean(id)),
              },
            );
            if (existingDependencyWake) {
              const coveringRunId = existingDependencyWake.runId;
              const coveringRun = coveringRunId
                ? await tx
                    .select()
                    .from(heartbeatRuns)
                    .where(and(
                      eq(heartbeatRuns.id, coveringRunId),
                      eq(heartbeatRuns.companyId, agent.companyId),
                    ))
                    .then((rows) => rows[0] ?? null)
                : null;
              const now = new Date();
              if (nativeStatusWakeIntentId) {
                await tx.update(agentWakeupRequests).set({
                  status: "coalesced",
                  coalescedCount: 1,
                  runId: coveringRun?.id ?? null,
                  finishedAt: now,
                  updatedAt: now,
                }).where(and(
                  eq(agentWakeupRequests.id, nativeStatusWakeIntentId),
                  eq(agentWakeupRequests.companyId, agent.companyId),
                ));
              }
              if (executionWaitRequestId) {
                await tx.update(agentWakeupRequests).set({
                  status: "coalesced",
                  runId: coveringRun?.id ?? null,
                  finishedAt: now,
                  updatedAt: now,
                }).where(and(
                  eq(agentWakeupRequests.id, executionWaitRequestId),
                  eq(agentWakeupRequests.companyId, agent.companyId),
                  eq(agentWakeupRequests.status, "deferred_issue_execution"),
                ));
              }
              return coveringRun
                ? { kind: "replayed" as const, run: coveringRun }
                : { kind: "skipped" as const };
            }
          }

          const failedChatRetry = await authorizeFailedChatRunRetryWake(
            db,
            tx as unknown as Db,
            {
              phase: "admission",
              wakeupRequestId: durableRequest?.id ?? null,
              companyId: agent.companyId,
              agentId,
              issueId,
              contextSnapshot: enrichedContextSnapshot,
            },
          );
          if (
            failedChatRetry !== Boolean(durableRequest?.failedRunRetry) ||
            (failedChatRetry &&
              durableRequest?.failedRunRetry?.failedRunId !==
                readNonEmptyString(enrichedContextSnapshot.retryOfRunId))
          ) {
            throw new FailedChatRunRetryAuthorizationError();
          }
          if (durableRequest) {
            if (issueId !== durableRequest.issueId)
              throw new Error("chat_inbound_wakeup_binding_denied");
            await durableRequest.authorize(tx as unknown as Db);
            if (opts.taskRetryRequestId) {
              const [retryWake] = await tx.select().from(agentWakeupRequests).where(and(
                eq(agentWakeupRequests.companyId, agent.companyId), eq(agentWakeupRequests.id, opts.taskRetryRequestId),
                eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
              )).for("update");
              const retry = readTaskRetryIntent(retryWake?.payload);
              if (!failedChatRetry || retry?.chatActionId !== durableRequest.id ||
                  retry.actorId !== taskRetryActorId || retry.sourceRunId !== durableRequest.failedRunRetry?.failedRunId)
                throw new FailedChatRunRetryAuthorizationError();
              if (!await taskRetryMutationAllowed(tx as unknown as Db, { companyId: agent.companyId, issueId,
                actorId: retry.actorId, actorSource: retry.actorSource })) return { kind: "deferred" as const };
            }
          } else {
            if (
              source === "on_demand" &&
              triggerDetail === "manual" &&
              reason === "retry_failed_run"
            ) {
              // Generic Board retry does not carry server-authorized failed-run
              // lineage. Caller-supplied source/comment/retry markers cannot
              // restore it, including for a retired conversation generation.
              const [chatBinding] = await tx
                .select({ id: chatConversations.id })
                .from(chatConversations)
                .innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId))
                .where(
                  and(
                    eq(chatEndpoints.externalExecutionPolicy, "restricted"),
                    eq(chatConversations.companyId, agent.companyId),
                    eq(chatConversations.issueId, issueId),
                  ),
                )
                .limit(1);
              if (chatBinding) {
                throw conflict(
                  "Retry needs the exact failed chat request and current access. Send the request again in the current connected conversation.",
                  { code: "chat_failed_run_retry_requires_authorized_context" },
                );
              }
            }
            const [held] = await tx
              .select({ id: issues.id })
              .from(issues)
              .where(
                and(
                  eq(issues.id, issueId),
                  eq(issues.companyId, agent.companyId),
                  unadmittedChatWakeupCondition(issues.id, issues.companyId),
                ),
              )
              .limit(1);
            if (held) {
              throw conflict(
                "This task has external chat input that has not been admitted. Check the connection's Activity; let pending input finish, or restore access and send a new authorized message before starting the task.",
                { code: "chat_inbound_wakeup_unadmitted", issueId },
              );
            }
          }

          const issue = await tx
            .select({
              id: issues.id,
              companyId: issues.companyId,
              identifier: issues.identifier,
              conversationAgentId: issues.conversationAgentId,
              conversationUserId: issues.conversationUserId,
              conversationState: issues.conversationState,
              status: issues.status,
              statusVersion: issues.statusVersion,
              projectId: issues.projectId,
              projectWorkspaceId: issues.projectWorkspaceId,
              executionWorkspaceId: issues.executionWorkspaceId,
              executionWorkspacePreference: issues.executionWorkspacePreference,
              executionWorkspaceSettings: issues.executionWorkspaceSettings,
              workspacePendingSelection: issues.workspacePendingSelection,
              originKind: issues.originKind,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
              monitorNextCheckAt: issues.monitorNextCheckAt,
              monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
              executionRunId: issues.executionRunId,
              checkoutRunId: issues.checkoutRunId,
              executionState: issues.executionState,
              executionAgentNameKey: issues.executionAgentNameKey,
              createdAt: issues.createdAt,
            })
            .from(issues)
            .where(
              and(
                eq(issues.id, issueId),
                eq(issues.companyId, agent.companyId),
              ),
            )
            .then((rows) => rows[0] ?? null);

          if (!issue) {
            await tx.insert(agentWakeupRequests).values({
              ...durableReceiptFields,
              companyId: agent.companyId,
              agentId,
              source,
              triggerDetail,
              reason: "issue_execution_issue_not_found",
              payload,
              status: "skipped",
              requestedByActorType: opts.requestedByActorType ?? null,
              requestedByActorId: opts.requestedByActorId ?? null,
              idempotencyKey: opts.idempotencyKey ?? null,
              finishedAt: new Date(),
            });
            return { kind: "skipped" as const };
          }

          // Completion can settle the conversation while admission is outside
          // the issue lock. Recheck the current state before persisting a wake.
          if (
            (isHumanAnnotationQuestionWake() && isConversation(issue) && issue.conversationUserId !== opts.requestedByActorId) ||
            (isWaitingConversation(issue) && !hasIndependentConversationWakeCause())
          ) {
            return { kind: "skipped" as const };
          }

          if (taskRetryActorId) {
            assertTaskRetryConversationAllowed(issue, taskRetryActorId);
            if (await retireSupersededTaskRetry(tx as unknown as Db, {
              companyId: issue.companyId, issueId: issue.id, requestId: opts.taskRetryRequestId!,
              sourceRunId: readNonEmptyString(enrichedContextSnapshot.previousRunId)!,
            })) return { kind: "deferred" as const };
          }
          const issueStateGuard = opts.issueStateGuard;
          const activeMonitorRun = issueStateGuard?.monitorNextCheckAt === undefined ? null
            : await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
              eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.nativeIssueId, issue.id),
              eq(heartbeatRuns.runtimeMode, "native"), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
            )).limit(1).then(rows => rows[0] ?? null);
          // Under the issue lock, so overlapping sweeps cannot both continue
          // the same run. A skipped, failed or cancelled wake is no successor.
          const successorRunId = issueStateGuard?.withoutSuccessorOfRunId;
          if (successorRunId && (
            await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
              eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.retryOfRunId, successorRunId),
            )).limit(1).then(rows => rows.length > 0) ||
            await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
              eq(agentWakeupRequests.companyId, issue.companyId),
              sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`,
              sql`${agentWakeupRequests.payload}->>'retryOfRunId' = ${successorRunId}`,
              notInArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled"]),
            )).limit(1).then(rows => rows.length > 0)
          )) return { kind: "skipped" as const };
          if (
            issueStateGuard &&
            (!issueStateGuard.statuses.includes(issue.status) ||
              issue.assigneeAgentId !== issueStateGuard.assigneeAgentId ||
              (issueStateGuard.statusVersion !== undefined && issue.statusVersion !== issueStateGuard.statusVersion) ||
              (issueStateGuard.monitorNextCheckAt !== undefined && (
                activeMonitorRun !== null || issue.assigneeUserId !== null ||
                issue.monitorNextCheckAt?.toISOString() !== issueStateGuard.monitorNextCheckAt ||
                issue.monitorWakeRequestedAt?.toISOString() !== issueStateGuard.monitorWakeRequestedAt
              )))
          ) {
            // A deferred monitor retains its schedule; do not create a receipt
            // that could suppress its next admission attempt.
            if (issueStateGuard.monitorNextCheckAt !== undefined) return { kind: "skipped" as const };
            await tx.insert(agentWakeupRequests).values({
              ...durableReceiptFields,
              companyId: agent.companyId,
              agentId,
              source,
              triggerDetail,
              reason: "issue_state_guard_mismatch",
              payload: {
                ...(payload ?? {}),
                heartbeatSkip: {
                  reason:
                    "Issue status or assignee changed before the wake could be queued.",
                  issueId: issue.id,
                  expectedStatuses: issueStateGuard.statuses,
                  actualStatus: issue.status,
                  expectedAssigneeAgentId: issueStateGuard.assigneeAgentId,
                  actualAssigneeAgentId: issue.assigneeAgentId,
                },
              },
              status: "skipped",
              requestedByActorType: opts.requestedByActorType ?? null,
              requestedByActorId: opts.requestedByActorId ?? null,
              idempotencyKey: opts.idempotencyKey ?? null,
              finishedAt: new Date(),
            });
            return { kind: "skipped" as const };
          }

          if (opts.failedRunId) {
            // The issue lock makes double-clicks and network retries adopt the
            // same successor, including after it has already finished.
            const [previousRetry] = await tx.select().from(heartbeatRuns).where(and(
              eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.agentId, agentId),
              eq(heartbeatRuns.retryOfRunId, opts.failedRunId),
              sql`${heartbeatRuns.contextSnapshot}->>'wakeReason' = 'retry_failed_run'`,
            )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
            if (previousRetry) return { kind: "replayed" as const, run: previousRetry };
          }

          let reconciledSourceRunId: string | null = null;
          let reconciledRecoveryActionId: string | null = null;
          let reconciledRestoreRetryCount: number | null = null;
          if (executionReconciliationWake) {
            const actionId = readNonEmptyString(
              enrichedContextSnapshot.recoveryActionId,
            );
            if (
              !actionId ||
              !isUuidLike(actionId) ||
              source !== "automation" ||
              triggerDetail !== "system" ||
              reason !== "issue_recovery_action_restored" ||
              opts.requestedByActorType !== "system" ||
              opts.requestedByActorId !== "execution-recovery" ||
              opts.idempotencyKey !== `execution-reconciliation:${actionId}` ||
              enrichedContextSnapshot.source !== "execution.reconciled" ||
              enrichedContextSnapshot.forceFreshSession !== true ||
              payload?.issueId !== issue.id ||
              payload?.recoveryActionId !== actionId ||
              issue.assigneeAgentId !== agentId ||
              ["done", "cancelled"].includes(issue.status)
            )
              return { kind: "skipped" as const };

            // The issue lock serializes all admissions for this source. Validate
            // the durable operator decision, then reconcile a prior queue commit
            // before considering a new wake (including a now-terminal successor).
            const [action] = await tx
              .select()
              .from(issueRecoveryActions)
              .where(
                and(
                  eq(issueRecoveryActions.companyId, issue.companyId),
                  eq(issueRecoveryActions.sourceIssueId, issue.id),
                  eq(issueRecoveryActions.id, actionId),
                ),
              )
              .for("update");
            const decision = parseObject(
              action?.evidence.executionReconciliation,
            );
            const sourceRunId = readNonEmptyString(decision.runId);
            if (
              !action ||
              action.status !== "resolved" ||
              action.kind !== "active_run_watchdog" ||
              action.returnOwnerAgentId !== agentId ||
              !sourceRunId ||
              !isUuidLike(sourceRunId) ||
              decision.providerStopped !== true ||
              !["completed", "not_performed", "mixed"].includes(
                String(decision.actionOutcome),
              ) ||
              !readNonEmptyString(decision.outcomeEvidence) ||
              enrichedContextSnapshot.previousRunId !== sourceRunId ||
              enrichedContextSnapshot.retryOfRunId !== sourceRunId ||
              !["pending", "delivered"].includes(
                String(action.evidence.continuationDelivery),
              )
            )
              return { kind: "skipped" as const };

            const [existingWake] = await tx
              .select()
              .from(agentWakeupRequests)
              .where(
                and(
                  eq(agentWakeupRequests.companyId, issue.companyId),
                  eq(agentWakeupRequests.agentId, agentId),
                  eq(agentWakeupRequests.idempotencyKey, opts.idempotencyKey),
                  ne(agentWakeupRequests.status, "skipped"),
                ),
              )
              .orderBy(asc(agentWakeupRequests.requestedAt))
              .limit(1);
            if (existingWake) {
              if (
                existingWake.payload?.issueId !== issue.id ||
                existingWake.payload?.recoveryActionId !== action.id ||
                existingWake.requestedByActorType !== "system" ||
                existingWake.requestedByActorId !== "execution-recovery" ||
                !existingWake.runId
              )
                return { kind: "deferred" as const };
              const [existingRun] = await tx
                .select()
                .from(heartbeatRuns)
                .where(
                  and(
                    eq(heartbeatRuns.companyId, issue.companyId),
                    eq(heartbeatRuns.agentId, agentId),
                    eq(heartbeatRuns.id, existingWake.runId),
                  ),
                );
              if (
                !existingRun ||
                existingRun.contextSnapshot?.issueId !== issue.id ||
                existingRun.contextSnapshot?.recoveryActionId !== action.id ||
                existingRun.contextSnapshot?.previousRunId !== sourceRunId
              )
                return { kind: "deferred" as const };
              return { kind: "replayed" as const, run: existingRun };
            }
            if (action.evidence.continuationDelivery !== "pending")
              return { kind: "skipped" as const };
            // Under the task lock: a fresh continuation is the task's next run
            // only while nothing else continued it. A run started since it was
            // recorded (active or already finished, from a person's Retry or
            // saved input) consumes it, and a task that moved to review gets none.
            const freshRecordedAt = readNonEmptyString(parseObject(action.evidence.freshContinuation).recordedAt);
            if (freshRecordedAt) {
              const [intervening] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
                eq(heartbeatRuns.companyId, issue.companyId), sql`${heartbeatRuns.id}::text <> ${sourceRunId}`,
                or(eq(heartbeatRuns.nativeIssueId, issue.id), eq(heartbeatRuns.issueId, issue.id),
                  sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}::text`),
                sql`${heartbeatRuns.createdAt} >= ${freshRecordedAt}::timestamptz`)).limit(1);
              if (intervening || issue.status === "in_review") {
                await tx.update(issueRecoveryActions).set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify(
                  intervening ? { continuationDelivery: "delivered", continuationRunId: intervening.id, continuationSupersededByRun: true }
                    : { continuationDelivery: "invalidated", continuationInvalidatedReason: "in_review" })}::jsonb` })
                  .where(and(eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.id, action.id)));
                await settleCoalescedFreshContinuationHolds(tx as unknown as Db, { companyId: issue.companyId, primaryId: action.id,
                  delivery: intervening ? "delivered" : "invalidated", continuationRunId: intervening?.id ?? null });
                return { kind: "skipped" as const };
              }
            }
            const [reconciledRun] = await tx.select().from(heartbeatRuns).where(and(
              eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.id, sourceRunId),
            ));
            if (decision.workspaceReconstruction) {
              await validateNativeWorkspaceReconstruction(tx as unknown as Db, {
                companyId: issue.companyId, issueId: issue.id, runId: sourceRunId, actionId,
              });
              reconciledRestoreRetryCount = executionFailureRetryCount(reconciledRun!);
              enrichedContextSnapshot.workspaceReconstructionActionId = action.id;
            }
            if (hasWorkspaceRestoreFailure(reconciledRun?.resultJson)) {
              if ((readNonEmptyString(decision.workspaceRepairEvidence)?.length ?? 0) < 20)
                return { kind: "skipped" as const };
              // Repair does not reset the remaining automatic retry budget.
              reconciledRestoreRetryCount = executionFailureRetryCount(reconciledRun!);
            }
            reconciledSourceRunId = sourceRunId;
            if (enrichedContextSnapshot.recoveryActionId === action.id) reconciledRecoveryActionId = action.id;
          }

          let continuationWait = { reason: "execution_recovery", message: "Waiting for execution recovery. Your message is saved." };
          let continuationBlocked = false;
          const deferBlockedExecution = async (
            executionBlocker: Pick<NonNullable<Awaited<ReturnType<typeof getExecutionBlocker>>>, "recoveryActionId" | "cause" | "nextAction">,
          ) => {
            opts.issueStateGuard?.onExecutionDeferred?.(executionBlocker.cause, executionBlocker.recoveryActionId ?? null);
            const condition = { recoveryActionId: executionBlocker.recoveryActionId, ...continuationWait };
            if (executionWaitRequestId) {
              await writeDeferredExecutionWait(tx as unknown as Db, { companyId: agent.companyId,
                requestId: executionWaitRequestId }, condition, { replace: true, publications: issueActivityPublications });
              return { kind: "deferred" as const, admitted: true };
            }
            if (durableRequest || wakeCommentId ||
                hasInteractionContinuationWakeContext(enrichedContextSnapshot) ||
                readNonEmptyString(enrichedContextSnapshot.nativeStatusWakeIntentId)) {
              await notifyDeferredExecutionWork(tx, { companyId: agent.companyId });
              await tx.insert(agentWakeupRequests).values({
                ...durableReceiptFields,
                companyId: agent.companyId, agentId, source, triggerDetail, reason,
                payload: withQueuedCommentIdsInWakePayload({
                  ...payload,
                  issueId: issue.id,
                  [DEFERRED_WAKE_CONTEXT_KEY]: enrichedContextSnapshot,
                  executionWait: condition,
                }, [...new Set([
                  ...queuedCommentIdsFromRunContext(enrichedContextSnapshot),
                  ...(wakeCommentId ? [wakeCommentId] : []),
                ])]),
                status: "deferred_issue_execution",
                requestedByActorType: opts.requestedByActorType ?? null,
                requestedByActorId: opts.requestedByActorId ?? null,
                idempotencyKey: opts.idempotencyKey ?? null,
              });
            } else {
              await recordExecutionWait(tx as unknown as Db, {
                issueId: issue.id, condition, coalesce: coalesceExecutionWait,
                request: {
                  ...durableReceiptFields,
                  companyId: agent.companyId, agentId, source, triggerDetail,
                  reason: "execution_reconciliation_required",
                  error: executionBlocker.nextAction,
                  payload,
                  requestedByActorType: opts.requestedByActorType ?? null,
                  requestedByActorId: opts.requestedByActorId ?? null,
                  idempotencyKey: opts.idempotencyKey ?? null,
                },
              });
            }
            return { kind: "deferred" as const, admitted: true };
          };
          const explicitContinuationRunId = randomUUID();
          const [resetComment] = isConversation(issue) && opts.requestedByActorType === "user" && opts.requestedByActorId && wakeCommentId
            ? await tx.select({ body: issueComments.body }).from(issueComments).where(and(
                eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id),
                eq(issueComments.id, wakeCommentId), eq(issueComments.authorUserId, opts.requestedByActorId),
                eq(issueComments.authorType, "user"), isNull(issueComments.deletedAt), isNull(issueComments.createdByRunId),
              )).limit(1)
            : [];
          const verifiedConversationReset = Boolean(resetComment && isConversationReset(resetComment.body));
          if (wakeCommentId && opts.requestedByActorType === "user")
            await preserveTaskRemoteWorkspaceWriter(tx as unknown as Db, issue.companyId, issue.id);
          const executionBlocker = await getExecutionBlocker(
            tx as unknown as Db, issue.companyId, issue.id,
            { conversationResetCommentId: verifiedConversationReset ? wakeCommentId : null },
          );
          // Prove eligibility without retiring the hold. Later gates can still
          // decline this wake; hold retirement and successor creation stay atomic.
          // A bound chat request has already rechecked its current principal
          // above. Treat its new user message like a board comment, but keep
          // failed-run retry actions on their separate exact-request path.
          const ownsReconstructionContinuation = reconciledSourceRunId && executionBlocker?.runId === reconciledSourceRunId
            && executionBlocker.recoveryActionId === enrichedContextSnapshot.recoveryActionId;
          const continuationHold = () => executionBlocker ?? {
            recoveryActionId: null, cause: "native_continuation_requires_reconciliation" as const, nextAction: continuationWait.message,
          };
          // Only system continuation wakes (sweeps, monitors, timers) reach
          // the fresh-continuation fallback. A person's Retry, message or
          // queued send keeps its own exact admission; the disposition worker
          // settles the hold through the same fallback, and the saved input
          // then continues the task.
          const systemWake = opts.requestedByActorType !== "user" && !taskRetryActorId && !wakeCommentId
            && !durableRequest && !opts.queuedCommentInterruptId && !opts.queuedCommentRequestId && !opts.failedRunId
            && !executionReconciliationWake;
          const shouldRearmFreshContinuation = Boolean(
            opts.requestedByActorType === "user" || taskRetryActorId || wakeCommentId,
          );
          const shouldCheckUndeliveredContinuation = !systemWake && !executionReconciliationWake && !executionBlocker;
          let continuationToDeliver: Awaited<ReturnType<typeof undeliveredContinuation>> = null;
          if (shouldRearmFreshContinuation && shouldCheckUndeliveredContinuation) {
            [, continuationToDeliver] = await Promise.all([
              rearmLimitReachedFreshContinuationChecks(tx as unknown as Db, {
                companyId: issue.companyId,
                issueId: issue.id,
              }),
              undeliveredContinuation(tx as unknown as Db, { companyId: issue.companyId, issueId: issue.id }),
            ]);
          } else {
            if (shouldRearmFreshContinuation) {
              await rearmLimitReachedFreshContinuationChecks(tx as unknown as Db, {
                companyId: issue.companyId,
                issueId: issue.id,
              });
            }
            if (systemWake && !executionBlocker && await hasPendingFreshContinuation(tx as unknown as Db, issue.companyId, issue.id)) {
              await tx.insert(agentWakeupRequests).values({
                ...durableReceiptFields, companyId: agent.companyId, agentId, source, triggerDetail,
                reason: "issue_continuation_pending", payload, status: "skipped",
                requestedByActorType: opts.requestedByActorType ?? null, requestedByActorId: opts.requestedByActorId ?? null,
                idempotencyKey: opts.idempotencyKey ?? null, finishedAt: new Date(),
              });
              return { kind: "skipped" as const };
            }
            if (shouldCheckUndeliveredContinuation) {
              continuationToDeliver = await undeliveredContinuation(tx as unknown as Db, { companyId: issue.companyId, issueId: issue.id });
            }
          }
          if (continuationToDeliver)
            Object.assign(enrichedContextSnapshot, undeliveredContinuationContext(continuationToDeliver, enrichedContextSnapshot));
          if ((executionBlocker || opts.queuedCommentInterruptId) && !ownsReconstructionContinuation && !(await admitExplicitNativeContinuation({
            db: tx as unknown as Db, companyId: issue.companyId, issueId: issue.id,
            agentId, actorType: taskRetryActorId ? "user" : opts.requestedByActorType, actorId: taskRetryActorId ?? opts.requestedByActorId,
            reason: taskRetryActorId ? "task_retry" : durableRequest && !failedChatRetry ? "issue_commented" : reason,
            commentId: wakeCommentId ?? null, failedRunId: opts.failedRunId, successorRunId: explicitContinuationRunId,
            queuedCommentInterruptId: opts.queuedCommentInterruptId,
            queuedCommentRequestId: opts.queuedCommentRequestId,
            taskRetryRequestId: opts.taskRetryRequestId,
            ...(durableRequest?.resumeDeferred && !failedChatRetry ? { durableChatRequest: durableRequest } : {}),
            interactionPayload: payload,
            dryRun: true,
            onBlocked: (reason, message) => { continuationBlocked = true; continuationWait = { reason, message }; },
          })) && (executionBlocker || (continuationBlocked && !verifiedConversationReset))) {
            // A hold left by an unfinished run never refuses an ordinary
            // continuation: unless its cause is the person's, the fallback
            // settles it in this transaction and this wake becomes the fresh
            // continuation from the task's saved work.
            // Agent Chat conversations keep their own owner-bound continuation.
            const freshSourceRunId = systemWake && executionBlocker?.recoveryActionId && executionBlocker.runId
              && !issue.conversationAgentId ? executionBlocker.runId : null;
            // The continuation is recorded as pending and owned by the
            // execution-continuation worker until a run for it exists: a later
            // gate (daily limit, slots, pause, budget), a skip or a crash can
            // never consume it. This system wake is coalesced into it.
            const fresh = freshSourceRunId ? await continueFreshInTransaction(tx as unknown as Db, {
              companyId: issue.companyId, runId: freshSourceRunId, trigger: "continuation_wake", delivery: "record" }) : null;
            if (fresh?.kind !== "continued" && fresh?.kind !== "already_continued") return deferBlockedExecution(continuationHold());
            return { kind: "skipped" as const };
          }


          if (
            worktreeExecutionCutoff &&
            issue.createdAt < worktreeExecutionCutoff
          ) {
            // `heartbeat.worktree_execution_cutoff` is classified DEFERRABLE: it
            // describes the instance (a worktree-runtime execution cutoff that is
            // moved or lifted by an operator), not the work or the agent. This
            // site — the resolved-issue path inside the execution-lock
            // transaction — is the live one for an issue-bound wake, so it must
            // go through the shared classification write rather than inserting a
            // finished row of its own. A hand-rolled `finishedAt: new Date()`
            // here is invisible to `reconcileDeferredWakeupReplay` (which selects
            // `status = 'skipped' AND finished_at IS NULL`) and the wake is
            // destroyed exactly as this card's defect destroyed the original one.
            // Runs on `tx` so the skip write is atomic with the issue-row lock
            // this transaction holds, and it inherits the same deferrable
            // write/coalescing contract as every other deferrable skip.
            await writeSkippedHeartbeatRequest(
              "heartbeat.worktree_execution_cutoff",
              {
                reason: "worktree_execution_cutoff",
                cutoff: worktreeExecutionCutoff.toISOString(),
                issueId: issue.id,
              },
              tx,
            );
            return { kind: "skipped" as const };
          }

          const cancelStaleScheduledRetry = async (
            scheduledRun: typeof heartbeatRuns.$inferSelect,
            supersededByUserRetry = false,
          ) => {
            const issueCancelled = issue.status === "cancelled";
            if (
              scheduledRun.status !== "scheduled_retry" ||
              (!supersededByUserRetry &&
                scheduledRun.agentId === issue.assigneeAgentId &&
                !issueCancelled)
            ) {
              return false;
            }

            const now = new Date();
            const reason = supersededByUserRetry
              ? "Superseded by a user's Retry"
              : issueCancelled
                ? "Cancelled because the issue was cancelled before the scheduled retry became due"
                : "Cancelled because the issue was reassigned before the scheduled retry became due";
            await notifyInstructionCollection(tx, { companyId: scheduledRun.companyId, runId: scheduledRun.id });
            await notifyExternalAgentSettlement(tx, { companyId: scheduledRun.companyId, runId: scheduledRun.id });
            await notifyCancelledWorkspacePreservation(tx, { companyId: scheduledRun.companyId, runId: scheduledRun.id });
            await notifyUnsafeWorkspaceExportRunChange(tx, scheduledRun);
            await notifyScheduledRetryCancellation(tx, { companyId: scheduledRun.companyId, runId: scheduledRun.id });
            await notifyChatRunMilestones(tx, { companyId: scheduledRun.companyId, issueId: issue.id });
            const cancelled = await tx
              .update(heartbeatRuns)
              .set({
                status: "cancelled",
                finishedAt: now,
                error: reason,
                errorCode: supersededByUserRetry
                  ? "task_retry_superseded"
                  : issueCancelled
                    ? "issue_cancelled"
                    : "issue_reassigned",
                updatedAt: now,
              })
              .where(
                and(
                  eq(heartbeatRuns.id, scheduledRun.id),
                  eq(heartbeatRuns.status, "scheduled_retry"),
                ),
              )
              .returning()
              .then((rows) => rows[0] ?? null);

            if (!cancelled) return false;

            if (scheduledRun.wakeupRequestId) {
              await tx
                .update(agentWakeupRequests)
                .set({
                  status: "cancelled",
                  finishedAt: now,
                  error: reason,
                  updatedAt: now,
                })
                .where(
                  eq(agentWakeupRequests.id, scheduledRun.wakeupRequestId),
                );
            }

            if (issue.executionRunId === scheduledRun.id) {
              await tx
                .update(issues)
                .set({
                  executionRunId: null,
                  executionAgentNameKey: null,
                  executionLockedAt: null,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(issues.id, issue.id),
                    eq(issues.executionRunId, scheduledRun.id),
                  ),
                );
            }

            const eventSeq = await allocateHeartbeatRunEventSeq(
              tx as unknown as Db,
              cancelled.id,
            );

            await tx.insert(heartbeatRunEvents).values({
              companyId: cancelled.companyId,
              runId: cancelled.id,
              agentId: cancelled.agentId,
              seq: eventSeq,
              eventType: "lifecycle",
              stream: "system",
              level: "warn",
              message: supersededByUserRetry
                ? "Scheduled retry superseded by a user's Retry"
                : issueCancelled
                  ? "Scheduled retry cancelled because issue was cancelled before it became due"
                  : "Scheduled retry cancelled because issue ownership changed before it became due",
              payload: {
                issueId: issue.id,
                issueStatus: issue.status,
                scheduledRetryAttempt: cancelled.scheduledRetryAttempt,
                scheduledRetryAt: cancelled.scheduledRetryAt
                  ? new Date(cancelled.scheduledRetryAt).toISOString()
                  : null,
                scheduledRetryReason: cancelled.scheduledRetryReason,
                previousRetryAgentId: cancelled.agentId,
                currentAssigneeAgentId: issue.assigneeAgentId,
              },
            });
            await tx
              .update(heartbeatRuns)
              .set({ nextEventSeq: eventSeq + 1, updatedAt: now })
              .where(eq(heartbeatRuns.id, cancelled.id));

            cancelledRunsToEmit.push(cancelled);

            return true;
          };

          let activeExecutionRun = issue.executionRunId
            ? await tx
                .select()
                .from(heartbeatRuns)
                .where(eq(heartbeatRuns.id, issue.executionRunId))
                .then((rows) => rows[0] ?? null)
            : null;
          let activeExecutionAgentNameKey = issue.executionAgentNameKey;
          const manualExecutionHold = activeExecutionRun && await nativeManualAdmissionHoldsExecution(tx as unknown as Db,
            { companyId: issue.companyId, runId: activeExecutionRun.id, issueId: issue.id });

          if (
            activeExecutionRun &&
            !manualExecutionHold &&
            !EXECUTION_PATH_HEARTBEAT_RUN_STATUSES.includes(
              activeExecutionRun.status as (typeof EXECUTION_PATH_HEARTBEAT_RUN_STATUSES)[number],
            )
          ) {
            activeExecutionRun = null;
          }

          if (
            activeExecutionRun &&
            (await cancelStaleScheduledRetry(activeExecutionRun))
          ) {
            activeExecutionRun = null;
          }

          // A queued/scheduled run holding the lock for an agent that is
          // no longer the issue's assignee is stale by design — the issue
          // has been re-routed (e.g. blocked → in_review with a different
          // assignee). Cancel it and release the lock; otherwise the new
          // assignee's wake gets parked in `deferred_issue_execution`
          // forever, because the original queued holder will never run
          // (the issue's status / target now belongs to someone else).
          //
          // Race guard: pin the cancel UPDATE to the exact non-running
          // status we read above. A worker could transition the holder
          // from `queued` → `running` between the SELECT and this UPDATE;
          // the status predicate ensures we never clobber a freshly-
          // claimed running run. If zero rows matched, leave
          // `activeExecutionRun` populated so the defer path runs
          // normally against the now-running holder.
          if (
            activeExecutionRun &&
            !manualExecutionHold &&
            activeExecutionRun.status !== "running" &&
            issue.assigneeAgentId &&
            activeExecutionRun.agentId !== issue.assigneeAgentId
          ) {
            await notifyInstructionCollection(tx, { companyId: activeExecutionRun.companyId, runId: activeExecutionRun.id });
            await notifyExternalAgentSettlement(tx, { companyId: activeExecutionRun.companyId, runId: activeExecutionRun.id });
            await notifyCancelledWorkspacePreservation(tx, { companyId: activeExecutionRun.companyId, runId: activeExecutionRun.id });
            await notifyUnsafeWorkspaceExportRunChange(tx, activeExecutionRun);
            await notifyChatRunMilestones(tx, { companyId: activeExecutionRun.companyId, issueId: issue.id });
            const cancelled = await tx
              .update(heartbeatRuns)
              .set({
                status: "cancelled",
                finishedAt: new Date(),
                error:
                  "Execution lock released after issue reassigned to a different agent",
                errorCode: "lock_released_on_reassignment",
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(heartbeatRuns.id, activeExecutionRun.id),
                  eq(heartbeatRuns.status, activeExecutionRun.status),
                ),
              )
              .returning();
            if (cancelled.length > 0) {
              cancelledRunsToEmit.push(cancelled[0]);
              if (activeExecutionRun.wakeupRequestId) {
                await tx
                  .update(agentWakeupRequests)
                  .set({
                    status: "cancelled",
                    finishedAt: new Date(),
                    error:
                      "Execution lock released after issue reassigned to a different agent",
                    updatedAt: new Date(),
                  })
                  .where(
                    eq(
                      agentWakeupRequests.id,
                      activeExecutionRun.wakeupRequestId,
                    ),
                  );
              }
              activeExecutionRun = null;
            }
          }

          if (!activeExecutionRun && issue.executionRunId) {
            await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
            await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: issue.companyId, issueId: issue.id });
            await tx
              .update(issues)
              .set({
                executionRunId: null,
                executionAgentNameKey: null,
                executionLockedAt: null,
                updatedAt: new Date(),
              })
              .where(eq(issues.id, issue.id));
          }

          if (!activeExecutionRun) {
            const legacyRun = await tx
              .select()
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, issue.companyId),
                  inArray(heartbeatRuns.status, [
                    ...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES,
                  ]),
                  sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
                ),
              )
              .orderBy(
                sql`case when ${heartbeatRuns.status} = 'running' then 0 else 1 end`,
                asc(heartbeatRuns.createdAt),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null);

            if (legacyRun) {
              if (await cancelStaleScheduledRetry(legacyRun)) {
                activeExecutionRun = null;
              } else {
                activeExecutionRun = legacyRun;
                const legacyAgent = await tx
                  .select({ name: agents.name })
                  .from(agents)
                  .where(and(eq(agents.companyId, issue.companyId), eq(agents.id, legacyRun.agentId)))
                  .then((rows) => rows[0] ?? null);
                activeExecutionAgentNameKey = normalizeAgentNameKey(legacyAgent?.name);
                await notifyStatusCardIssueChange(tx, issue.companyId);
                await tx
                  .update(issues)
                  .set({
                    executionRunId: legacyRun.id,
                    executionAgentNameKey: activeExecutionAgentNameKey,
                    executionLockedAt: new Date(),
                    updatedAt: new Date(),
                  })
                  .where(eq(issues.id, issue.id));
              }
            }
          }

          const reviewParticipant = issue.status === "in_review"
            ? parseIssueExecutionState(issue.executionState)?.currentParticipant
            : null;
          const isStageHandoff = reviewParticipant?.type === "agent" && reviewParticipant.agentId === agentId;
          if (
            activeExecutionRun?.status === "running" &&
            activeExecutionRun.agentId !== agentId &&
            activeExecutionRun.agentId === issue.assigneeAgentId &&
            !readNonEmptyString(activeExecutionRun.contextSnapshot?.issueId) &&
            (isStageHandoff || await getNativeReviewAssignment(tx as unknown as Db, {
              companyId: issue.companyId, issueId: issue.id, agentId,
              contextSnapshot: enrichedContextSnapshot,
            })) &&
            await runIsIssueAuthor(tx as unknown as Db, issue.companyId, issue.id, activeExecutionRun.id)
          ) {
            // Handoff releases only an adopted author's stamp. A real
            // issue-scoped worker and every authorization gate remain intact.
            await tx.update(issues).set({
              executionRunId: null,
              checkoutRunId: issue.checkoutRunId === activeExecutionRun.id ? null : undefined,
              executionAgentNameKey: null,
              executionLockedAt: null,
              updatedAt: new Date(),
            }).where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)));
            issue.executionRunId = null;
            activeExecutionRun = null;
          }

          // SUP-20121: the woken agent's live run may own the card without
          // either pointer or a context naming it: it created the card, holds
          // only its checkout, or assigned the card to its own agent. Starting
          // a run here made a second run of the same agent that took the
          // checkout and locked the author out of its own card. Hold this wake
          // behind that run instead, through the same owner lookup the claim,
          // checkout and release gates use.
          if (!activeExecutionRun) {
            const holder = await findLiveIssueExecutionHolder(
              tx as unknown as Db,
              issue.companyId,
              issue.id,
            );
            if (holder?.status === "running" && holder.agentId === agentId) {
              const holderRun = await tx
                .select()
                .from(heartbeatRuns)
                .where(eq(heartbeatRuns.id, holder.runId))
                .then((rows) => rows[0] ?? null);
              if (holderRun) {
                activeExecutionRun = holderRun;
                await tx
                  .update(issues)
                  .set({
                    executionRunId: holderRun.id,
                    executionAgentNameKey: agentNameKey,
                    executionLockedAt: holderRun.startedAt ?? new Date(),
                    updatedAt: new Date(),
                  })
                  .where(eq(issues.id, issue.id));
              }
            }
          }

          // Availability is advisory: competing clicks may both read it before
          // admission. The existing issue lock serializes the run and deferred
          // receipt checks with the admission below, without another lock owner.
          if (isManualContextCompactionWake()) {
            if (activeExecutionRun) {
              const compacting = isContextCompactionRun(activeExecutionRun.contextSnapshot);
              throw new ContextCompactionError(compacting ? "already_pending" : "agent_busy",
                compacting ? "The agent is already compacting its context." : "Available when the agent finishes its current run.");
            }
            const [pending] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
              eq(agentWakeupRequests.companyId, issue.companyId), eq(agentWakeupRequests.agentId, agentId),
              inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]), isNull(agentWakeupRequests.runId),
              executionWaitRequestId ? ne(agentWakeupRequests.id, executionWaitRequestId) : undefined,
              sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`,
              sql`${agentWakeupRequests.payload}->>'intent' = ${CONTEXT_COMPACTION_WAKE_REASON}`,
              sql`jsonb_typeof(${agentWakeupRequests.payload}->'requestId') = 'string'`,
              sql`nullif(btrim(${agentWakeupRequests.payload}->>'requestId'), '') is not null`,
              sql`${agentWakeupRequests.payload}->${DEFERRED_WAKE_CONTEXT_KEY}->>'contextCompactionRequestId' = ${agentWakeupRequests.payload}->>'requestId'`,
            )).limit(1);
            if (pending) throw new ContextCompactionError("already_pending", "The agent is already compacting its context.");
          }

          const dependencyReadiness = await issuesSvc
            .listDependencyReadiness(issue.companyId, [issue.id], tx)
            .then((rows) => rows.get(issue.id) ?? null);

          // Blocked descendants should stay idle until the final blocker resolves.
          // Human comment/mention wakes are the exception: they may run in a
          // bounded interaction mode so the assignee can answer or triage.
          // A stalled child or blocker (issue_blocker_stalled, once per stall)
          // is the other exception: the assignee must be able to re-delegate,
          // escalate or block with a reason while that dependency is stuck.
          const monitorWakeVerified = Boolean(
            dependencyReadiness &&
            !dependencyReadiness.isDependencyReady &&
            await verifyIssueMonitorWake(tx as unknown as Db, {
              companyId: issue.companyId,
              issueId: issue.id,
              agentId,
              contextSnapshot: enrichedContextSnapshot,
              issue,
            }),
          );
          const blockedInteractionWake =
            dependencyReadiness &&
            !dependencyReadiness.isDependencyReady &&
            allowsDependencyBlockedWake(
              enrichedContextSnapshot,
              ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
              await verifyBlockerStallWake(tx as unknown as Db, { companyId: issue.companyId, issueId: issue.id,
                contextSnapshot: enrichedContextSnapshot, requestedByActorType: opts.requestedByActorType }),
              await isVerifiedDependencyInteractionResponse(tx, { companyId: issue.companyId,
                issueId: issue.id, agentId, context: enrichedContextSnapshot }),
            );

          if (blockedInteractionWake) {
            enrichedContextSnapshot.dependencyBlockedInteraction = true;
            enrichedContextSnapshot.unresolvedBlockerIssueIds =
              dependencyReadiness.unresolvedBlockerIssueIds;
            enrichedContextSnapshot.unresolvedBlockerCount =
              dependencyReadiness.unresolvedBlockerCount;
            enrichedContextSnapshot.unresolvedBlockerSummaries =
              await listUnresolvedBlockerSummaries(
                tx,
                issue.companyId,
                issue.id,
                dependencyReadiness.unresolvedBlockerIssueIds,
              );
          }

          if (
            !activeExecutionRun &&
            dependencyReadiness &&
            !dependencyReadiness.isDependencyReady &&
            !blockedInteractionWake &&
            !monitorWakeVerified
          ) {
            opts.onSkip?.("issue_dependencies_blocked");
            await recordExecutionWait(tx as unknown as Db, {
              issueId: issue.id,
              coalesce: coalesceExecutionWait,
              condition: { unresolvedBlockerIssueIds: [...dependencyReadiness.unresolvedBlockerIssueIds].sort() },
              request: {
                ...durableReceiptFields,
                companyId: agent.companyId,
                agentId,
                source,
                triggerDetail,
                reason: "issue_dependencies_blocked",
                payload: {
                  ...(payload ?? {}),
                  issueId,
                  unresolvedBlockerIssueIds:
                    dependencyReadiness.unresolvedBlockerIssueIds,
                },
                status: "skipped",
                requestedByActorType: opts.requestedByActorType ?? null,
                requestedByActorId: opts.requestedByActorId ?? null,
                idempotencyKey: opts.idempotencyKey ?? null,
                finishedAt: new Date(),
              },
            });
            return { kind: "skipped" as const };
          }

          if (
            isolatedWorkspacesEnabled &&
            !activeExecutionRun &&
            (issue.status !== "done" || Boolean(opts.queuedCommentInterruptId)) &&
            issue.status !== "cancelled"
          ) {
            const issueSettings = parseIssueExecutionWorkspaceSettings(
              issue.executionWorkspaceSettings,
            );
            const agentConfig = parseObject(agent.adapterConfig);
            const resolvedMode = resolveExecutionWorkspaceMode({
              projectPolicy: null,
              issueSettings,
              legacyUseProjectWorkspace: null,
            });
            const workspaceManagedConfig = buildExecutionWorkspaceAdapterConfig(
              {
                agentConfig,
                projectPolicy: null,
                issueSettings,
                mode: resolvedMode,
                legacyUseProjectWorkspace: null,
              },
            );
            const resolvedStrategy = resolveEffectiveWorkspaceStrategyType(
              resolvedMode,
              workspaceManagedConfig,
            );
            const existingExecutionWorkspace = issue.executionWorkspaceId
              ? await tx
                  .select({
                    status: executionWorkspaces.status,
                    sourceIssueId: executionWorkspaces.sourceIssueId,
                    projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
                    mode: executionWorkspaces.mode,
                    strategyType: executionWorkspaces.strategyType,
                    repoUrl: executionWorkspaces.repoUrl,
                    branchName: executionWorkspaces.branchName,
                    cleanupReason: executionWorkspaces.cleanupReason,
                    metadata: executionWorkspaces.metadata,
                  })
                  .from(executionWorkspaces)
                  .where(
                    and(
                      eq(executionWorkspaces.id, issue.executionWorkspaceId),
                      eq(executionWorkspaces.companyId, issue.companyId),
                    ),
                  )
                  .then((rows) => rows[0] ?? null)
              : null;
            const existingExecutionWorkspaceStatus =
              existingExecutionWorkspace?.status ?? null;
            const reuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
              issueExecutionWorkspaceId: issue.executionWorkspaceId,
              issueExecutionWorkspacePreference:
                issue.executionWorkspacePreference,
              existingExecutionWorkspaceStatus,
            });
            const hasResolvablePriorSessionWorkspace =
              await resolveHasResolvablePriorSessionWorkspace(tx as unknown as Db);

            let effectivePreflightStrategy: string | null = resolvedStrategy;
            if (
              resolvedMode === "isolated_workspace" &&
              resolvedStrategy === "git_worktree" &&
              !(issue.projectId ?? projectId) &&
              !issue.projectWorkspaceId &&
              !reuseRequest.existingExecutionWorkspaceAvailable &&
              !hasResolvablePriorSessionWorkspace
            ) {
              const settingsRow = await tx
                .select({
                  defaultEnvironmentId:
                    instanceSettingsTable.defaultEnvironmentId,
                  general: instanceSettingsTable.general,
                })
                .from(instanceSettingsTable)
                .where(eq(instanceSettingsTable.singletonKey, "default"))
                .then((rows) => rows[0] ?? null);
              const issuePolicyRow = await tx
                .select({ executionPolicy: issues.executionPolicy })
                .from(issues)
                .where(
                  and(
                    eq(issues.id, issue.id),
                    eq(issues.companyId, issue.companyId),
                  ),
                )
                .then((rows) => rows[0] ?? null);
              const trustPreset = resolveCoreTrustPreset({
                companyId: agent.companyId,
                agent: {
                  companyId: agent.companyId,
                  permissions: agent.permissions,
                },
                issue: {
                  companyId: issue.companyId,
                  executionPolicy: issuePolicyRow?.executionPolicy ?? null,
                },
                run: {
                  companyId: agent.companyId,
                  executionPolicy: enrichedContextSnapshot.executionPolicy,
                },
              });
              const lowTrustIssueEnvironmentId =
                trustPreset.kind === "low_trust_review"
                  ? (parseIssueExecutionWorkspaceSettings(
                      issue.executionWorkspaceSettings,
                      { includeEnvironmentId: true },
                    )?.environmentId ?? null)
                  : null;
              const executionMode = parseObject(
                settingsRow?.general,
              ).executionMode;
              let environmentDriver: string | null = null;
              if (
                isExecutionForcedToKubernetes({
                  executionMode:
                    executionMode === "kubernetes" ? "kubernetes" : "any",
                })
              ) {
                environmentDriver = "sandbox";
              } else {
                const selectedEnvironmentId =
                  lowTrustIssueEnvironmentId ??
                  agent.defaultEnvironmentId ??
                  settingsRow?.defaultEnvironmentId ??
                  null;
                if (selectedEnvironmentId) {
                  environmentDriver = await tx
                    .select({ driver: environments.driver })
                    .from(environments)
                    .where(eq(environments.id, selectedEnvironmentId))
                    .then((rows) => rows[0]?.driver ?? null);
                }
                if (
                  managedSandboxRequired(experimentalSettings) &&
                  (environmentDriver === null || environmentDriver === "local")
                ) {
                  environmentDriver = "sandbox";
                }
              }
              const candidateOwnArchivedTaskDirectory = Boolean(
                issue.executionWorkspaceId &&
                  existingExecutionWorkspace &&
                  existingExecutionWorkspace.sourceIssueId === issue.id &&
                  !existingExecutionWorkspace.projectWorkspaceId &&
                  existingExecutionWorkspace.mode === "isolated_workspace" &&
                  existingExecutionWorkspace.strategyType ===
                    "project_primary" &&
                  !existingExecutionWorkspace.repoUrl &&
                  !existingExecutionWorkspace.branchName &&
                  (existingExecutionWorkspace.status === "archived" ||
                    existingExecutionWorkspace.status === "cleanup_failed") &&
                  (readTaskDirectoryRetention(existingExecutionWorkspace) !==
                    null ||
                    existingExecutionWorkspace.cleanupReason?.startsWith(
                      "issue_terminal",
                    ) === true),
              );
              const reopenableOwnArchivedTaskDirectory =
                candidateOwnArchivedTaskDirectory &&
                !(await tx
                  .select({ id: issues.id })
                  .from(issues)
                  .where(
                    and(
                      eq(issues.companyId, issue.companyId),
                      eq(
                        issues.executionWorkspaceId,
                        issue.executionWorkspaceId!,
                      ),
                      ne(issues.id, issue.id),
                    ),
                  )
                  .limit(1)
                  .then((rows) => rows.length > 0));
              if (
                shouldUseIsolatedTaskDirectory({
                  trustPreset: trustPreset.kind,
                  environmentDriver,
                  adapterType: agent.adapterType,
                  mode: resolvedMode,
                  hasProjectWorkspace: false,
                  projectWorkspaceId: issue.projectWorkspaceId,
                  hasSelectedExecutionWorkspace:
                    (Boolean(issue.executionWorkspaceId) ||
                      reuseRequest.requestedShouldReuseExisting) &&
                    !reopenableOwnArchivedTaskDirectory,
                  workspaceStrategies: [
                    agentConfig.workspaceStrategy,
                    issueSettings?.workspaceStrategy,
                  ],
                })
              ) {
                effectivePreflightStrategy = "project_primary";
              }
            }

            if (
              isUnrunnableWorktreeCombo({
                issue: {
                  projectId: issue.projectId ?? projectId ?? null,
                  projectWorkspaceId: issue.projectWorkspaceId,
                  executionWorkspaceId: issue.executionWorkspaceId,
                  executionWorkspacePreference:
                    issue.executionWorkspacePreference,
                },
                resolvedMode,
                resolvedStrategy: effectivePreflightStrategy,
                reusableExecutionWorkspaceAvailable:
                  reuseRequest.existingExecutionWorkspaceAvailable,
                hasResolvablePriorSessionWorkspace,
                freshIsolatedContinuation: await isFreshIsolatedContinuationWake(tx as unknown as Db, {
                  companyId: issue.companyId, issueId: issue.id, contextSnapshot: enrichedContextSnapshot }),
              })
            ) {
              const now = new Date();
              const issueLabel = formatIssueIdentifierLink(
                issue.identifier,
                issue.id,
              );
              const blockedComment = [
                `Paperclip blocked ${issueLabel} before dispatch because its workspace settings are not runnable.`,
                "",
                `- Code: \`${WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE}\``,
                `- Reason: ${WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE}`,
                `- Next action: ${WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION}`,
              ].join("\n");
              await notifyUnsafeWorkspaceExportRecovery(tx, { companyId: issue.companyId, issueId: issue.id });
              await notifyNativeStatusReassessment(tx, { companyId: issue.companyId, issueId: issue.id });
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
              if (issue.status !== "blocked") await notifyChatResponseAvailability(tx, { companyId: issue.companyId, issueId: issue.id });
              await notifyRoutineExecutionStatus(tx, issue.id, issue.companyId);
              if (issue.status === "done") {
                const blocked = await issuesSvc.updateForCompany(issue.id, issue.companyId,
                  { status: "blocked", executionState: null }, tx, issueActivityPublications, issuePostCommitActions);
                if (!blocked) throw conflict("The task changed before its workspace settings could be checked");
              } else {
                const [blocked] = await tx
                  .update(issues)
                  .set({
                    status: "blocked",
                    checkoutRunId: null,
                    executionRunId: null,
                    executionAgentNameKey: null,
                    executionLockedAt: null,
                    updatedAt: now,
                  })
                  .where(eq(issues.id, issue.id))
                  .returning();
                if (blocked) await emitSystemTaskBlockedAfterCommit(tx, blocked, issue.status);
              }
              // A recovery continuation cannot run until a person changes the
              // task's workspace settings. Close it here so the delivery sweep
              // does not retry it (and repost this comment) on every pass.
              if (reconciledRecoveryActionId) {
                await tx.update(issueRecoveryActions).set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify(
                  { continuationDelivery: "invalidated", continuationInvalidatedReason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE })}::jsonb` })
                  .where(and(eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.id, reconciledRecoveryActionId)));
                await settleCoalescedFreshContinuationHolds(tx as unknown as Db, { companyId: issue.companyId,
                  primaryId: reconciledRecoveryActionId, delivery: "invalidated" });
              }
              await insertIssueComment(tx, {
                companyId: issue.companyId,
                issueId: issue.id,
                body: blockedComment,
                createdAt: now,
                updatedAt: now,
              });
              await tx.insert(agentWakeupRequests).values({
                ...durableReceiptFields,
                companyId: agent.companyId,
                agentId,
                source,
                triggerDetail,
                reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
                payload: {
                  ...(payload ?? {}),
                  issueId,
                  heartbeatSkip: {
                    code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
                    reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
                    remediation:
                      WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
                  },
                },
                status: "skipped",
                requestedByActorType: opts.requestedByActorType ?? null,
                requestedByActorId: opts.requestedByActorId ?? null,
                idempotencyKey: opts.idempotencyKey ?? null,
                finishedAt: now,
              });
              await logActivityInTransaction(tx as unknown as Db, {
                companyId: issue.companyId,
                actorType: "system",
                actorId: "system",
                agentId,
                runId: null,
                action: "issue.workspace_preflight_blocked",
                entityType: "issue",
                entityId: issue.id,
                details: {
                  code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
                  reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
                  remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
                  requestedReason: reason,
                  source,
                  triggerDetail,
                  resolvedMode,
                  resolvedStrategy,
                  hasResolvablePriorSessionWorkspace,
                },
              }, issueActivityPublications);
              return { kind: "skipped" as const };
            }
          }

          if (activeExecutionRun) {
            // A durable user Retry supersedes an automatic workspace-busy
            // scheduled successor in the same chain. Retire that unstarted
            // successor so admission creates the Retry's own continuation
            // instead of folding the click into automatic work.
            if (
              opts.taskRetryRequestId &&
              activeExecutionRun.status === "scheduled_retry" &&
              readNonEmptyString(parseObject(activeExecutionRun.contextSnapshot).retryReason) === "workspace_busy" &&
              (await cancelStaleScheduledRetry(activeExecutionRun, true))
            ) {
              activeExecutionRun = null;
            }
          }

          if (activeExecutionRun) {
            // The resolved action is already a durable retry outbox. Do not merge
            // its fresh-session contract into unrelated work or create a second
            // deferred wake that could later replay the same reconciliation.
            if (reconciledSourceRunId) return { kind: "deferred" as const };
            // An already-deferred interrupt, saved-comment, or task-retry receipt
            // is its own durable outbox. Never fold it into an active run or insert
            // a second deferred wake that loses its exact receipt-binding authority.
            if (opts.queuedCommentInterruptId || opts.queuedCommentRequestId || opts.taskRetryRequestId) {
              return { kind: "deferred" as const };
            }

            // Offer the input to the active external agent, but keep a durable queued wake
            // until it reads the comment. A finish racing the event tick must
            // leave unread input available for the next assignment.
            const followUpProvider = parseObject(agent.adapterConfig).provider;
            const museFollowUp = followUpProvider === "muse";
            const bindingId = readNonEmptyString(parseObject(agent.adapterConfig)[museFollowUp ? "museBindingId" : followUpProvider === "grok_bot" ? "externalBindingId" : "dotBindingId"]);
            const followUpPayloadKey = museFollowUp ? "museAssignmentFollowUp" : "dotAssignmentFollowUp";
            let followUp: false | { assignmentId: string; consumed: boolean } = false;
            let pendingFollowUps: typeof agentWakeupRequests.$inferSelect[] = [];
            if (agent.adapterType === "paperclip_runner" && ["openai_dot", "grok_bot", "muse"].includes(String(followUpProvider))
                && bindingId && activeExecutionRun.agentId === agentId && issue.assigneeAgentId === agentId
                && reason === "issue_commented" && wakeCommentId && opts.allowRunCoalescing !== false
                && enrichedContextSnapshot.forceFreshSession !== true && !explicitResumeSession && !opts.manualUserWake
                && !enrichedContextSnapshot.interactionId && !payload?.interactionId && !receiptRequest) {
              // Receipt consumption uses the same issue -> wake -> run -> guard ->
              // binding order. Lock before publishing, then reuse these wake rows.
              pendingFollowUps = await tx.select().from(agentWakeupRequests).where(and(
                eq(agentWakeupRequests.companyId, agent.companyId), eq(agentWakeupRequests.agentId, agentId),
                isNull(agentWakeupRequests.runId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
                sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`,
                sql`${agentWakeupRequests.payload}->>${followUpPayloadKey} is not null`,
              )).orderBy(asc(agentWakeupRequests.createdAt), asc(agentWakeupRequests.id)).for("update");
              const [currentRun] = await tx.select().from(heartbeatRuns).where(and(
                eq(heartbeatRuns.id, activeExecutionRun.id), eq(heartbeatRuns.companyId, agent.companyId),
                eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running"),
                eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.nativeIssueId, issue.id),
              )).for("update");
              if (currentRun) followUp = await withExternalAdmissionGuard(tx, agent.companyId, agentId,
                () => (museFollowUp ? publishActiveMuseComment : publishActiveDotComment)(tx as unknown as Db, {
                  companyId: agent.companyId, agentId, bindingId, runId: currentRun.id,
                  issueId: issue.id, commentId: wakeCommentId,
                }));
            }
            if (followUp) {
              if (!followUp.consumed) await notifyDeferredExecutionWork(tx, { companyId: agent.companyId });
              const assignmentId = followUp.assignmentId;
              const pending = followUp.consumed ? undefined : pendingFollowUps.find(wake =>
                wake.payload?.[followUpPayloadKey] === assignmentId &&
                wake.requestedByActorType === (opts.requestedByActorType ?? null) &&
                wake.requestedByActorId === (opts.requestedByActorId ?? null));
              if (pending) await tx.update(agentWakeupRequests).set({
                payload: withQueuedCommentIdsInWakePayload(pending.payload,
                  [...new Set([...queuedCommentIdsFromWakePayload(pending.payload), wakeCommentId!])]),
                coalescedCount: pending.coalescedCount + 1, updatedAt: new Date(),
              }).where(and(eq(agentWakeupRequests.id, pending.id), eq(agentWakeupRequests.companyId, agent.companyId),
                eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
              else await tx.insert(agentWakeupRequests).values({ companyId: agent.companyId, agentId, source, triggerDetail,
                reason, payload: withQueuedCommentIdsInWakePayload({ ...payload, issueId: issue.id,
                  [followUpPayloadKey]: followUp.assignmentId,
                  [DEFERRED_WAKE_CONTEXT_KEY]: enrichedContextSnapshot }, [wakeCommentId!]),
                status: followUp.consumed ? "coalesced" : "deferred_issue_execution",
                runId: followUp.consumed ? activeExecutionRun.id : null,
                requestedByActorType: opts.requestedByActorType ?? null,
                requestedByActorId: opts.requestedByActorId ?? null, idempotencyKey: opts.idempotencyKey ?? null,
                finishedAt: followUp.consumed ? new Date() : null });
              return { kind: "coalesced" as const, run: activeExecutionRun };
            }

            if (executionWaitRequestId && isHumanAnnotationQuestionWake()) {
              await tx.update(agentWakeupRequests).set({
                payload: sql`coalesce(${agentWakeupRequests.payload}, '{}'::jsonb) - 'executionWait'`,
                updatedAt: new Date(),
              }).where(and(
                eq(agentWakeupRequests.id, executionWaitRequestId),
                eq(agentWakeupRequests.companyId, agent.companyId),
                eq(agentWakeupRequests.status, "deferred_issue_execution"),
              ));
              return { kind: "deferred" as const };
            }

            // The offer may not exist yet. Remember which execution this
            // ordinary chat send was deferred behind without consuming it.
            const grokChatFollowUp = followUpProvider === "grok_bot" && bindingId &&
              activeExecutionRun.agentId === agentId && issue.conversationAgentId === agentId && issue.assigneeAgentId === agentId &&
              issue.conversationUserId && opts.requestedByActorType === "user" &&
              opts.requestedByActorId === issue.conversationUserId &&
              source === "on_demand" && triggerDetail === "manual" && reason === "issue_commented" &&
              enrichedContextSnapshot.source === "issue.comment" && wakeCommentId &&
              opts.idempotencyKey === `conversation-comment:${wakeCommentId}` &&
              enrichedContextSnapshot.forceFreshSession !== true && !explicitResumeSession && !receiptRequest &&
              opts.allowRunCoalescing !== false && !opts.manualUserWake && !enrichedContextSnapshot.interactionId && !payload?.interactionId;
            const admission = await wakeQueue.admitBusyInTransaction(tx, issue.companyId, {
              companyId: agent.companyId,
              issueId: issue.id,
              agentId,
              agentNameKey,
              issueExecutionAgentNameKey: activeExecutionAgentNameKey,
              activeExecutionRun: {
                id: activeExecutionRun.id,
                agentId: activeExecutionRun.agentId,
                status: activeExecutionRun.status,
                contextSnapshot: activeExecutionRun.contextSnapshot,
                wakeupRequestId: activeExecutionRun.wakeupRequestId,
              },
              allowRunCoalescing: isConversation(issue) ? false : opts.allowRunCoalescing,
              durableReceipt: receiptRequest
                ? {
                    id: receiptRequest.id,
                    requestedAt: receiptRequest.requestedAt,
                  }
                : undefined,
              reason,
              liveRunExecutions,
              wakeCommentId,
              forceFreshSession:
                enrichedContextSnapshot.forceFreshSession === true,
              contextSnapshot: enrichedContextSnapshot,
              source,
              triggerDetail,
              payload: grokChatFollowUp ? { ...payload, [GROK_CHAT_FOLLOW_UP_RUN_KEY]: activeExecutionRun.id } : payload,
              requestedByActorType: opts.requestedByActorType ?? null,
              requestedByActorId: opts.requestedByActorId ?? null,
              idempotencyKey: opts.idempotencyKey ?? null,
            });

            if (admission.kind === "coalesced") {
              return {
                kind: "coalesced" as const,
                run: admission.run as typeof heartbeatRuns.$inferSelect,
              };
            }
            if (admission.kind === "deferred") {
              return { kind: "deferred" as const, admitted: true };
            }
            // admission.kind === "proceed": no active run absorbed this wake,
            // so fall through to the ordinary queue path below.
          }

          // PAP-13775: no live run holds the lock, so this wake would start a
          // fresh adapter session. If this agent's recent runs on this issue
          // keep succeeding without any issue-visible progress and the wake
          // carries no new information, hold it back for an escalating cooldown
          // so external pollers/reconcilers can't storm full-price sessions.
          // Server-side recovery retries insert runs directly and never reach
          // this gate.
          if (
            isThrottleCandidateIssueRewake({
              reason,
              wakeCommentId: wakeCommentId ?? null,
              requestedByActorType: opts.requestedByActorType ?? null,
              forceFreshSession:
                enrichedContextSnapshot.forceFreshSession === true,
              hasExplicitResume: Boolean(explicitResumeSession),
              declaredContinuationKind: readNonEmptyString(parseObject(payload).continuationKind),
            })
          ) {
            const throttleNow = new Date();
            const notNativeStatusCommitterActivity = sql`not (${activityLog.actorType} = 'system' and ${activityLog.actorId} = ${NATIVE_STATUS_COMMITTER_ACTOR_ID})`;
            const recentTerminalRuns = await tx
              .select({
                id: heartbeatRuns.id,
                status: heartbeatRuns.status,
                finishedAt: heartbeatRuns.finishedAt,
              })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, agent.companyId),
                  eq(heartbeatRuns.agentId, agentId),
                  sql`${heartbeatRuns.finishedAt} is not null`,
                  gte(
                    heartbeatRuns.finishedAt,
                    new Date(throttleNow.getTime() - ISSUE_REWAKE_LOOKBACK_MS),
                  ),
                  sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
                ),
              )
              .orderBy(desc(heartbeatRuns.finishedAt))
              .limit(ISSUE_REWAKE_RUN_SAMPLE_LIMIT);

            if (recentTerminalRuns.length > 0) {
              const sampleRunIds = recentTerminalRuns.map(
                (sampleRun) => sampleRun.id,
              );
              const progressRows = await tx
                .select({ runId: activityLog.runId })
                .from(activityLog)
                .where(
                  and(
                    eq(activityLog.companyId, agent.companyId),
                    eq(activityLog.entityType, "issue"),
                    eq(activityLog.entityId, issue.id),
                    inArray(activityLog.runId, sampleRunIds),
                    inArray(
                      activityLog.action,
                      ISSUE_PROGRESS_ACTIVITY_ACTIONS,
                    ),
                    notNativeStatusCommitterActivity,
                  ),
                );
              const lastRunFinishedAt =
                recentTerminalRuns[0]?.finishedAt ?? null;
              const newInputRows = lastRunFinishedAt
                ? await tx
                    .select({ id: activityLog.id })
                    .from(activityLog)
                    .where(
                      and(
                        eq(activityLog.companyId, agent.companyId),
                        eq(activityLog.entityType, "issue"),
                        eq(activityLog.entityId, issue.id),
                        gt(activityLog.createdAt, lastRunFinishedAt),
                        sql`coalesce(${activityLog.details}->>'origin', '') <> 'fast_response'`,
                        notNativeStatusCommitterActivity,
                        inArray(
                          activityLog.action,
                          ISSUE_NEW_INPUT_ACTIVITY_ACTIONS,
                        ),
                        wakeCommentId && opts.requestedByActorType === "agent"
                          ? ne(activityLog.actorType, "agent")
                          : undefined,
                      ),
                    )
                    .limit(1)
                : [];

              const throttleDecision = evaluateIssueRewakeThrottle({
                now: throttleNow,
                recentTerminalRuns,
                runIdsWithIssueProgress: new Set(
                  progressRows
                    .map((row) => row.runId)
                    .filter((runId): runId is string => Boolean(runId)),
                ),
                // For an agent comment wake, the query excludes agent-authored
                // activity while preserving genuinely new user/system input.
                // Presentation/author metadata therefore cannot smuggle human
                // wake privilege, nor can it mask an actual human response.
                hasNewIssueInputSinceLastRun: newInputRows.length > 0,
              });

              if (throttleDecision.blocked) {
                await tx.insert(agentWakeupRequests).values({
                  ...durableReceiptFields,
                  companyId: agent.companyId,
                  agentId,
                  source,
                  triggerDetail,
                  reason: "issue_rewake_throttled",
                  payload: {
                    ...(payload ?? {}),
                    issueId,
                    heartbeatSkip: {
                      reason: "issue_rewake_throttled",
                      requestedReason: reason,
                      noProgressStreak: throttleDecision.noProgressStreak,
                      cooldownMs: throttleDecision.cooldownMs,
                      lastRunFinishedAt:
                        throttleDecision.lastRunFinishedAt.toISOString(),
                      nextAllowedAt:
                        throttleDecision.nextAllowedAt.toISOString(),
                    },
                  },
                  status: "skipped",
                  requestedByActorType: opts.requestedByActorType ?? null,
                  requestedByActorId: opts.requestedByActorId ?? null,
                  idempotencyKey: opts.idempotencyKey ?? null,
                  finishedAt: throttleNow,
                });
                return { kind: "skipped" as const };
              }
            }
          }

          const dailyCapBlock = await getHeartbeatDailyCapBlock(
            agent,
            policy,
            {},
            tx,
          );
          if (dailyCapBlock) {
            if (executionWaitRequestId && executionBlocker) {
              continuationWait = { reason: dailyCapBlock.reason,
                message: "The agent has reached its daily limit. Your message is saved until work can resume." };
              return deferBlockedExecution(executionBlocker);
            }
            if (opts.idempotencyKey?.startsWith(CONVERSATION_COMMENT_KEY_PREFIX)) throw dailyLimitConversationRefusal(dailyCapBlock);
            const now = new Date();
            await tx.insert(agentWakeupRequests).values({
              ...durableReceiptFields,
              companyId: agent.companyId,
              agentId,
              source,
              triggerDetail,
              reason: dailyCapBlock.reason,
              payload: {
                ...(payload ?? {}),
                heartbeatSkip: {
                  reason:
                    "Per-agent heartbeat daily cap reached before adapter invocation.",
                  observed: dailyCapBlock.observed,
                  limit: dailyCapBlock.limit,
                },
              },
              status: "skipped",
              requestedByActorType: opts.requestedByActorType ?? null,
              requestedByActorId: opts.requestedByActorId ?? null,
              idempotencyKey: opts.idempotencyKey ?? null,
              finishedAt: now,
            });
            if (source === "timer") {
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
              await tx
                .update(agents)
                .set({
                  lastHeartbeatAt: runStampedLastHeartbeatAt(now),
                  updatedAt: now,
                })
                .where(eq(agents.id, agentId));
            }
            return { kind: "skipped" as const };
          }

          const explicitContinuation = await admitExplicitNativeContinuation({
            db: tx as unknown as Db, companyId: issue.companyId, issueId: issue.id,
            agentId, actorType: taskRetryActorId ? "user" : opts.requestedByActorType, actorId: taskRetryActorId ?? opts.requestedByActorId,
            reason: taskRetryActorId ? "task_retry" : durableRequest && !failedChatRetry ? "issue_commented" : reason,
            commentId: wakeCommentId ?? null, failedRunId: opts.failedRunId, successorRunId: explicitContinuationRunId,
            queuedCommentInterruptId: opts.queuedCommentInterruptId,
            queuedCommentRequestId: opts.queuedCommentRequestId,
            taskRetryRequestId: opts.taskRetryRequestId,
            ...(durableRequest?.resumeDeferred && !failedChatRetry ? { durableChatRequest: durableRequest } : {}),
            interactionPayload: payload,
            onBlocked: (reason, message) => { continuationBlocked = true; continuationWait = { reason, message }; },
          });
          if (!explicitContinuation && (executionBlocker || (continuationBlocked && !verifiedConversationReset)) && !ownsReconstructionContinuation)
            return deferBlockedExecution(continuationHold());
          if (explicitContinuation) {
            enrichedContextSnapshot.forceFreshSession = true;
            enrichedContextSnapshot.previousRunId = explicitContinuation.previousRunId;
            enrichedContextSnapshot.explicitUserContinuation = explicitContinuation;
          }

          if (opts.queuedCommentInterruptId && issue.status === "done") {
            const reopened = await issuesSvc.updateForCompany(issue.id, issue.companyId,
              { status: "todo", executionState: null }, tx, issueActivityPublications, issuePostCommitActions);
            if (!reopened) throw conflict("The task changed before its saved message could start");
            await logActivityInTransactionBestEffort(tx as unknown as Db, {
              companyId: issue.companyId, actorType: "user", actorId: opts.requestedByActorId!,
              action: "issue.updated", entityType: "issue", entityId: issue.id,
              details: { status: "todo", previousStatus: "done", source: "queued_comment_send", queueId: opts.queuedCommentInterruptId },
            }, issueActivityPublications);
          }

          const wakeupValues = {
            ...durableReceiptFields,
            companyId: agent.companyId,
            agentId,
            source,
            triggerDetail,
            reason,
            payload,
            status: "queued" as const,
            requestedByActorType: opts.requestedByActorType ?? null,
            requestedByActorId: opts.requestedByActorId ?? null,
            idempotencyKey: opts.idempotencyKey ?? null,
          };
          // A deferred durable chat wake already owns this ID and source.
          // Promote that receipt in the same transaction as its successor.
          const wakeupRequest = durableRequest && executionWaitRequestId === durableRequest.id
            ? await tx.update(agentWakeupRequests).set({
                payload, status: "queued", error: null, finishedAt: null, updatedAt: new Date(),
              }).where(and(eq(agentWakeupRequests.id, durableRequest.id),
                eq(agentWakeupRequests.companyId, agent.companyId),
                eq(agentWakeupRequests.status, "deferred_issue_execution"), isNull(agentWakeupRequests.runId)))
                .returning().then(rows => rows[0])
            : await tx.insert(agentWakeupRequests).values(wakeupValues).returning().then(rows => rows[0]);
          if (!wakeupRequest) return { kind: "deferred" as const };

          // A handoff changes the executor, not the owner of saved user input.
          // Validate its exact stopped source while the issue row is locked;
          // unrelated agents and dedicated continuations keep their own wakes.
          const interruptedRunId = readNonEmptyString(enrichedContextSnapshot.interruptedRunId);
          const handoffSource = source === "assignment" && reason === "issue_assigned" &&
            issue.assigneeAgentId === agentId && interruptedRunId && isUuidLike(interruptedRunId)
              ? await tx.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns).where(and(
                  eq(heartbeatRuns.id, interruptedRunId), eq(heartbeatRuns.companyId, issue.companyId),
                  eq(heartbeatRuns.status, "cancelled"), eq(heartbeatRuns.errorCode, "issue_reassigned"),
                  ne(heartbeatRuns.agentId, agentId),
                  sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`,
                  or(isNull(heartbeatRuns.nativeIssueId), eq(heartbeatRuns.nativeIssueId, issue.id)),
                )).then(rows => rows[0] ?? null)
              : null;
          // External input owns an exact authorized source batch. Board input
          // must retain its separate receipt, including during normal resume.
          const canCoalesceComments = !durableRequest && !isConversation(issue) && opts.allowRunCoalescing !== false;
          // A resumed receipt already passed admission under this issue lock.
          // Consume it with its successor even when chat keeps other messages
          // in separate turns, or finalization will deliver it a second time.
          // A verified /new reset must pass the same blocker exception here.
          const pendingComments =
            (executionWaitRequestId || canCoalesceComments) &&
            (ownsReconstructionContinuation || !(await getExecutionBlocker(tx as unknown as Db, issue.companyId, issue.id,
              { conversationResetCommentId: verifiedConversationReset ? wakeCommentId : null })))
              ? await tx
                  .select()
                  .from(agentWakeupRequests)
                  .where(
                    and(
                      eq(agentWakeupRequests.companyId, issue.companyId),
                      inArray(agentWakeupRequests.agentId, handoffSource ? [agentId, handoffSource.agentId] : [agentId]),
                      eq(agentWakeupRequests.status, "deferred_issue_execution"),
                      sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`,
                      // Chat Retry already pins its complete authorized source
                      // batch. Keep separate board input for its own admission.
                      canCoalesceComments || (opts.taskRetryRequestId && !failedChatRetry)
                        ? undefined : eq(agentWakeupRequests.id, executionWaitRequestId!),
                    ),
                  )
                  .orderBy(asc(agentWakeupRequests.requestedAt))
              : [];
          const adoptedComments = pendingComments.filter((wake) => {
            if (wake.id === executionWaitRequestId) return true;
            if (wake.id === opts.queuedCommentInterruptId || wake.id === opts.queuedCommentRequestId) return true;
            const deferredPayload = parseObject(wake.payload);
            const deferredContext = parseObject(
              deferredPayload[DEFERRED_WAKE_CONTEXT_KEY],
            );
            // Dedicated interaction wakes carry their own source and session
            // contract. ID-only adoption must not erase that continuation.
            return (
              // Durable chat work must keep its receipt, actor, source, and
              // session contract through normal promotion and authorization.
              !wake.idempotencyKey?.startsWith("chat-inbound:") &&
              !isInteractionResolutionWakePayload(deferredPayload) &&
              !hasInteractionContinuationWakeContext(deferredContext) &&
              ["issue_commented", "issue_reopened_via_comment"].includes(String(deferredContext.wakeReason ?? wake.reason)) &&
              queuedCommentIdsFromWakePayload(wake.payload).length > 0
            );
          });
          let adoptedCommentIds = [
            ...new Set([
              ...adoptedComments.flatMap((wake) =>
                queuedCommentIdsFromWakePayload(wake.payload),
              ),
              ...queuedCommentIdsFromRunContext(enrichedContextSnapshot),
            ]),
          ];
          if (opts.queuedCommentRequestId || (opts.taskRetryRequestId && !failedChatRetry) || handoffSource) {
            adoptedCommentIds = await undeliveredLegacyUserCommentIds(tx as unknown as Db,
              agent.companyId, issueId, agentId, adoptedCommentIds);
          }
          await notifyChatRunMilestones(tx, { companyId: agent.companyId, issueId: issueId ?? undefined });
          const newRun = await lockIssueForLiveRunInsert(tx, agent.companyId, issueId, async (issueLock) => insertLiveRun(tx, { kind: "issue-lock", token: issueLock }, {
              ...(explicitContinuation ? { id: explicitContinuationRunId } : {}),
              companyId: agent.companyId,
              agentId,
            scopeKind: readNonEmptyString(enrichedContextSnapshot.issueId) ? "issue" : "company",
            issueId: readNonEmptyString(enrichedContextSnapshot.issueId),
              invocationSource: source,
              triggerDetail,
          status: "queued" as const,
          responsibleUserId: await resolveQueuedResponsibleUserId(tx as unknown as Db, null),
              wakeupRequestId: wakeupRequest.id,
              retryOfRunId: failedChatRetry
                ? durableRequest!.failedRunRetry!.failedRunId
                : opts.failedRunId ?? automaticParentRunId,
              contextSnapshot: adoptedComments.length
                ? withQueuedCommentIdsInRunContext(
                    enrichedContextSnapshot,
                    adoptedCommentIds,
                    adoptedComments.map((wake) => wake.id),
                  )
                : enrichedContextSnapshot,
              sessionIdBefore: explicitContinuation ? null : await resolveSessionBefore(tx as unknown as Db),
              continuationAttempt,
              ...(reconciledSourceRunId
                ? { retryOfRunId: reconciledSourceRunId }
                : {}),
              ...(reconciledRestoreRetryCount !== null ? {
                scheduledRetryAttempt: reconciledRestoreRetryCount,
                scheduledRetryReason: "transient_failure",
              } : {}),
            }));

          if (ownsReconstructionContinuation) {
            await tx.update(issueRecoveryActions).set({ evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
              continuationDelivery: "delivered", continuationRunId: newRun.id,
            })}::jsonb` }).where(and(eq(issueRecoveryActions.companyId, issue.companyId),
              eq(issueRecoveryActions.id, String(enrichedContextSnapshot.recoveryActionId)),
              sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`));
          }
          if (continuationToDeliver)
            await deliverContinuationAsRun(tx as unknown as Db, { companyId: issue.companyId, issueId: issue.id, runId: newRun.id,
              continuation: continuationToDeliver });
          else if (reconciledSourceRunId)
            await foldWaitingRetriesIntoRecordedContinuation(tx as unknown as Db, { companyId: issue.companyId, issueId: issue.id,
              runId: newRun.id, recoveryActionId: readNonEmptyString(enrichedContextSnapshot.recoveryActionId), sourceRunId: reconciledSourceRunId });

          await tx
            .update(agentWakeupRequests)
            .set({
              runId: newRun.id,
              updatedAt: new Date(),
            })
            .where(eq(agentWakeupRequests.id, wakeupRequest.id));

          if (failedChatRetry && opts.taskRetryRequestId) {
            await tx.update(agentWakeupRequests).set({
              status: "coalesced", runId: newRun.id, finishedAt: new Date(), updatedAt: new Date(),
            }).where(and(eq(agentWakeupRequests.companyId, issue.companyId),
              eq(agentWakeupRequests.id, opts.taskRetryRequestId),
              eq(agentWakeupRequests.status, "deferred_issue_execution")));
          }

          if (adoptedComments.length) {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "coalesced",
                runId: newRun.id,
                finishedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(
                inArray(
                  agentWakeupRequests.id,
                  adoptedComments.map((wake) => wake.id),
                ),
              );
            await tx
              .update(agentWakeupRequests)
              .set({
                payload: withQueuedCommentIdsInWakePayload(payload, adoptedCommentIds),
              })
              .where(eq(agentWakeupRequests.id, wakeupRequest.id));
          }

          newlyQueuedRun = newRun;
          if (
            canDirectClaimInteractiveRun &&
            issue.assigneeAgentId === agentId &&
            (issue.status === "todo" || issue.status === "in_progress") &&
            !issue.executionRunId &&
            issue.workspacePendingSelection == null &&
            !isConversation(issue) &&
            !(typeof issue.originKind === "string" && issue.originKind.startsWith("routine")) &&
            !explicitContinuation &&
            !continuationToDeliver &&
            !reconciledSourceRunId &&
            !newRun.retryOfRunId &&
            Boolean(newRun.wakeupRequestId) &&
            !isRunAdmissionClosed()
          ) {
            const directQueuedCommentIds = queuedCommentIdsFromRunContext(newRun.contextSnapshot);
            const singleInitiatingUserCommentOnly =
              directQueuedCommentIds.length === 0 ||
              (directQueuedCommentIds.length === 1 &&
                Boolean(wakeCommentId) &&
                directQueuedCommentIds[0] === wakeCommentId);
            let chatControlProfilePatch: Record<string, unknown> = {};
            if (singleInitiatingUserCommentOnly) {
              const [proof, directCommentRows] = await Promise.all([
                newRun.invocationSource === "automation"
                  ? readChatControlRecoveryStop(
                      tx as unknown as Db,
                      {
                        companyId: agent.companyId,
                        issueId: issue.id,
                        agentId,
                        sourceRunId: newRun.id,
                      },
                      true,
                      { lockedInTransaction: true, run: newRun },
                    )
                  : Promise.resolve({ kind: "clear" as const }),
                directQueuedCommentIds.length === 1
                  ? tx
                      .select({
                        id: issueComments.id,
                        deletedAt: issueComments.deletedAt,
                        authorUserId: issueComments.authorUserId,
                        authorAgentId: issueComments.authorAgentId,
                      })
                      .from(issueComments)
                      .where(
                        and(
                          eq(issueComments.companyId, agent.companyId),
                          eq(issueComments.issueId, issue.id),
                          inArray(issueComments.id, directQueuedCommentIds),
                        ),
                      )
                  : Promise.resolve([]),
              ]);
              const liveUserCommentIds = new Set(
                directCommentRows
                  .filter(
                    (row) =>
                      !row.deletedAt &&
                      row.authorAgentId == null &&
                      row.authorUserId === opts.requestedByActorId,
                  )
                  .map((row) => row.id),
              );
              const queuedCommentsLive = directQueuedCommentIds.every((id) =>
                liveUserCommentIds.has(id),
              );
              const chatControlClear = proof.kind === "clear" && queuedCommentsLive;
              if (chatControlClear && newRun.invocationSource === "automation") {
                chatControlProfilePatch = {
                  [CHAT_CONTROL_RECOVERY_ADMISSION_KEY]: chatControlRecoveryAdmission(newRun, "required"),
                };
              }
              if (chatControlClear) {
                let slotAvailable = true;
                try {
                  await withExternalAdmissionGuard(
                    tx as unknown as Parameters<Parameters<Db["transaction"]>[0]>[0],
                    agent.companyId,
                    agentId,
                    async () => {
                      await assertNoExternalOverlapAndRunSlotFree(
                        tx as unknown as Parameters<Parameters<Db["transaction"]>[0]>[0],
                        newRun,
                      );
                    },
                  );
                } catch (err) {
                  if (err instanceof AgentRunSlotsFull || err instanceof HttpError) {
                    slotAvailable = false;
                  } else {
                    throw err;
                  }
                }
                if (slotAvailable) {
                  const claimedAt = new Date();
                  const directProfilePatchJson = JSON.stringify({
                    ...chatControlProfilePatch,
                    adapterDispatch: { adapterType: agent.adapterType },
                  });
                  await Promise.all([
                    notifyChatRunMilestones(tx, {
                      companyId: newRun.companyId,
                      runId: newRun.id,
                      issueId: issue.id,
                    }),
                    notifyStatusCardIssueChange(tx, newRun.companyId),
                    notifyExternalConversationSettlement(tx, {
                      companyId: newRun.companyId,
                      issueId: issue.id,
                      runId: newRun.id,
                    }),
                    notifyStrandedAgentStatus(tx, {
                      companyId: newRun.companyId,
                      agentId: newRun.agentId,
                    }),
                  ]);
                  const [, [claimedRun]] = await Promise.all([
                    tx
                      .update(agentWakeupRequests)
                      .set({ status: "claimed", claimedAt, updatedAt: claimedAt })
                      .where(
                        and(
                          eq(agentWakeupRequests.id, newRun.wakeupRequestId!),
                          eq(agentWakeupRequests.companyId, newRun.companyId),
                          eq(agentWakeupRequests.agentId, newRun.agentId),
                          ne(agentWakeupRequests.status, "cancelled"),
                        ),
                      ),
                    tx
                      .update(heartbeatRuns)
                      .set({
                        status: "running",
                        runnerProfileJson: sql`(case when jsonb_typeof(${heartbeatRuns.runnerProfileJson}) = 'object' then ${heartbeatRuns.runnerProfileJson} else '{}'::jsonb end) || ${directProfilePatchJson}::jsonb`,
                        ...legacyControllerClaim(newRun.runtimeMode),
                        startedAt: claimedAt,
                        updatedAt: claimedAt,
                      })
                      .where(and(eq(heartbeatRuns.id, newRun.id), eq(heartbeatRuns.status, "queued")))
                      .returning(),
                    tx
                      .update(issues)
                      .set({
                        executionRunId: newRun.id,
                        executionAgentNameKey: agentNameKey,
                        executionLockedAt: claimedAt,
                        updatedAt: claimedAt,
                      })
                      .where(and(eq(issues.id, issue.id), eq(issues.companyId, agent.companyId))),
                  ]);
                  if (claimedRun) {
                    return { kind: "queued" as const, run: claimedRun };
                  }
                }
              }
            }
          }

          return { kind: "queued" as const, run: newRun };
        }))
        .catch((error) => {
          if (isExternalChatWaitAuthorizationContention(error))
            return { kind: "deferred" as const };
          throw error;
        });

      // The admission has committed. What follows is dispatch of saved rows.
      if (outcome.kind !== "deferred" && outcome.kind !== "skipped") admission?.saved();
      for (const publication of issueActivityPublications) publishActivity(publication);
      await executeIssuePostCommitActions(db, issuePostCommitActions);

      // Telemetry for the cancelled runs is best-effort background work.
      // Fire it here and never await it: none of the lifecycle work below,
      // nor this function's return, depends on it, so a slow telemetry
      // lookup must not delay them.
      for (const cancelledRun of cancelledRunsToEmit) {
        void emitAgentTaskRun(db, cancelledRun);
      }

      if (outcome.kind === "durable") {
        return outcome.receipt.runId ? getRun(outcome.receipt.runId) : null;
      }
      if (outcome.kind === "deferred" || outcome.kind === "skipped") {
        return null;
      }
      if (outcome.kind === "coalesced") {
        await attachQueuedSetupRequest(agent);
        await startNextQueuedRunForAgent(agent.id);
        return outcome.run;
      }
      if (outcome.kind === "replayed") {
        if (outcome.run.status === "queued")
          await startNextQueuedRunForAgent(outcome.run.agentId);
        if (outcome.run.status === "queued") {
          await attachQueuedSetupRequest(agent);
          await startNextQueuedRunForAgent(agent.id);
        }
        return outcome.run;
      }

      const newRun = outcome.run;
      publishLiveEvent({
        companyId: newRun.companyId,
        type: "heartbeat.run.queued",
        payload: {
          runId: newRun.id,
          agentId: newRun.agentId,
          invocationSource: newRun.invocationSource,
          triggerDetail: newRun.triggerDetail,
          wakeupRequestId: newRun.wakeupRequestId,
        },
      });

      if (newRun.status === "running") {
        const claimed = newRun;
        if (isRunAdmissionClosed()) {
          await releaseRunClaimedJustBeforeSuppression(claimed.id);
          return null;
        }
        publishLiveEvent({
          companyId: claimed.companyId,
          type: "heartbeat.run.status",
          payload: {
            runId: claimed.id,
            agentId: claimed.agentId,
            status: claimed.status,
            invocationSource: claimed.invocationSource,
            triggerDetail: claimed.triggerDetail,
            error: claimed.error ?? null,
            errorCode: claimed.errorCode ?? null,
            startedAt: claimed.startedAt ? new Date(claimed.startedAt).toISOString() : null,
            finishedAt: claimed.finishedAt ? new Date(claimed.finishedAt).toISOString() : null,
          },
        });
        publishRunLifecyclePluginEvent(claimed);
        startClaimedRun(claimed, agent);
        return claimed;
      }

      await attachQueuedSetupRequest(agent);
      await startNextQueuedRunForAgent(agent.id);
      return newRun;
    }

    if (durableRequest) throw new Error("chat_inbound_wakeup_binding_denied");

    const activeRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, agent.companyId),
          eq(heartbeatRuns.agentId, agentId),
          sql`${heartbeatRuns.status} IN ('queued', 'running', 'scheduled_retry')`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt));

    const sameScopeQueuedRun = activeRuns.find(
      (candidate) =>
        candidate.status === "queued" &&
        isSameTaskScope(runTaskKey(candidate), taskKey),
    );
    const sameScopeScheduledRetryRun = activeRuns.find(
      (candidate) =>
        candidate.status === "scheduled_retry" &&
        isSameTaskScope(runTaskKey(candidate), taskKey),
    );
    const sameScopeRunningRun = activeRuns.find(
      (candidate) =>
        candidate.status === "running" &&
        isSameTaskScope(runTaskKey(candidate), taskKey),
    );
    const shouldQueueFollowupForRunningWake =
      Boolean(sameScopeRunningRun) &&
      !sameScopeQueuedRun &&
      shouldQueueFollowupForRunningIssueWake({
        contextSnapshot: enrichedContextSnapshot,
        wakeCommentId,
      });
    // Unscoped manual wakes need their own receipt and execution identity too.
    const rawCoalescedTarget =
      opts.allowRunCoalescing === false || opts.manualUserWake
        ? null
        : (sameScopeQueuedRun ??
          sameScopeScheduledRetryRun ??
          (shouldQueueFollowupForRunningWake
            ? null
            : (sameScopeRunningRun ?? null)));

    // A reviewed chat run attests one conversation, so never fold another
    // conversation's reply into it; that reply queues its own run instead.
    const coalescedTargetRun = rawCoalescedTarget &&
      (hasRetainedExternalChatRetry(rawCoalescedTarget.contextSnapshot) ||
        wakeChatConversationsConflict(rawCoalescedTarget.contextSnapshot, enrichedContextSnapshot))
      ? null
      : filterZombieCoalesceTarget(rawCoalescedTarget, liveRunExecutions);

    if (coalescedTargetRun) {
      const mergedContextSnapshot = mergeCoalescedContextSnapshot(
        coalescedTargetRun.contextSnapshot,
        enrichedContextSnapshot,
        {
          preserveExistingInteractionContinuation:
            coalescedTargetRun.status === "queued" ||
            coalescedTargetRun.status === "scheduled_retry",
        },
      );
      let snapshotFailure: Parameters<typeof buildContextSnapshotWriteFailureEvent>[0] | undefined;
      const persistCoalescedWake = async (executor: Db) => {
        // A user's Retry that coalesces into its issue's scheduled successor
        // is a retry-now click: promote that successor to queued instead of
        // leaving it on the automatic countdown (same outcome the scheduled
        // retry routes report as "promoted").
        const promoteScheduledRetryNow = coalescedTargetRun.status === "scheduled_retry" && Boolean(opts.taskRetryRequestId);
        const writeSnapshot = (runner: Db) => runner
          .update(heartbeatRuns)
          .set({
            contextSnapshot: boundContextSnapshot(mergedContextSnapshot),
            ...(promoteScheduledRetryNow ? { status: "queued" as const, scheduledRetryAt: new Date() } : {}),
            updatedAt: new Date(),
          })
          .where(eq(heartbeatRuns.id, coalescedTargetRun.id))
          .returning()
          .then((rows) => rows[0] ?? coalescedTargetRun);
        const mergedRun = await runContextSnapshotWriteGuarded({
          writeSite: "enqueueWakeup:same-scope-coalesce",
          runId: coalescedTargetRun.id,
          // Roll back only this diagnostic update if PostgreSQL rejects it;
          // the outer action-gated transaction must remain usable for receipt.
          write: () => isTransactionHandle(executor)
            ? executor.transaction(tx => writeSnapshot(tx as unknown as Db))
            : writeSnapshot(executor),
          fallback: coalescedTargetRun,
          record: async failure => { snapshotFailure = failure; },
        });
        await executor.insert(agentWakeupRequests).values({
          ...durableReceiptFields,
          companyId: agent.companyId,
          agentId,
          source,
          triggerDetail,
          reason,
          payload,
          status: "coalesced",
          coalescedCount: 1,
          requestedByActorType: opts.requestedByActorType ?? null,
          requestedByActorId: opts.requestedByActorId ?? null,
          idempotencyKey: opts.idempotencyKey ?? null,
          runId: mergedRun.id,
          finishedAt: new Date(),
        });
        return mergedRun;
      };
      const nestedIssueId = readNonEmptyString(parseObject(mergedContextSnapshot.paperclipIssue).id);
      let parkRefused = false;
      const mergedRun = await (recoveryActionId || (nestedIssueId && isUuidLike(nestedIssueId))
        ? db.transaction(async (tx) => {
            // Match restore's run-then-issue lock order even when this queued run
            // was previously unbound and therefore absent from its first scan.
            await tx.execute(sql`select id from heartbeat_runs where company_id = ${agent.companyId} and id = ${coalescedTargetRun.id} for update`);
            const runner = tx as unknown as Db;
            if (recoveryActionId && await lockRecoveryActionWakeGate(runner, agent.companyId, recoveryActionId)) {
              parkRefused = true;
              await suppressParkedNativeStatusWakeIntent(runner, agent.companyId, agentId, opts);
              return null;
            }
            if (nestedIssueId && isUuidLike(nestedIssueId)) {
              const [lockedIssue] = await tx.select({
                assigneeAgentId: issues.assigneeAgentId,
                executionState: issues.executionState,
              }).from(issues).where(and(
                eq(issues.companyId, agent.companyId),
                eq(issues.id, nestedIssueId),
              )).for("update");
              const state = parseObject(lockedIssue?.executionState);
              const participant = parseObject(state.currentParticipant);
              if (lockedIssue &&
                state.status === "pending" &&
                lockedIssue.assigneeAgentId !== agentId &&
                !(participant.type === "agent" && participant.agentId === agentId)
              ) return null;
            }
            return persistCoalescedWake(tx as unknown as Db);
          })
        : persistCoalescedWake(db)).finally(async () => {
          if (snapshotFailure) {
            await recordHeartbeatRunContextSnapshotFailure(snapshotFailure, agentId, agent.companyId);
          }
        });
      if (!mergedRun) {
        if (!parkRefused) await writeSkippedHeartbeatRequest("heartbeat.nested_issue_owner_changed", { issueId: nestedIssueId });
        return null;
      }
      return mergedRun;
    }

    const queuedRunId = randomUUID();
    // Admission-only lock key: a nested-only issue binding is not normalized into
    // the context, so the task key and execution context stay unchanged.
    const nestedIssueId = readNonEmptyString(parseObject(enrichedContextSnapshot.paperclipIssue).id);
    const queueOutcome = await db.transaction(async (tx) => {
      await notifyRunDispatch(tx, { companyId: agent.companyId, agentId: agent.id, issueId: readNonEmptyString(enrichedContextSnapshot.issueId),
        runId: readNonEmptyString(enrichedContextSnapshot.issueId) ? undefined : queuedRunId });
      if (recoveryActionId && await lockRecoveryActionWakeGate(tx as unknown as Db, agent.companyId, recoveryActionId)) {
        await suppressParkedNativeStatusWakeIntent(tx as unknown as Db, agent.companyId, agentId, opts);
        return { kind: "deferred" as const };
      }
      if (nestedIssueId && isUuidLike(nestedIssueId)) {
        const [nestedIssue] = await tx.select({
          assigneeAgentId: issues.assigneeAgentId,
          executionState: issues.executionState,
        }).from(issues).where(and(
          eq(issues.id, nestedIssueId),
          eq(issues.companyId, agent.companyId),
        )).for("update");
        const state = parseObject(nestedIssue?.executionState);
        const participant = parseObject(state.currentParticipant);
        if (nestedIssue && state.status === "pending" &&
          nestedIssue.assigneeAgentId !== agentId &&
          !(participant.type === "agent" && participant.agentId === agentId)) {
          await writeSkippedHeartbeatRequest("heartbeat.nested_issue_owner_changed", { issueId: nestedIssueId }, tx);
          return { kind: "skipped" as const };
        }
      }
      await tx.execute(
        sql`select id from agents where id = ${agentId} and company_id = ${agent.companyId} for update`,
      );

      const dailyCapBlock = await getHeartbeatDailyCapBlock(
        agent,
        policy,
        {},
        tx,
      );
      if (dailyCapBlock) {
        if (opts.idempotencyKey?.startsWith(CONVERSATION_COMMENT_KEY_PREFIX)) throw dailyLimitConversationRefusal(dailyCapBlock);
        const now = new Date();
        await tx.insert(agentWakeupRequests).values({
          ...durableReceiptFields,
          companyId: agent.companyId,
          agentId,
          source,
          triggerDetail,
          reason: dailyCapBlock.reason,
          payload: {
            ...(payload ?? {}),
            heartbeatSkip: {
              reason:
                "Per-agent heartbeat daily cap reached before adapter invocation.",
              observed: dailyCapBlock.observed,
              limit: dailyCapBlock.limit,
            },
          },
          status: "skipped",
          requestedByActorType: opts.requestedByActorType ?? null,
          requestedByActorId: opts.requestedByActorId ?? null,
          idempotencyKey: opts.idempotencyKey ?? null,
          finishedAt: now,
        });
        if (source === "timer") {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
          await tx
            .update(agents)
            .set({
              lastHeartbeatAt: runStampedLastHeartbeatAt(now),
              updatedAt: now,
            })
            .where(eq(agents.id, agentId));
        }
        return { kind: "skipped" as const };
      }

      const wakeupRequest = await tx
        .insert(agentWakeupRequests)
        .values({
          ...durableReceiptFields,
          companyId: agent.companyId,
          agentId,
          source,
          triggerDetail,
          reason,
          payload,
          status: "queued",
          requestedByActorType: opts.requestedByActorType ?? null,
          requestedByActorId: opts.requestedByActorId ?? null,
          idempotencyKey: opts.idempotencyKey ?? null,
        })
        .returning()
        .then((rows) => rows[0]);

      const queuedRunValues = {
          id: queuedRunId,
          companyId: agent.companyId,
          agentId,
          scopeKind: (readNonEmptyString(enrichedContextSnapshot.issueId) ? "issue" : "company") as "issue" | "company",
          issueId: readNonEmptyString(enrichedContextSnapshot.issueId),
          invocationSource: source,
          triggerDetail,
          status: "queued" as const,
          responsibleUserId: await resolveQueuedResponsibleUserId(tx as unknown as Db, null),
          wakeupRequestId: wakeupRequest.id,
          contextSnapshot: enrichedContextSnapshot,
          sessionIdBefore: await resolveSessionBefore(tx as unknown as Db),
          continuationAttempt,
      };
      const newRun = await withAlreadyHeldIssueGuard(
        tx, agent.companyId, queuedRunValues,
        (guard) => insertLiveRun(tx, guard, queuedRunValues),
      );

      const continuedIssueId = readNonEmptyString(enrichedContextSnapshot.issueId);
      if (continuedIssueId && readNonEmptyString(enrichedContextSnapshot.freshContinuationIsolation)) {
        await tx.execute(sql`select id from issues where company_id = ${agent.companyId} and id = ${continuedIssueId} for update`);
        await foldWaitingRetriesIntoContinuation(tx as unknown as Db, { companyId: agent.companyId, issueId: continuedIssueId, runId: newRun.id,
          sourceRunId: readNonEmptyString(enrichedContextSnapshot.previousRunId) });
      }

      await tx
        .update(agentWakeupRequests)
        .set({
          runId: newRun.id,
          updatedAt: new Date(),
        })
        .where(eq(agentWakeupRequests.id, wakeupRequest.id));

      return { kind: "queued" as const, run: newRun };
    });

    if (queueOutcome.kind === "skipped") return null;
    admission?.saved();
    if (queueOutcome.kind !== "queued") return null;
    const newRun = queueOutcome.run;

    publishLiveEvent({
      companyId: newRun.companyId,
      type: "heartbeat.run.queued",
      payload: {
        runId: newRun.id,
        agentId: newRun.agentId,
        invocationSource: newRun.invocationSource,
        triggerDetail: newRun.triggerDetail,
        wakeupRequestId: newRun.wakeupRequestId,
      },
    });

    await attachQueuedSetupRequest(agent);
    await startNextQueuedRunForAgent(agent.id, false, false, { run: newRun, agent });

    return newRun;
  }

  /**
   * Native status commitment deliberately persists dependency/parent wake
   * intents in the same transaction as the authoritative status projection.
   * Those rows are not runnable until the heartbeat scheduler has applied its
   * normal policy, workspace, concurrency, and responsible-user checks. Bridge
   * the durable intent into that scheduler here instead of treating a bare
   * `agent_wakeup_requests` row as if it were already a queued heartbeat run.
   *
   * The intent is claimed before dispatch. A deterministic dispatcher actor id
   * lets a later sweep recover the narrow process-crash window after the real
   * wake was inserted but before the intent was linked to it. Dispatch failure
   * only requeues the intent; it never changes the provider run outcome.
   */
  type NativeStatusWakeDispatchInput = {
    companyId?: string;
    limit?: number;
    staleClaimMs?: number;
    requestId?: string;
    onDeferredDeadline?: (at: number) => void;
    onError?: (error: unknown) => void;
  };
  type NativeStatusWakeDelivery = { runId: string | null; status: string };

  function createNativeStatusWakeBatch() {
    const deliveredByIssueScope = new Map<string, NativeStatusWakeDelivery>();
    return (input: NativeStatusWakeDispatchInput = {}) => dispatchNativeStatusWakeBatch(input, deliveredByIssueScope);
  }

  function throttledDispatchUntil(
    dispatch: Pick<typeof agentWakeupRequests.$inferSelect, "status" | "reason"> & {
      payload?: unknown;
      throttledNextAllowedAt?: string | null;
    },
  ): number | null {
    if (dispatch.status !== "skipped" || dispatch.reason !== "issue_rewake_throttled") return null;
    const raw = dispatch.throttledNextAllowedAt !== undefined
      ? (dispatch.throttledNextAllowedAt ?? "")
      : String(parseObject(parseObject(dispatch.payload).heartbeatSkip).nextAllowedAt ?? "");
    const at = Date.parse(raw);
    return Number.isFinite(at) ? at : null;
  }

  function dispatchPendingNativeStatusWakeups(input: NativeStatusWakeDispatchInput = {}) {
    return createNativeStatusWakeBatch()(input);
  }

  async function dispatchNativeStatusWakeBatch(input: NativeStatusWakeDispatchInput,
    deliveredByIssueScope: Map<string, NativeStatusWakeDelivery>,
  ) {
    const now = new Date();
    const usePrepared = supportsPreparedStatements(db);
    const staleClaimMs = Math.max(1_000, input.staleClaimMs ?? 60_000);
    const candidateLimit = Math.max(1, Math.min(input.limit ?? 100, 500));
    const candidates: Array<typeof agentWakeupRequests.$inferSelect> = usePrepared
      ? await nativeStatusWakeCandidatesStatements(
          db,
          deferredScopeNoCutoffShape(input.companyId, input.requestId),
        ).execute({
          ...(input.companyId ? { companyId: input.companyId } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
          limit: candidateLimit,
        })
      : await db
          .select()
          .from(agentWakeupRequests)
          .where(
            and(
              input.companyId
                ? eq(agentWakeupRequests.companyId, input.companyId)
                : undefined,
              input.requestId ? eq(agentWakeupRequests.id, input.requestId) : undefined,
              eq(agentWakeupRequests.requestedByActorType, "system"),
              eq(agentWakeupRequests.requestedByActorId, "native-status-committer"),
              sql`${agentWakeupRequests.status} IN ('queued', 'claimed')`,
              isNull(agentWakeupRequests.runId),
            ),
          )
          .orderBy(asc(agentWakeupRequests.requestedAt))
          .limit(candidateLimit);

    let dispatched = 0;
    let recovered = 0;
    let deferred = 0;

    type NativeDispatchRow = Pick<
      typeof agentWakeupRequests.$inferSelect,
      "status" | "reason" | "runId" | "finishedAt" | "error"
    > & { payload?: unknown; throttledNextAllowedAt?: string | null };

    for (const candidate of candidates) {
      const payload = parseObject(candidate.payload);
      const wakeContext = parseObject(payload._paperclipWakeContext);
      const issueId =
        readNonEmptyString(payload.issueId) ??
        readNonEmptyString(payload.taskId) ??
        readNonEmptyString(wakeContext.issueId) ??
        null;
      const dispatchActorId = `native-status-wake-dispatch:${candidate.id}`;
      const existingDispatch: NativeDispatchRow | null = usePrepared
        ? await nativeStatusWakeDispatchLookupStatement(db)
            .execute({ companyId: candidate.companyId, dispatchActorId })
            .then((rows: NativeDispatchRow[]) => rows[0] ?? null)
        : await db
            .select()
            .from(agentWakeupRequests)
            .where(
              and(
                eq(agentWakeupRequests.companyId, candidate.companyId),
                sql`${agentWakeupRequests.requestedByActorType} = 'system'`,
                sql`${agentWakeupRequests.requestedByActorId} LIKE 'native-status-wake-dispatch:%'`,
                eq(agentWakeupRequests.requestedByActorId, dispatchActorId),
              ),
            )
            .orderBy(desc(agentWakeupRequests.requestedAt))
            .limit(1)
            .then((rows) => rows[0] ?? null);

      const throttledUntil = existingDispatch ? throttledDispatchUntil(existingDispatch) : null;
      if (throttledUntil !== null && throttledUntil > now.getTime()) {
        input.onDeferredDeadline?.(throttledUntil);
        deferred += 1;
        continue;
      }

      if (existingDispatch && throttledUntil === null) {
        const recoveredStatus = existingDispatch.runId
          ? "coalesced"
          : existingDispatch.status === "deferred_issue_execution"
            ? "coalesced"
            : existingDispatch.status;
        const recoveredFinishedAt = (existingDispatch.runId ?? existingDispatch.finishedAt)
          ? (existingDispatch.finishedAt ?? now)
          : null;
        await db.transaction(async tx => {
          await notifyChatRunMilestones(tx, { companyId: candidate.companyId, issueId: issueId ?? undefined });
          if (supportsPreparedStatements(tx)) {
            await nativeStatusWakeRecoverUpdateStatement(tx).execute({
              id: candidate.id,
              status: recoveredStatus,
              runId: existingDispatch.runId ?? null,
              finishedAt: recoveredFinishedAt ? recoveredFinishedAt.toISOString() : null,
              error: existingDispatch.error ?? null,
              updatedAt: now,
            });
          } else {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: recoveredStatus,
                runId: existingDispatch.runId,
                finishedAt: recoveredFinishedAt,
                error: existingDispatch.error,
                updatedAt: now,
              })
              .where(
                and(
                  eq(agentWakeupRequests.id, candidate.id),
                  isNull(agentWakeupRequests.runId),
                ),
              );
          }
        });
        recovered += 1;
        continue;
      }

      if (
        candidate.status === "claimed" &&
        candidate.claimedAt &&
        now.getTime() - candidate.claimedAt.getTime() < staleClaimMs
      ) {
        input.onDeferredDeadline?.(candidate.claimedAt.getTime() + staleClaimMs);
        deferred += 1;
        continue;
      }

      const claimed: Array<{ id: string }> = usePrepared
        ? await nativeStatusWakeClaimStatements(
            db,
            candidate.status === "claimed" ? "claimed" : "queued",
          ).execute({ id: candidate.id, now })
        : await db
            .update(agentWakeupRequests)
            .set({
              status: "claimed",
              claimedAt: now,
              error: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(agentWakeupRequests.id, candidate.id),
                isNull(agentWakeupRequests.runId),
                candidate.status === "claimed"
                  ? eq(agentWakeupRequests.status, "claimed")
                  : eq(agentWakeupRequests.status, "queued"),
              ),
            )
            .returning({ id: agentWakeupRequests.id });
      if (claimed.length === 0) continue;

      const scopeKey = issueId
        ? `${candidate.companyId}:${candidate.agentId}:${issueId}:${readNativeReviewAssignmentContext(wakeContext)?.nativeReviewInteractionId ?? ""}`
        : null;
      const priorDelivery = scopeKey
        ? deliveredByIssueScope.get(scopeKey)
        : null;
      if (priorDelivery) {
        const priorNow = new Date();
        await db.transaction(async tx => {
          await notifyChatRunMilestones(tx, { companyId: candidate.companyId, issueId: issueId ?? undefined });
          if (supportsPreparedStatements(tx)) {
            await nativeStatusWakePriorDeliveryUpdateStatement(tx).execute({
              id: candidate.id,
              runId: priorDelivery.runId ?? null,
              now: priorNow,
            });
          } else {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "coalesced",
                runId: priorDelivery.runId,
                finishedAt: priorNow,
                error: null,
                updatedAt: priorNow,
              })
              .where(eq(agentWakeupRequests.id, candidate.id));
          }
        });
        recovered += 1;
        continue;
      }

      let completedOnboardingGuard: WakeupOptions["issueStateGuard"];
      if (issueId) {
        const targetIssue: { status: string; statusVersion: number; assigneeAgentId: string | null } | null = usePrepared
          ? await nativeStatusWakeTargetIssueStatement(db)
              .execute({ issueId, companyId: candidate.companyId })
              .then((rows: Array<{ status: string; statusVersion: number; assigneeAgentId: string | null }>) => rows[0] ?? null)
          : await db
              .select({
                status: issues.status,
                statusVersion: issues.statusVersion,
                assigneeAgentId: issues.assigneeAgentId,
              })
              .from(issues)
              .where(
                and(
                  eq(issues.id, issueId),
                  eq(issues.companyId, candidate.companyId),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null);
        const nativeReview = candidate.reason === "native_completion_review"
          ? await getNativeReviewAssignment(db, {
              companyId: candidate.companyId, issueId, agentId: candidate.agentId,
              contextSnapshot: wakeContext,
            }).catch(() => null)
          : null;
        const onboardingResultReport = targetIssue?.status === "done" && await isCompletedOnboardingHandoffWake(db, {
          companyId: candidate.companyId, issueId, agentId: candidate.agentId,
          reason: candidate.reason, contextSnapshot: wakeContext,
        });
        if (onboardingResultReport) completedOnboardingGuard = { assigneeAgentId: candidate.agentId, statuses: ["done"], statusVersion: targetIssue!.statusVersion };
        if (
          !targetIssue ||
          (["done", "cancelled"].includes(targetIssue.status) && !onboardingResultReport) ||
          (targetIssue.assigneeAgentId !== candidate.agentId && !nativeReview) ||
          (candidate.reason === "native_completion_review" && !nativeReview)
        ) {
          const skipNow = new Date();
          const skipError = !targetIssue
            ? "Native status wake target no longer exists"
            : ["done", "cancelled"].includes(targetIssue.status)
              ? `Native status wake target is already ${targetIssue.status}`
              : "Native status wake target has a different assignee";
          await db.transaction(async tx => {
            await notifyChatInboundWakeNotices(tx, { companyId: candidate.companyId, issueId });
            if (supportsPreparedStatements(tx)) {
              await nativeStatusWakeSkipUpdateStatement(tx).execute({
                id: candidate.id,
                now: skipNow,
                error: skipError,
              });
            } else {
              await tx
                .update(agentWakeupRequests)
                .set({
                  status: "skipped",
                  finishedAt: skipNow,
                  error: skipError,
                  updatedAt: skipNow,
                })
                .where(eq(agentWakeupRequests.id, candidate.id));
            }
          });
          recovered += 1;
          continue;
        }
      }

      try {
        const wakeRun = await enqueueWakeup(candidate.agentId, {
          allowRunCoalescing: false,
          source: candidate.source as WakeupOptions["source"],
          triggerDetail: (candidate.triggerDetail ??
            "system") as WakeupOptions["triggerDetail"],
          reason: candidate.reason,
          payload,
          idempotencyKey: candidate.idempotencyKey,
          requestedByActorType: "system",
          requestedByActorId: dispatchActorId,
          ...(completedOnboardingGuard ? { issueStateGuard: completedOnboardingGuard } : {}),
          contextSnapshot: {
            ...wakeContext,
            ...(issueId ? { issueId, taskId: issueId } : {}),
            wakeReason: candidate.reason,
            source: "native_status_decision",
            statusDecisionSource: "native_status_decision",
            nativeStatusWakeIntentId: candidate.id,
          },
        }, undefined, candidate.payload?.interactionOrigin);

        const delivered: NativeDispatchRow | null = usePrepared
          ? await nativeStatusWakeDispatchLookupStatement(db)
              .execute({ companyId: candidate.companyId, dispatchActorId })
              .then((rows: NativeDispatchRow[]) => rows[0] ?? null)
          : await db
              .select()
              .from(agentWakeupRequests)
              .where(
                and(
                  eq(agentWakeupRequests.companyId, candidate.companyId),
                  sql`${agentWakeupRequests.requestedByActorType} = 'system'`,
                  sql`${agentWakeupRequests.requestedByActorId} LIKE 'native-status-wake-dispatch:%'`,
                  eq(agentWakeupRequests.requestedByActorId, dispatchActorId),
                ),
              )
              .orderBy(desc(agentWakeupRequests.requestedAt))
              .limit(1)
              .then((rows) => rows[0] ?? null);
        if (!wakeRun && !delivered) {
          // A typed-park refusal terminates only the original native intent.
          // Do not turn that suppression back into a retryable queued outbox.
          const [intent] = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests)
            .where(eq(agentWakeupRequests.id, candidate.id)).limit(1);
          if (intent?.status === "skipped") {
            recovered += 1;
            continue;
          }
        }

        const throttledDeliveryUntil = !wakeRun && delivered ? throttledDispatchUntil(delivered) : null;
        if (throttledDeliveryUntil !== null) {
          const requeueNow = new Date();
          if (usePrepared) {
            await nativeStatusWakeRequeueThrottledStatement(db).execute({ id: candidate.id, now: requeueNow });
          } else {
            await db
              .update(agentWakeupRequests)
              .set({ status: "queued", claimedAt: null, finishedAt: null, error: null, updatedAt: requeueNow })
              .where(and(eq(agentWakeupRequests.id, candidate.id), isNull(agentWakeupRequests.runId)));
          }
          input.onDeferredDeadline?.(throttledDeliveryUntil);
          deferred += 1;
          continue;
        }

        // The committer intent is the durable outbox entry. When admission is
        // blocked, enqueueWakeup creates a separate deferred dispatch receipt;
        // leave the original intent coalesced so the release drain cannot
        // promote both rows (the original has no nativeStatusWakeIntentId
        // provenance and would otherwise run once before the dispatch receipt).
        const deliveredStatus = delivered?.status ?? "queued";
        const deliverNow = new Date();
        const finalStatus = wakeRun || deliveredStatus === "deferred_issue_execution"
          ? "coalesced"
          : deliveredStatus;
        const finalRunId = wakeRun?.id ?? delivered?.runId ?? null;
        const finalFinishedAt = wakeRun || delivered?.finishedAt
          ? (delivered?.finishedAt ?? deliverNow)
          : null;
        const finalError = delivered?.error ?? null;
        await db.transaction(async tx => {
          await notifyChatRunMilestones(tx, { companyId: candidate.companyId, issueId: issueId ?? undefined });
          if (supportsPreparedStatements(tx)) {
            await nativeStatusWakeDeliverUpdateStatement(tx).execute({
              id: candidate.id,
              status: finalStatus,
              runId: finalRunId,
              finishedAt: finalFinishedAt ? finalFinishedAt.toISOString() : null,
              error: finalError,
              updatedAt: deliverNow,
            });
          } else {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: finalStatus,
                runId: finalRunId,
                finishedAt: finalFinishedAt,
                error: finalError,
                updatedAt: deliverNow,
              })
              .where(eq(agentWakeupRequests.id, candidate.id));
          }
        });

        if (scopeKey) {
          deliveredByIssueScope.set(scopeKey, {
            runId: finalRunId,
            status: wakeRun ? "coalesced" : (delivered?.status ?? "queued"),
          });
        }

        if (wakeRun) dispatched += 1;
        else deferred += 1;
      } catch (error) {
        input.onError?.(error);
        const errorNow = new Date();
        const errorText = error instanceof Error
          ? error.message.slice(0, 1_000)
          : String(error).slice(0, 1_000);
        if (usePrepared) {
          await nativeStatusWakeErrorRequeueStatement(db).execute({
            id: candidate.id,
            error: errorText,
            now: errorNow,
          });
        } else {
          await db
            .update(agentWakeupRequests)
            .set({
              status: "queued",
              claimedAt: null,
              error: errorText,
              updatedAt: errorNow,
            })
            .where(
              and(
                eq(agentWakeupRequests.id, candidate.id),
                eq(agentWakeupRequests.status, "claimed"),
                isNull(agentWakeupRequests.runId),
              ),
            );
        }
        logger.warn(
          {
            err: error,
            wakeupRequestId: candidate.id,
            agentId: candidate.agentId,
          },
          "failed to dispatch persisted native status wake intent",
        );
        deferred += 1;
      }
    }

    return { scanned: candidates.length, dispatched, recovered, deferred };
  }

  return {
    enqueueWakeup,
    dispatchPendingNativeStatusWakeups,
    createNativeStatusWakeBatch,
    startNextQueuedRunForAgent,
    countRunningRunsForAgent,
    releaseClaimBackoffsForTask,
    releaseRunClaimedJustBeforeSuppression,
    claimQueuedRun,
    withChatControlRecoveryGate,
    trackWakeup,
    resumeQueuedRuns,
    resumeDeferredExecutionReceipts,
    resumeQueuedRunsAfterDrain,
    resumeFreshQueuedRunsAtStartup,
    parseHeartbeatPolicy,
    nextTimerHeartbeatAt,
    claimDueTimerHeartbeat,
    timerBaselineMs,
    summarizeInFlightRuns,
    admitDirectClaimUnderLiveRunCap,
    enqueueStaleRunHandoffWake,
    // SUP-24563 global live-run cap.
    getLiveRunCapStatus,
    applyLiveRunCapSettingChange,
    redriveQueueForLiveRunCap,
  };
}
