import { textAsUuid } from "../../database-id-filter.js";
import { preparedStatement } from "../prepared-statements.js";
import { writeDeferredExecutionWait } from "../deferred-execution-wait.js";
import type { DeferredReceiptRecoveryOptions } from "../deferred-execution-notifications.js";
import { observeStoppedWorkspaceRecovery } from "../workspace-recovery.js";
import { notifyScheduledRetryCancellation } from "../scheduled-retry-cancellation-notifications.js";
import { notifyChatInboundWakeNotices } from "../chat-inbound-wake-notice-notifications.js";
import { resumeDeferredChatWake } from "../durable-chat-wakeup.js";
import { notifyEnvironmentCleanup } from "../environment-cleanup-notifications.js";
import { readNativeStopExecutionEvidence } from "./native-stop-evidence-read.js";
import { LEASE_RELEASE_DEFERRAL_KEY, nativeRunNeverLaunchedRunner, readLeaseReleaseDeferral,
  settleUnchangedNativeWorkspace, wakeStoppingAgentLifecycle, nextLeaseReleaseTriggers, nextLeaseReleaseBootIds, nextLeaseReleaseRetryAt,
  type LeaseReleaseDeferral } from "../environment-lease-release-deferral.js";
import { pendingFailedNativeRetryCancellationCondition } from "../native-runtime/native-cancellation-request.js";
import { readTaskRetryIntent, reconcileTaskChatRetryReceipts } from "../task-retry.js";
import { AGENT_TOOL_CALL_LOOP, toolCallLoopContinuationKey } from "../native-runtime/repeated-tool-failure-guard.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED, readNativeLocalProcessStop, recordedLocalExecutionStopped } from "../native-local-process-stop.js";
import { isHeartbeatRunTerminalStatus } from "./run-lifecycle.js";
import { insertLiveRun, lockIssueForLiveRunInsert } from "./live-run-insert.js";
import { legacyControllerBootId } from "../legacy-controller-lease.js";
import { buildHeartbeatRunStatusLiveEventPayload } from "../heartbeat-run-status-payload.js";
import { publishLiveEvent } from "../live-events.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "./queue.js";
import { CANCELLABLE_HEARTBEAT_RUN_STATUSES } from "./recovery.js";
import {
  type WakeupOptions,
} from "./run-preparation.js";
import { preserveWorkspaceRestoreRecoveryMetadataSql } from "../legacy-workspace-restore-recovery.js";
import { nativeRunHasNoWorkspaceAccess } from "../workspace-restore-recovery-state.js";
import { preserveNativeFailedWorkspace } from "../native-runtime/native-failed-workspace-recovery.js";
import { NativeWorkspaceFinalizationBusyError } from "../native-runtime/native-workspace-finalization-ownership.js";
import { readNativeWorkspaceSyncReference } from "../native-runtime/native-workspace-sync.js";
import { isAiAuthenticationBlocked, isProviderAccessRecoverySuppressed } from "../ai-auth-failure.js";
import {
  nativeRetryCancellationCommitCondition,
  nativeRetryCancellationEligible,
  claimCancellationRequest,
  rethrowNativeCancellationLockConflict,
} from "../native-runtime/native-cancellation-request.js";
import {
  canContinueCancelledRun,
  readRunCancellation,
  requestedRunCancellation,
  userStopBoundaryAt,
} from "../run-cancellation.js";
import { settleSlackConversation } from "../slack-conversation-lifecycle.js";
import { readQueuedInteractionResponse } from "../queued-interaction-response.js";
import {
  isAcknowledgedNativeStop,
  isAcknowledgedNativeReassignmentStop,
  acknowledgedNativeApiStopExecutionHasStopped,
  acknowledgedNativeStopExecutionHasStopped,
} from "../acknowledged-native-stop.js";
import { completeTerminatedRemoteNativeSessionCleanup } from "../../vendor/paperclip-runner/index.js";
import {
  hasRemoteTerminationReceipt,
  remoteExecutionHasStopped,
  stoppedRemoteCleanupScopes,
} from "../remote-execution-termination.js";
import {
  admitExplicitNativeContinuation,
  isUserCommentContinuationReason,
} from "../explicit-native-continuation.js";
import { undeliveredLegacyUserCommentIds } from "../queued-comment-delivery.js";
import { isCancelledNativeStartup, isInterruptedNativePreparation } from "../cancelled-native-startup.js";
import { settleInterruptedNativeBootstrap, recordInterruptedPreparationContinuation } from "../legacy-execution-recovery.js";
import {
  executionBlockerPredicate,
  getExecutionBlocker,
} from "../execution-blocker.js";
import {
  CONVERSATION_CONTINUATION_POLICY,
  getConversationOwnershipBlocker,
  runUsedConversationAdapter,
  hasConversationContinuationPolicy,
} from "../conversation-continuation.js";
import {
  abortRunPreparation,
  adapterExecutionControls,
  captureAdapterStopOwnership,
  reportAdapterStopIfUnsettled,
  waitForAdapterStop,
} from "../adapter-execution-control.js";
import { AdapterStopTimeoutError } from "../adapter-stop-timeout.js";
import { isTransientLockContention, postgresErrorCode } from "../transient-lock-contention.js";
import { pendingBudgetRunCancellationPredicate, pendingBudgetRunIdsForScopeQuery } from "./budget-cancellation.js";
import { notifyBudgetStopsSettled } from "../budget-resume-continuation.js";
import { withBudgetSpan } from "../budget-tracing.js";
import { captureException } from "../../sentry.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  type EnvironmentLeaseStatus,
} from "@paperclipai/shared";
import {
  agentWakeupRequests,
  browserUseRuns,
  browserUseSessions,
  companies,
  environmentLeases,
  heartbeatRuns,
  heartbeatRunEvents,
  issueComments,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import {
  conflict,
  HttpError,
  notFound,
} from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import {
  queuedCommentIdsFromWakePayload,
  withQueuedCommentIdsInWakePayload,
  withQueuedCommentIdsInRunContext,
} from "../issue-queued-comment-queue.js";
import {
  cancelNativeSession,
  closeWarmNativeSessionsForEnvironment,
} from "../native-runtime/index.js";
import { getNativeSessionSteeringState, steerNativeSession } from "../native-runtime/native-session-executor.js";
import { currentControllerBootId } from "../controller-process-identity.js";
import {
  peerIpcConfigured,
  registerPeerTopicHandler,
  sendToPeer,
  type PeerIpcService,
  type PeerSendResult,
} from "../peer-ipc.js";
import { runningProcesses } from "../../adapters/index.js";
import { parseObject } from "../../adapters/utils.js";
import { resumePreservedResultFinalization } from "../preserved-result-finalization.js";
import { isNativeRunnerOwnershipHeld, nativeManualAdmissionOwnerColumns, nativeRunnerOwnershipNotHeldCondition } from "../native-runtime/native-runner-ownership.js";
import { readNativeStartupCleanup, acknowledgeNativeStartupCleanup } from "../native-runtime/native-startup-cleanup.js";
import { prepareNativeStartupRequeue } from "../native-runtime/native-startup-requeue.js";
import { INTERRUPTED_PREPARATION_RETRY_REASON } from "../execution-recovery-attempt.js";
import {
  withCurrentBudgetEnforcement,
  type BudgetEnforcementScope,
} from "../budgets.js";
import { terminateLocalService } from "../local-service-supervisor.js";
import { allowsIssueInteractionWake, deriveCommentId, extractWakeCommentIds } from "../../modules/run-dispatch/index.js";
import { createWakeQueue, isOperatorStoppedRunRow, recordNativeTerminalRecoveryIfNeeded, QUEUED_MESSAGES_DELIVERED_REASON } from "../../modules/wake-queue/index.js";
import { deliveredQueuedCommentIds } from "../queued-comment-delivery.js";
import { isDependencyResolvedWakePayload } from "../issue-dependency-wakeups.js";
// Fold D9: the fork's in-file releaseIssueExecutionAndPromote (below) and its imports.
import { EXECUTION_RECONCILIATION_CAUSES, ISSUE_DISPOSITION_REPAIR_RETRY_REASON } from "@paperclipai/shared";
import { activityLog, agents, chatActions, issueRelations } from "@paperclipai/db";
import { gte } from "drizzle-orm";
import { EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON, deriveTaskKeyWithHeartbeatFallback } from "./run-state.js";
import { FailedChatRunRetryAuthorizationError, authorizeFailedChatRunRetryWake } from "../durable-chat-wakeup.js";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./recovery.js";
import {
  ISSUE_NEW_INPUT_ACTIVITY_ACTIONS,
  ISSUE_REWAKE_LOOKBACK_MS,
  ISSUE_REWAKE_PROMOTION_BASE_COOLDOWN_MS,
  ISSUE_REWAKE_RUN_SAMPLE_LIMIT,
  ISSUE_STATE_PROGRESS_ACTIVITY_ACTIONS,
  evaluateIssueRewakeThrottle,
} from "../issue-rewake-throttle.js";
import {
  ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
  isVerifiedIssueTreeControlInteractionWake,
  issueTreeControlService,
} from "../issue-tree-control.js";
import { logActivity, type LogActivityInput } from "../activity-log.js";
import { RECOVERY_ORIGIN_KINDS, readContinuationAttempt } from "../recovery/index.js";
import {
  buildConfigurationIncompleteRecoveryNoticeSeed,
  buildExecutionReviewParticipantRecoveryNoticeSeed,
  buildGateWaitingReviewRecoveryNoticeSeed,
  buildImmediateExecutionPathRecoveryNoticeSeed,
  buildWorkspaceValidationRecoveryNoticeSeed,
  type StrandedRecoveryNoticeSeed,
} from "../recovery/stranded-notice.js";
import { bindNativeReviewCommitterWakeToRun } from "../native-runtime/native-review-participant.js";
import { currentConversationCommentCondition } from "../agent-conversations.js";
import { enrichWakeContextSnapshot, hasInteractionContinuationWakeContext } from "./run-preparation.js";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { findLiveIssueExecutionHolder, listUnlockedIssuesWithDeferredWakesForRun } from "../issue-execution-lease.js";
import { classifyContinuationFailure, hasPendingWakeInteraction } from "../recovery/service.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "../recovery/pause-hold-guard.js";
import { isExternalPullAgent } from "../agent-work-delivery.js";
import { isRetiredExternalChatQuestionSource } from "../question-response-delivery.js";
import { isWorkspaceGitScanFailureCode } from "../workspace-git-operation-scheduler.js";
import { isWorkspaceValidationFailedRun, readWorkspaceValidationPayloadFromRun } from "./workspaces.js";
import { isConfigurationIncompleteFailedRun } from "./run-completion.js";
import { legacyExecutionNeedsReconciliationWithEvidence } from "../legacy-execution-recovery.js";
import { isTransientWorkspacePreparationCode, normalizeAgentNameKey } from "./retries.js";
import { parseIssueExecutionState } from "../issue-execution-policy.js";
import { withRecoveryContext } from "../recovery/status-only-context.js";
import { hasPendingRunCleanup } from "../execution-blocker.js";
import { EXECUTION_PATH_HEARTBEAT_RUN_STATUSES } from "./queue.js";
import { PRE_ADAPTER_SETUP_FAILURE_CODES } from "./run-lifecycle.js";
import {
  CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE,
  EXECUTION_REVIEW_PARTICIPANT_DEFERRAL_RETRY_LIMIT,
  EXECUTION_REVIEW_PARTICIPANT_PRE_LAUNCH_RETRY_LIMIT,
  EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE,
  EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
  OPENCODE_DB_GROWTH_LIMIT_RECOVERY_CAUSE,
  PRE_ADAPTER_SETUP_FAILURE_MAX_ATTEMPTS,
  PRE_LAUNCH_ALLOCATION_FAILURE_CODES,
  WORKSPACE_VALIDATION_RECOVERY_CAUSE,
  countPreAdapterSetupFailureStreakForIssue,
  didAutomaticRecoveryFail,
  isExecutionReviewParticipantRecoveryEligibleRun,
  isNeverLaunchedDispatchRun,
  isNonRetryablePreflightFailedRun,
  isOpenCodeDatabaseGrowthLimitFailedRun,
  isSpentReviewParticipantRecoveryAttempt,
  shouldBlockReviewParticipantRecovery,
} from "./fork-helpers.js";
import { isUuidLike } from "@paperclipai/shared";
import { isGateWaitingCard, reviewRecoveryInstruction } from "../merge-gate-labels.js";
import {
  type ProviderResourceDisposition,
} from "../environment-runtime.js";

import type { createHeartbeatRunState } from "./run-state.js";
import type { createHeartbeatRunPreparation } from "./run-preparation.js";
import type { issueService } from "../issues.js";
import type { recoveryService } from "../recovery/index.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import type { createHeartbeatRetries, HeartbeatRetryDependencies } from "./retries.js";
import type { createHeartbeatQueue } from "./queue.js";
import type { createHeartbeatRecovery } from "./recovery.js";
import type { PostCommitEffect as WakeQueuePostCommitEffect } from "../../modules/wake-queue/index.js";
import type { environmentRunOrchestrator } from "../environment-run-orchestrator.js";

type ProcessRunCancellationSettlement = {
  settled: Promise<void>;
  failed: boolean;
  error?: unknown;
};

// This bounds external Stop concurrency across scopes and heartbeat service
// instances sharing a database. Durable cancellation rows own recovery.
const budgetStopDeliveryLimits = new WeakMap<Db, { active: number; waiting: Array<() => void> }>();

async function withBudgetStopDelivery<T>(db: Db, work: () => Promise<T>): Promise<T> {
  let limit = budgetStopDeliveryLimits.get(db);
  if (!limit) {
    limit = { active: 0, waiting: [] };
    budgetStopDeliveryLimits.set(db, limit);
  }
  if (limit.active >= 4) await new Promise<void>(resolve => limit.waiting.push(resolve));
  else limit.active += 1;
  try {
    return await withBudgetSpan("budget.cancellation.deliver", work);
  } finally {
    const next = limit.waiting.shift();
    if (next) next();
    else limit.active -= 1;
  }
}

/** `preservePauseDeferred`: the stop comes from a pause, which keeps the
 * messages it deferred for delivery once the pause lifts. */
export type StopInvocationOptions = { preservePauseDeferred?: boolean; trigger?: string };

/** Cancellation shares executor ownership and delegates lifecycle and admission effects. */

export interface HeartbeatRunControlDependencies extends Pick<ReturnType<typeof createHeartbeatRunState>,
  "getRun" | "getAgent" | "getRunCleanupState" | "getRunExecutionWait" | "resolveSessionBeforeForWakeup">,
  Pick<ReturnType<typeof createHeartbeatLifecycle>,
    "mergeRunStopMetadataForAgent" | "setRunStatusFromLive" | "setRunStatus" | "setWakeupStatus" | "appendRunEvent">,
  Pick<ReturnType<typeof createHeartbeatRunPreparation>,
    "resolveResponsibleUserIdForRunSeed" | "getRoutineEnvForExecutionIssue">,
  Pick<HeartbeatRetryDependencies, "finalizeAgentStatus"> {
  verifyStartupCleanup?: (run: typeof heartbeatRuns.$inferSelect) => Promise<void>;
  options: {
    closeWarmNativeSessionsForRun?: (input: {
      runId: string;
      reason: string;
    }) => Promise<{ closed: number; busy: number; failed: number }>;
    peerIpc?: PeerIpcService;
    localBootId?: string;
  };
  envOrchestrator: Pick<ReturnType<typeof environmentRunOrchestrator>, "releaseForRun">;
  enqueueWakeup: ReturnType<typeof createHeartbeatQueue>["enqueueWakeup"];
  startNextQueuedRunForAgent: ReturnType<typeof createHeartbeatQueue>["startNextQueuedRunForAgent"];
  sweepPendingCleanupLeases: ReturnType<typeof createHeartbeatRecovery>["sweepPendingCleanupLeases"];
  timerClaimWasFirstHeartbeat: ReturnType<typeof createHeartbeatRetries>["timerClaimWasFirstHeartbeat"];
  // Fold D9: the fork's in-file release reads these from the service closure.
  scheduleBoundedRetryForRun: ReturnType<typeof createHeartbeatRetries>["scheduleBoundedRetryForRun"];
  issuesSvc: Pick<ReturnType<typeof issueService>, "update" | "listDependencyReadiness">;
  recovery: Pick<ReturnType<typeof recoveryService>, "escalateStrandedAssignedIssue" | "escalateStrandedRecoveryIssueInPlace">;
  scheduleBoundedRetry: ReturnType<typeof createHeartbeatRetries>["scheduleBoundedRetry"];
  wakeQueue: Pick<ReturnType<typeof createWakeQueue>, "releaseIssueExecution">;
  getSchedulingSuppression: () => Promise<{ suppressed: boolean }>;
  // Scheduler and route service instances must retain the same in-process barriers.
  activeRunExecutions: Set<string>;
  processRunCancellationSettlements: Map<string, ProcessRunCancellationSettlement>;
  failedProcessRunCancellations: Map<string, ProcessRunCancellationSettlement>;
}

export function leaseReleaseStatusForRunStatus(
  status: string | null | undefined,
): Extract<EnvironmentLeaseStatus, "released" | "expired" | "failed"> {
  if (status === "cancelled") return "expired";
  return status === "failed" || status === "timed_out" ? "failed" : "released";
}

export function providerResourceDispositionForTerminalRun(
  desired: ProviderResourceDisposition | undefined,
  status: string | null | undefined,
): ProviderResourceDisposition | undefined {
  if (desired !== "keep_running") return desired;
  return status === "succeeded" ? desired : "stop_and_retain";
}

export async function terminateHeartbeatRunProcess(input: {
  pid: number | null | undefined;
  processGroupId: number | null | undefined;
  graceMs?: number;
  signal?: NodeJS.Signals;
}) {
  const pid = input.pid ?? null;
  const processGroupId = input.processGroupId ?? null;
  if (typeof pid !== "number" && typeof processGroupId !== "number") return;

  await terminateLocalService(
    {
      pid:
        typeof pid === "number" && Number.isInteger(pid) && pid > 0
          ? pid
          : (processGroupId ?? 0),
      processGroupId:
        typeof processGroupId === "number" &&
        Number.isInteger(processGroupId) &&
        processGroupId > 0
          ? processGroupId
          : null,
    },
    { forceAfterMs: input.graceMs, signal: input.signal },
  );
}

export async function cancelHeartbeatNativeRun(input: {
  db: Db;
  runId: string;
  reason: string;
  runtimeMode: string | null;
  cancellationRequestId?: string;
  /** See CancelRunOptions.nativeStopRecovery. */
  localExecutorExitedBeforeDispatch?: boolean;
  cancel?: (
    runId: string,
    reason: string,
    options: { db: Db; scope: "run"; cancellationRequestId?: string; localExecutorExitedBeforeDispatch?: boolean },
  ) => Promise<{ decision: unknown | null; auditId: string | null }>;
}) {
  if (input.runtimeMode !== "native") {
    return { decision: null, auditId: null };
  }
  const options = {
    db: input.db,
    scope: "run" as const,
    ...(input.cancellationRequestId ? { cancellationRequestId: input.cancellationRequestId } : {}),
    ...(input.localExecutorExitedBeforeDispatch ? { localExecutorExitedBeforeDispatch: true } : {}),
  };
  const cancellation = input.cancel
    ? await input.cancel(input.runId, input.reason, options)
    : await cancelNativeSession(input.runId, input.reason, options);
  if (!cancellation.decision || !cancellation.auditId) {
    throw new Error("native_cancellation_outcome_not_audited");
  }
  return cancellation;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export const PEER_IPC_TOPIC_RUN_CONTROL = "run-control";
const PEER_RUN_CONTROL_NATIVE_AWAIT_MS = 250;

export type PeerRunControlAction = "cancel" | "steer" | "steer-probe" | "interrupt";

export type PeerRunControlMessage =
  | {
      action: "cancel" | "interrupt";
      runId: string;
      companyId: string;
      reason: string;
      errorCode?: string;
      cancellationRequestId?: string;
      terminationGraceMs?: number;
    }
  | {
      action: "steer";
      runId: string;
      companyId: string;
      messageId: string;
      message: string;
      timeoutMs?: number;
    }
  | {
      action: "steer-probe";
      runId: string;
      companyId: string;
    };

export type PeerRunControlDeliveryResult = {
  action: PeerRunControlAction;
  runId: string;
  delivered: boolean;
  abortedPreparation?: boolean;
  abortedAdapter?: boolean;
  signalledProcess?: boolean;
  cancelledNative?: boolean;
  steeredTurnId?: string;
  steeringDisposition?: "available" | "unsupported" | "temporarily_unavailable";
  ignoredReason?: string;
};

export async function resolveRunControllerBootId(
  db: Db,
  run: Pick<
    typeof heartbeatRuns.$inferSelect,
    "id" | "companyId" | "runtimeMode" | "controllerBootId" | "controllerProcess"
  >,
): Promise<string | null> {
  const direct = readNonEmptyString(run.controllerBootId);
  if (direct) return direct.trim();
  const processBootId = readNonEmptyString(parseObject(run.controllerProcess).bootId);
  if (processBootId) return processBootId.trim();
  if (run.runtimeMode === "native") {
    const [coordinator] = await db
      .select({ controllerBootId: nativeRunFinalizations.controllerBootId })
      .from(nativeRunFinalizations)
      .where(
        and(
          eq(nativeRunFinalizations.companyId, run.companyId),
          eq(nativeRunFinalizations.runId, run.id),
        ),
      )
      .limit(1);
    const nativeBootId = readNonEmptyString(coordinator?.controllerBootId);
    if (nativeBootId) return nativeBootId.trim();
  }
  return null;
}

export async function notifyPeerRunControl(
  db: Db,
  targetBootId: string,
  message: PeerRunControlMessage,
  options: { peerIpc?: PeerIpcService; localBootId?: string; timeoutMs?: number } = {},
): Promise<PeerSendResult<PeerRunControlDeliveryResult>> {
  const localBootId = options.localBootId ?? options.peerIpc?.localBootId ?? currentControllerBootId();
  if (!targetBootId || targetBootId === localBootId) {
    return { ok: false, bootId: targetBootId, reason: "self" };
  }
  const send = options.peerIpc
    ? options.peerIpc.sendToPeer.bind(options.peerIpc)
    : sendToPeer;
  return await send<PeerRunControlDeliveryResult>(
    db,
    targetBootId,
    PEER_IPC_TOPIC_RUN_CONTROL,
    message,
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
  );
}

function parsePeerRunControlMessage(payload: unknown): PeerRunControlMessage | null {
  const record = parseObject(payload);
  const action = readNonEmptyString(record.action);
  const runId = readNonEmptyString(record.runId);
  const companyId = readNonEmptyString(record.companyId);
  if (!action || !runId || !companyId) return null;
  if (action === "cancel" || action === "interrupt") {
    const reason = readNonEmptyString(record.reason) ?? "Cancelled by control plane";
    const errorCode = readNonEmptyString(record.errorCode) ?? undefined;
    const cancellationRequestId = readNonEmptyString(record.cancellationRequestId) ?? undefined;
    const terminationGraceMs =
      typeof record.terminationGraceMs === "number" && Number.isFinite(record.terminationGraceMs)
        ? record.terminationGraceMs
        : undefined;
    return {
      action,
      runId,
      companyId,
      reason,
      ...(errorCode ? { errorCode } : {}),
      ...(cancellationRequestId ? { cancellationRequestId } : {}),
      ...(terminationGraceMs !== undefined ? { terminationGraceMs } : {}),
    };
  }
  if (action === "steer") {
    const messageId = readNonEmptyString(record.messageId);
    const message = readNonEmptyString(record.message);
    if (!messageId || !message) return null;
    const timeoutMs =
      typeof record.timeoutMs === "number" && Number.isFinite(record.timeoutMs)
        ? Math.max(50, Math.min(10_000, Math.trunc(record.timeoutMs)))
        : undefined;
    return {
      action: "steer",
      runId,
      companyId,
      messageId,
      message,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  if (action === "steer-probe") {
    return {
      action: "steer-probe",
      runId,
      companyId,
    };
  }
  return null;
}

function hasPersistedCancellationState(
  run: Pick<typeof heartbeatRuns.$inferSelect, "status" | "resultJson">,
): boolean {
  if (run.status === "cancelled") return true;
  const result = parseObject(run.resultJson);
  if (Object.keys(parseObject(result.cancellation)).length > 0) return true;
  if (Object.keys(parseObject(result.startupCancellation)).length > 0) return true;
  if (Object.keys(parseObject(result.nativeCancellation)).length > 0) return true;
  const execCancelState = readNonEmptyString(parseObject(result.executionCancellation).state);
  return execCancelState === "requested" || execCancelState === "acknowledged";
}

export type RegisterPeerRunControlHandlerOptions = {
  peerIpc?: PeerIpcService;
  terminateProcess?: typeof terminateHeartbeatRunProcess;
  cancelNative?: (
    runId: string,
    reason: string,
    options: { db: Db; scope: "run"; cancellationRequestId?: string },
  ) => Promise<unknown>;
  steerNative?: typeof steerNativeSession;
  probeSteeringState?: typeof getNativeSessionSteeringState;
  onLocalRunControl?: (
    message: PeerRunControlMessage,
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "status" | "runtimeMode">,
  ) => Promise<boolean | void> | boolean | void;
};

/**
 * Registers the `"run-control"` peer IPC topic handler so an owning worker
 * immediately interrupts its live in-memory child handle / adapter / native
 * session or delivers same-turn steering after durable DB state is committed.
 */
export function registerPeerRunControlHandler(
  db: Db,
  options: RegisterPeerRunControlHandlerOptions = {},
): () => void {
  const register = options.peerIpc
    ? options.peerIpc.registerTopicHandler.bind(options.peerIpc)
    : registerPeerTopicHandler;
  const terminateProcess = options.terminateProcess ?? terminateHeartbeatRunProcess;
  const cancelNative = options.cancelNative ?? ((runId, reason, opts) => cancelNativeSession(runId, reason, opts));
  const steerNative = options.steerNative ?? steerNativeSession;
  const probeSteeringState = options.probeSteeringState ?? getNativeSessionSteeringState;

  return register<unknown, PeerRunControlDeliveryResult>(PEER_IPC_TOPIC_RUN_CONTROL, async (payload) => {
    const message = parsePeerRunControlMessage(payload);
    if (!message) {
      return { action: "cancel", runId: "", delivered: false, ignoredReason: "invalid_payload" };
    }

    const [run] = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        status: heartbeatRuns.status,
        runtimeMode: heartbeatRuns.runtimeMode,
        resultJson: heartbeatRuns.resultJson,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, message.runId), eq(heartbeatRuns.companyId, message.companyId)))
      .limit(1);

    if (!run) {
      return { action: message.action, runId: message.runId, delivered: false, ignoredReason: "run_not_found" };
    }

    if (message.action === "steer-probe") {
      if (run.status !== "running") {
        return {
          action: "steer-probe",
          runId: message.runId,
          delivered: true,
          steeringDisposition: "temporarily_unavailable",
        };
      }
      const state = await probeSteeringState(message.runId).catch(() => ({
        disposition: "temporarily_unavailable" as const,
      }));
      return {
        action: "steer-probe",
        runId: message.runId,
        delivered: true,
        steeringDisposition: state.disposition,
      };
    }

    if (message.action === "steer") {
      if (run.status !== "running") {
        return { action: "steer", runId: message.runId, delivered: false, ignoredReason: "run_not_running" };
      }
      if (options.onLocalRunControl) {
        const customHandled = await options.onLocalRunControl(message, run);
        if (customHandled === true) {
          return { action: "steer", runId: message.runId, delivered: true };
        }
      }
      try {
        const steered = await steerNative({
          runId: message.runId,
          correlationId: message.messageId,
          message: message.message,
          timeoutMs: message.timeoutMs ?? 1_000,
        });
        return {
          action: "steer",
          runId: message.runId,
          delivered: true,
          steeredTurnId: steered.turnId,
        };
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "steer_failed";
        logger.debug({ err: error, runId: message.runId, code }, "peer run-control steer was not delivered locally");
        return {
          action: "steer",
          runId: message.runId,
          delivered: false,
          ignoredReason: code,
        };
      }
    }

    // Authoritative durable DB check: refuse to interrupt a run unless the
    // caller persisted cancellation state in Postgres first.
    if (!hasPersistedCancellationState(run)) {
      return {
        action: message.action,
        runId: message.runId,
        delivered: false,
        ignoredReason: "cancellation_not_persisted",
      };
    }

    const abortedPreparation = abortRunPreparation(message.runId, message.reason);

    let abortedAdapter = false;
    const control = adapterExecutionControls.get(message.runId);
    if (control && !control.controller.signal.aborted) {
      control.controller.abort(new Error(message.reason));
      abortedAdapter = true;
    }

    let signalledProcess = false;
    const running = runningProcesses.get(message.runId);
    if (running) {
      const graceMs =
        message.terminationGraceMs !== undefined && Number.isFinite(message.terminationGraceMs)
          ? Math.max(100, Math.min(30_000, Math.trunc(message.terminationGraceMs)))
          : Math.max(1, running.graceSec) * 1000;
      signalledProcess = true;
      // terminateHeartbeatRunProcess delivers the OS signal synchronously on entry
      // before awaiting exit/SIGKILL escalation; do not block the IPC response on graceMs.
      void terminateProcess({
        pid: running.child.pid,
        processGroupId: running.processGroupId,
        graceMs,
      }).catch((err) => {
        logger.warn({ err, runId: message.runId }, "peer run-control process termination failed");
      });
    }

    let cancelledNative = false;
    if (run.runtimeMode === "native") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const nativePromise = cancelNative(message.runId, message.reason, {
          db,
          scope: "run",
          ...(message.cancellationRequestId ? { cancellationRequestId: message.cancellationRequestId } : {}),
        }).then(
          () => {
            cancelledNative = true;
          },
          (err) => {
            logger.debug({ err, runId: message.runId }, "peer run-control native cancellation did not settle immediately");
          },
        );
        await Promise.race([
          nativePromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PEER_RUN_CONTROL_NATIVE_AWAIT_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    let customDelivered = false;
    if (options.onLocalRunControl) {
      customDelivered = (await options.onLocalRunControl(message, run)) === true;
    }

    return {
      action: message.action,
      runId: message.runId,
      delivered: abortedPreparation || abortedAdapter || signalledProcess || cancelledNative || customDelivered,
      abortedPreparation,
      abortedAdapter,
      signalledProcess,
      cancelledNative,
    };
  });
}

export async function steerRunViaPeer(
  db: Db,
  input: {
    runId: string;
    companyId: string;
    messageId: string;
    message: string;
    timeoutMs?: number;
    peerIpc?: PeerIpcService;
    localBootId?: string;
    steerNative?: typeof steerNativeSession;
    remoteOnly?: boolean;
  },
): Promise<{ delivered: boolean; routedToPeer: boolean; turnId?: string; reason?: string }> {
  const [run] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      status: heartbeatRuns.status,
      runtimeMode: heartbeatRuns.runtimeMode,
      controllerBootId: heartbeatRuns.controllerBootId,
      controllerProcess: heartbeatRuns.controllerProcess,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
    .limit(1);

  if (!run || run.status !== "running") {
    return { delivered: false, routedToPeer: false, reason: "run_not_running" };
  }

  const localBootId = input.localBootId ?? input.peerIpc?.localBootId ?? currentControllerBootId();
  const ownerBootId = await resolveRunControllerBootId(db, run);
  if (ownerBootId && ownerBootId !== localBootId) {
    const sent = await notifyPeerRunControl(
      db,
      ownerBootId,
      {
        action: "steer",
        runId: run.id,
        companyId: run.companyId,
        messageId: input.messageId,
        message: input.message,
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      },
      { peerIpc: input.peerIpc, localBootId, timeoutMs: input.timeoutMs },
    );
    if (!sent.ok) {
      return { delivered: false, routedToPeer: true, reason: sent.reason };
    }
    return {
      delivered: sent.result?.delivered === true,
      routedToPeer: true,
      ...(sent.result?.steeredTurnId ? { turnId: sent.result.steeredTurnId } : {}),
      ...(sent.result?.ignoredReason ? { reason: sent.result.ignoredReason } : {}),
    };
  }

  if (input.remoteOnly) {
    return { delivered: false, routedToPeer: false, reason: "local_owner" };
  }

  const steerNative = input.steerNative ?? steerNativeSession;
  try {
    const steered = await steerNative({
      runId: run.id,
      correlationId: input.messageId,
      message: input.message,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    return { delivered: true, routedToPeer: false, turnId: steered.turnId };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "steer_failed";
    return { delivered: false, routedToPeer: false, reason: code };
  }
}

export type CancelRunOptions = {
    /** Cancel only the run in the state the caller authorized. */
    expectedStatus?: "scheduled_retry" | "running";
    budgetEnforcement?: BudgetEnforcementScope;
    /** Optional board request identity, atomically reserved for native Stop. */
    cancellationRequestId?: string;
    cancellationRequestedByUserId?: string | null;
    errorCode?: string;
    resultJson?: Record<string, unknown>;
    eventMessage?: string;
    eventPayload?: Record<string, unknown>;
    /** Per-call graceful process shutdown window, bounded to a safe range. */
    terminationGraceMs?: number;
    /** Caller is immediately scheduling an explicit successor path. */
    suppressImmediateRecovery?: boolean;
    /** Settle a durable Stop. Only a fresh executor that exited before dispatch
     * can acknowledge it without waiting for another controller. */
    nativeStopRecovery?: { exitedBeforeDispatch: boolean };
  };

/** The same durable fence protects both individual Stop and budget fan-out.
 * It records intent only; provider termination still needs its own receipt. */
function runCancellationFenceSql(input: {
  cancellation: ReturnType<typeof requestedRunCancellation>;
  errorCode: string;
  attribution?: Pick<Record<string, unknown>, "cancelledByActorType" | "cancelledByUserId">;
  reassignmentStopRequested?: boolean;
  preserveCancellation?: boolean;
  budgetEnforcement?: BudgetEnforcementScope;
}) {
  const cancellation = JSON.stringify(input.cancellation);
  const startupCancellation = sql`jsonb_build_object(
    'requestedAt', ${new Date().toISOString()}::text,
    'errorCode', ${input.errorCode}::text,
    'beforeNativeSelection', ${heartbeatRuns.runtimeMode} = 'legacy'
      and ${heartbeatRuns.runtimeModeResolvedAt} is null
      and ${heartbeatRuns.executionStage} = 'preparing'
      and coalesce(${heartbeatRuns.runnerProfileJson}->'adapterDispatch'->>'adapterType' = 'paperclip_runner', false)
  )`;
  let startupFence = input.preserveCancellation
    ? sql`coalesce(${heartbeatRuns.resultJson}->'startupCancellation', ${startupCancellation})`
    : startupCancellation;
  if (input.budgetEnforcement) {
    const intent = JSON.stringify({ companyId: input.budgetEnforcement.companyId,
      scopeType: input.budgetEnforcement.scopeType, scopeId: input.budgetEnforcement.scopeId,
      policyId: input.budgetEnforcement.enforcement?.policyId, version: input.budgetEnforcement.enforcement?.version,
      createdBefore: input.budgetEnforcement.createdBefore?.toISOString() });
    startupFence = sql`${startupFence} || jsonb_build_object('budgetEnforcement',
      coalesce(nullif(${heartbeatRuns.resultJson}->'startupCancellation'->'budgetEnforcement', 'null'::jsonb), ${intent}::jsonb))`;
  }
  return sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ||
    ${JSON.stringify(input.attribution ?? {})}::jsonb ||
    ${JSON.stringify(input.reassignmentStopRequested ? { reassignmentStopRequested: true } : {})}::jsonb ||
    jsonb_build_object('cancellation', ${input.preserveCancellation
      ? sql`coalesce(${heartbeatRuns.resultJson}->'cancellation', ${cancellation}::jsonb)`
      : sql`${cancellation}::jsonb`}) ||
    jsonb_build_object('startupCancellation', ${startupFence})`;
}

/** Run control binds cancellation, resource release, and saved-input resumption. */
const releaseSourceRunStatement = preparedStatement((db: Db) =>
  db
    .select({
      errorCode: heartbeatRuns.errorCode,
      livenessState: heartbeatRuns.livenessState,
      resultJson: sql<Record<string, unknown>>`jsonb_build_object(
        'configurationIncomplete', ${heartbeatRuns.resultJson}->'configurationIncomplete',
        'providerFailure', ${heartbeatRuns.resultJson}->'providerFailure'
      )`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.id, sql.placeholder("runId")),
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
    ))
    .prepare("heartbeat_run_control_release_source"),
);

const releaseCompletedRunStatement = preparedStatement((db: Db) =>
  db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextIssueId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'issueId'`,
      contextTaskId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'taskId'`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.id, sql.placeholder("runId")),
      eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
    ))
    .prepare("heartbeat_run_control_release_completed"),
);

export function createHeartbeatRunControl(db: Db, dependencies: HeartbeatRunControlDependencies) {
  const {
    getRun,
    getRunCleanupState,
    getRunExecutionWait,
    options,
    envOrchestrator,
    activeRunExecutions,
    enqueueWakeup,
    getAgent,
    sweepPendingCleanupLeases,
    getSchedulingSuppression,
    scheduleBoundedRetryForRun,
    issuesSvc,
    recovery,
    resolveSessionBeforeForWakeup,
    resolveResponsibleUserIdForRunSeed,
    getRoutineEnvForExecutionIssue,
    processRunCancellationSettlements,
    mergeRunStopMetadataForAgent,
    setRunStatusFromLive,
    failedProcessRunCancellations,
    setWakeupStatus,
    appendRunEvent,
    finalizeAgentStatus,
    timerClaimWasFirstHeartbeat,
    startNextQueuedRunForAgent,
    setRunStatus,
  } = dependencies;

  async function releaseEnvironmentLeasesForRun(input: {
    runId: string;
    companyId: string;
    agentId: string;
    status: string | null | undefined;
    failureReason?: string | null;
    providerResourceDisposition?: ProviderResourceDisposition;
    respectCleanupDeadlines?: boolean;
    trigger?: string;
    nativeLifecycleTelemetry?: {
      provider: string;
      harness: string;
      lifecycleMode: "per_turn" | "warm";
      sandboxResource: "keep_running" | "stop_and_reuse" | "destroy_after_turn";
    };
  }) {
    let leaseOwnerRun = await getRunCleanupState(input.runId);
    if (leaseOwnerRun && isNativeRunnerOwnershipHeld(leaseOwnerRun)) return;
    const cancelledRun = leaseOwnerRun?.runtimeMode === "native" && leaseOwnerRun.status === "cancelled"
      ? await getRun(input.runId) : null;
    if (cancelledRun) leaseOwnerRun = cancelledRun;
    if (leaseOwnerRun && isNativeRunnerOwnershipHeld(leaseOwnerRun)) return;
    // Recovery can finish workspace copy-back outside the executor's finally.
    // Successful copy-back does not earn warm retention for a failed turn.
    const status = leaseOwnerRun?.status ?? input.status;
    let providerResourceDisposition = providerResourceDispositionForTerminalRun(
      input.providerResourceDisposition,
      status,
    );
    let neverLaunched: boolean | undefined;
    const runnerNeverLaunched = async () => neverLaunched ??= leaseOwnerRun?.runtimeMode === "native"
      && isHeartbeatRunTerminalStatus(status) && await nativeRunNeverLaunchedRunner(db, input.runId, input.companyId);
    const defer = (reason: string) => deferEnvironmentLeaseRelease(input, reason, providerResourceDisposition);
    if (cancelledRun?.runtimeMode === "native" && status === "cancelled"
      && readNativeWorkspaceSyncReference(cancelledRun.runnerProfileJson?.nativeWorkspaceSync)?.state === "prepared"
      && !nativeRunHasNoWorkspaceAccess(cancelledRun) && !await runnerNeverLaunched()) {
      let deferral: string | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await preserveNativeFailedWorkspace(db, cancelledRun, { allowPreterminal: true });
          deferral = null;
          break;
        } catch (error) {
          const busy = error instanceof NativeWorkspaceFinalizationBusyError;
          deferral = busy ? "workspace_owner_active" : "workspace_retention_busy";
          if (!busy || attempt > 0 || !await clearExpiredNativeFinalizationOwner(input.runId, input.companyId)) break;
        }
      }
      if (deferral) {
        // Keep the active source eligible for the bounded retention sweep.
        // Teardown must not release it after retention lost a lock or DB write.
        logger.warn({ runId: input.runId }, "Deferred cancelled workspace teardown until file retention is recorded");
        return await defer(deferral);
      }
      providerResourceDisposition = "stop_and_retain";
    }
    if (providerResourceDisposition === "destroy" && !await runnerNeverLaunched()) {
      const closeResult = await (
        options.closeWarmNativeSessionsForRun ??
        (async ({ runId, reason }) => {
          const activeLeases = await db
            .select({
              environmentId: environmentLeases.environmentId,
              providerLeaseId: environmentLeases.providerLeaseId,
            })
            .from(environmentLeases)
            .where(
              and(
                eq(environmentLeases.companyId, input.companyId),
                eq(environmentLeases.heartbeatRunId, runId),
                eq(environmentLeases.status, "active"),
              ),
            );
          const targets = new Map<string, { environmentId: string; providerLeaseId?: string }>();
          for (const row of activeLeases) {
            if (typeof row.environmentId !== "string" || row.environmentId.length === 0) continue;
            const providerLeaseId = typeof row.providerLeaseId === "string" && row.providerLeaseId.length > 0
              ? row.providerLeaseId
              : undefined;
            const key = `${row.environmentId}\0${providerLeaseId ?? ""}`;
            if (!targets.has(key)) targets.set(key, { environmentId: row.environmentId, providerLeaseId });
          }
          const aggregate = { closed: 0, busy: 0, failed: 0 };
          for (const target of targets.values()) {
            const result = await closeWarmNativeSessionsForEnvironment({
              environmentId: target.environmentId,
              ...(target.providerLeaseId ? { providerLeaseId: target.providerLeaseId } : {}),
              runId,
              reason,
            });
            aggregate.closed += result.closed;
            aggregate.busy += result.busy;
            aggregate.failed += result.failed;
          }
          return aggregate;
        })
      )({
        runId: input.runId,
        reason: "terminal heartbeat run destroyed its environment lease",
      }).catch((err) => {
        logger.warn(
          { err, runId: input.runId },
          "failed to close warm native sessions before environment lease destruction",
        );
        return { closed: 0, busy: 0, failed: 1 };
      });
      // A failed remote checkpoint cannot veto destruction of the isolated
      // sandbox after the run stopped. Provider destruction supplies the exit
      // proof; it does not turn the interrupted checkpoint into a success.
      const remoteLeases = closeResult.failed > 0 && leaseOwnerRun &&
          ["cancelled", "failed", "timed_out", "interrupted"].includes(leaseOwnerRun.status)
        ? await db.select({ provider: environmentLeases.provider }).from(environmentLeases).where(and(
            eq(environmentLeases.companyId, input.companyId),
            eq(environmentLeases.heartbeatRunId, input.runId),
          ))
        : [];
      const canDestroyRemote = remoteLeases.length > 0 &&
        remoteLeases.every(lease => lease.provider && lease.provider !== "local");
      if (closeResult.busy > 0 || (closeResult.failed > 0 && !canDestroyRemote)) {
        logger.warn(
          { runId: input.runId, warmNativeSessions: closeResult },
          "deferred environment lease destruction until warm native sessions close",
        );
        return await defer(closeResult.busy > 0 ? "warm_session_busy" : "warm_session_close_failed");
      }
    }
    const releaseResult = await envOrchestrator
      .releaseForRun({
        heartbeatRunId: input.runId,
        companyId: input.companyId,
        agentId: input.agentId,
        status: leaseReleaseStatusForRunStatus(status),
        failureReason: input.failureReason ?? undefined,
        providerResourceDisposition,
        ...(input.respectCleanupDeadlines ? { respectCleanupDeadlines: true } : {}),
        nativeLifecycleTelemetry: input.nativeLifecycleTelemetry,
      })
      .catch((err) => {
        logger.warn(
          { err, runId: input.runId },
          "failed to release environment leases for heartbeat run",
        );
        return null;
      });
    for (const releaseError of releaseResult?.errors ?? []) {
      logger.warn(
        {
          err: releaseError.error,
          leaseId: releaseError.leaseId,
          runId: input.runId,
        },
        "failed to release environment lease for heartbeat run",
      );
    }
    if (isHeartbeatRunTerminalStatus(status) && (!releaseResult || releaseResult.errors.length > 0)) await defer("release_failed");
    else if (isHeartbeatRunTerminalStatus(status) && leaseOwnerRun?.runtimeMode === "native") await defer("release_skipped");
    if (cancelledRun && neverLaunched
      && readNativeWorkspaceSyncReference(cancelledRun.runnerProfileJson?.nativeWorkspaceSync)?.state === "prepared") {
      await settleUnchangedNativeWorkspace(db, input.runId, input.companyId).catch(() => {
        logger.warn({ runId: input.runId }, "could not record that a stopped run left no files to recover");
      });
    }
    if (isHeartbeatRunTerminalStatus(status) && releaseResult?.released.length) await wakeAgentAfterRunLeasesSettled(input).catch(() => {
      logger.warn({ runId: input.runId }, "could not wake the agent's stop after its run leases settled");
    });
    await acknowledgeRemoteStop(input.runId, input.companyId);
  }

  async function wakeAgentAfterRunLeasesSettled(input: { runId: string; companyId: string; agentId: string }) {
    const [unsettled] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.runId),
      inArray(environmentLeases.status, ["active", "pending_cleanup"]))).limit(1);
    if (!unsettled) await db.transaction(tx => wakeStoppingAgentLifecycle(tx as unknown as Db, input.agentId));
  }

  async function clearExpiredNativeFinalizationOwner(runId: string, companyId: string) {
    const cleared = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(eq(nativeRunFinalizations.runId, runId), eq(nativeRunFinalizations.companyId, companyId),
        isNotNull(nativeRunFinalizations.leaseOwner), lte(nativeRunFinalizations.leaseExpiresAt, new Date()),
        isNull(nativeRunFinalizations.resultId),
        sql`exists (select 1 from ${heartbeatRuns} where ${heartbeatRuns.id} = ${runId}
          and ${heartbeatRuns.companyId} = ${companyId} and ${heartbeatRuns.status} = 'cancelled')`))
      .returning({ runId: nativeRunFinalizations.runId });
    return cleared.length > 0;
  }

  async function deferEnvironmentLeaseRelease(input: { runId: string; companyId: string; trigger?: string }, reason: string,
    providerResourceDisposition: ProviderResourceDisposition | undefined) {
    const leases = await Promise.resolve().then(() => db.select({ id: environmentLeases.id, metadata: environmentLeases.metadata })
      .from(environmentLeases).where(and(eq(environmentLeases.companyId, input.companyId),
        eq(environmentLeases.heartbeatRunId, input.runId), eq(environmentLeases.status, "active"))))
      .catch(() => {
        logger.warn({ runId: input.runId, reason }, "could not record a deferred environment lease release");
        return [];
      });
    for (const lease of leases) {
      const previous = readLeaseReleaseDeferral(lease.metadata);
      const attempts = (previous?.attempts ?? 0) + 1;
      const deferral: LeaseReleaseDeferral = { reason, attempts,
        retryAt: nextLeaseReleaseRetryAt(previous, attempts),
        failingSince: previous?.failingSince ?? new Date().toISOString(),
        triggers: nextLeaseReleaseTriggers(previous, input.trigger), attemptedByBootIds: nextLeaseReleaseBootIds(previous),
        providerResourceDisposition: providerResourceDisposition ?? null };
      const recorded = await db.transaction(async tx => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.orphanActiveLeases,
          JSON.stringify({ companyId: input.companyId, runId: input.runId, leaseId: lease.id }));
        await tx.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb)
          || ${JSON.stringify({ [LEASE_RELEASE_DEFERRAL_KEY]: deferral })}::jsonb` })
          .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, "active")));
      }).then(() => true, () => false);
      if (!recorded) {
        logger.warn({ runId: input.runId, leaseId: lease.id, reason }, "could not record a deferred environment lease release");
        continue;
      }
      logger.warn({ runId: input.runId, leaseId: lease.id, reason, attempts, retryAt: deferral.retryAt,
        failingSince: deferral.failingSince }, "deferred environment lease release; a background pass retries it");
    }
  }

  async function acknowledgeRemoteStop(runId: string, companyId: string) {
    // The provider receipt arrives after adapter settlement. A remote ACP child
    // has no host PID, so only this target-aware boundary can acknowledge Stop.
    const state = await getRunCleanupState(runId);
    if (state?.runtimeMode === "native") {
      const scopes = await stoppedRemoteCleanupScopes(db, companyId, runId);
      for (const remoteCleanupScope of scopes ?? []) {
        completeTerminatedRemoteNativeSessionCleanup({ companyId, runId, remoteCleanupScope });
      }
    }
    // Finalization can append a harmless event after proof was read. Retry
    // only a lost API compare-and-set, with fresh complete proof each time.
    for (let attempt = 0; attempt < 3; attempt++) {
      const stopped = state?.status === "cancelled" ? await getRun(runId) : null;
      // Native interrupt acknowledgement is not physical containment. Require
      // exact remote lease teardown, or the API provider's terminal receipt and
      // the local controller's retirement, before publishing shared Stop proof.
      // Keep workspace preservation separate: a stopped provider can still owe files.
      if (stopped?.status === "cancelled" && stopped.companyId === companyId &&
          parseObject(stopped.resultJson?.executionCancellation).state === "requested" &&
          (stopped.runtimeMode === "native" ? isAcknowledgedNativeStop(stopped)
            : stopped.runtimeMode === "legacy" && await runUsedConversationAdapter(db, stopped))) {
        const apiStopped = stopped.runtimeMode === "native" && await acknowledgedNativeApiStopExecutionHasStopped(db, stopped);
        if (!apiStopped && !await remoteExecutionHasStopped(db, companyId, runId)) return;
        const acknowledged = await db.update(heartbeatRuns).set({
          resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
            executionCancellation: { ...parseObject(stopped.resultJson?.executionCancellation),
              state: "acknowledged", acknowledgedAt: new Date().toISOString(),
              proof: apiStopped ? "provider_api_stop_receipt" : "provider_termination_receipt" },
            ...(stopped.runtimeMode === "legacy" ? { conversationContinuation: CONVERSATION_CONTINUATION_POLICY } : {}),
                   })}::jsonb`,
          updatedAt: new Date(),
        }).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.status, "cancelled"),
          sql`${heartbeatRuns.resultJson}->'executionCancellation'->>'state' = 'requested'`,
          apiStopped ? and(eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.driverKind, "cursor_cloud_api"),
            eq(heartbeatRuns.nextEventSeq, stopped.nextEventSeq),
            eq(heartbeatRuns.agentId, stopped.agentId), eq(heartbeatRuns.nativeIssueId, stopped.nativeIssueId!),
            isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId),
            eq(heartbeatRuns.nativeSessionId, stopped.nativeSessionId!), eq(heartbeatRuns.runnerInstanceId, stopped.runnerInstanceId!),
            sql`${heartbeatRuns.runnerProfileJson}->'executionPlacement' = ${JSON.stringify({ kind: "provider_api", provider: "cursor_cloud", controller: "paperclip" })}::jsonb`,
            sql`${heartbeatRuns.runnerProfileJson}->>'backend' = 'cursor_cloud_api'`,
            sql`jsonb_build_object(
              'companyId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'companyId',
              'runId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'runId',
              'agentId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'agentId',
              'issueId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'binding'->'issueId'
            ) = ${JSON.stringify({ companyId, runId, agentId: stopped.agentId, issueId: stopped.nativeIssueId })}::jsonb`,
            sql`jsonb_build_object(
              'normalizedSessionId', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'session'->'normalizedSessionId',
              'driverKind', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'session'->'driverKind'
            ) = ${JSON.stringify({ normalizedSessionId: stopped.nativeSessionId, driverKind: "cursor_cloud_api" })}::jsonb`,
            sql`${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'provider'->>'kind' = 'cursor_cloud'`,
            sql`not exists (select 1 from ${environmentLeases} where ${environmentLeases.companyId} = ${heartbeatRuns.companyId}
              and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id})`) : undefined,
          stopped.runtimeMode === "native" ? sql`${heartbeatRuns.resultJson}->'nativeCancellation' = ${JSON.stringify(stopped.resultJson?.nativeCancellation)}::jsonb` : undefined)).returning({ id: heartbeatRuns.id });
        if (acknowledged.length > 0) {
          publishLiveEvent({
            companyId: stopped.companyId,
            type: "heartbeat.run.status",
            payload: buildHeartbeatRunStatusLiveEventPayload(stopped),
          });
        }
        if (!apiStopped || acknowledged.length > 0) return;
      } else return;
    }
  }

  async function resumeRemoteStopComments(run: NonNullable<Awaited<ReturnType<typeof getRunExecutionWait>>>, requestId?: string) {
    if (!isHeartbeatRunTerminalStatus(run.status) || adapterExecutionControls.has(run.id)) return;
    let interruptedPreparation = false;
    if (["interrupted", "failed"].includes(run.status) && run.runtimeMode === "legacy" &&
        !run.runtimeModeResolvedAt && run.executionStage === "preparing") {
      const current = await getRun(run.id, { includeExecutionEvidence: true });
      if (current && await isInterruptedNativePreparation(db, current)) {
        const settled = await settleInterruptedNativeBootstrap(db, { run: current, providerDispatchStarted: false });
        if (settled) { run = settled; interruptedPreparation = true; }
      }
    }
    const [preparationCoordinator] = run.runtimeMode === "legacy" && run.status === "cancelled" && !run.runtimeModeResolvedAt
      ? await db.select().from(nativeRunFinalizations).where(and(
          eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id),
        )) : [];
    const cancelledPreparation = run.runtimeMode === "legacy" &&
      await isCancelledNativeStartup(db, run, preparationCoordinator);
    if (run.runtimeMode !== "native" && !cancelledPreparation && !interruptedPreparation &&
        parseObject(run.resultJson?.startupCancellation).beforeNativeSelection !== true &&
        !(await remoteExecutionHasStopped(db, run.companyId, run.id)) &&
        !(await recordedLocalExecutionStopped(db, run))) return;
    const issueId = run.nativeIssueId ?? (typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null);
    if (!issueId) return;
    const currentRun = run.runtimeMode === "native" ? await readNativeStopExecutionEvidence(db, run.companyId, run.id) : null;
    const [coordinator] = currentRun ? await db.select({ phase: nativeRunFinalizations.phase,
      leaseOwner: nativeRunFinalizations.leaseOwner }).from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id),
    )) : [];
    // The ordinary path still enforces task holds, ownership, and native session
    // cleanup before starting a provider.
    const stoppedNativeExecution = currentRun && isAcknowledgedNativeStop(currentRun) &&
      !activeRunExecutions.has(run.id) && !coordinator?.leaseOwner &&
      ["terminal_failure", "applied"].includes(coordinator?.phase ?? "") &&
      await acknowledgedNativeStopExecutionHasStopped(db, currentRun);
    if (stoppedNativeExecution) await observeStoppedWorkspaceRecovery(db, { companyId: run.companyId, issueId, runId: run.id });
    const stoppedNativeContinuation = stoppedNativeExecution && !(await getExecutionBlocker(db, run.companyId, issueId));
    const legacyContinuation = run.runtimeMode === "legacy" &&
      hasConversationContinuationPolicy((await getRunExecutionWait(run.companyId, run.id))?.resultJson) &&
      !(await getExecutionBlocker(db, run.companyId, issueId));
    if (run.runtimeMode !== "native" && run.runtimeMode !== "legacy") return;
    const pending = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.agentId, run.agentId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      inArray(agentWakeupRequests.requestedByActorType, ["user", "system"]),
      requestId ? eq(agentWakeupRequests.id, requestId) : undefined,
      sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    )).orderBy(asc(agentWakeupRequests.requestedAt)).limit(50);
    if (interruptedPreparation) {
      if (pending.length || requestId) await recordInterruptedPreparationContinuation(db, run, "delegated");
      else {
        const [task] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues).where(and(
          eq(issues.companyId, run.companyId), eq(issues.id, issueId),
        ));
        if (!(await getSchedulingSuppression()).suppressed && task?.assigneeAgentId === run.agentId &&
            ["todo", "in_progress", "in_review"].includes(task.status)) {
          const retry = await dependencies.scheduleBoundedRetry(run.id);
          await recordInterruptedPreparationContinuation(db, run,
            retry.outcome === "scheduled" ? retry.run.status === "cancelled" ? "blocked" : "delivered"
              : retry.outcome === "retry_exhausted" ? "exhausted" : "deferred",
            retry.outcome === "scheduled" ? retry.run.id : undefined);
        } else await recordInterruptedPreparationContinuation(db, run, "deferred");
      }
    }
    for (const wake of pending) {
      if (wake.idempotencyKey?.startsWith("chat-inbound:")) {
        await resumeDeferredChatWake(db, { companyId: run.companyId, agentId: run.agentId,
          issueId, requestId: wake.id }).catch(() => {
          logger.warn({ requestId: wake.id }, "saved chat source could not resume after cleanup");
        });
        continue;
      }
      if (wake.requestedByActorType !== "user") continue;
      if (readTaskRetryIntent(wake.payload)) { await resumeTaskRetry(wake.companyId, wake.id); continue; }
      let payload = parseObject(wake.payload);
      if (payload.queuedCommentInterrupt) {
        await resumeQueuedCommentInterrupt(wake.companyId, wake.id);
        continue;
      }
      let context = parseObject(payload[DEFERRED_WAKE_CONTEXT_KEY]);
      let commentId = deriveCommentId(context, payload);
      let requestedByActorId = wake.requestedByActorId;
      const reason = readNonEmptyString(context.wakeReason) ?? wake.reason;
      if (run.runtimeMode === "native" || cancelledPreparation) {
        const ids = await undeliveredLegacyUserCommentIds(db, run.companyId, issueId, run.agentId,
          queuedCommentIdsFromWakePayload(payload));
        if (!ids.length) continue;
        payload = withQueuedCommentIdsInWakePayload(payload, ids);
        context = withQueuedCommentIdsInRunContext(context, ids);
        commentId = ids.at(-1)!;
        // A coalesced queue can contain several authors. Its saved comments,
        // not the outer wake's first author, authorize the remaining input.
        const [author] = await db.select({ id: issueComments.authorUserId }).from(issueComments).where(and(
          eq(issueComments.companyId, run.companyId), eq(issueComments.issueId, issueId), eq(issueComments.id, commentId),
        ));
        requestedByActorId = author?.id ?? null;
      }
      if (legacyContinuation || stoppedNativeContinuation) {
        if (!commentId || !run.finishedAt || !requestedByActorId ||
            !isUserCommentContinuationReason(reason)) continue;
        const [comment] = await db.select().from(issueComments).where(and(
          eq(issueComments.companyId, run.companyId), eq(issueComments.issueId, issueId),
          sql`${issueComments.id}::text = ${commentId}`, eq(issueComments.authorType, "user"),
          eq(issueComments.authorUserId, requestedByActorId), isNull(issueComments.deletedAt),
          isNull(issueComments.createdByRunId),
          gt(issueComments.createdAt, userStopBoundaryAt(run)!),
        ));
        if (!comment?.body.trim()) continue;
      } else {
        let wait = { reason: "execution_recovery", message: "Waiting for execution recovery. Your message is saved." };
        const admitted = await admitExplicitNativeContinuation({ db, companyId: run.companyId, issueId,
          agentId: run.agentId, actorType: wake.requestedByActorType, actorId: requestedByActorId,
          reason, commentId, successorRunId: randomUUID(), dryRun: true,
          queuedCommentRequestId: wake.id,
          onBlocked: (reason, message) => { wait = { reason, message }; },
        });
        if (!admitted) {
          await writeDeferredExecutionWait(db, { companyId: run.companyId, requestId: wake.id }, wait);
          continue;
        }
      }
      // Re-enter ordinary admission with the original user's authority. It
      // atomically adopts the deferred comments and still applies every gate.
      await enqueueWakeup(run.agentId, { source: wake.source as WakeupOptions["source"], triggerDetail: (wake.triggerDetail ?? undefined) as WakeupOptions["triggerDetail"],
        reason, payload, contextSnapshot: context,
        requestedByActorType: "user", requestedByActorId,
        queuedCommentRequestId: wake.id,
        idempotencyKey: `remote-stop-comment:${run.id}:${wake.id}` }, wake.id);
      break;
    }
  }

  async function resumeQueuedCommentInterrupt(companyId: string, queueId: string, opts?: { retryCleanup?: boolean; boardApiKeyId?: string | null }) {
    return resumeSavedComments(companyId, queueId, true, opts);
  }

  async function resumeSavedComments(companyId: string, queueId: string, interrupted = false, opts?: { retryCleanup?: boolean; boardApiKeyId?: string | null }) {
    const [wake] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.id, queueId), eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
    ));
    if (!wake) return;
    const payload = parseObject(wake.payload);
    let actorId = readNonEmptyString(parseObject(payload.queuedCommentInterrupt).actorId);
    let commentIds = queuedCommentIdsFromWakePayload(payload);
    const issueId = readNonEmptyString(payload.issueId);
    if (!issueId || wake.idempotencyKey?.startsWith("chat-inbound:")) return;
    const response = await readQueuedInteractionResponse(db, companyId, issueId, payload);
    if (!commentIds.length && !response) return;
    // Resolved cards are immutable input. Only an explicit Interrupt click can
    // authorize continuation across a stopped execution; ordinary completion
    // uses normal deferred-wake promotion.
    if (response && !interrupted) return;
    if (!interrupted) {
      commentIds = await undeliveredLegacyUserCommentIds(db, companyId, issueId, wake.agentId, commentIds);
      if (!commentIds.length) return;
      // The queue itself may have begun as a system wake. The saved human
      // comment, not that wake's origin or mutable caller payload, is authority.
      const [comment] = await db.select().from(issueComments).where(and(
        eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
        eq(issueComments.id, commentIds[commentIds.length - 1]!), eq(issueComments.authorType, "user"),
        isNull(issueComments.createdByRunId), isNull(issueComments.deletedAt),
      )).orderBy(desc(issueComments.createdAt)).limit(1);
      if (!comment?.body.trim() || !comment.authorUserId) return;
      actorId = comment.authorUserId;
    }
    if (!actorId) return;
    const agent = await getAgent(wake.agentId);
    if (!agent || agent.companyId !== companyId || (agent.adapterType === "paperclip_runner" && !interrupted && !response?.source.requiresFreshSession)) return;
    const [active] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.agentId, wake.agentId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
      inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
    )).limit(1);
    if (active) return;
    if (interrupted && opts?.retryCleanup) {
      // Only the HTTP click grants an extra cleanup attempt. Periodic retries
      // reuse the intent to deliver, never a fresh provider teardown budget.
      const sourceRun = await db.transaction(async tx => {
        const [task] = await tx.select().from(issues).where(and(
          eq(issues.companyId, companyId), eq(issues.id, issueId),
        )).for("update");
        const [current] = await tx.select().from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.id, queueId), eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.agentId, wake.agentId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
          sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt'->>'actorId' = ${actorId}`,
        ));
        if (!task || task.assigneeAgentId !== wake.agentId || ["done", "cancelled"].includes(task.status) ||
            !current || (!queuedCommentIdsFromWakePayload(current.payload).length &&
              !await readQueuedInteractionResponse(tx as unknown as Db, companyId, issueId, current.payload))) return null;
        const [successor] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, wake.agentId),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
          inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
        )).limit(1);
        if (successor) return null;
        const blocker = await getExecutionBlocker(tx as unknown as Db, companyId, issueId);
        const run = blocker?.runId ? await tx.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, blocker.runId),
          eq(heartbeatRuns.agentId, wake.agentId), eq(heartbeatRuns.runtimeMode, "legacy"),
          inArray(heartbeatRuns.status, ["failed", "timed_out", "interrupted", "cancelled"]),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
        )).then(rows => rows[0]) : null;
        if (!run || activeRunExecutions.has(run.id) || adapterExecutionControls.has(run.id)) return null;
        // Older ephemeral leases recorded successful cleanup without a provider
        // receipt. Re-verify them through the recorded teardown path; a timestamp
        // alone never certifies termination. Retained/reusable resources stay put.
        const historical = await tx.select().from(environmentLeases).where(and(
          eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, run.id),
          eq(environmentLeases.leasePolicy, "ephemeral"), isNotNull(environmentLeases.releasedAt),
          inArray(environmentLeases.status, ["released", "expired", "failed"]),
        )).for("update");
        for (const lease of historical) {
          if (!lease.provider || lease.provider === "local" || !lease.providerLeaseId || hasRemoteTerminationReceipt(lease)) continue;
          // Provider resource IDs identify physical sandboxes. A lease in any
          // company can still own this resource; never destroy it on behalf of
          // this company. This existence-only guard exposes no foreign data.
          const [otherOwner] = await tx.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
            ne(environmentLeases.id, lease.id), eq(environmentLeases.provider, lease.provider),
            eq(environmentLeases.providerLeaseId, lease.providerLeaseId),
            or(isNull(environmentLeases.releasedAt), inArray(environmentLeases.status, ["active", "retained", "pending_cleanup"])),
          )).limit(1);
          if (otherOwner) continue;
          await notifyEnvironmentCleanup(tx, { companyId: lease.companyId, runId: lease.heartbeatRunId ?? undefined });
          await tx.update(environmentLeases).set({ status: "pending_cleanup", updatedAt: new Date() })
            .where(eq(environmentLeases.id, lease.id));
        }
        return run;
      });
      if (sourceRun) await sweepPendingCleanupLeases({ explicitRetry: {
        companyId, runId: sourceRun.id, actorId, boardApiKeyId: opts.boardApiKeyId, reason: "queued_comment_interrupt",
      } });
    }
    const deliveryPayload = response ? { ...payload } : withQueuedCommentIdsInWakePayload(payload, commentIds);
    delete deliveryPayload.queuedCommentInterrupt;
    await enqueueWakeup(wake.agentId, {
      source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
      payload: deliveryPayload, contextSnapshot: response
        ? { ...parseObject(payload._paperclipWakeContext), issueId, triggeredBy: "board", actorId,
            responsibleUserId: actorId }
        : withQueuedCommentIdsInRunContext({
            issueId, triggeredBy: "board", actorId, responsibleUserId: actorId,
          }, commentIds),
      requestedByActorType: "user", requestedByActorId: actorId,
      ...(interrupted ? { queuedCommentInterruptId: queueId } : { queuedCommentRequestId: queueId }),
      issueStateGuard: { assigneeAgentId: wake.agentId,
        statuses: ["todo", "in_progress", "in_review", "blocked", ...(interrupted ? ["done"] : [])] },
      idempotencyKey: `queued-comment-${interrupted ? "interrupt" : "delivery"}:${queueId}`,
    }, queueId);
  }

  async function resumeTaskRetry(companyId: string, requestId: string) {
    if ((await getSchedulingSuppression()).suppressed) return;
    const [wake] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.id, requestId),
      // A Retry admitted while a successor was already busy is recorded as a
      // coalesced receipt wake; it is still the durable intent this resume
      // dispatches (admission decides whether the new run queues behind).
      inArray(agentWakeupRequests.status, ["deferred_issue_execution", "coalesced"]),
      eq(agentWakeupRequests.reason, "task_retry"),
      eq(agentWakeupRequests.requestedByActorType, "user"),
    ));
    const intent = readTaskRetryIntent(wake?.payload);
    if (intent?.queuedChatRequestId) {
      await reconcileTaskChatRetryReceipts(db, { companyId, requestId });
      return;
    }
    if (!wake || !intent || intent.chatActionId || intent.canonicalIntentId || intent.generationId !== wake.id ||
        intent.actorId !== wake.requestedByActorId) return;
    const issueId = readNonEmptyString(wake.payload?.issueId);
    if (!issueId) return;
    await enqueueWakeup(wake.agentId, { source: "on_demand", triggerDetail: "manual", reason: "task_retry",
      requestedByActorType: "user", requestedByActorId: intent.actorId, taskRetryRequestId: wake.id,
      payload: { issueId }, contextSnapshot: { issueId, triggeredBy: "board", actorId: intent.actorId,
        responsibleUserId: intent.actorId },
      issueStateGuard: { assigneeAgentId: wake.agentId, statuses: ["todo", "in_progress", "in_review", "blocked"] },
      idempotencyKey: `task-retry-dispatch:${wake.id}` }, wake.id);
    // Admission held this Retry because its source run's files are saved and
    // its accepted result can be applied. Apply it now instead of a new turn.
    // One key read after admission; the resumption runs only for a held Retry.
    const [held] = await db.select({ status: agentWakeupRequests.status, payload: agentWakeupRequests.payload })
      .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.id, wake.id)));
    if (held?.status === "deferred_issue_execution"
      && parseObject(held.payload?.executionWait).reason === "finalizing_saved_result")
      await resumePreservedResultFinalization(db, companyId, intent.sourceRunId);
  }

  async function resumeExecutionWaitComments(scope: DeferredReceiptRecoveryOptions = {}) {
    if ((await getSchedulingSuppression()).suppressed) return;
    await reconcileTaskChatRetryReceipts(db, scope);
    const wakeupPayloadIssueUuidSql = sql`case when (${agentWakeupRequests.payload}->>'issueId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${agentWakeupRequests.payload}->>'issueId')::uuid end`;
    const retries = await db.select({ id: agentWakeupRequests.id, companyId: agentWakeupRequests.companyId })
      .from(agentWakeupRequests).innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
        sql`${issues.id} = ${wakeupPayloadIssueUuidSql}`,
        eq(issues.assigneeAgentId, agentWakeupRequests.agentId)))
      .innerJoin(companies, and(eq(companies.id, issues.companyId), eq(companies.status, "active")))
      .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
        scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
        eq(agentWakeupRequests.reason, "task_retry"),
        sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
        sql`${agentWakeupRequests.payload}->'taskRetry'->>'chatActionId' is null`,
        sql`${agentWakeupRequests.payload}->'taskRetry'->>'queuedChatRequestId' is null`,
        notInArray(issues.status, ["done", "cancelled"])))
      .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
    for (const retry of retries) {
      await db.update(agentWakeupRequests).set({ updatedAt: new Date() }).where(eq(agentWakeupRequests.id, retry.id));
      await resumeTaskRetry(retry.companyId, retry.id).catch(err => {
        scope.onError?.(err); logger.warn({ err, requestId: retry.id }, "Task retry dispatch deferred");
      });
    }
    const waits = await db.select({
      id: agentWakeupRequests.id,
      companyId: agentWakeupRequests.companyId,
      agentId: agentWakeupRequests.agentId,
      issueId: sql<string | null>`${agentWakeupRequests.payload}->>'issueId'`,
      payload: agentWakeupRequests.payload,
    })
      .from(agentWakeupRequests)
      .innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
        sql`${issues.id} = ${wakeupPayloadIssueUuidSql}`,
        eq(issues.assigneeAgentId, agentWakeupRequests.agentId)))
      .innerJoin(companies, and(eq(companies.id, issues.companyId), eq(companies.status, "active")))
      .where(and(scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
        scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
        or(exists(db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, issues.companyId), eq(issueRecoveryActions.sourceIssueId, issues.id),
          executionBlockerPredicate(),
        ))), exists(db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, issues.companyId), eq(issueRecoveryActions.sourceIssueId, issues.id),
          eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.outcome, "restored"),
          sql`${issueRecoveryActions.id}::text = (${agentWakeupRequests.payload}#>>'{executionWait,recoveryActionId}')`,
          sql`${issueRecoveryActions.evidence}#>>'{freshContinuation,sourceRunId}' is not null`,
        )))), eq(agentWakeupRequests.status, "deferred_issue_execution"),
        eq(agentWakeupRequests.requestedByActorType, "user"),
        sql`${agentWakeupRequests.payload}->'executionWait' is not null`,
        sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is null`,
        lte(agentWakeupRequests.updatedAt, new Date(Date.now() - 30_000)),
        notInArray(issues.status, ["done", "cancelled"])))
      .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
    const seen = new Set<string>();
    for (const wake of waits) {
      const issueId = String(wake.issueId);
      if (seen.has(issueId)) continue;
      seen.add(issueId);
      // Advance the cursor even for invalid evidence so one damaged task cannot
      // starve later requests in this bounded scan. Preserve concurrent edits.
      const [claimed] = await db.update(agentWakeupRequests).set({ updatedAt: new Date() }).where(and(
        eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.companyId, wake.companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        lte(agentWakeupRequests.updatedAt, new Date(Date.now() - 30_000)),
      )).returning({ id: agentWakeupRequests.id });
      if (!claimed) continue;
      // Match normal admission's deterministic current blocker selection. An
      // arbitrary historical action must not choose the retry's source run.
      const blocker = await getExecutionBlocker(db, wake.companyId, issueId);
      const recoveryActionId = readNonEmptyString(parseObject(wake.payload?.executionWait).recoveryActionId);
      const [continued] = blocker || !recoveryActionId || !isUuidLike(recoveryActionId) ? [] : await db.select({ sourceRunId:
        sql<string>`${issueRecoveryActions.evidence}#>>'{freshContinuation,sourceRunId}'` })
        .from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, wake.companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
          eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.outcome, "restored"),
          eq(issueRecoveryActions.id, recoveryActionId),
        )).limit(1);
      const sourceId = blocker?.runId ?? continued?.sourceRunId;
      if (!sourceId || !isUuidLike(sourceId)) continue;
      const run = await getRunExecutionWait(wake.companyId, sourceId);
      if (!run || run.companyId !== wake.companyId || run.agentId !== wake.agentId) continue;
      if (canContinueCancelledRun(run)) {
        await resumeSavedComments(wake.companyId, wake.id).catch(err => {
          scope.onError?.(err);
          logger.warn({ err, runId: run.id }, "failed to resume saved input after provider cancellation");
        });
        continue;
      }
      await resumeRemoteStopComments(run, wake.id).catch(err => {
        scope.onError?.(err);
        logger.warn({ err, runId: run.id }, "failed to resume saved execution-wait message");
      });
    }
  }

  /**
   * Workspace-validation seed that keeps the fork's base-materialization variant.
   * Upstream's seed has a single body; a failed *clone* is a different repair
   * (repo URL / clone access / local cwd) from a broken workspace link, and
   * saying so is the whole value of the notice.
   */
  function buildWorkspaceValidationRecoveryNoticeSeedForRun(input: {
    latestRun:
      | Pick<typeof heartbeatRuns.$inferSelect, "error" | "errorCode" | "resultJson">
      | null
      | undefined;
  }): StrandedRecoveryNoticeSeed {
    const validationReason = readNonEmptyString(
      readWorkspaceValidationPayloadFromRun(input.latestRun).reason,
    );
    if (validationReason === "git_worktree_base_materialization_failed") {
      return {
        body:
          "Paperclip stopped before launching the local adapter because the project workspace checkout could not be prepared " +
          "(for example the repository clone failed). " +
          "Moving it to `blocked` with a source-scoped recovery action so the repository URL, clone access, or configured local cwd can be repaired before resuming.",
        title: "Workspace validation failed",
        tone: "danger",
      };
    }
    return buildWorkspaceValidationRecoveryNoticeSeed();
  }

  /** Fork-only recovery cause: upstream has no seed for the OpenCode growth limit. */
  function buildOpenCodeDatabaseGrowthLimitRecoveryNoticeSeed(): StrandedRecoveryNoticeSeed {
    return {
      body:
        "Paperclip terminated this run because its OpenCode database grew past the per-run budget. " +
        "That is caused by a command whose output streams faster than the database can absorb it — " +
        "each output chunk is written as a full snapshot — so retrying the same work would run the same " +
        "command and fail the same way. " +
        "Moving it to `blocked` so the offending command can be changed before resuming: redirect long or " +
        "chatty command output to a file and report a bounded slice of it " +
        "(`cmd > /tmp/run.log 2>&1; tail -100 /tmp/run.log`).",
      title: "OpenCode database growth limit",
      tone: "danger",
    };
  }

  /**
   * Review-participant seed that keeps the fork's two extra outcomes. Upstream's
   * seed only describes "retried once, still no decision"; the deferral-limit and
   * ran-clean-but-left-nothing cases point the recovery owner somewhere different.
   */
  function buildExecutionReviewParticipantRecoveryNoticeSeedForRun(input: {
    latestRun: Pick<typeof heartbeatRuns.$inferSelect, "error" | "errorCode" | "status"> | null | undefined;
    deferralRetriesExhausted?: boolean;
    preLaunchRetriesExhausted?: boolean;
    gateWaiting?: boolean;
  }): StrandedRecoveryNoticeSeed {
    // SUP-16813: the pre-launch allocation retry cap fired. Say so explicitly - the
    // reviewer is not the fault, the workspace/allocation kept failing before the adapter
    // could start, so pointing the recovery owner at the workspace is the useful action.
    if (input.preLaunchRetriesExhausted) {
      return {
        body:
          "Paperclip re-dispatched the pending execution-review participant up to the pre-launch " +
          `retry limit (${EXECUTION_REVIEW_PARTICIPANT_PRE_LAUNCH_RETRY_LIMIT} attempts), but each retry was ` +
          "reaped before the adapter started (for example a workspace validation or configuration failure), " +
          "so none of them reached the reviewer. Moving it to `blocked` with a source-scoped recovery action " +
          "so the recovery owner can repair the workspace or configuration, restore the review stage, or " +
          "record an intentional manual resolution.",
        title: "Review recovery stalled",
        tone: "danger",
      };
    }
    if (input.deferralRetriesExhausted) {
      // A card held for an external gate (merge-hold / grade-required label) is
      // waiting, not stalled: an approval is not the answer to a wait, and the
      // arm refusal makes a demanded approval harmless. Name the wait instead
      // of demanding a verdict.
      if (input.gateWaiting) {
        return buildGateWaitingReviewRecoveryNoticeSeed(EXECUTION_REVIEW_PARTICIPANT_DEFERRAL_RETRY_LIMIT);
      }
      return {
        body:
          "Paperclip re-armed the pending execution-review participant up to the deferral limit " +
          `(${EXECUTION_REVIEW_PARTICIPANT_DEFERRAL_RETRY_LIMIT} attempts). The reviewer ran to completion and ` +
          "commented each time but never recorded a decision, so the review stage is still pending. " +
          "Moving it to `blocked` with a source-scoped recovery action so the recovery owner can record the decision, " +
          "restore the review stage, or record an intentional manual resolution.",
        title: "Review recovery stalled",
        tone: "danger",
      };
    }
    if (input.latestRun?.status === "succeeded") {
      return {
        body:
          "Paperclip retried the pending execution-review participant once, but the retry run completed without " +
          "recording a decision and without leaving any trace on the issue. " +
          "Moving it to `blocked` with a source-scoped recovery action so the recovery owner can repair the reviewer runtime, " +
          "restore the review stage, or record an intentional manual resolution.",
        title: "Review recovery stalled",
        tone: "danger",
      };
    }
    return buildExecutionReviewParticipantRecoveryNoticeSeed();
  }

  // Fold D9: upstream #13275 narrowed this to Pick<"id" | "companyId"> because its body delegates
  // to wakeQueue.releaseIssueExecution. The fork's in-file body reads agentId, contextSnapshot,
  // errorCode and resultJson; a caller holding the full row passes it, and a payload-free
  // reference (the stranded-queue sweep) is reloaded here, one row at a time.
  async function releaseIssueExecutionAndPromote(
    runInput: typeof heartbeatRuns.$inferSelect | Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId">,
    // Fold s3e: upstream added resumeStrandedQueue (stranded-queue sweep gates, honoured in the
    // transaction below) and deferredPostCommitEffects. This in-file release produces no
    // wake-queue post-commit effects; it promotes directly, and withAgentStartLock is re-entrant,
    // so a caller holding the agent start lock is safe and the deferred list stays empty.
    options: { suppressImmediateRecovery?: boolean; resumeStrandedQueue?: boolean; deferredPostCommitEffects?: WakeQueuePostCommitEffect[] } = {},
    promotionIssueId?: string,
  ) {
    const run = "agentId" in runInput ? runInput : await getRun(runInput.id);
    if (!run || run.companyId !== runInput.companyId) return;
    const promotionOnly = promotionIssueId !== undefined;
    // A durable authentication card owns recovery. Uncarded provider access
    // failures also wait for the user. The caller can predate classification.
    if (!promotionOnly && !options.suppressImmediateRecovery) {
      const [source] = await releaseSourceRunStatement(db).execute({
        runId: run.id,
        companyId: run.companyId,
      });
      if (isAiAuthenticationBlocked(source) || isProviderAccessRecoverySuppressed(source)) {
        options = { ...options, suppressImmediateRecovery: true };
      }
    }
    // Upstream 8d9d2f9ddf (wake-queue release): a run a person deliberately stopped (board
    // cancel, operator interrupt, agent pause) is not stranded work, so its release never
    // re-queues it as immediate recovery.
    if (!promotionOnly && !options.suppressImmediateRecovery && isOperatorStoppedRunRow(run)) {
      options = { ...options, suppressImmediateRecovery: true };
    }
    const runContext = parseObject(run.contextSnapshot);
    const contextIssueId = promotionIssueId ?? readNonEmptyString(runContext.issueId);
    const recoveryAgent = promotionOnly ? null : await getAgent(run.agentId);
    const recoveryAgentInvokable =
      recoveryAgent &&
      recoveryAgent.status !== "paused" &&
      recoveryAgent.status !== "terminated" &&
      recoveryAgent.status !== "deleted" &&
      recoveryAgent.status !== "pending_approval";
    const recoverySessionBefore = recoveryAgentInvokable
      ? await resolveSessionBeforeForWakeup(recoveryAgent, deriveTaskKeyWithHeartbeatFallback(runContext, null))
      : null;
    const recoveryAgentNameKey = normalizeAgentNameKey(recoveryAgent?.name);

    // Upstream #14987, applied to the fork's in-file release: a legacy run that carries an
    // explicit user continuation never gets generic immediate recovery, because a generic
    // continuation run would skip revalidating the user's authorization (stop, reassignment,
    // newer input and a lost claim must all end the continuation). A failed run that still holds
    // its task claim queues the bounded retry first (it revalidates the receipt); while the
    // controller or lease still owns the run it keeps the claim for the post-cleanup settle
    // in executeRun.
    if (
      !promotionOnly && !options.suppressImmediateRecovery && contextIssueId && recoveryAgent &&
      run.runtimeMode === "legacy" && runContext.explicitUserContinuation &&
      // Upstream decides a first-strike block before it queues a conversation retry, so a
      // structurally refused run (fold 2c / D12) never gets a bounded retry; it falls through
      // to the first-strike block below instead of being suppressed.
      !isNonRetryablePreflightFailedRun(run) &&
      run.errorCode !== "repository_catalog_unavailable" &&
      !(run.error?.startsWith("Repository access is no longer available") ?? false)
    ) {
      const holdsClaim = ["failed", "timed_out"].includes(run.status) &&
        (await db.select({ id: issues.id }).from(issues).where(and(
          eq(issues.companyId, run.companyId), eq(issues.id, contextIssueId), eq(issues.executionRunId, run.id),
        )).then((rows) => rows.length > 0));
      if (holdsClaim) {
        const retry = await scheduleBoundedRetryForRun(run, recoveryAgent);
        if (retry.outcome === "scheduled") return;
        if (adapterExecutionControls.has(run.id) || await getExecutionBlocker(db, run.companyId, contextIssueId)) return;
      }
      options = { ...options, suppressImmediateRecovery: true };
    }

    // SUP-15589: bound the same pre-adapter setup failure loop from the
    // immediate-recovery side. The entry path the 869-run incident took is the
    // stale-run handoff in enqueueStaleRunHandoffWake (`source: "assignment"` via
    // enqueueWakeup), which alternates with this retry: an assignment dispatch fails
    // `setup_failed` before the adapter starts, the re-dispatch flips the assignee,
    // that flip cancels the in-flight automation run as `issue_assignee_changed`, and
    // the cycle repeats. Count the issue's consecutive pre-adapter setup failures and
    // block this retry once the bound is reached instead of queueing another.
    const preAdapterSetupFailureStreak =
      !promotionOnly &&
      contextIssueId != null &&
      run.errorCode != null &&
      PRE_ADAPTER_SETUP_FAILURE_CODES.has(run.errorCode)
        ? await countPreAdapterSetupFailureStreakForIssue(db, run.companyId, contextIssueId)
        : 0;
    const preAdapterSetupLoopBounded =
      preAdapterSetupFailureStreak >= PRE_ADAPTER_SETUP_FAILURE_MAX_ATTEMPTS;
    // A run that failed workspace validation leaves the card's workspace
    // unusable, so every deferred wake promoted on its release re-dispatches
    // onto the same workspace and fails the same way. See the promotion step.
    const workspaceValidationFailedRelease =
      !promotionOnly && isWorkspaceValidationFailedRun(run);
    // Fold 2c / D12: upstream first-strike for non-retryable preflight refusals. Computed
    // before the tx so the post-commit event gate below can read it.
    const nonRetryablePreflightFailure = isNonRetryablePreflightFailedRun(run);
    let siblingIssueIds: string[] | undefined;

    const releaseTransaction = () => db.transaction(async (tx) => {
      // SUP-17978: this transaction holds the issue rows FOR UPDATE. Every read
      // below must go through it; a pool read needs a second connection and,
      // once the pool is full of lock holders and their waiters, never gets one.
      const txDb = tx as unknown as Db;
      const txTreeControlSvc = issueTreeControlService(txDb);
      // Upstream (wake-queue use-cases `conversation_retry_requested`, snapshot predicate in
      // wake-queue/adapters/postgres.ts toRunSnapshot): a legacy conversation run that failed,
      // timed out or was interrupted gets no uncounted immediate successor inside the issue
      // lock. The successor is the bounded retry scheduled after commit, with the same retry
      // counter restart and process-loss recovery use; it carries the conversation policy, so
      // the claim gate defers it while the old executor still holds its lease instead of
      // cancelling it. Read the persisted row: the caller's copy can predate the stop metadata.
      // Generic immediate recovery passes its issue id: upstream reaches this rule there only after
      // isImmediateRecoverySourceBlocked declined the source (sourceRequiresExplicitRecovery:
      // classifyContinuationFailure(run).kind === "non_retryable", which blocks first). The fork
      // lets some of those sources (setup_failed: D12/SUP-15589, see PRE_ADAPTER_SETUP_FAILURE_CODES)
      // through to its one immediate recovery run instead of blocking. Keep that divergence where the
      // claim gate admits the immediate run, i.e. no conversation run still owns the issue's process or
      // environment lease; when one does, the gate would cancel it (A1), so the bounded retry stays.
      // Upstream's review-participant decision does not consult that classifier.
      const requestsConversationRetry = async (immediateRecoveryIssueId?: string) => {
        const [row] = await txDb
          .select({
            status: heartbeatRuns.status, runtimeMode: heartbeatRuns.runtimeMode, resultJson: heartbeatRuns.resultJson,
            error: heartbeatRuns.error, errorCode: heartbeatRuns.errorCode, livenessState: heartbeatRuns.livenessState,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id)));
        if (!row || row.runtimeMode !== "legacy" || !hasConversationContinuationPolicy(row.resultJson) ||
          !["failed", "timed_out", "interrupted"].includes(row.status)) return false;
        if (!immediateRecoveryIssueId || classifyContinuationFailure({ ...run, ...row }).kind !== "non_retryable") return true;
        return Boolean(await getConversationOwnershipBlocker(txDb, run.companyId, immediateRecoveryIssueId));
      };
      // Lock the context issue (if any) AND every issue that still references this run.
      //
      // A single run can hold execution locks on multiple issues: the caller's context
      // issue (set via svc.checkout) plus any additional issues stamped by
      // enqueueWakeup's "legacy run" fallback when the run was the only queued/running
      // run matching their contextSnapshot.issueId. Historically this function only
      // resolved and cleared the lock on *one* issue (rows[0]), leaving the others
      // with an executionRunId pointing at a finalized run. Subsequent checkouts from
      // the assigned agent then failed with 409 and the issue stayed blocked forever.
      // `order by id` makes row-lock acquisition deterministic across concurrent
      // finalizations, which keeps deadlock risk independent of PostgreSQL's plan
      // choice when multiple issues match.
      await tx.execute(
        promotionIssueId !== undefined
          ? sql`select id from issues
              where company_id = ${run.companyId} and id = ${promotionIssueId}
              for update`
          : contextIssueId
          ? sql`
              select id from issues
              where company_id = ${run.companyId}
                and (
                  id = ${contextIssueId}
                  or execution_run_id = ${run.id}
                  or checkout_run_id = ${run.id}
                )
              order by id
              for update
            `
          : sql`
              select id from issues
              where company_id = ${run.companyId}
                and (execution_run_id = ${run.id} or checkout_run_id = ${run.id})
              order by id
              for update
            `,
      );

      // Upstream (wake-queue releaseIssueExecution, resumeStrandedQueue), applied to the fork's
      // in-file release: the stranded-queue sweep never acts on an unfinished source, on a native
      // source whose finalization has not committed, or on a source whose cleanup is pending.
      if (options.resumeStrandedQueue) {
        if (!run.finishedAt || !isHeartbeatRunTerminalStatus(run.status)) return { kind: "released" as const };
        if (run.runtimeMode === "native") {
          const [finalized] = contextIssueId && run.nativeIssueId === contextIssueId
            ? await tx.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(and(
                eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id),
                eq(nativeRunFinalizations.issueId, run.nativeIssueId), eq(nativeRunFinalizations.phase, "committed"),
              )).limit(1)
            : [];
          if (!finalized) return { kind: "released" as const };
        }
        if (await hasPendingRunCleanup(txDb, run.companyId, run.id)) return { kind: "released" as const };
      }

      const candidateIssues = await tx
        .select()
        .from(issues)
        .where(
          and(
            eq(issues.companyId, run.companyId),
            promotionIssueId !== undefined
              ? eq(issues.id, promotionIssueId)
              : contextIssueId
              ? or(
                  eq(issues.id, contextIssueId),
                  eq(issues.executionRunId, run.id),
                  eq(issues.checkoutRunId, run.id),
                )
              : or(
                  eq(issues.executionRunId, run.id),
                  eq(issues.checkoutRunId, run.id),
                ),
          ),
        )
        .orderBy(asc(issues.id));

      // Clear orphaned execution-lock columns that still point at this finalizing
      // run, across every sibling issue in one statement so it scales with N
      // orphans without N round-trips. Rows are already held under FOR UPDATE from
      // the lock query above.
      //
      // The two columns are cleared in separate UPDATEs so we never clobber a
      // retry's executionRunId pointer: when a process-loss or codex-transient
      // retry is scheduled mid-finalization, it moves `executionRunId` from this
      // run to the retry run while leaving `checkoutRunId` pinned at this run.
      // Only the checkout column should be released in that case; the execution
      // column now belongs to the retry.
      const promotionUpdateTimestamp = new Date();
      if (!promotionOnly) {
        await tx
          .update(issues)
          .set({
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: promotionUpdateTimestamp,
          })
          .where(
            and(
              eq(issues.companyId, run.companyId),
              eq(issues.executionRunId, run.id),
            ),
          );
        // `checkoutRunId` clear is symmetric to #6008's per-issue self-heal,
        // extended to all siblings: covers paths where the issue's assignee or
        // status changed between checkout and termination, which
        // adoptStaleCheckoutRun's narrow WHERE clause cannot reach.
        await tx
          .update(issues)
          .set({
            checkoutRunId: null,
            updatedAt: promotionUpdateTimestamp,
          })
          .where(
            and(
              eq(issues.companyId, run.companyId),
              eq(issues.checkoutRunId, run.id),
            ),
          );
      }

      // Keep the original primary recovery surface. Other actual bindings
      // release their own deferred intents without inheriting its recovery.
      let issue =
        (contextIssueId
          ? candidateIssues.find((candidate) => candidate.id === contextIssueId)
          : candidateIssues[0]) ?? null;
      if (!promotionOnly) {
        for (const candidate of candidateIssues) {
          if (
            candidate.id !== issue?.id &&
            (candidate.executionRunId === run.id || candidate.checkoutRunId === run.id)
          ) {
            (siblingIssueIds ??= []).push(candidate.id);
          }
        }
      }

      if (!issue) return null;
      const issueCreatedByAgentId = issue.createdByAgentId;
      if (issue.executionRunId && issue.executionRunId !== run.id) return null;
      // SUP-20121: a promotion-only visit (author-finish linked cards, a
      // lock-clear hook, the stale-lock sweep) must not promote a held wake
      // onto a board-closed card. That promotion reopens the card to todo.
      // The base never visits a card the finishing run did not hold by pointer
      // or context, so the card stays closed and the wake stays deferred.
      // A release that visits the card because the run's own context or lock
      // names it is not promotion-only, and keeps the existing comment-reopen
      // path.
      if (promotionOnly && (issue.status === "done" || issue.status === "cancelled")) {
        return null;
      }

      // Workspace-validation recovery: if the finalizing run failed workspace
      // validation, surface the primary issue for the blocked-recovery comment path.
      // Sibling lock cleanup is already done above; only the primary issue carries
      // the recovery surface because the comment is attached to a single issue.
      if (
        !promotionOnly &&
        (isWorkspaceValidationFailedRun(run) ||
          isConfigurationIncompleteFailedRun(run)) &&
        (issue.status === "todo" || issue.status === "in_progress") &&
        !issue.assigneeUserId &&
        issue.assigneeAgentId === run.agentId
      ) {
        const configurationIncomplete = isConfigurationIncompleteFailedRun(run);
        // FOLD 2c: see the matching note on the other live call site below --
        // upstream #12957's payload argument reached the builder and the dormant
        // wake-queue glue, but not either of the fork's live call sites, so the
        // sandbox-provider-plugin wording was unreachable in production.
        const configurationIncompletePayload = parseObject(
          parseObject(run.resultJson).configurationIncomplete,
        );
        return {
          kind: "blocked" as const,
          issue,
          previousStatus: issue.status,
          notice: configurationIncomplete
            ? buildConfigurationIncompleteRecoveryNoticeSeed(
                Object.keys(configurationIncompletePayload).length > 0
                  ? configurationIncompletePayload
                  : null,
              )
            : buildWorkspaceValidationRecoveryNoticeSeedForRun({ latestRun: run }),
          recoveryCause: configurationIncomplete
            ? CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE
            : WORKSPACE_VALIDATION_RECOVERY_CAUSE,
        };
      }

      // Fold 2c / Q2 (operator decision 2026-09-15, FENCE): upstream #13038 fences chat recovery
      // by the finishing run's ACTUAL original chat ownership -- its wakeupRequestId is a durable
      // inbound_wakeup or failed_run_retry chat action (wake-queue isImmediateRecoverySourceBlocked).
      // A "chat:*" context source or a chat receipt key does not count. With D9 deferred this
      // in-file release is the live path and had no such fence, so a chat-owned failed run got a
      // generic continuation run or promoted separately queued chat input. Two narrow fences
      // mirror upstream for chat-owned runs; apart from the queue interrupt below, the lookup finds
      // no row for any other run and the fork's D9-deferred behaviour is unchanged:
      //   1. here, before deferred promotion (upstream's pre-drain order): a chat-owned legacy run
      //      whose provider outcome is unknown releases the lock and does nothing else, as the
      //      module's legacyExecutionNeedsReconciliation exit does. The board reconciliation hold
      //      decides what happens next, and separately queued chat input stays deferred. Upstream
      //      takes that exit for EVERY legacy run; the fork keeps it to chat-owned runs and queue
      //      interrupts until D9.
      //   2. at shouldBlockImmediately below: any other chat-owned failed run is blocked instead
      //      of receiving generic continuation recovery (upstream sourceRequiresExplicitRecovery).
      // The D9 port replaces both with the module's rules; delete them in that change.
      const [promotionSource] = await tx.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id),
      )).for("update");
      if (!promotionSource) return { kind: "released" as const };

      const findChatOwnedRecoverySource = () =>
        run.wakeupRequestId
          ? tx
              .select({ id: chatActions.id })
              .from(chatActions)
              .where(
                and(
                  eq(chatActions.id, run.wakeupRequestId),
                  eq(chatActions.companyId, run.companyId),
                  inArray(chatActions.kind, ["inbound_wakeup", "failed_run_retry"]),
                ),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : Promise.resolve(null);
      // Upstream #13275, ported from the dormant wake-queue postgres adapter (fold D9): a legacy
      // queue interrupt authorizes only its original pending queue for the interrupted agent.
      // Replays after dispatch, a discarded queue, or a stale queue id cannot launch other work.
      const interruptQueueId =
        promotionSource.runtimeMode !== "native" && promotionSource.status === "cancelled"
          ? readNonEmptyString(parseObject(promotionSource.resultJson).queuedCommentInterruptQueueId)
          : null;
      // A queue interrupt takes the same exit: its saved messages stay deferred until
      // resumeQueuedCommentInterrupt re-enters admission, which waits for the stopped
      // execution's receipt (for example a preparer that is still unwinding).
      if ((await legacyExecutionNeedsReconciliationWithEvidence(tx as unknown as Db, promotionSource)) &&
          (interruptQueueId || (await findChatOwnedRecoverySource()))) {
        return { kind: "released" as const };
      }

      // Upstream (wake-queue decidePreDrain), ported for fold D9: an operator stop never promotes
      // old queued work or queues recovery by itself. The next explicit wake adopts those messages
      // atomically when it queues a run. A queue interrupt still releases its own pending queue.
      const runCancellation = readRunCancellation(promotionSource.resultJson);
      const queuedOperatorStop = promotionSource.runtimeMode === "legacy" && promotionSource.status === "cancelled" &&
        promotionSource.runtimeModeResolvedAt === null && promotionSource.startedAt === null && promotionSource.processStartedAt === null &&
        promotionSource.processPid === null && promotionSource.processGroupId === null &&
        runCancellation?.source === "operator" && runCancellation.expected;
      const [interruptedQueue] = interruptQueueId
        ? await tx
            .select({ id: agentWakeupRequests.id })
            .from(agentWakeupRequests)
            .where(and(
              eq(agentWakeupRequests.id, interruptQueueId),
              eq(agentWakeupRequests.companyId, run.companyId),
              eq(agentWakeupRequests.agentId, run.agentId),
              eq(agentWakeupRequests.status, "deferred_issue_execution"),
              sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`,
            ))
            .limit(1)
        : [];
      if (
        isAcknowledgedNativeReassignmentStop(promotionSource) ||
        (promotionSource.status === "cancelled" &&
          (queuedOperatorStop ||
            parseObject(promotionSource.resultJson?.executionCancellation).state === "acknowledged" ||
            isAcknowledgedNativeStop(promotionSource)) &&
          !interruptedQueue)
      ) {
        return { kind: "released" as const };
      }

      // Upstream native terminal-release exit, ported from the dormant wake-queue adapter (fold D9).
      // A failed/cancelled native run on its assigned task holds the task for board reconciliation
      // (native_continuation_requires_reconciliation) instead of getting a generic continuation
      // successor. A retired external chat question source is owned by its durable answer, so it
      // releases without an incident, as in the adapter.
      if (
        run.runtimeMode === "native" &&
        run.status === "cancelled" &&
        run.errorCode === "external_chat_continuation" &&
        (await isRetiredExternalChatQuestionSource(txDb, {
          companyId: run.companyId,
          issueId: issue.id,
          agentId: run.agentId,
          runId: run.id,
        }))
      ) {
        return { kind: "released" as const };
      }
      // Upstream (wake-queue lockIssueExecution): a concurrent queued,
      // running or scheduled successor still owns the next turn, so this
      // release creates no terminal-recovery incident for the issue. The
      // guard only skips that record; the rest of the release (lock
      // re-assertion and wake promotion behind the holder) still runs.
      let hasConcurrentSuccessor = false;
      if (!promotionOnly) {
        const [successor] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, run.companyId),
          options.resumeStrandedQueue ? undefined : eq(heartbeatRuns.agentId, run.agentId),
          options.resumeStrandedQueue ? undefined : sql`${heartbeatRuns.id} <> ${run.id}`,
          or(eq(heartbeatRuns.nativeIssueId, issue.id),
            sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`),
          or(inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
            options.resumeStrandedQueue ? sql`(${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (
              SELECT source.created_at, source.id FROM heartbeat_runs source
              WHERE source.company_id = ${run.companyId} AND source.id = ${run.id})` : undefined),
        )).limit(1);
        hasConcurrentSuccessor = Boolean(successor);
      }
      if (!promotionOnly && !hasConcurrentSuccessor && await recordNativeTerminalRecoveryIfNeeded(txDb, run, issue, new Date())) {
        return { kind: "released" as const };
      }

      // Fold D9: a Stop leaves a no-replay disposition -- an execution-reconciliation recovery
      // action carrying `evidence.automaticRecovery.replay = 'blocked'`, i.e. literally "do not
      // replay the stopped turn". Upstream honours it before promoting, in the dormant wake-queue
      // adapter's `releaseIssueExecution`. This in-file loop is the live release while D9 is
      // deferred and honoured no such disposition, so it promoted the stopped session's queued
      // wake and the freshly reset chat re-ran the old topic.
      //
      // Read once; the hold cannot change inside the loop. The CHECK is sited at the promotion
      // step below, not here -- see the note there.
      const [noReplayDisposition] = await tx
        .select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, issue.companyId),
            eq(issueRecoveryActions.sourceIssueId, issue.id),
            inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES]),
            sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
          ),
        )
        .limit(1);
      // Paused recipients' wakes stay deferred; skip them on later scans of this loop.
      const preservedWakeIds: string[] = [];
      // Set when a previous execution still owns its process or lease and a deferred
      // wake for this run's agent stays queued for the post-cleanup settle.
      let deferredHeldForExecutionOwner = false;
      while (true) {
        let deferred = await tx
          .select()
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, issue.companyId),
              eq(agentWakeupRequests.status, "deferred_issue_execution"),
              sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issue.id}`,
              interruptQueueId ? eq(agentWakeupRequests.id, interruptQueueId) : undefined,
              interruptQueueId ? eq(agentWakeupRequests.agentId, run.agentId) : undefined,
              preservedWakeIds.length > 0 ? notInArray(agentWakeupRequests.id, preservedWakeIds) : undefined,
            ),
          )
          .orderBy(asc(agentWakeupRequests.requestedAt))
          .limit(1)
          .then((rows) => rows[0] ?? null);

        if (!deferred) break;
        if (options.suppressImmediateRecovery && promotionSource.errorCode === "github_review_superseded" &&
            deferred.idempotencyKey?.startsWith("chat-inbound:")) {
          // The caller suppressing recovery owns the next admission attempt.
          // Preserve the saved input instead of promoting it during release.
          preservedWakeIds.push(deferred.id);
          continue;
        }

        // Fold 2c / Q2 (operator decision 2026-09-15, FENCE): upstream #13038 re-checks an exact
        // failed-chat retry's live authority at promotion (wake-queue findNextDeferredWake,
        // phase "promotion"). The authority is resolved from the wake's durable failed_run_retry
        // chat action. A proven denial cancels the retry before any reopen or comment rewrite,
        // leaving its batch and the task untouched. Any other error propagates and rolls this
        // release back, so authorized work is never discarded. The fork's in-file promotion,
        // live while D9 is deferred, promoted a revoked retry that then failed at dispatch and
        // reopened a finished task. A wake with no failed_run_retry action returns false here
        // without consulting any authority, so ordinary deferred wakes are unaffected. The D9 port
        // replaces this with the module's check; delete it in that change.
        try {
          await authorizeFailedChatRunRetryWake(db, tx as unknown as Db, {
            phase: "promotion",
            wakeupRequestId: deferred.id,
            companyId: issue.companyId,
            agentId: deferred.agentId,
            issueId: issue.id,
            contextSnapshot: parseObject(
              parseObject(deferred.payload)[DEFERRED_WAKE_CONTEXT_KEY],
            ),
          });
        } catch (error) {
          if (
            !(error instanceof FailedChatRunRetryAuthorizationError) &&
            !(error instanceof HttpError && error.status >= 400 && error.status < 500)
          ) {
            throw error;
          }
          const deniedAt = new Date();
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "cancelled",
              finishedAt: deniedAt,
              error:
                "The exact failed chat request is no longer authorized. Send a new request in the current connected conversation.",
              updatedAt: deniedAt,
            })
            .where(
              and(
                eq(agentWakeupRequests.companyId, issue.companyId),
                eq(agentWakeupRequests.id, deferred.id),
                eq(agentWakeupRequests.status, "deferred_issue_execution"),
              ),
            );
          continue;
        }

        const queuedCommentIds = queuedCommentIdsFromWakePayload(
          deferred.payload,
        );
        if (queuedCommentIds.length > 0) {
          const queryableCommentIds = queuedCommentIds
            .map((commentId) => commentId.trim())
            .filter((commentId) => isUuidLike(commentId));
          const queuedCommentRows = await tx
            .select({
              id: issueComments.id,
              deletedAt: issueComments.deletedAt,
              createdByRunId: issueComments.createdByRunId,
            })
            .from(issueComments)
            .where(
              and(
                eq(issueComments.companyId, issue.companyId),
                eq(issueComments.issueId, issue.id),
                inArray(issueComments.id, queryableCommentIds),
                // Fold 2d / D9: upstream #13284 added this boundary filter to the
                // module's `getQueuedCommentLiveness`
                // (modules/wake-queue/adapters/postgres.ts). That adapter has no
                // caller while the fork keeps this in-file promotion, so without
                // the predicate a comment parked before the user's `/new` still
                // reads as live here: the stopped session's deferred wake is
                // promoted instead of cancelled, the freshly reset chat
                // immediately re-runs the old topic, and because that old comment
                // sorts before `/new` the turn settles `in_progress`/`active` and
                // the conversation never returns to `waiting`. No-op off a
                // conversation (the NOT EXISTS needs a non-null
                // conversation_agent_id and boundary comment). Delete this only
                // together with the D9 port, which replaces the whole loop.
                currentConversationCommentCondition(),
              ),
            );
          const targetsFinishingRunAgent = deferred.agentId === run.agentId;
          const liveNonSelfCommentIds = queryableCommentIds.filter((commentId) => {
            const row = queuedCommentRows.find(
              (candidate) => candidate.id === commentId,
            );
            return Boolean(
              row &&
              !row.deletedAt &&
              (!targetsFinishingRunAgent || row.createdByRunId !== run.id),
            );
          });
          const now = new Date();
          const queuedContext = parseObject(
            parseObject(deferred.payload)[DEFERRED_WAKE_CONTEXT_KEY],
          );
          const queuedReason =
            readNonEmptyString(queuedContext.wakeReason) ??
            readNonEmptyString(deferred.reason);
          const queuedWakeIsCommentOnly =
            !queuedReason ||
            queuedReason === "issue_commented" ||
            queuedReason === "issue_reopened_via_comment" ||
            queuedReason === "issue_comment_mentioned";
          const preservesIndependentContinuation =
            hasInteractionContinuationWakeContext(queuedContext) ||
            queuedContext.resumeIntent === true ||
            !queuedWakeIsCommentOnly;

          if (
            liveNonSelfCommentIds.length === 0 &&
            !preservesIndependentContinuation
          ) {
            const containedSelfAuthoredComment = queuedCommentRows.some(
              (row) =>
                targetsFinishingRunAgent &&
                !row.deletedAt &&
                row.createdByRunId === run.id,
            );
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "cancelled",
                finishedAt: now,
                error: containedSelfAuthoredComment
                  ? "Deferred wake contained only comments authored by the finishing run"
                  : "Queued messages were discarded before promotion",
                updatedAt: now,
              })
              .where(
                and(
                  eq(agentWakeupRequests.id, deferred.id),
                  eq(agentWakeupRequests.status, "deferred_issue_execution"),
                ),
              );
            continue;
          }

          if (
            liveNonSelfCommentIds.length !== queuedCommentIds.length ||
            liveNonSelfCommentIds.some(
              (commentId, index) => commentId !== queuedCommentIds[index],
            )
          ) {
            const normalizedWake = await tx
              .update(agentWakeupRequests)
              .set({
                payload: withQueuedCommentIdsInWakePayload(
                  deferred.payload,
                  liveNonSelfCommentIds,
                ),
                updatedAt: now,
              })
              .where(
                and(
                  eq(agentWakeupRequests.id, deferred.id),
                  eq(agentWakeupRequests.status, "deferred_issue_execution"),
                ),
              )
              .returning()
              .then((rows) => rows[0] ?? null);
            if (!normalizedWake) continue;
            deferred = normalizedWake;
          }
        }

        const deferredAgent = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, deferred.agentId))
          .then((rows) => rows[0] ?? null);

        const companyAgents = deferredAgent
          ? await tx
              .select({
                id: agents.id,
                companyId: agents.companyId,
                name: agents.name,
                reportsTo: agents.reportsTo,
                status: agents.status,
              })
              .from(agents)
              .where(eq(agents.companyId, issue.companyId))
          : [];
        const deferredInvokability =
          deferredAgent?.companyId === issue.companyId
            ? evaluateAgentInvokability(deferredAgent, companyAgents)
            : evaluateAgentInvokability(null, companyAgents);

        // Upstream (wake-queue decideWakeOutcome): a paused recipient's deferred
        // wake stays deferred so its messages are delivered when it resumes.
        if (
          deferredAgent &&
          deferredAgent.companyId === issue.companyId &&
          !deferredInvokability.invokable &&
          deferredInvokability.reason === "paused"
        ) {
          preservedWakeIds.push(deferred.id);
          continue;
        }
        if (
          !deferredAgent ||
          deferredAgent.companyId !== issue.companyId ||
          !deferredInvokability.invokable
        ) {
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "failed",
              finishedAt: new Date(),
              error:
                "Deferred wake could not be promoted: agent is not invokable",
              updatedAt: new Date(),
            })
            .where(eq(agentWakeupRequests.id, deferred.id));
          continue;
        }

        const deferredPayload = parseObject(deferred.payload);
        const deferredContextSeed = parseObject(
          deferredPayload[DEFERRED_WAKE_CONTEXT_KEY],
        );
        const activePauseHold = await txTreeControlSvc.getActivePauseHoldGate(
          issue.companyId,
          issue.id,
        );
        const treeHoldInteractionWake =
          activePauseHold && !activePauseHold.recoveryCarrierPark &&
          (await isVerifiedIssueTreeControlInteractionWake(tx, {
            companyId: issue.companyId,
            issueId: issue.id,
            agentId: deferred.agentId,
            contextSnapshot: deferredContextSeed,
            requestedByActorType: deferred.requestedByActorType,
            requestedByActorId: deferred.requestedByActorId,
          }));
        if (activePauseHold && !treeHoldInteractionWake) {
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "cancelled",
              finishedAt: new Date(),
            error: "Deferred wake suppressed by active subtree pause hold",
            updatedAt: new Date(),
          })
          .where(eq(agentWakeupRequests.id, deferred.id));
          continue;
        }

        // SUP-14737: damp deferred-wake promotions that re-arm a no-progress
        // self-loop, and drain deferred wakes sitting on a blocked card.
        //
        // A deferred wake is otherwise promoted the instant the run that
        // deferred it ends. When that wake was generated by the ending run's own
        // activity (same agent, same card) and the run left no issue-state
        // change, the promotion re-arms the same no-op run within ~100 ms with
        // no backoff — the support-RE treadmill that burned 31 chained runs in
        // 3 h. This gate is the promotion-time twin of the PAP-13775
        // enqueue-time throttle, which the promotion path (it inserts the run
        // directly, bypassing enqueueWakeup) never consulted.
        const deferredIsUserWake = deferred.requestedByActorType === "user";

        // Interaction wakes carry the actor type of whoever produced the
        // comment, which is routinely "agent" or "system" — the merged-PR sweep
        // in issue-thread-interactions.ts enqueues `issue_commented` as
        // `requestedByActorType: "system"`. The actor type alone is therefore
        // not a proxy for "is this admissible on a blocked card": the dispatch
        // gate admits any interaction wake regardless of actor. Mirror that
        // predicate exactly rather than a stricter one (the *verified* variant
        // used for the pause-hold gate above would drain wakes dispatch admits,
        // which is the same mismatch in the other direction).
        const deferredIsInteractionWake = allowsIssueInteractionWake(
          deferredContextSeed,
          ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS,
        );

        // A bare `blocked` card (status "blocked" with NO unresolved blocker
        // edge) is not gated: the dispatch path intentionally still wakes it so
        // the assignee can re-evaluate. Only `blocked` WITH an unresolved
        // blocker edge is a card that cannot progress until someone else acts.
        // Mirror that exact gate here — the same readiness primitive the
        // dispatch path relies on (issuesSvc listDependencyReadiness) — so a
        // promotion is drained precisely when a fresh dispatch would be
        // suppressed, and a board/operator (user) wake always reaches the agent.
        // Dependency-resolved wakes are the re-check itself: upstream promotes
        // them and lets the dispatch gate cancel the created run with
        // issue_dependencies_blocked, keeping the run linked to the receipt.
        if (issue.status === "blocked" && !deferredIsUserWake && !deferredIsInteractionWake &&
          !isDependencyResolvedWakePayload(deferred.payload)) {
          const readinessMap = await issuesSvc.listDependencyReadiness(run.companyId, [issue.id], tx);
          const unresolvedBlockerCount = readinessMap.get(issue.id)?.unresolvedBlockerCount ?? 0;
          if (unresolvedBlockerCount > 0) {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "skipped",
                reason: "issue_deferred_promotion_drained_blocked",
                finishedAt: new Date(),
                error: "Deferred wake drained: issue is blocked on an unresolved blocker and the wake is neither board/operator input nor an issue interaction",
                updatedAt: new Date(),
              })
              .where(eq(agentWakeupRequests.id, deferred.id));
            logger.info(
              {
                runId: run.id,
                agentId: deferred.agentId,
                issueId: issue.id,
                issueStatus: issue.status,
                unresolvedBlockerCount,
                deferredWakeupId: deferred.id,
              },
              "deferred wake drained: blocked on unresolved blocker, non-board input",
            );
            continue;
          }
          // Bare-blocked with no unresolved blocker is still actionable: fall
          // through to the self-loop damp / normal promotion so the assignee
          // can re-evaluate the card.
        }

        const deferredIsSelfLoop = deferred.agentId === run.agentId;
        // A deferred wake carrying a saved user comment is new input by
        // definition; the enqueue-time gate already exempts user comment
        // wakes from this throttle, so the promotion gate must not dampen
        // them either (the comment may have no activity-log row yet).
        const deferredCarriesUserComment = deferredIsUserWake
          && queuedCommentIdsFromWakePayload(deferred.payload).length > 0;
        const toolLoopSourceRunId = readNonEmptyString(deferredContextSeed.livenessContinuationSourceRunId);
        const deferredIsToolLoopContinuation = deferred.requestedByActorType === "system" &&
          Boolean(readNonEmptyString(deferredContextSeed.nativeStatusWakeIntentId)) &&
          deferredContextSeed.livenessContinuationReason === AGENT_TOOL_CALL_LOOP &&
          toolLoopSourceRunId !== null &&
          deferred.idempotencyKey === toolCallLoopContinuationKey(toolLoopSourceRunId);
        // This one keyed recovery turn is distinct from the comment turn that
        // happened to finish first. The no-progress throttle still applies to
        // ordinary self wakes, including later turns from this recovery.
        if (deferredIsSelfLoop && !deferredCarriesUserComment && !deferredIsToolLoopContinuation) {
          const promotionNow = new Date();
          const recentTerminalRuns = await tx
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
              finishedAt: heartbeatRuns.finishedAt,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.companyId, issue.companyId),
                eq(heartbeatRuns.agentId, deferred.agentId),
                sql`${heartbeatRuns.finishedAt} is not null`,
                gte(heartbeatRuns.finishedAt, new Date(promotionNow.getTime() - ISSUE_REWAKE_LOOKBACK_MS)),
                sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
              ),
            )
            .orderBy(desc(heartbeatRuns.finishedAt))
            .limit(ISSUE_REWAKE_RUN_SAMPLE_LIMIT);

          if (recentTerminalRuns.length > 0) {
            const sampleRunIds = recentTerminalRuns.map((sampleRun) => sampleRun.id);
            const stateProgressRows = await tx
              .select({ runId: activityLog.runId })
              .from(activityLog)
              .where(
                and(
                  eq(activityLog.companyId, issue.companyId),
                  eq(activityLog.entityType, "issue"),
                  eq(activityLog.entityId, issue.id),
                  inArray(activityLog.runId, sampleRunIds),
                  inArray(activityLog.action, ISSUE_STATE_PROGRESS_ACTIVITY_ACTIONS),
                ),
              );
            const lastRunFinishedAt = recentTerminalRuns[0]?.finishedAt ?? null;
            const newInputRows = lastRunFinishedAt
              ? await tx
                .select({ id: activityLog.id })
                .from(activityLog)
                .where(
                  and(
                    eq(activityLog.companyId, issue.companyId),
                    eq(activityLog.entityType, "issue"),
                    eq(activityLog.entityId, issue.id),
                    gt(activityLog.createdAt, lastRunFinishedAt),
                    inArray(activityLog.action, ISSUE_NEW_INPUT_ACTIVITY_ACTIONS),
                    ne(activityLog.actorType, "agent"),
                  ),
                )
                .limit(1)
              : [];

            const promotionThrottleDecision = evaluateIssueRewakeThrottle({
              now: promotionNow,
              recentTerminalRuns,
              runIdsWithIssueProgress: new Set(
                stateProgressRows
                  .map((row) => row.runId)
                  .filter((runId): runId is string => Boolean(runId)),
              ),
              hasNewIssueInputSinceLastRun: newInputRows.length > 0,
              baseCooldownMs: ISSUE_REWAKE_PROMOTION_BASE_COOLDOWN_MS,
            });

            if (promotionThrottleDecision.blocked) {
              await tx
                .update(agentWakeupRequests)
                .set({
                  status: "skipped",
                  reason: "issue_deferred_promotion_dampened",
                  finishedAt: promotionNow,
                  error: "Deferred wake dampened: consecutive no-state-change runs, backoff in effect",
                  updatedAt: promotionNow,
                })
                .where(eq(agentWakeupRequests.id, deferred.id));
              // Observable counter for the treadmill: the wakeup ledger now shows
              // issue_deferred_promotion_dampened instead of a silent re-armed
              // issue_execution_promoted.
              logger.info(
                {
                  runId: run.id,
                  agentId: deferred.agentId,
                  issueId: issue.id,
                  noProgressStreak: promotionThrottleDecision.noProgressStreak,
                  cooldownMs: promotionThrottleDecision.cooldownMs,
                  nextAllowedAt: promotionThrottleDecision.nextAllowedAt.toISOString(),
                  deferredWakeupId: deferred.id,
                },
                "deferred self-promotion dampened: consecutive no-state-change runs",
              );
              continue;
            }
          }
        }

        // Per-comment consumption (work-intent invariant 4): a completed run
        // that already received the wake's saved comments — as its wake input
        // or as task history — consumed them; cancel the wake instead of
        // delivering the message a second time.
        const promotionCommentIds = queuedCommentIdsFromWakePayload(deferred.payload);
        if (promotionCommentIds.length > 0) {
          const delivered = await deliveredQueuedCommentIds(tx, {
            companyId: issue.companyId, issueId: issue.id, agentId: deferred.agentId,
            commentIds: promotionCommentIds.filter(isUuidLike),
          });
          if (delivered.size > 0 && promotionCommentIds.every((id) => delivered.has(id))) {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "cancelled",
                finishedAt: new Date(),
                error: QUEUED_MESSAGES_DELIVERED_REASON,
                updatedAt: new Date(),
              })
              .where(eq(agentWakeupRequests.id, deferred.id));
            continue;
          }
        }

        // Fold D9: stop HERE, at the promotion step, not at the loop head. This loop does two
        // jobs -- it disposes of stale queued wakes (every cancel/skip path above ends in
        // `continue`) and then promotes what survives. Gating the loop HEAD skips the disposal
        // too, so a stopped session's wake sits `deferred_issue_execution` forever instead of
        // reaching `cancelled`. Measured against upstream #13284's reset test on the slice-2d
        // fold: 0/12 passes with the loop-head gate, 11/12 with this one, 5/6 with no gate.
        // Everything above has already run for this wake.
        //
        // `break`, not `continue`, when the held wake is this run's agent: the wake stays
        // deferred, so `continue` re-selects the same row forever. Another agent's wake is
        // excluded via preservedWakeIds and the drain continues. Remaining wakes stay queued
        // for the next release, which is upstream's behaviour while execution is held.
        //
        // The D9 port replaces this with the module's rule; delete it in that change.
        // Upstream gates on getExecutionBlocker: a historical hold that the blocker no longer
        // recognizes (e.g. an admission denial recorded as a provider incident) must not stall promotion.
        //
        // Upstream's release also leaves deferred messages intact while a previous execution still
        // owns its provider process or environment lease (wake-queue releaseIssueExecution: "The
        // finishing conversation may still own its lease until finally cleanup"). This release runs
        // at terminalization, before executeRun's finally releases the lease, and the claim-time
        // execution gate (claimQueuedRun) withholds a run promoted now and drops its unsaved wake.
        // The wake stays deferred instead; executeRun's post-cleanup settle (heartbeat.ts)
        // delivers it once ownership is released. That settle only selects
        // agentId = run.agentId, so this hold replaces recovery only for that same-agent
        // wake. Another agent's wake stays deferred (not promoted, not dropped) and does
        // not end the drain before the conversation-retry / review-participant tail.
        const promotionBlocker = await getExecutionBlocker(txDb, run.companyId, issue.id);
        if (promotionBlocker && noReplayDisposition) break;
        if (promotionBlocker?.cause === "execution_owner_active") {
          if (deferred.agentId === run.agentId) {
            deferredHeldForExecutionOwner = true;
            break;
          }
          preservedWakeIds.push(deferred.id);
          continue;
        }

        // A workspace validation failure on a closed card: a promotion would
        // reopen the card onto the same broken workspace, and no later run on
        // the closed card would release the wake, so skip it with a reason.
        if (
          workspaceValidationFailedRelease &&
          (issue.status === "done" || issue.status === "cancelled")
        ) {
          const skippedAt = new Date();
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "skipped",
              reason: "issue_closed_workspace_validation_failed",
              finishedAt: skippedAt,
              error: `Deferred wake skipped: workspace validation failed and the issue is ${issue.status}`,
              updatedAt: skippedAt,
            })
            .where(eq(agentWakeupRequests.id, deferred.id));
          logger.info(
            {
              runId: run.id,
              issueId: issue.id,
              issueStatus: issue.status,
              deferredWakeupId: deferred.id,
            },
            "deferred wake skipped after workspace validation failure on a closed issue",
          );
          continue;
        }

        // Hold the remaining deferred wakes on an open card once its consecutive
        // pre-adapter setup failures reached the bound. `break`, as above: the
        // wakes stay deferred for the next release, after the workspace is repaired.
        if (workspaceValidationFailedRelease && preAdapterSetupLoopBounded) {
          logger.info(
            {
              runId: run.id,
              issueId: issue.id,
              issueStatus: issue.status,
              preAdapterSetupFailureStreak,
              deferredWakeupId: deferred.id,
            },
            "deferred wake promotion held after workspace validation failure",
          );
          break;
        }

        if (deferred.agentId === issue.assigneeAgentId) {
          const holder = await findLiveIssueExecutionHolder(txDb, issue.companyId, issue.id);
          if (holder?.status === "running") {
            await tx.update(issues).set({
              executionRunId: holder.runId,
              executionAgentNameKey: null,
              executionLockedAt: holder.startedAt ?? promotionUpdateTimestamp,
              updatedAt: promotionUpdateTimestamp,
            }).where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId)));
            // Keep the existing receipt, not a second recovery intent. A holder's
            // own finalization will promote it after execution actually stops.
            return { kind: "released" as const };
          }
        }

        const promotedContextSeed: Record<string, unknown> = { ...deferredContextSeed };
        if (activePauseHold) {
          promotedContextSeed.treeHoldInteraction = true;
          promotedContextSeed.activeTreeHold = {
            holdId: activePauseHold.holdId,
            rootIssueId: activePauseHold.rootIssueId,
            mode: activePauseHold.mode,
            reason: activePauseHold.reason,
            releasePolicy: activePauseHold.releasePolicy,
            interaction: true,
          };
        }
        const deferredCommentIds = extractWakeCommentIds(deferredContextSeed);
        const deferredWakeReason = readNonEmptyString(deferredContextSeed.wakeReason);
        // A deferred comment wake revives a terminal issue only when it carries a
        // genuine third-party follow-up. Two independent signals mark a comment as
        // the assignee's own close write-up rather than an intent to reopen:
        //   1. it was created by the exact run now finalizing (the common same-run
        //      case, e.g. a local-CLI agent that closes and comments in one run), or
        //   2. its author agent is the issue's assignee — read from the comment's
        //      authorAgentId, or resolved through its createdByRunId's owning run when
        //      the agent id was not stamped directly. Signal 2 covers the case where
        //      the authoring run differs from the run now promoting the wake, or the
        //      run stamp is unreliable; keying only on run id let a self write-up
        //      reopen the card it just closed (SUP-14913).
        // Suppress reopen only when every referenced comment is the assignee's own;
        // a mixed batch (self + a real third party) must still reopen.
        let deferredCommentWakeIsSelfAuthored = false;
        if (deferredCommentIds.length > 0) {
          const deferredComments = await tx
            .select({
              createdByRunId: issueComments.createdByRunId,
              authorAgentId: issueComments.authorAgentId,
            })
            .from(issueComments)
            .where(
              and(
                eq(issueComments.companyId, issue.companyId),
                eq(issueComments.issueId, issue.id),
                inArray(issueComments.id, deferredCommentIds),
              ),
            )
            .then((rows) => rows);
          const assigneeAgentId =
            typeof issue.assigneeAgentId === "string" && issue.assigneeAgentId.length > 0
              ? issue.assigneeAgentId
              : null;
          // Resolve the owning agent for comments that only carry a run id, so a
          // close write-up is still recognized when its run differs from the run
          // now finalizing.
          const authoringRunIds = [
            ...new Set(
              deferredComments
                .filter((comment) => !comment.authorAgentId)
                .map((comment) => comment.createdByRunId)
                .filter((id): id is string => typeof id === "string" && id.length > 0),
            ),
          ];
          const owningAgentByRunId = new Map<string, string>();
          if (assigneeAgentId && authoringRunIds.length > 0) {
            const authoringRuns = await tx
              .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
              .from(heartbeatRuns)
              .where(
                and(
                  eq(heartbeatRuns.companyId, issue.companyId),
                  inArray(heartbeatRuns.id, authoringRunIds),
                ),
              )
              .then((rows) => rows);
            for (const authoringRun of authoringRuns) {
              owningAgentByRunId.set(authoringRun.id, authoringRun.agentId);
            }
          }
          deferredCommentWakeIsSelfAuthored =
            deferredComments.length > 0 &&
            deferredComments.every((comment) => {
              if (comment.createdByRunId === run.id) return true;
              // A comment by the agent that created (delegated) the task is
              // its own write-up for reopen purposes: it never revives the
              // card it delegated and closed.
              if (typeof comment.authorAgentId === "string" && comment.authorAgentId.length > 0
                && issueCreatedByAgentId && comment.authorAgentId === issueCreatedByAgentId) return true;
              if (!assigneeAgentId) return false;
              if (typeof comment.authorAgentId === "string" && comment.authorAgentId.length > 0) {
                return comment.authorAgentId === assigneeAgentId;
              }
              const owningAgentId = comment.createdByRunId
                ? (owningAgentByRunId.get(comment.createdByRunId) ?? null)
                : null;
              return owningAgentId !== null && owningAgentId === assigneeAgentId;
            });
        }
        // Owed-answer adjudication (upstream wake-queue promoteDeferredWake,
        // ported to this in-file release per the D9 note in heartbeat.ts): a
        // person's answer saved while the task was still open is owed input and
        // promotes below; one saved only after completion is stale, and one
        // whose unresolved blockers forbid in_progress cannot continue. Both
        // stale forms cancel the wake here so no run is created for the start
        // gate to drop.
        let owedAnswerDelivered = false;
        if (
          (issue.status === "done" || issue.status === "cancelled") &&
          deferredCommentIds.length === 0 &&
          deferred.agentId === issue.assigneeAgentId &&
          deferred.requestedByActorType === "user" &&
          hasInteractionContinuationWakeContext(deferredContextSeed)
        ) {
          let owedAnswer: "deliver" | "blocked" | null = null;
          if (issue.status === "done") {
            const response = await readQueuedInteractionResponse(txDb, issue.companyId, issue.id, deferred.payload);
            if (response && !response.toolActionOutcome && response.comment.authorUserId) {
              const answeredAt = new Date(response.comment.createdAt);
              if (!issue.completedAt || answeredAt.getTime() <= issue.completedAt.getTime()) {
                const readiness = (await issuesSvc.listDependencyReadiness(issue.companyId, [issue.id], tx)).get(issue.id);
                owedAnswer = (readiness?.unresolvedBlockerIssueIds.length ?? 0) > 0 ? "blocked" : "deliver";
              }
            }
          }
          if (owedAnswer !== "deliver") {
            await tx
              .update(agentWakeupRequests)
              .set({
                status: "cancelled",
                finishedAt: new Date(),
                error: owedAnswer === "blocked"
                  ? "Queued answer cannot continue a task with unresolved blockers"
                  : "Deferred execution wake no longer applies to a terminal task",
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(agentWakeupRequests.id, deferred.id),
                  eq(agentWakeupRequests.status, "deferred_issue_execution"),
                ),
              );
            continue;
          }
          owedAnswerDelivered = true;
        }

        // Only human/comment-reopen interactions should revive completed issues;
        // system follow-ups such as retry or cleanup wakes must not reopen closed work.
        // Upstream f1d57863d (#13404) adds one more revival and slice 2d adopts it
        // verbatim: live, non-self agent feedback carrying an explicit resume intent,
        // on a DONE card the waking agent still owns. It cannot revive a `cancelled`
        // card, and the outer `!deferredCommentWakeIsSelfAuthored` keeps it clear of
        // SUP-14913 (a self write-up never reopens). Ported here rather than onto
        // modules/wake-queue because D9 keeps the module release dormant.
        const shouldReopenDeferredCommentWake =
          deferredCommentIds.length > 0 &&
          !deferredCommentWakeIsSelfAuthored &&
          (issue.status === "done" || issue.status === "cancelled") &&
          (deferred.requestedByActorType === "user" ||
            deferredWakeReason === "issue_reopened_via_comment" ||
            (issue.status === "done" &&
              deferred.agentId === issue.assigneeAgentId &&
              deferred.requestedByActorType === "agent" &&
              deferredContextSeed.resumeIntent === true &&
              queuedCommentIds.length > 0));
        let reopenedActivity: LogActivityInput | null = null;

        if (shouldReopenDeferredCommentWake) {
          const reopenedFromStatus = issue.status;
          const reopenedIssue = await issuesSvc.update(
            issue.id,
            {
              status: "todo",
              executionState: null,
            },
            tx,
          );
          if (reopenedIssue) {
            issue = {
              ...issue,
              identifier: reopenedIssue.identifier,
              status: reopenedIssue.status,
              executionRunId: reopenedIssue.executionRunId,
            };
            if (!readNonEmptyString(promotedContextSeed.reopenedFrom)) {
              promotedContextSeed.reopenedFrom = reopenedFromStatus;
            }
            reopenedActivity = {
              companyId: issue.companyId,
              actorType: "system",
              actorId: "heartbeat",
              agentId: deferred.agentId,
              runId: run.id,
              action: "issue.updated",
              entityType: "issue",
              entityId: issue.id,
              details: {
                status: "todo",
                reopened: true,
                reopenedFrom: reopenedFromStatus,
                source: "deferred_comment_wake",
                identifier: issue.identifier,
              },
            };
          }
        }

        // The fork promotes deferred comment wakes onto closed cards (the
        // SUP-14913 delivery guarantee), so a terminal card alone never
        // cancels here. The one exception: unresolved blockers forbid the
        // in_progress a continuation needs, so the promoted run could only
        // fail at setup; cancel the wake instead of creating that run.
        const terminalWakeReason =
          readNonEmptyString(deferredContextSeed.wakeReason) ?? readNonEmptyString(deferred.reason);
        const terminalWakeIsCommentOnly =
          !terminalWakeReason ||
          terminalWakeReason === "issue_commented" ||
          terminalWakeReason === "issue_reopened_via_comment" ||
          terminalWakeReason === "issue_comment_mentioned";
        const terminalContinuationBlocked =
          (issue.status === "done" || issue.status === "cancelled") &&
          deferred.agentId === issue.assigneeAgentId &&
          !shouldReopenDeferredCommentWake &&
          !owedAnswerDelivered &&
          (terminalWakeIsCommentOnly || hasInteractionContinuationWakeContext(deferredContextSeed)) &&
          ((await issuesSvc.listDependencyReadiness(issue.companyId, [issue.id], tx)).get(issue.id)?.unresolvedBlockerIssueIds.length ?? 0) > 0;
        if (terminalContinuationBlocked) {
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "cancelled",
              finishedAt: new Date(),
              error: "Deferred execution wake no longer applies to a terminal task",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(agentWakeupRequests.id, deferred.id),
                eq(agentWakeupRequests.status, "deferred_issue_execution"),
              ),
            );
          continue;
        }

        // Upstream's terminal gate for non-comment wakes: a dependency or
        // system wake with no saved comments and no interaction continuation
        // cannot revive a terminal task. Cancel it here instead of creating
        // a run the start gate would only cancel, marking the receipt skipped.
        if (
          (issue.status === "done" || issue.status === "cancelled") &&
          deferred.agentId === issue.assigneeAgentId &&
          !shouldReopenDeferredCommentWake &&
          !owedAnswerDelivered &&
          deferredCommentIds.length === 0 &&
          queuedCommentIds.length === 0 &&
          !hasInteractionContinuationWakeContext(deferredContextSeed)
        ) {
          await tx
            .update(agentWakeupRequests)
            .set({
              status: "cancelled",
              finishedAt: new Date(),
              error: "Deferred execution wake no longer applies to a terminal task",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(agentWakeupRequests.id, deferred.id),
                eq(agentWakeupRequests.status, "deferred_issue_execution"),
              ),
            );
          continue;
        }

        const promotedReason =
          readNonEmptyString(deferred.reason) ?? "issue_execution_promoted";
        const promotedSource =
          (readNonEmptyString(deferred.source) as WakeupOptions["source"]) ??
          "automation";
        const promotedTriggerDetail =
          (readNonEmptyString(
            deferred.triggerDetail,
          ) as WakeupOptions["triggerDetail"]) ?? null;
        const promotedPayload = deferredPayload;
        delete promotedPayload[DEFERRED_WAKE_CONTEXT_KEY];

        const {
          contextSnapshot: promotedContextSnapshot,
          taskKey: promotedTaskKey,
        } = enrichWakeContextSnapshot({
          contextSnapshot: promotedContextSeed,
          reason: promotedReason,
          source: promotedSource,
          triggerDetail: promotedTriggerDetail,
          payload: promotedPayload,
        });

        const sessionBefore =
          readNonEmptyString(promotedContextSnapshot.resumeSessionDisplayId) ??
          (await resolveSessionBeforeForWakeup(deferredAgent, promotedTaskKey, txDb));
        const promotedContinuationAttempt = readContinuationAttempt(
          promotedContextSnapshot.livenessContinuationAttempt,
        );
        const promotedResponsibleUserId =
          await resolveResponsibleUserIdForRunSeed({
            companyId: deferredAgent.companyId,
            contextSnapshot: promotedContextSnapshot,
            issueContext: issue,
            routineEnvContext: await getRoutineEnvForExecutionIssue(
              deferredAgent.companyId,
              issue,
              txDb,
            ),
            requestedByActorType: deferred.requestedByActorType as
              "user" | "agent" | "system" | null,
            requestedByActorId: deferred.requestedByActorId,
            source: promotedSource,
            triggerDetail: promotedTriggerDetail,
            // Ordinary admission omits the departing run's user. Passing it
            // here made every promoted successor execute as that user instead
            // of the card's responsible user.
            executor: txDb,
          });
        if (!promotedResponsibleUserId) {
          throw new HttpError(
            422,
            "Unable to resolve responsible user for promoted heartbeat run",
            {
              code: "responsible_user_unresolved",
              runId: run.id,
              agentId: deferredAgent.id,
              companyId: deferredAgent.companyId,
              issueId: issue.id,
              wakeReason: readNonEmptyString(
                promotedContextSnapshot.wakeReason,
              ),
            },
          );
        }
        const now = new Date();
        const newRun = await lockIssueForLiveRunInsert(tx, issue.companyId, issue.id, (issueLock) => insertLiveRun(tx, { kind: "issue-lock", token: issueLock }, {
            companyId: deferredAgent.companyId,
            agentId: deferredAgent.id,
            invocationSource: promotedSource,
            triggerDetail: promotedTriggerDetail,
            status: "queued",
            wakeupRequestId: deferred.id,
            contextSnapshot: promotedContextSnapshot,
            responsibleUserId: promotedResponsibleUserId,
            sessionIdBefore: sessionBefore,
            continuationAttempt: promotedContinuationAttempt,
        }));

        await tx
          .update(agentWakeupRequests)
          .set({
            status: "queued",
            reason: "issue_execution_promoted",
            runId: newRun.id,
            claimedAt: null,
            finishedAt: null,
            error: null,
            updatedAt: now,
          })
          .where(eq(agentWakeupRequests.id, deferred.id));

        // Promotion rewrites this wake's reason; transfer the committer
        // wake's run binding to the promoted run so native-review provenance
        // survives the promotion.
        await bindNativeReviewCommitterWakeToRun(txDb, {
          companyId: deferredAgent.companyId,
          issueId: issue.id,
          runId: newRun.id,
          contextSnapshot: promotedContextSnapshot,
          wake: {
            id: deferred.id,
            idempotencyKey: deferred.idempotencyKey,
            requestedByActorType: deferred.requestedByActorType,
            requestedByActorId: deferred.requestedByActorId,
          },
        });

        await tx
          .update(issues)
          .set({
            executionRunId: newRun.id,
            executionAgentNameKey: normalizeAgentNameKey(deferredAgent.name),
            executionLockedAt: now,
            updatedAt: now,
          })
          // Promoted mention wakes are issue-scoped, not issue ownership transfers.
          .where(
            and(
              eq(issues.id, issue.id),
              eq(issues.assigneeAgentId, deferredAgent.id),
            ),
          );

        return {
          kind: "promoted" as const,
          run: newRun,
          reopenedActivity,
        };
      }

      // A same-agent wake held for the post-cleanup settle is this task's next turn, as a
      // promoted run would be, so it replaces immediate recovery. Another agent's deferred
      // wake does not.
      if (promotionOnly || deferredHeldForExecutionOwner) return { kind: "released" as const };

      // A failed saved board-message Retry is chat-owned like the message it replays, but
      // its wake is a task_retry receipt the chat-action lookup cannot see. Upstream blocks
      // it on the first failure because `setup_failed` is non-retryable there; the fork keeps
      // its bounded setup_failed retry for every other run. Replaying the saved message
      // through generic recovery would bypass its retry authority, and a recovery action would
      // supersede the failed run the board's next Retry must observe, so release and do nothing.
      if (
        parseObject(run.contextSnapshot).boardMessageRetry === true &&
        (run.status === "failed" || run.status === "timed_out" || run.status === "cancelled")
      ) {
        return { kind: "released" as const };
      }

      const findExistingExecutionPath = (agentId?: string | null) =>
        tx
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, issue.companyId),
              inArray(heartbeatRuns.status, [
                ...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES,
              ]),
              sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
              sql`${heartbeatRuns.id} <> ${run.id}`,
              agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);

      const issueHasPersistedMonitor = Boolean(issue.monitorNextCheckAt);
      const findExplicitBlockerPath = () =>
        tx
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
          .then((rows) => rows[0] ?? null);
      // Proof that the reviewer was alive during this run: it left a comment on the issue.
      // Keyed on createdByRunId so an older comment from a previous wake cannot pass.
      const findReviewParticipantProofOfLifeComment = () =>
        tx
          .select({ id: issueComments.id })
          .from(issueComments)
          .where(
            and(
              eq(issueComments.companyId, issue.companyId),
              eq(issueComments.issueId, issue.id),
              eq(issueComments.createdByRunId, run.id),
              isNull(issueComments.deletedAt),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
      // Issue-scoped rather than stage-scoped on purpose: recovery runs from an earlier
      // review round still count, so a repeatedly-deferring reviewer escalates sooner
      // rather than later. Erring toward escalation keeps the dead-reviewer case intact.
      const countTerminalReviewParticipantRecoveryRuns = () =>
        tx
          .select({ count: sql<number>`count(*)::int` })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, run.agentId),
              inArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES]),
              sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
              sql`${heartbeatRuns.contextSnapshot} ->> 'retryReason' = ${EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON}`,
            ),
          )
          .then((rows) => rows[0]?.count ?? 0);
      // SUP-16813: terminal recovery retries reaped a pre-launch allocation failure code.
      // A pre-launch retry is not a spent attempt, so it re-dispatches the reviewer; this
      // count bounds that re-dispatch (the current run is included, matching
      // countTerminalReviewParticipantRecoveryRuns above).
      const countPreLaunchAllocationReviewRecoveryRuns = () =>
        tx
          .select({ count: sql<number>`count(*)::int` })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.agentId, run.agentId),
              inArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES]),
              inArray(heartbeatRuns.errorCode, [
                ...PRE_LAUNCH_ALLOCATION_FAILURE_CODES,
              ]),
              sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
              sql`${heartbeatRuns.contextSnapshot} ->> 'retryReason' = ${EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON}`,
            ),
          )
          .then((rows) => rows[0]?.count ?? 0);
      const executionState = parseIssueExecutionState(issue.executionState);
      const currentParticipant =
        executionState?.status === "pending"
          ? executionState.currentParticipant
          : null;
      // Upstream (wake-queue release): an in_review conversation waiting on its user owns the
      // next turn, so no immediate or review-participant recovery is queued for it.
      if (
        !options.suppressImmediateRecovery &&
        issue.conversationAgentId && issue.conversationUserId &&
        issue.conversationState === "waiting" && issue.status === "in_review"
      ) {
        options = { ...options, suppressImmediateRecovery: true };
      }
      const issueNeedsReviewParticipantRecovery =
        issue.status === "in_review" &&
        !issue.assigneeUserId &&
        currentParticipant?.type === "agent" &&
        currentParticipant.agentId === run.agentId &&
        isExecutionReviewParticipantRecoveryEligibleRun(run) &&
        HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
          run.status as (typeof HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
        ) &&
        !(recoveryAgent && isExternalPullAgent(recoveryAgent));

      if (issueNeedsReviewParticipantRecovery) {
        const existingReviewParticipantExecutionPath =
          await findExistingExecutionPath(currentParticipant.agentId);
        if (
          options.suppressImmediateRecovery ||
          existingReviewParticipantExecutionPath ||
          issueHasPersistedMonitor ||
          // A held review child gated on a pending board interaction whose continuationPolicy
          // wakes the assignee has a durable, self-resolving wake path. Parking it `blocked`
          // with an empty blocker set is exactly the state the zero-blocker heal
          // (reconcileBlockedWithoutBlockers) is forbidden to touch, so both sweeps must use
          // the same liveness predicate and release rather than block (SUP-15237).
          (await hasPendingWakeInteraction(txDb, issue.companyId, issue.id)) ||
          await isAutomaticRecoverySuppressedByPauseHold(txDb, issue.companyId, issue.id, txTreeControlSvc)
        ) {
          return { kind: "released" as const };
        }

        if (issue.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery) {
          return {
            kind: "blocked_recovery_in_place" as const,
            issue,
            previousStatus: issue.status,
          };
        }

        // A participant run that finished cleanly AND left a comment on the issue is proof
        // of life: the reviewer evaluated the stage and deliberately withheld a decision
        // this wake (e.g. a doctrine staleness self-gate). That is a healthy reviewer, not
        // a dead execution path, so re-arm the stage instead of blocking the issue and
        // opening a recovery action naming the reviewer as its own recovery owner.
        // A reviewer that never ran, was not invokable, crashed, or produced nothing still
        // escalates: no clean terminal status or no comment means no proof of life.
        // SUP-16646: exclude a retry reaped a pre-launch allocation failure code
        // (`dispatch_unlaunched`, `workspace_validation_failed`, `configuration_incomplete`;
        // widened by SUP-16813) - it never acquired a lease, so it must not spend the
        // participant's one retry. See `isSpentReviewParticipantRecoveryAttempt`.
        const reviewRecoveryAlreadyAttempted =
          isSpentReviewParticipantRecoveryAttempt(run);
        const reviewParticipantDeferred =
          reviewRecoveryAlreadyAttempted &&
          Boolean(recoveryAgent) &&
          Boolean(recoveryAgentInvokable) &&
          run.status === "succeeded" &&
          !readNonEmptyString(run.errorCode) &&
          Boolean(await findReviewParticipantProofOfLifeComment());
        const reviewDeferralRetriesExhausted =
          reviewParticipantDeferred &&
          (await countTerminalReviewParticipantRecoveryRuns()) >=
            EXECUTION_REVIEW_PARTICIPANT_DEFERRAL_RETRY_LIMIT;
        // SUP-16813: a pre-launch allocation failure is not a spent attempt, so it
        // re-dispatches the reviewer. Once the excluded-code re-dispatch count reaches the
        // cap, block anyway so a persistently-failing workspace cannot livelock the card.
        const reviewPreLaunchRetriesExhausted =
          isNeverLaunchedDispatchRun(run) &&
          (await countPreLaunchAllocationReviewRecoveryRuns()) >=
            EXECUTION_REVIEW_PARTICIPANT_PRE_LAUNCH_RETRY_LIMIT;

        const shouldBlockReviewRecovery = shouldBlockReviewParticipantRecovery({
          recoveryAgentPresent: Boolean(recoveryAgent),
          recoveryAgentInvokable: Boolean(recoveryAgentInvokable),
          reviewRecoveryAlreadyAttempted,
          reviewParticipantDeferred,
          reviewDeferralRetriesExhausted,
          reviewPreLaunchRetriesExhausted,
        });
        if (!recoveryAgent || shouldBlockReviewRecovery) {
          return {
            kind: "blocked" as const,
            issue,
            previousStatus: issue.status,
            notice: buildExecutionReviewParticipantRecoveryNoticeSeedForRun({
              latestRun: run,
              deferralRetriesExhausted: reviewDeferralRetriesExhausted,
              preLaunchRetriesExhausted: reviewPreLaunchRetriesExhausted,
              gateWaiting: isGateWaitingCard(issue.kvLabels as Record<string, string> | null),
            }),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE,
          };
        }

        if (await requestsConversationRetry()) {
          return { kind: "conversation_retry_requested" as const, reviewParticipant: true };
        }

        const now = new Date();
        const wakeupRequest = await tx
          .insert(agentWakeupRequests)
          .values({
            companyId: issue.companyId,
            agentId: recoveryAgent.id,
            source: "automation",
            triggerDetail: "system",
            reason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON,
            payload: withRecoveryContext(
              {
                issueId: issue.id,
                retryOfRunId: run.id,
                retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
                currentStageId: executionState?.currentStageId ?? null,
                currentStageType: executionState?.currentStageType ?? null,
              },
              "normal_model",
            ),
            status: "queued",
            requestedByActorType: "system",
            requestedByActorId: null,
            updatedAt: now,
          })
          .returning()
          .then((rows) => rows[0]);

        const queuedRun = await lockIssueForLiveRunInsert(tx, issue.companyId, issue.id, (issueLock) => insertLiveRun(tx, { kind: "issue-lock", token: issueLock }, {
            companyId: issue.companyId,
            agentId: recoveryAgent.id,
            invocationSource: "automation",
            triggerDetail: "system",
            status: "queued",
            wakeupRequestId: wakeupRequest.id,
            contextSnapshot: withRecoveryContext(
              {
                issueId: issue.id,
                taskId: issue.id,
                wakeReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON,
                retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
                source: "issue.execution_review_recovery",
                retryOfRunId: run.id,
                currentStageId: executionState?.currentStageId ?? null,
                currentStageType: executionState?.currentStageType ?? null,
                reviewRecoveryInstruction: reviewRecoveryInstruction(issue.kvLabels as Record<string, string> | null),
              },
              "normal_model",
            ),
            sessionIdBefore: recoverySessionBefore,
            retryOfRunId: run.id,
            updatedAt: now,
        }));

        await tx
          .update(agentWakeupRequests)
          .set({
            runId: queuedRun.id,
            updatedAt: now,
          })
          .where(eq(agentWakeupRequests.id, wakeupRequest.id));

        const executionHolder = await findLiveIssueExecutionHolder(txDb, issue.companyId, issue.id);
        const runningHolder = executionHolder?.status === "running" ? executionHolder : null;

        await tx
          .update(issues)
          .set({
            executionRunId: runningHolder?.runId ?? queuedRun.id,
            executionAgentNameKey: runningHolder ? null : recoveryAgentNameKey,
            executionLockedAt: runningHolder?.startedAt ?? now,
            updatedAt: now,
          })
          .where(eq(issues.id, issue.id));

        return {
          kind: "queued_recovery" as const,
          run: queuedRun,
        };
      }

      const issueNeedsImmediateRecovery =
        (issue.status === "todo" || issue.status === "in_progress") &&
        !issue.assigneeUserId &&
        !issue.hiddenAt &&
        issue.assigneeAgentId === run.agentId &&
        (run.status === "failed" || run.status === "timed_out" || run.status === "cancelled") &&
        !(recoveryAgent && isExternalPullAgent(recoveryAgent));

      if (
        readNonEmptyString(parseObject(run.contextSnapshot).retryReason) ===
        ISSUE_DISPOSITION_REPAIR_RETRY_REASON
      ) {
        return { kind: "released" as const };
      }

      if (!issueNeedsImmediateRecovery) {
        return { kind: "released" as const };
      }
      if (options.suppressImmediateRecovery) {
        return { kind: "released" as const };
      }

      const existingExecutionPath = await findExistingExecutionPath();
      if (
        existingExecutionPath ||
        issueHasPersistedMonitor ||
        (await findExplicitBlockerPath())
      ) {
        return { kind: "released" as const };
      }

      if (
        await isAutomaticRecoverySuppressedByPauseHold(
          txDb,
          issue.companyId,
          issue.id,
          txTreeControlSvc,
        )
      ) {
        return { kind: "released" as const };
      }

      if (issue.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery) {
        return {
          kind: "blocked_recovery_in_place" as const,
          issue,
          previousStatus: issue.status,
        };
      }

      // Fold 2c / Q2 fence 2 (see the chat-ownership note before deferred promotion above):
      // computed only after the same exits upstream checks first.
      const chatOwnedRecoverySource = Boolean(await findChatOwnedRecoverySource());
      const shouldBlockImmediately =
        !recoveryAgentInvokable ||
        !recoveryAgent ||
        isWorkspaceValidationFailedRun(run) ||
        isConfigurationIncompleteFailedRun(run) ||
        isOpenCodeDatabaseGrowthLimitFailedRun(run) ||
        // Fold 2d: setup already owns the bounded durable retry budget for every
        // workspace_git_scan_* failure, so generic immediate recovery must not queue a
        // run for one -- it would retry a permanent scan failure, or give an exhausted
        // transient chain a fresh budget. Upstream refuses all five on the first failure
        // via isImmediateRecoverySourceBlocked -> classifyContinuationFailure; the scan
        // codes are absent from NON_RETRYABLE_PREFLIGHT_FAILURE_CODES on purpose (see the
        // D12/SUP-15589 note above PRE_ADAPTER_SETUP_FAILURE_CODES), so they get their own
        // disjunct rather than widening that set.
        isWorkspaceGitScanFailureCode(run.errorCode) ||
        // Same ownership for upstream's other pre-dispatch preparation codes (remote
        // workspace prepare/restore, reusable sandbox resume, plugin worker unavailable,
        // environment provider unavailable, runner revision mismatch): setup schedules
        // their bounded retry, which is an existing execution path, so this disjunct is
        // reached only once that budget is exhausted or the retry was refused. Upstream
        // lists them as non-retryable continuation failures (classifyContinuationFailure).
        isTransientWorkspacePreparationCode(run.errorCode) ||
        // Fold 2c / D12: first-strike (upstream sourceRequiresExplicitRecovery). Deliberately
        // placed after the suppress / existing-path / monitor / blocker / pause-hold /
        // stranded-origin exits above, which is upstream's evaluation order.
        nonRetryablePreflightFailure ||
        // A genuine repository catalog denial is recorded as setup_failed but
        // is structurally refused (upstream's wake-queue predicate blocks it
        // first-strike): it must not queue a generic assignment-recovery
        // successor. Generic pre-adapter setup failures keep the fork's
        // SUP-15589 bound instead (one queued immediate recovery).
        run.errorCode === "repository_catalog_unavailable" ||
        (run.error?.startsWith("Repository access is no longer available") ?? false) ||
        // Fold 2c / Q2: upstream's chat-owner disjunct of the same predicate. Its
        // chat_failed_run_retry_not_authorized disjunct is already in the D12 code set.
        chatOwnedRecoverySource ||
        preAdapterSetupLoopBounded ||
        didAutomaticRecoveryFail(run, issue.status === "todo" ? "assignment_recovery" : "issue_continuation_needed");
      if (shouldBlockImmediately) {
        const workspaceValidationFailure = isWorkspaceValidationFailedRun(run);
        const configurationIncompleteFailure = isConfigurationIncompleteFailedRun(run);
        const databaseGrowthLimitFailure = isOpenCodeDatabaseGrowthLimitFailedRun(run);
        // FOLD 2c: upstream #12957 made this seed payload-aware so a not-ready
        // sandbox-provider plugin is named in the board notice instead of the
        // generic secret/env-binding wording. The argument was added to the
        // builder and is passed by the dormant wake-queue glue
        // (`buildStrandedRecoveryNoticeForKind`, ~:10231), but this LIVE call
        // site -- the one the fork actually runs -- was left calling it with no
        // argument, so the new branch could never be reached. Feed it the same
        // payload the dormant half does. Every other `configuration_incomplete`
        // reason still falls through to the fork's secret-binding copy.
        const configurationIncompletePayload = parseObject(
          parseObject(run.resultJson).configurationIncomplete,
        );
        const notice = workspaceValidationFailure
          ? buildWorkspaceValidationRecoveryNoticeSeedForRun({ latestRun: run })
          : configurationIncompleteFailure
            ? buildConfigurationIncompleteRecoveryNoticeSeed(
                Object.keys(configurationIncompletePayload).length > 0
                  ? configurationIncompletePayload
                  : null,
              )
            : databaseGrowthLimitFailure
              ? buildOpenCodeDatabaseGrowthLimitRecoveryNoticeSeed()
              : buildImmediateExecutionPathRecoveryNoticeSeed({
                  status: issue.status as "todo" | "in_progress",
                });
        return {
          kind: "blocked" as const,
          issue,
          previousStatus: issue.status,
          notice,
          recoveryCause: workspaceValidationFailure
            ? WORKSPACE_VALIDATION_RECOVERY_CAUSE
            : configurationIncompleteFailure
              ? CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE
              : databaseGrowthLimitFailure
                ? OPENCODE_DB_GROWTH_LIMIT_RECOVERY_CAUSE
                : undefined,
        };
      }

      if (await requestsConversationRetry(issue.id)) {
        return { kind: "conversation_retry_requested" as const, reviewParticipant: false };
      }

      const retryReason =
        issue.status === "todo"
          ? "assignment_recovery"
          : "issue_continuation_needed";
      const recoveryReason =
        issue.status === "todo"
          ? "issue_assignment_recovery"
          : "issue_continuation_needed";
      const recoverySource =
        issue.status === "todo"
          ? "issue.assignment_recovery"
          : "issue.continuation_recovery";
      const now = new Date();
      const recoveryContextSnapshot = withRecoveryContext(
        {
          issueId: issue.id,
          taskId: issue.id,
          wakeReason: recoveryReason,
          retryReason,
          source: recoverySource,
          retryOfRunId: run.id,
        },
        "normal_model",
      );
      const responsibleUserId = await resolveResponsibleUserIdForRunSeed({
        companyId: issue.companyId,
        contextSnapshot: recoveryContextSnapshot,
        issueContext: issue,
        routineEnvContext: await getRoutineEnvForExecutionIssue(
          issue.companyId,
          issue,
          txDb,
        ),
        requestedByActorType: "system",
        requestedByActorId: null,
        source: "automation",
        triggerDetail: "system",
        existingRunResponsibleUserId: run.responsibleUserId,
        executor: txDb,
      });
      if (!responsibleUserId) {
        // No user can be made responsible (a company with no members):
        // release the issue without queueing a recovery run instead of
        // failing the whole release — background sweeps terminalize
        // orphaned runs for such companies too, and the release writes
        // above must not roll back with the promotion.
        const executionHolder = await findLiveIssueExecutionHolder(txDb, issue.companyId, issue.id);
        const runningHolder = executionHolder?.status === "running" ? executionHolder : null;
        await tx
          .update(issues)
          .set({
            executionRunId: runningHolder?.runId ?? null,
            executionAgentNameKey: runningHolder ? null : recoveryAgentNameKey,
            executionLockedAt: runningHolder?.startedAt ?? null,
            updatedAt: now,
          })
          .where(eq(issues.id, issue.id));
        return { kind: "queued_recovery" as const, run: null };
      }
      const wakeupRequest = await tx
        .insert(agentWakeupRequests)
        .values({
          companyId: issue.companyId,
          agentId: recoveryAgent.id,
          source: "automation",
          triggerDetail: "system",
          reason: recoveryReason,
          payload: withRecoveryContext(
            {
              issueId: issue.id,
              retryOfRunId: run.id,
            },
            "normal_model",
          ),
          status: "queued",
          requestedByActorType: "system",
          requestedByActorId: null,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]);

      const queuedRun = await lockIssueForLiveRunInsert(tx, issue.companyId, issue.id, (issueLock) => insertLiveRun(tx, { kind: "issue-lock", token: issueLock }, {
          companyId: issue.companyId,
          agentId: recoveryAgent.id,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "queued",
          wakeupRequestId: wakeupRequest.id,
          contextSnapshot: recoveryContextSnapshot,
          responsibleUserId,
          sessionIdBefore: recoverySessionBefore,
          retryOfRunId: run.id,
          updatedAt: now,
      }));

      await tx
        .update(agentWakeupRequests)
        .set({
          runId: queuedRun.id,
          updatedAt: now,
        })
        .where(eq(agentWakeupRequests.id, wakeupRequest.id));

      const executionHolder = await findLiveIssueExecutionHolder(txDb, issue.companyId, issue.id);
      const runningHolder = executionHolder?.status === "running" ? executionHolder : null;

      await tx
        .update(issues)
        .set({
          executionRunId: runningHolder?.runId ?? queuedRun.id,
          executionAgentNameKey: runningHolder ? null : recoveryAgentNameKey,
          executionLockedAt: runningHolder?.startedAt ?? now,
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id));

      return {
        kind: "queued_recovery" as const,
        run: queuedRun,
      };
    });
    // A deadlock victim rolls back whole, so a promotion-only visit can run again.
    // Without this the sibling recursion below only logs the error and the
    // released card's held wake stays deferred.
    const promotionResult = await (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await releaseTransaction();
        } catch (error) {
          const value = parseObject(error);
          const deadlock = value.code === "40P01" || parseObject(value.cause).code === "40P01";
          if (!promotionOnly || !deadlock || attempt >= 2) throw error;
          await delay(25 * (attempt + 1));
        }
      }
    })();
    if (siblingIssueIds) {
      const siblingOptions = { suppressImmediateRecovery: true };
      for (const issueId of siblingIssueIds) {
        try {
          await releaseIssueExecutionAndPromote(run, siblingOptions, issueId);
        } catch (err) {
          logger.error({ err, runId: run.id, issueId }, "failed to promote released sibling issue execution");
        }
      }
    }
    // SUP-20121: an issue-less run also owns cards it created or self-assigned.
    // A status write by that run clears their lock, so the release above never
    // visits them; promote the wakes that were held behind the run here.
    if (!promotionOnly && !contextIssueId) {
      const linkedIssueIds = await listUnlockedIssuesWithDeferredWakesForRun(db, {
        companyId: run.companyId,
        runId: run.id,
        agentId: run.agentId,
      }).catch((err) => {
        logger.error({ err, runId: run.id }, "failed to list cards held behind a finished run");
        return [] as string[];
      });
      for (const issueId of linkedIssueIds) {
        try {
          await releaseIssueExecutionAndPromote(run, { suppressImmediateRecovery: true }, issueId);
        } catch (err) {
          logger.error({ err, runId: run.id, issueId }, "failed to promote wakes held behind a finished run");
        }
      }
    }
    if (!promotionOnly) {
      const [completed] = await releaseCompletedRunStatement(db).execute({
        runId: run.id,
        companyId: run.companyId,
      });
      const issueId = readNonEmptyString(completed?.contextIssueId)
        ?? readNonEmptyString(completed?.contextTaskId) ?? completed?.nativeIssueId;
      if (completed?.status === "succeeded" && issueId) {
        await settleSlackConversation(db, run.companyId, issueId).catch((err) => {
          logger.warn({ err, runId: run.id }, "Slack conversation settlement deferred to reconciliation");
        });
      }
    }

    // The release transaction above clears the execution/checkout locks, so the candidate row it
    // returned is stale. Recovery's escalation re-checks the row it is handed against the live one.
    const loadIssueForEscalation = (candidate: typeof issues.$inferSelect) =>
      db.select().from(issues)
        .where(and(eq(issues.companyId, candidate.companyId), eq(issues.id, candidate.id)))
        .limit(1).then((rows) => rows[0] ?? null);
    if (promotionResult?.kind === "conversation_retry_requested") {
      // Upstream applyWakeQueuePostCommitEffects: schedule from the persisted source row.
      const source = await getRun(run.id);
      const agent = source ? await getAgent(source.agentId) : null;
      if (source && agent && agent.companyId === source.companyId) {
        await scheduleBoundedRetryForRun(source, agent, promotionResult.reviewParticipant ? {
          retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
          wakeReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON,
        } : undefined);
      }
      return;
    }
    if (promotionResult?.kind === "blocked") {
      // Fold 2c / D12: a block produced by the first-strike disjunct is a refusal, not a
      // retry exhaustion. Keyed on recoveryCause as well as the code: the review-participant
      // and workspace/config blocks always set a cause and keep their SUP-15589 event.
      const firstStrikeRefusal =
        nonRetryablePreflightFailure && promotionResult.recoveryCause === undefined;
      if (firstStrikeRefusal) {
        // Deliberately NOT prefixed "Bounded retry exhausted": getRetryExhaustedReason
        // matches that prefix, and no retry happened here.
        await appendRunEvent(run, {
          eventType: "lifecycle",
          stream: "system",
          level: "warn",
          message: `Automatic re-dispatch refused: ${run.errorCode} is a non-retryable preflight failure`,
          payload: {
            issueId: contextIssueId,
            errorCode: run.errorCode,
          },
        });
      }
      if (preAdapterSetupLoopBounded && !firstStrikeRefusal) {
        // SUP-15589: record a non-null retryExhaustedReason (getRetryExhaustedReason
        // matches this lifecycle message) on the run whose re-dispatch was refused.
        await appendRunEvent(run, {
          eventType: "lifecycle",
          stream: "system",
          level: "warn",
          message: `Bounded retry exhausted after ${preAdapterSetupFailureStreak} consecutive pre-adapter setup failures on this issue; no further automatic re-dispatch will be queued`,
          payload: {
            issueId: contextIssueId,
            errorCode: run.errorCode,
            preAdapterSetupFailureStreak,
            maxAttempts: PRE_ADAPTER_SETUP_FAILURE_MAX_ATTEMPTS,
          },
        });

      }
      const freshIssue = await loadIssueForEscalation(promotionResult.issue);
      if (!freshIssue) return;
      await recovery.escalateStrandedAssignedIssue({
        issue: freshIssue,
        previousStatus: promotionResult.previousStatus as
          "todo" | "in_progress" | "in_review",
        latestRun: run,
        notice: promotionResult.notice,
        recoveryCause:
          promotionResult.recoveryCause === WORKSPACE_VALIDATION_RECOVERY_CAUSE
            ? WORKSPACE_VALIDATION_RECOVERY_CAUSE
            : promotionResult.recoveryCause ===
                CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE
              ? CONFIGURATION_INCOMPLETE_RECOVERY_CAUSE
              : promotionResult.recoveryCause ===
                  EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE
                ? EXECUTION_REVIEW_PARTICIPANT_RECOVERY_CAUSE
              : promotionResult.recoveryCause === OPENCODE_DB_GROWTH_LIMIT_RECOVERY_CAUSE
                ? OPENCODE_DB_GROWTH_LIMIT_RECOVERY_CAUSE
              : undefined,
      });
      return;
    }

    if (promotionResult?.kind === "blocked_recovery_in_place") {
      const freshIssue = await loadIssueForEscalation(promotionResult.issue);
      if (!freshIssue) return;
      await recovery.escalateStrandedRecoveryIssueInPlace({
        issue: freshIssue,
        previousStatus: promotionResult.previousStatus as
          "todo" | "in_progress" | "in_review",
        latestRun: run,
      });
      return;
    }

    const promotedRun = promotionResult?.run ?? null;
    if (!promotedRun) return;

    if (
      promotionResult?.kind === "promoted" &&
      promotionResult.reopenedActivity
    ) {
      await logActivity(db, promotionResult.reopenedActivity);
    }

    publishLiveEvent({
      companyId: promotedRun.companyId,
      type: "heartbeat.run.queued",
      payload: {
        runId: promotedRun.id,
        agentId: promotedRun.agentId,
        invocationSource: promotedRun.invocationSource,
        triggerDetail: promotedRun.triggerDetail,
        wakeupRequestId: promotedRun.wakeupRequestId,
      },
    });

    await startNextQueuedRunForAgent(promotedRun.agentId);
  }

  async function listProjectScopedRunIds(companyId: string, projectId: string, createdBefore?: Date, database: Db = db) {
    const runIssueId = sql<
      string | null
    >`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const effectiveProjectId = sql<
      string | null
    >`coalesce(${heartbeatRuns.contextSnapshot} ->> 'projectId', ${issues.projectId}::text)`;

    const rows = await database
      .selectDistinctOn([heartbeatRuns.id], { id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .leftJoin(
        issues,
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, textAsUuid(runIssueId)),
        ),
      )
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          createdBefore ? lt(heartbeatRuns.createdAt, createdBefore) : undefined,
          inArray(heartbeatRuns.status, [
            ...CANCELLABLE_HEARTBEAT_RUN_STATUSES,
          ]),
          sql`${effectiveProjectId} = ${projectId}`,
        ),
      );

    return rows.map((row) => row.id);
  }

  async function listProjectScopedWakeupIds(
    companyId: string,
    projectId: string,
    database: Db = db,
  ) {
    const wakeIssueId = sql<
      string | null
    >`${agentWakeupRequests.payload} ->> 'issueId'`;
    const effectiveProjectId = sql<
      string | null
    >`coalesce(${agentWakeupRequests.payload} ->> 'projectId', ${issues.projectId}::text)`;

    const rows = await database
      .selectDistinctOn([agentWakeupRequests.id], {
        id: agentWakeupRequests.id,
      })
      .from(agentWakeupRequests)
      .leftJoin(
        issues,
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, textAsUuid(wakeIssueId)),
        ),
      )
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution')`,
          sql`${agentWakeupRequests.runId} is null`,
          sql`${effectiveProjectId} = ${projectId}`,
        ),
      );

    return rows.map((row) => row.id);
  }

  async function cancelPendingWakeupsForBudgetScope(
    scope: BudgetEnforcementScope,
    tx: Db,
  ) {
    const now = new Date();
    let wakeupIds: string[] = [];

    if (scope.scopeType === "company") {
      wakeupIds = await tx
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, scope.companyId),
            sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution')`,
            sql`${agentWakeupRequests.runId} is null`,
          ),
        )
        .then((rows) => rows.map((row) => row.id));
    } else if (scope.scopeType === "agent") {
      wakeupIds = await tx
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, scope.companyId),
            eq(agentWakeupRequests.agentId, scope.scopeId),
            sql`${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution')`,
            sql`${agentWakeupRequests.runId} is null`,
          ),
        )
        .then((rows) => rows.map((row) => row.id));
    } else {
      wakeupIds = await listProjectScopedWakeupIds(
        scope.companyId,
        scope.scopeId,
        tx,
      );
    }

    if (wakeupIds.length === 0) return 0;

    await notifyChatInboundWakeNotices(tx, { companyId: scope.companyId });
    await tx
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: "Cancelled due to budget pause",
        updatedAt: now,
      })
      .where(and(
        inArray(agentWakeupRequests.id, wakeupIds),
        inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
        isNull(agentWakeupRequests.runId),
        scope.createdBefore ? lt(agentWakeupRequests.createdAt, scope.createdBefore) : undefined,
      ));

    return wakeupIds.length;
  }

  function cancellationTerminationGraceMs(
    configuredGraceSec: number,
    requestedGraceMs: number | undefined,
  ) {
    const configuredGraceMs = Math.max(1, configuredGraceSec) * 1000;
    if (requestedGraceMs === undefined || !Number.isFinite(requestedGraceMs)) {
      return configuredGraceMs;
    }
    return Math.max(100, Math.min(30_000, Math.trunc(requestedGraceMs)));
  }

  async function cancelRunInternal(
    runId: string,
    reason = "Cancelled by control plane",
    options: CancelRunOptions = {},
  ) {
    return cancelRun(runId, reason, options);
  }

  async function acknowledgeBudgetCancellation(run: typeof heartbeatRuns.$inferSelect, terminationProof?: string) {
    if (!parseObject(parseObject(run.resultJson?.startupCancellation).budgetEnforcement).scopeType) return;
    const acknowledged = await db.update(heartbeatRuns).set({ resultJson: sql`jsonb_set(${heartbeatRuns.resultJson},
      '{startupCancellation,budgetEnforcement}', ${heartbeatRuns.resultJson}->'startupCancellation'->'budgetEnforcement'
        || ${JSON.stringify({ deliveredAt: new Date().toISOString(), ...(terminationProof ? { terminationProof } : {}) })}::jsonb)` })
      .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id),
        pendingBudgetRunCancellationPredicate(),
        terminationProof ? and(eq(heartbeatRuns.status, run.status), eq(heartbeatRuns.nextEventSeq, run.nextEventSeq),
          sql`${heartbeatRuns.processPid} is not distinct from ${run.processPid}`,
          sql`${heartbeatRuns.processGroupId} is not distinct from ${run.processGroupId}`,
          sql`${heartbeatRuns.processStartedAt} is not distinct from ${run.processStartedAt?.toISOString() ?? null}::timestamptz`) : undefined,
      )).returning({ id: heartbeatRuns.id });
    if (terminationProof && !acknowledged.length)
      throw conflict("Execution evidence changed before acknowledging budget Stop", { runId: run.id });
  }

  function hasRecordedStopAcknowledgement(run: typeof heartbeatRuns.$inferSelect) {
    if (parseObject(run.resultJson?.executionCancellation).state === "acknowledged") return true;
    const intent = parseObject(run.resultJson?.nativeCancellation);
    return intent.schema === "paperclip.native-cancellation.v1" && intent.runId === run.id
      && intent.companyId === run.companyId && intent.issueId === run.nativeIssueId
      && intent.scope === "run" && intent.reasonCode === "cancellation_run_only"
      && intent.dispatchState === "acknowledged" && intent.dispatched === true
      && typeof intent.intentAuditId === "string" && typeof intent.acknowledgementAuditId === "string";
  }

  async function completedRunTerminationProof(run: typeof heartbeatRuns.$inferSelect): Promise<string | null> {
    // Logical completion can win the race with queued Stop delivery. It does
    // not prove a provider exited, and an in-process owner must still settle.
    if (!isHeartbeatRunTerminalStatus(run.status) || activeRunExecutions.has(run.id) ||
      runningProcesses.has(run.id) || adapterExecutionControls.has(run.id) || processRunCancellationSettlements.has(run.id)) return null;
    const leases = await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
    ));
    if (leases.some(lease => lease.provider !== "local"))
      return leases.every(hasRemoteTerminationReceipt) ? "provider_termination_receipt" : null;
    if (run.processPid || run.processGroupId || run.processStartedAt)
      return await recordedLocalExecutionStopped(db, run) ? "local_process_exit" : null;
    if (await readNativeLocalProcessStop(db, run.companyId, run.id)) return "local_process_stop_receipt";
    // Normal native finalization clears mutable process fields. Rebind the
    // latest server-owned launch identity before checking that exact local
    // process and group. Any newer start invalidates the older observation.
    const [identity] = await db.select({ eventType: heartbeatRunEvents.eventType, payload: heartbeatRunEvents.payload })
      .from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.companyId, run.companyId),
        eq(heartbeatRunEvents.runId, run.id), isNull(heartbeatRunEvents.sourceEventId),
        inArray(heartbeatRunEvents.eventType, [PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED, "native.local_process_stopped"])))
      .orderBy(desc(heartbeatRunEvents.seq)).limit(1);
    const recorded = identity?.payload;
    if (identity?.eventType !== PROCESS_IDENTITY_RECORDED || typeof recorded?.processPid !== "number" ||
      !Number.isSafeInteger(recorded.processPid) || recorded.processPid <= 1 ||
      (recorded.processGroupId !== null && (typeof recorded.processGroupId !== "number" ||
        !Number.isSafeInteger(recorded.processGroupId) || recorded.processGroupId <= 1)) ||
      typeof recorded.processStartedAt !== "string") return null;
    const processStartedAt = new Date(recorded.processStartedAt);
    if (Number.isNaN(processStartedAt.getTime())) return null;
    return await recordedLocalExecutionStopped(db, { ...run, processPid: recorded.processPid,
      processGroupId: recorded.processGroupId, processStartedAt }) ? "local_process_exit" : null;
  }

  function deliveredBudgetCancellationResult(run: typeof heartbeatRuns.$inferSelect, deliveredAt: Date) {
    const startup = parseObject(run.resultJson?.startupCancellation);
    const intent = parseObject(startup.budgetEnforcement);
    return intent.scopeType ? { startupCancellation: { ...startup,
      budgetEnforcement: { ...intent, deliveredAt: deliveredAt.toISOString() } } } : {};
  }

  async function settleStartupCleanup(run: { id: string; companyId: string }): Promise<boolean> {
    const scope = { companyId: run.companyId, runId: run.id };
    const requeue = await prepareNativeStartupRequeue(db, scope);
    if (requeue) {
      const refusal = await dependencies.scheduleBoundedRetry(run.id, { retryReason: INTERRUPTED_PREPARATION_RETRY_REASON,
        preserveWakeContext: true, forceFreshSession: requeue.forceFreshSession })
        .then(retry => retry.outcome === "scheduled" ? null : { outcome: retry.outcome }, (err: unknown) => {
          if (err instanceof HttpError && err.status < 500) return { err };
          throw err;
        });
      if (refusal) logger.warn({ runId: run.id, ...refusal }, "a startup that timed out could not be queued again");
    }
    return acknowledgeNativeStartupCleanup(db, scope);
  }

  async function releaseStartupCleanup(run: typeof heartbeatRuns.$inferSelect, reason: string): Promise<void> {
    await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: run.finishedAt ?? new Date(), error: reason });
    await releaseIssueExecutionAndPromote(run);
    await finalizeAgentStatus(run.agentId, "cancelled", undefined, { wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run) });
    await startNextQueuedRunForAgent(run.agentId);
  }

  async function cancelRun(
    runId: string,
    reason: string,
    options: CancelRunOptions,
    committedBudgetCancellation = false,
  ) {
    let run = await getRun(runId);
    if (!run) throw notFound("Heartbeat run not found");
    if (options.expectedStatus && run.status !== options.expectedStatus) return null;


    const attribution = {
      cancelledByActorType: options.resultJson?.cancelledByActorType,
      cancelledByUserId: options.resultJson?.cancelledByUserId,
    };
    const stopIssueId = run.nativeIssueId ?? run.issueId ?? (typeof run.contextSnapshot?.issueId === "string" ? run.contextSnapshot.issueId : null);
    const revokesTaskRunWrites = options.resultJson?.cancelledByActorType === "user" || options.errorCode === "issue_reassigned";
    let cancellationClaimed = false;
    let stopRetryClaimed = false;
    if (stopIssueId && revokesTaskRunWrites) {
      let taskRowLocked = false;
      const applyTaskWriteRevocation = () => db.transaction(async tx => {
        taskRowLocked = false;
        // As in legacy terminalization, wait at most 1s for the task row so a
        // board Stop never queues behind a slow task writer. Later locks keep
        // the transaction's previous timeout.
        const [settings] = await tx.execute(sql`select current_setting('lock_timeout') as lock_timeout`);
        await tx.execute(sql`select set_config('lock_timeout', '1000', true)`);
        await tx.select({ id: issues.id }).from(issues)
          .where(and(eq(issues.companyId, run!.companyId), eq(issues.id, stopIssueId))).for("update");
        taskRowLocked = true;
        await tx.execute(sql`select set_config('lock_timeout', ${String(settings.lock_timeout)}, true)`);
        const [current] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId),
          eq(heartbeatRuns.companyId, run!.companyId))).for("update");
        if (!current || (options.expectedStatus && current.status !== options.expectedStatus)) return false;
        run = current;
        if (options.cancellationRequestId) {
          run = await claimCancellationRequest(tx as unknown as Db, runId, run!.companyId, options.cancellationRequestId,
            options.cancellationRequestedByUserId ?? null);
          cancellationClaimed = true;
        }
        // Revoke the source's write authority under task -> run lock order
        // before waiting for process/native Stop.
        const currentRun = run!;
        const cancellableStatuses: string[] = options.expectedStatus ? [options.expectedStatus] : [...CANCELLABLE_HEARTBEAT_RUN_STATUSES];
        if (!options.expectedStatus && currentRun.runtimeMode === "native" && currentRun.status === "failed" && currentRun.nativeIssueId) {
          // Failed native runs may still own a retry. As in correlated Stop,
          // lock the coordinator NOWAIT so a coordinator-only writer wins
          // safely instead of deadlocking with its run-row claim.
          const [coordinator] = await tx.select().from(nativeRunFinalizations).where(and(
            eq(nativeRunFinalizations.runId, runId), eq(nativeRunFinalizations.companyId, currentRun.companyId),
            eq(nativeRunFinalizations.issueId, currentRun.nativeIssueId))).for("update", { noWait: true }).limit(1);
          stopRetryClaimed = nativeRetryCancellationEligible({ runId, companyId: currentRun.companyId,
            issueId: currentRun.nativeIssueId, resultJson: currentRun.resultJson, requestId: options.cancellationRequestId }, coordinator);
          if (stopRetryClaimed) cancellableStatuses.push("failed");
        }
        const requestedAt = new Date().toISOString();
        const guardedCancellation = options.expectedStatus ? {
          cancellation: (currentRun.resultJson?.startupCancellation ? readRunCancellation(currentRun.resultJson) : null)
            ?? requestedRunCancellation(options.resultJson ?? {}, reason),
          // Promotion must remain fenced after this transaction releases the
          // run lock, before the ordinary Stop path performs its settlement.
          startupCancellation: { requestedAt, beforeNativeSelection: currentRun.runtimeMode === "legacy" && !currentRun.runtimeModeResolvedAt
            && currentRun.executionStage === "preparing" && parseObject(currentRun.runnerProfileJson?.adapterDispatch).adapterType === "paperclip_runner" },
        } : {};
        await notifyScheduledRetryCancellation(tx, { companyId: run!.companyId, runId });
        const [fenced] = await tx.update(heartbeatRuns).set({
          resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
            ...attribution, executionCancellation: { state: "requested", requestedAt }, ...guardedCancellation,
          })}::jsonb`,
        }).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, run!.companyId),
          inArray(heartbeatRuns.status, cancellableStatuses))).returning();
        if (options.expectedStatus && !fenced) return false;
        if (fenced) run = fenced;
        return true;
      });
      let revocationApplied = false;
      for (let attempt = 0; ; attempt++) {
        const previousRun = run;
        try {
          revocationApplied = await applyTaskWriteRevocation();
          break;
        } catch (error) {
          const code = postgresErrorCode(error);
          const taskRowBusy = code === "55P03" && !taskRowLocked;
          if ((code !== "40P01" && !taskRowBusy) || attempt >= 2) {
            // The task row stayed locked through every attempt. Nothing was
            // committed, so the same Stop can be sent again.
            if (taskRowBusy) {
              throw conflict("The task is busy, so Stop could not finish. Try Stop again.", {
                code: "run_stop_busy", runId,
              });
            }
            rethrowNativeCancellationLockConflict(error);
          }
          // PostgreSQL aborted the entire transaction. Discard its local
          // receipts before re-reading current authority under fresh locks.
          // Provider Stop and publication happen only after this boundary.
          run = previousRun;
          cancellationClaimed = false;
          stopRetryClaimed = false;
          await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        }
      }
      if (!revocationApplied) return null;
    }
    if (options.cancellationRequestId && !cancellationClaimed) {
      run = await claimCancellationRequest(db, runId, run.companyId, options.cancellationRequestId, options.cancellationRequestedByUserId ?? null);
    }
    // The caller claim checked retry eligibility under both durable row locks.
    // This is only a cancellation candidate: dispatch rechecks the coordinator
    // under lock, and the final CAS requires its own unchanged acknowledged
    // retry fence. Re-reading only retryable_failure here would strand replay.
    const pendingNativeRetry =
      run.runtimeMode === "native" && run.status === "failed" && Boolean(run.nativeIssueId) && (
        stopRetryClaimed || Boolean(options.cancellationRequestId) || await db
          .select(nativeManualAdmissionOwnerColumns)
          .from(nativeRunFinalizations)
          .where(
            and(
              eq(nativeRunFinalizations.runId, run.id),
              eq(nativeRunFinalizations.companyId, run.companyId),
              eq(nativeRunFinalizations.issueId, run.nativeIssueId!),
            ),
          )
          .then(([coordinator]) => nativeRetryCancellationEligible({ runId: run!.id, companyId: run!.companyId,
            issueId: run!.nativeIssueId!, resultJson: run!.resultJson }, coordinator))
      );
    if (
      !pendingNativeRetry &&
      !CANCELLABLE_HEARTBEAT_RUN_STATUSES.includes(
        run.status as (typeof CANCELLABLE_HEARTBEAT_RUN_STATUSES)[number],
      )
    ) {
      if (committedBudgetCancellation) {
        const terminationProof = hasRecordedStopAcknowledgement(run) ? undefined : await completedRunTerminationProof(run);
        if (terminationProof === null) {
          throw conflict("Budget Stop is committed, but provider termination has not been acknowledged", { runId: run.id });
        }
        await acknowledgeBudgetCancellation(run, terminationProof);
      }
      if (run.status === "cancelled") {
        abortRunPreparation(run.id, reason);
      }
      if (run.status === "cancelled" && readNativeStartupCleanup(run)?.state === "complete" && await settleStartupCleanup(run)) {
        await releaseStartupCleanup(run, reason);
      }
      return run;
    }
    let errorCode = options.errorCode ?? "cancelled";
    let cancellation = ((options.expectedStatus || committedBudgetCancellation) && run.resultJson?.startupCancellation
      ? readRunCancellation(run.resultJson) : null) ?? requestedRunCancellation(options.resultJson ?? {}, reason);

    const pendingProcessCancellation = processRunCancellationSettlements.get(
      run.id,
    );
    if (pendingProcessCancellation) {
      await pendingProcessCancellation.settled;
      if (pendingProcessCancellation.failed)
        throw pendingProcessCancellation.error;
      return getRun(run.id);
    }
    const running = runningProcesses.get(run.id);
    const stopOwnership =
      run.runtimeMode !== "native"
        ? captureAdapterStopOwnership(run.id)
        : undefined;
    const control = stopOwnership?.control;
    const localBootId = dependencies.options.localBootId ?? dependencies.options.peerIpc?.localBootId ?? currentControllerBootId();
    const peerIpcEnabled = dependencies.options.peerIpc ? dependencies.options.peerIpc.isConfigured() : peerIpcConfigured();
    let remoteOwnerBootId: string | null = null;
    if (run.status === "running" && !running && !control && peerIpcEnabled) {
      try {
        const ownerBootId = await resolveRunControllerBootId(db, run);
        if (ownerBootId && ownerBootId !== localBootId) {
          remoteOwnerBootId = ownerBootId;
        }
      } catch (err) {
        logger.warn({ err, runId: run.id }, "failed to resolve remote controller boot id for run cancellation");
      }
    }
    // Capture the existing adapter owner before waiting on the run lock. Then
    // atomically fence preparation and refresh the selected runtime, so Stop
    // cannot miss a native handoff that won after its first read.
    // Established legacy processes must still be stopped if the database is
    // unavailable. Only native, remote-peer-owned (when cancellation state is
    // not yet persisted), or not-yet-dispatched preparation needs this
    // additional durable fence before its cancellation path.
    const needsRemoteCancellationFence = Boolean(remoteOwnerBootId) && !hasPersistedCancellationState(run);
    if (!committedBudgetCancellation && (options.expectedStatus || options.budgetEnforcement || needsRemoteCancellationFence || (!options.cancellationRequestId && (run.runtimeMode === "native" || (!run.runtimeModeResolvedAt && !running && !control))))) {
      const fence = async (tx: Db) => {
        await notifyScheduledRetryCancellation(tx, { companyId: run!.companyId, runId });
        const [fenced] = await tx.update(heartbeatRuns).set({
          // Record handoff intent before native cancellation can finalize and release
          // the run. Only its audited stop acknowledgement suppresses recovery.
          resultJson: runCancellationFenceSql({ cancellation, errorCode, attribution, preserveCancellation: Boolean(options.nativeStopRecovery),
            reassignmentStopRequested: options.errorCode === "issue_reassigned" && options.resultJson?.reassignmentStopConfirmed === true }),
        }).where(and(eq(heartbeatRuns.id, runId), inArray(heartbeatRuns.status,
          options.expectedStatus ? [options.expectedStatus] : pendingNativeRetry ? [...CANCELLABLE_HEARTBEAT_RUN_STATUSES, "failed"] : [...CANCELLABLE_HEARTBEAT_RUN_STATUSES],
        ))).returning();
        return fenced ?? null;
      };
      let fenced: typeof run | null;
      try {
        fenced = options.budgetEnforcement
          ? await withCurrentBudgetEnforcement(db, options.budgetEnforcement, fence)
          : await db.transaction(tx => fence(tx as unknown as Db));
      } catch (error) {
        stopOwnership?.release();
        throw error;
      }
      if (!fenced) {
        stopOwnership?.release();
        return options.expectedStatus ? null : getRun(runId);
      }
      run = fenced;
      if (!remoteOwnerBootId && run.status === "running" && !running && !control && peerIpcEnabled) {
        try {
          const ownerBootId = await resolveRunControllerBootId(db, run);
          if (ownerBootId && ownerBootId !== localBootId) {
            remoteOwnerBootId = ownerBootId;
          }
        } catch (err) {
          logger.warn({ err, runId: run.id }, "failed to resolve remote controller boot id after cancellation fence");
        }
      }
      if (options.nativeStopRecovery) {
        cancellation = readRunCancellation(run.resultJson) ?? cancellation;
        reason = cancellation.reason;
        errorCode = readNonEmptyString(parseObject(run.resultJson?.startupCancellation).errorCode) ?? errorCode;
      }
    }
    try {
      // Durable cancellation state is now persisted in Postgres (authoritative
      // truth). When another process owns this live run, fire a best-effort
      // peer IPC nudge so the owning worker interrupts its in-memory child
      // handle / adapter / native session immediately.
      if (remoteOwnerBootId) {
        const peerControlAction: "cancel" | "interrupt" =
          errorCode === "operator_interrupted" || Boolean(options.resultJson?.interruptionSource)
            ? "interrupt"
            : "cancel";
        await notifyPeerRunControl(
          db,
          remoteOwnerBootId,
          {
            action: peerControlAction,
            runId: run.id,
            companyId: run.companyId,
            reason,
            errorCode,
            ...(options.cancellationRequestId ? { cancellationRequestId: options.cancellationRequestId } : {}),
            ...(options.terminationGraceMs !== undefined ? { terminationGraceMs: options.terminationGraceMs } : {}),
          },
          { peerIpc: dependencies.options.peerIpc, localBootId },
        ).catch((err) => {
          logger.warn({ err, runId: run.id, targetBootId: remoteOwnerBootId }, "best-effort peer run-control nudge failed");
        });
      }
      let releaseProcessCancellation: (() => void) | undefined;
      const processCancellationSettlement =
        run.runtimeMode !== "native" &&
        !control &&
        running
          ? {
              settled: new Promise<void>((resolve) => {
                releaseProcessCancellation = resolve;
              }),
              failed: false,
              error: undefined as unknown,
            }
          : undefined;
      if (processCancellationSettlement) {
        // No await between joining an existing owner above and registering ours.
        processRunCancellationSettlements.set(
          run.id,
          processCancellationSettlement,
        );
      }
      const stopRequestedAt = Date.now();
      const cancellationOutcome = await (async () => {
        try {
          const agent = await getAgent(run.agentId);
          const resultJson = { ...(agent
            ? {
                ...mergeRunStopMetadataForAgent(agent, "cancelled", {
                  resultJson: parseObject(run.resultJson),
                  errorCode,
                  errorMessage: reason,
                }),
                ...(options.resultJson ?? {}),
              }
            : options.resultJson), cancellation };
          if (control) {
            await db
              .update(heartbeatRuns)
              .set({
                error: reason,
                errorCode,
                // Stop may have read the row before adapter settlement saved
                // a required-copyback receipt. Merge into current database JSON
                // and leave those server-owned fields to the restore recorder.
                resultJson: preserveWorkspaceRestoreRecoveryMetadataSql({
                  ...resultJson,
                  ...(!running ? { executionCancellation: {
                    state: "requested", requestedAt: new Date().toISOString(),
                  } } : {}),
                }, true),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(heartbeatRuns.id, run.id),
                  eq(heartbeatRuns.status, "running"),
                ),
              );
            control.controller.abort(new Error(reason));
          }
          let terminationSettled = false;
          try {
            const startupCleanupRun = run.runtimeMode === "native" ? await getRun(run.id) : null;
            if (startupCleanupRun && readNativeStartupCleanup(startupCleanupRun) && !control && !running && !activeRunExecutions.has(run.id)) {
              if (!dependencies.verifyStartupCleanup) throw conflict("Native startup cleanup worker unavailable");
              await dependencies.verifyStartupCleanup(startupCleanupRun);
            } else {
              try {
                await cancelHeartbeatNativeRun({
                  db,
                  runId: run.id,
                  reason,
                  runtimeMode: run.runtimeMode,
                  ...(options.cancellationRequestId ? { cancellationRequestId: options.cancellationRequestId } : {}),
                  ...(options.nativeStopRecovery?.exitedBeforeDispatch ? { localExecutorExitedBeforeDispatch: true } : {}),
                });
              } catch (error) {
                // The durable Stop intent is recorded, but its owner (a native
                // session still opening, or a remote controller) has not yet
                // acknowledged it. The owner honors it later; answer honestly
                // instead of reporting an internal failure.
                if (error instanceof Error && error.message === "native_cancellation_pending_recovery") {
                  throw conflict("Stop is recorded; the native session is still starting and will stop when it opens.",
                    { code: "native_stop_pending", runId: run.id });
                }
                // The run finished on its remote owner before that owner
                // received this Stop. Answer as Stop on a finished run does.
                if (error instanceof Error && error.message === "native_cancellation_run_settled") {
                  const settled = await getRun(run.id);
                  if (settled && isHeartbeatRunTerminalStatus(settled.status)) return { run: settled, updated: false };
                }
                throw error;
              }
            }
            if (running) {
              await terminateHeartbeatRunProcess({
                pid: running.child.pid,
                processGroupId: running.processGroupId,
                // Codex handles Ctrl-C by cancelling its tool sessions. SIGTERM
                // can leave commands in their separate process groups alive.
                signal: !control && agent?.adapterType === "codex_local" ? "SIGINT" : undefined,
                graceMs: cancellationTerminationGraceMs(
                  running.graceSec,
                  options.terminationGraceMs,
                ),
              });
            }
            terminationSettled = true;
          } finally {
            if (
              (!processCancellationSettlement || terminationSettled) &&
              runningProcesses.get(run.id) === running
            ) {
              runningProcesses.delete(run.id);
            }
          }

          if (control) {
            const stopDiagnostics = {
              runId: run.id,
              adapterType: agent?.adapterType,
              runtimeMode: run.runtimeMode,
              abortRequested: control.controller.signal.aborted,
            };
            try {
              await waitForAdapterStop(control.settled, undefined, stopDiagnostics, control);
            } catch (error) {
              if (!(error instanceof AdapterStopTimeoutError)) throw error;
              // The owned adapter is still settling (for example copying the
              // workspace back) and keeps its Stop proof requirements. Answer
              // this request honestly; report only a Stop that never settles.
              reportAdapterStopIfUnsettled(control.settled, captureException, stopDiagnostics, control, {
                stopRequestedAt,
              });
              throw conflict(error.message, { code: "adapter_stop_pending", runId: run.id });
            }
            const stopped = await getRun(run.id);
            if (stopped && isHeartbeatRunTerminalStatus(stopped.status)) {
              if (
                parseObject(stopped.resultJson?.executionCancellation).state !==
                "acknowledged"
              ) {
                throw conflict(
                  "Execution ended, but provider termination could not be verified. Inspect the stopped run before continuing.",
                );
              }
              // The owned adapter already finalized this run and its lifecycle.
              // Do not replay the process cancellation side effects below.
              await acknowledgeBudgetCancellation(stopped);
              return { run: stopped, updated: false };
            }
          }

          const finishedAt = new Date();
          let persistedCancellationRun = run.runtimeMode === "native" ? await getRun(run.id) : null;
          if (persistedCancellationRun && readNativeStartupCleanup(persistedCancellationRun)) {
            if (!dependencies.verifyStartupCleanup) throw conflict("Native startup cleanup worker unavailable");
            await dependencies.verifyStartupCleanup(persistedCancellationRun);
            persistedCancellationRun = await getRun(run.id);
          }
          const persistedCancellationResult = parseObject(persistedCancellationRun?.resultJson);
          return await setRunStatusFromLive(
            run.id,
            "cancelled",
            pendingNativeRetry
              ? [...CANCELLABLE_HEARTBEAT_RUN_STATUSES, "failed"]
              : [...CANCELLABLE_HEARTBEAT_RUN_STATUSES],
            {
              finishedAt,
              error: reason,
              errorCode,
              ...(resultJson ||
              Object.keys(persistedCancellationResult).length > 0
                ? {
                    resultJson: {
                      ...persistedCancellationResult,
                      ...(resultJson ?? {}),
                      // A scheduler placeholder has no process to acknowledge.
                      // Preserve its normal release policy instead of treating
                      // it as an operator stop of provider work.
                      ...(processCancellationSettlement && agent && running && (
                        (Number.isInteger(running.child.pid) && (running.child.pid ?? 0) > 0) ||
                        (Number.isInteger(running.processGroupId) && (running.processGroupId ?? 0) > 0)
                      )
                        ? mergeRunStopMetadataForAgent(agent, "cancelled", {
                            resultJson: {
                              ...resultJson,
                              executionCancellation: { state: "acknowledged", acknowledgedAt: finishedAt.toISOString() },
                            },
                            errorCode, errorMessage: reason,
                          })
                        : {}),
                      // Commit this receipt with the terminal transition. A
                      // crash after provider Stop cannot strand an undispatched
                      // queued run whose normal path needs no process receipt.
                      ...deliveredBudgetCancellationResult(run, finishedAt),
                      // The native cancellation helper may have advanced a durable
                      // pending intent to its acknowledged state after `run` was
                      // first read. Never let that stale snapshot overwrite the
                      // authoritative post-dispatch acknowledgement.
                      ...(Object.hasOwn(
                        persistedCancellationResult,
                        "nativeCancellation",
                      )
                        ? {
                            nativeCancellation:
                              persistedCancellationResult.nativeCancellation,
                          }
                        : {}),
                      ...(Object.hasOwn(persistedCancellationResult, "nativeStartupCleanup")
                        ? { nativeStartupCleanup: persistedCancellationResult.nativeStartupCleanup } : {}),
                    },
                  }
                : {}),
            },
            undefined,
            and(pendingNativeRetry ? nativeRetryCancellationCommitCondition(persistedCancellationResult)
              : persistedCancellationRun && readNativeStartupCleanup(persistedCancellationRun) ? and(nativeRunnerOwnershipNotHeldCondition(),
                sql`not exists (select 1 from ${nativeRunFinalizations} where ${nativeRunFinalizations.runId} = ${run.id} and ${nativeRunFinalizations.resultId} is not null)`)
                : undefined,
                run.runtimeMode === "native" ? sql`coalesce(${heartbeatRuns.resultJson}->'nativeStartupCleanup'->>'state', '') <> 'pending'` : undefined),
            // The fork's ordinary-claim race commits an internal cancellation
            // before waiting for the issue row. Board Stop remains bounded even
            // when it suppresses automatic recovery after cancellation.
            options.suppressImmediateRecovery && options.resultJson?.cancelledByActorType !== "user"
              ? { commitQueuedCancellationBeforeIssueLock: true }
              : undefined,
          );
        } catch (error) {
          if (processCancellationSettlement) {
            processCancellationSettlement.failed = true;
            processCancellationSettlement.error = error;
            if (activeRunExecutions.has(run.id)) {
              failedProcessRunCancellations.set(
                run.id,
                processCancellationSettlement,
              );
            }
          }
          // Another writer held the task row through every bounded attempt.
          // The terminal write rolled back, so the same Stop can be sent again.
          if (isTransientLockContention(error)) {
            throw conflict("The task is busy, so Stop could not finish. Try Stop again.", {
              code: "run_stop_busy", runId: run.id,
            });
          }
          throw error;
        } finally {
          if (processCancellationSettlement) {
            if (
              processRunCancellationSettlements.get(run.id) ===
              processCancellationSettlement
            ) {
              processRunCancellationSettlements.delete(run.id);
            }
            // Always settle waiters, including termination and DB errors. A
            // failed Stop remains an error to its caller, never a cancellation
            // receipt; the signal-bearing executor may then record failure.
            releaseProcessCancellation?.();
          }
        }
      })();
      const cancelled = cancellationOutcome.run;
      if (cancelled?.status === "cancelled") {
        abortRunPreparation(run.id, reason);
      }

      if (cancellationOutcome.updated && cancelled) {
        if (readNativeStartupCleanup(cancelled)) await settleStartupCleanup(cancelled);
        await setWakeupStatus(run.wakeupRequestId, "cancelled", {
          finishedAt: cancelled.finishedAt ?? new Date(),
          error: reason,
        });
        await appendRunEvent(cancelled, {
          eventType: "lifecycle",
          stream: "system",
          level: readRunCancellation(cancelled.resultJson)?.expected ? "info" : "warn",
          message: options.eventMessage ?? "run cancelled",
          payload: { ...options.eventPayload, cancellation: readRunCancellation(cancelled.resultJson) },
        }).catch((eventErr) => {
          logger.warn(
            { err: eventErr, runId: run.id },
            "failed to append run event for cancellation",
          );
        });
        // Slice 2d / upstream #13316 (0e14c61da): a cancellation that wins during native
        // STARTUP is the same rule as the native-retry cancel below. Upstream fences startup
        // and its release records the incident without a new run; the fork's in-file release
        // has no native exit, so it queued a generic issue_continuation_needed successor whose
        // own dispatch is NOT gated by withChatControlRecoveryGate, and the provider the
        // cancellation just fenced off started anyway. The predicate is upstream's own
        // never-claimed coordinator proof from services/cancelled-native-startup.ts. The D9
        // port (SUP-16581) makes this redundant; delete it in that change.
        const nativeStartupNeverClaimed =
          run.runtimeMode === "native" &&
          !run.processPid &&
          !run.processGroupId &&
          !run.processStartedAt &&
          !run.sessionIdAfter &&
          (await db
            .select()
            .from(nativeRunFinalizations)
            .where(
              and(
                eq(nativeRunFinalizations.runId, run.id),
                eq(nativeRunFinalizations.companyId, run.companyId),
              ),
            )
            .limit(1)
            .then(([coordinator]) =>
              Boolean(
                coordinator &&
                  ["observed", "terminal_failure"].includes(coordinator.phase) &&
                  coordinator.attempt === 0 &&
                  coordinator.controllerGeneration === 0 &&
                  !coordinator.controllerBootId &&
                  !coordinator.controllerPid &&
                  !coordinator.leaseOwner &&
                  !coordinator.leaseExpiresAt &&
                  !coordinator.resultId,
              ),
            )
            .catch(() => false));
        const hasLiveLocalExecution = Boolean(
          control
          || running
          || activeRunExecutions.has(cancelled.id)
          || adapterExecutionControls.has(cancelled.id)
          || runningProcesses.has(cancelled.id),
        );
        // Only this controller boot can prove from its local execution sets
        // that no startup teardown is still unwinding. A run owned by another
        // boot (even with an expired lease) stays with ownership-based recovery.
        const ownedByThisBoot = cancelled.controllerBootId === legacyControllerBootId;
        if (
          ownedByThisBoot
          && !hasLiveLocalExecution
          && !cancelled.processPid
          && !cancelled.processGroupId
          && !readNativeStartupCleanup(cancelled)
        ) {
          await releaseEnvironmentLeasesForRun({
            runId: cancelled.id,
            companyId: cancelled.companyId,
            agentId: cancelled.agentId,
            status: cancelled.status,
            failureReason: cancelled.error ?? reason,
          });
        }
        await releaseIssueExecutionAndPromote(cancelled, {
          // Fold 2c / native retry cancel: upstream #13075 (35fdc0c66) made a failed native run
          // with a durable retry cancellable, and the cancellation terminalizes its coordinator.
          // The in-file release now takes upstream's native exit (recordNativeTerminalRecoveryIfNeeded):
          // it records native_continuation_requires_reconciliation and queues no run. This
          // suppression stays as the belt for cases that exit does not cover (an acknowledged
          // Stop, or a task that is no longer assigned to the run's agent), where the fork's own
          // finalize rule (suppressImmediateRecovery: nativeTerminalFailureCode !== null) still
          // forbids a generic issue_continuation_needed replacement chain.
          suppressImmediateRecovery:
            options.suppressImmediateRecovery ||
            pendingNativeRetry ||
            nativeStartupNeverClaimed,
        });
        await finalizeAgentStatus(run.agentId, "cancelled", undefined, {
          wasFirstHeartbeat: timerClaimWasFirstHeartbeat(run),
        });
        await startNextQueuedRunForAgent(run.agentId);
      }
      return cancelled;
    } finally {
      stopOwnership?.release();
    }
  }

  async function cancelActiveForAgentInternal(
    agentId: string,
    reason = "Cancelled due to agent pause",
    errorCode = "cancelled",
  ) {
    const runs = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.agentId, agentId),
          or(inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]),
            pendingFailedNativeRetryCancellationCondition()),
        ),
      );

    for (const run of runs) await cancelRunInternal(run.id, reason, { errorCode });

    return runs.length;
  }

  async function cancelPendingWakeupsForAgentsInternal(
    agentIds: string[],
    reason: string,
    options: StopInvocationOptions = {},
  ) {
    const uniqueAgentIds = [...new Set(agentIds)].filter(
      (agentId) => agentId.length > 0,
    );
    if (uniqueAgentIds.length === 0) return 0;

    return db.transaction(async tx => {
      const wakeups = await tx
        .select({ id: agentWakeupRequests.id, companyId: agentWakeupRequests.companyId })
        .from(agentWakeupRequests)
        .where(and(
          inArray(agentWakeupRequests.agentId, uniqueAgentIds),
          inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
          isNull(agentWakeupRequests.runId),
          // A pause is temporary: a message it deferred waits for the pause to
          // lift (work-intent outbox), so the pause's own stop keeps it.
          options.preservePauseDeferred ? sql`not (${agentWakeupRequests.status} = 'deferred_issue_execution'
            and coalesce(${agentWakeupRequests.payload}->'executionWait'->>'trigger', '') = 'pause_lifted')` : undefined,
        ));
      if (!wakeups.length) return 0;
      for (const companyId of new Set(wakeups.map(row => row.companyId))) {
        await notifyChatInboundWakeNotices(tx, { companyId });
      }
      const now = new Date();
      const cancelled = await tx.update(agentWakeupRequests).set({
        status: "cancelled", finishedAt: now, error: reason, updatedAt: now,
      }).where(and(
        inArray(agentWakeupRequests.id, wakeups.map(row => row.id)),
        inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
        isNull(agentWakeupRequests.runId),
      )).returning({ id: agentWakeupRequests.id });
      return cancelled.length;
    });
  }

  async function cancelInvocationsForAgentsInternal(
    agentIds: string[],
    reason: string,
    options: StopInvocationOptions = {},
  ) {
    const uniqueAgentIds = [...new Set(agentIds)].filter(
      (agentId) => agentId.length > 0,
    );
    let runsCancelled = 0;
    for (const agentId of uniqueAgentIds) {
      runsCancelled += await cancelActiveForAgentInternal(agentId, reason);
    }
    const wakeupsCancelled = await cancelPendingWakeupsForAgentsInternal(
      uniqueAgentIds,
      reason,
      options,
    );
    return {
      agentIds: uniqueAgentIds,
      runsCancelled,
      wakeupsCancelled,
    };
  }

  async function stopBrowserSessionsForBudgetScope(tx: Db, scope: BudgetEnforcementScope) {
    // Browser work can outlive its terminal parent run. Its admitted project
    // snapshot remains authoritative even if the task moves to another project.
    const activeHold = sql`(select ${browserUseRuns.result}->'paperclipBudgetHold'
      from ${browserUseRuns} where ${browserUseRuns.companyId} = ${browserUseSessions.companyId}
        and ${browserUseRuns.sessionId} = ${browserUseSessions.id}
        and ${browserUseRuns.result}->'paperclipBudgetHold'->>'state' = 'held'
        and ${browserUseRuns.result}->'paperclipBudgetHold'->>'invocationId' = ${browserUseRuns.invocationId}::text
      order by ${browserUseRuns.createdAt} desc, ${browserUseRuns.id} desc limit 1)`;
    const project = sql`case when ${activeHold} ? 'projectId' then ${activeHold}->>'projectId'
      else (select ${issues.projectId}::text from ${issues}
        where ${issues.id} = ${browserUseSessions.issueId} and ${issues.companyId} = ${scope.companyId}) end`;
    const sessions = await tx.select({ id: browserUseSessions.id }).from(browserUseSessions).where(and(
      eq(browserUseSessions.companyId, scope.companyId),
      inArray(browserUseSessions.status, ["starting", "running", "idle", "stopping"]),
      scope.scopeType === "agent" ? eq(browserUseSessions.agentId, scope.scopeId) : undefined,
      scope.scopeType === "project" ? sql`${project} = ${scope.scopeId}` : undefined,
      scope.createdBefore ? lt(browserUseSessions.createdAt, scope.createdBefore) : undefined,
    )).for("update");
    if (!sessions.length) return;
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.browser, scope.companyId);
    await tx.update(browserUseSessions).set({ status: "stopping", stopRequested: "end",
      nextPollAt: new Date(), updatedAt: new Date(),
    }).where(and(eq(browserUseSessions.companyId, scope.companyId),
      inArray(browserUseSessions.id, sessions.map(session => session.id))));
  }

  async function cancelBudgetScopeWork(scope: BudgetEnforcementScope) {
    const reason = "Cancelled due to budget pause";
    const newlyFenced = await withCurrentBudgetEnforcement(db, scope, async (tx) => {
      // Queue admission and every selected run lose authority in this commit,
      // before any provider can delay cancellation delivery.
      await cancelPendingWakeupsForBudgetScope(scope, tx);
      await stopBrowserSessionsForBudgetScope(tx, scope);
      const candidates = scope.scopeType === "project"
        ? await listProjectScopedRunIds(scope.companyId, scope.scopeId, scope.createdBefore, tx)
        : await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, scope.companyId),
          scope.scopeType === "agent" ? eq(heartbeatRuns.agentId, scope.scopeId) : undefined,
          scope.createdBefore ? lt(heartbeatRuns.createdAt, scope.createdBefore) : undefined,
          inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]),
        )).then((rows) => rows.map((row) => row.id));
      if (!candidates.length) return [];
      await notifyScheduledRetryCancellation(tx, { companyId: scope.companyId });
      return tx.update(heartbeatRuns).set({ resultJson: runCancellationFenceSql({
        cancellation: requestedRunCancellation({}, reason), errorCode: "cancelled", preserveCancellation: true, budgetEnforcement: scope,
      }) }).where(and(eq(heartbeatRuns.companyId, scope.companyId), inArray(heartbeatRuns.id, candidates),
        inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]),
        scope.createdBefore ? lt(heartbeatRuns.createdAt, scope.createdBefore) : undefined,
      )).returning({ id: heartbeatRuns.id }).then((rows) => rows.map((row) => row.id));
    });
    // A later policy change revokes permission to fence new work, not the Stop
    // already committed for older work. Recovery must deliver those intents.
    const pending = await pendingBudgetRunIdsForScopeQuery(db, scope);
    const runIds = [...new Set([...(newlyFenced ?? []), ...pending.map(run => run.id)])];
    if (!runIds.length) return;
    const failures: unknown[] = [];
    let nextRun = 0;
    await Promise.all(Array.from({ length: Math.min(4, runIds.length) }, async () => {
      while (nextRun < runIds.length) {
        const runId = runIds[nextRun++]!;
        try {
          // The committed intent owns these old runs even if a later budget
          // edit admits new work. Do not revoke or repeat that earlier fence.
          await withBudgetStopDelivery(db, async () => {
            const [attempted] = await db.update(heartbeatRuns).set({ resultJson: sql`jsonb_set(${heartbeatRuns.resultJson},
              '{startupCancellation,budgetEnforcement,lastAttemptAt}', ${JSON.stringify(new Date().toISOString())}::jsonb)` })
              .where(and(eq(heartbeatRuns.companyId, scope.companyId), eq(heartbeatRuns.id, runId),
                pendingBudgetRunCancellationPredicate())).returning({ id: heartbeatRuns.id });
            if (attempted) await cancelRun(runId, reason, {}, true);
          });
        } catch (error) {
          failures.push(error);
        }
      }
    }));
    // A resumed budget owes these runs a continuation once their Stop lands.
    await notifyBudgetStopsSettled(db, runIds).catch(error =>
      logger.warn({ err: error, companyId: scope.companyId }, "Budget resume continuation notification deferred"));
    // Drain the batch before rejecting; one failed provider must not prevent
    // the remaining runs from receiving their already-committed Stop.
    if (failures.length) throw new AggregateError(failures, "Budget cancellation delivery remains pending");
  }

  async function interruptRunInternal(
    runId: string,
    reason = "Interrupted by control plane",
    options: CancelRunOptions = {},
  ) {
    return cancelRun(runId, reason, {
      errorCode: "operator_interrupted",
      ...options,
    });
  }

  return {
    cancelBudgetScopeWork,
    releaseIssueExecutionAndPromote,
    releaseEnvironmentLeasesForRun,
    acknowledgeRemoteStop,
    resumeRemoteStopComments,
    cancelRunInternal,
    interruptRunInternal,
    resumeExecutionWaitComments,
    resumeQueuedCommentInterrupt,
    resumeSavedLegacyComments: resumeSavedComments,
    resumeTaskRetry,
    cancelActiveForAgentInternal,
    cancelInvocationsForAgentsInternal,
  };
}
