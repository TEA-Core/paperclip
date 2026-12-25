import { textAsUuid } from "../../database-id-filter.js";
import { notifyStatusCardIssueChange } from "../status-card-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { notifyIssueReviewState } from "../issue-review-state-notifications.js";
import { insertIssueComment } from "../issue-comment-writes.js";
import {
  agentWakeupRequests,
  issueMonitorRecoveryClaims,
  issues,
  issueComments,
  heartbeatRuns,
  nativeRunFinalizations,
  companies,
  agentTaskSessions,
  agentSessionGoalActions,
  agents,
  activityLog,
} from "@paperclipai/db";
import {
  type IssueExecutionMonitorPolicy,
  type IssueExecutionMonitorClearReason,
  type IssueExecutionMonitorRecoveryPolicy,
  PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
  EXECUTION_RECONCILIATION_CAUSES,
  isUuidLike,
} from "@paperclipai/shared";
import {
  and,
  ne,
  eq,
  notInArray,
  desc,
  sql,
  isNull,
  inArray,
  or,
  lt,
  lte,
  asc,
  getTableColumns,
  gte,
} from "drizzle-orm";
import { RECOVERY_ORIGIN_KINDS } from "../recovery/index.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { REVIEW_PATH_RECOVERY_INSTRUCTION } from "../recovery/review-path-recovery.js";
import { withRecoveryContext } from "../recovery/status-only-context.js";
import {
  logActivity,
  logActivityInTransaction,
  logActivityInTransactionBestEffort,
  publishActivity,
  type ActivityPublication,
} from "../activity-log.js";
import { assertAssignableAgent } from "../agent-assignability.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import {
  normalizeIssueExecutionPolicy,
  buildIssueMonitorClearedPatch,
  parseIssueExecutionState,
  buildIssueMonitorTriggeredPatch,
} from "../issue-execution-policy.js";
import { conflict, HttpError, notFound } from "../../errors.js";
import { EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON } from "./run-state.js";
import { parseObject } from "../../adapters/utils.js";
import {
  legacyExecutionNeedsReconciliationWithEvidence,
  terminalizeLegacyExecution,
} from "../legacy-execution-recovery.js";
import { logger } from "../../middleware/logger.js";
import { failRunnerGoalAction } from "../runner-goals.js";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { supportsUnscopedTimerHeartbeat } from "../heartbeat-policy.js";
import { wakeSkipClassForReason } from "../wake-skip-classification.js";
import type { Db } from "@paperclipai/db";
import type { issueService } from "../issues.js";
import type { budgetService } from "../budgets.js";
import type { createHeartbeatQueue } from "./queue.js";
import type { createHeartbeatRetries, HeartbeatRetryDependencies } from "./retries.js";
import type { createHeartbeatRunPreparation } from "./run-preparation.js";
import type { NativeSessionGoalControl } from "../../vendor/paperclip-runner/index.js";
import {
  eligibleDeferredMonitorCondition,
  nextIssueMonitorAtSelectSql,
  nextIssueMonitorWhereCondition,
  resolveScheduledMonitorDeferralUpdate,
} from "./issue-monitor-deferral.js";

type HeartbeatQueue = ReturnType<typeof createHeartbeatQueue>;
type RunPreparation = ReturnType<typeof createHeartbeatRunPreparation>;

export interface HeartbeatSchedulingDependencies
  extends Pick<HeartbeatRetryDependencies, "getRun" | "getAgent" | "getWorktreeExecutionCutoff" | "getAgentInvokability">,
    Pick<HeartbeatQueue, "enqueueWakeup" | "parseHeartbeatPolicy" | "nextTimerHeartbeatAt" | "claimDueTimerHeartbeat" | "timerBaselineMs">,
    Pick<RunPreparation, "toAgentOrgRow" | "groupAgentOrgRowsByCompany"> {
  issuesSvc: Pick<ReturnType<typeof issueService>, "listReviewAttention" | "create">;
  scheduleBoundedRetryForRun: ReturnType<typeof createHeartbeatRetries>["scheduleBoundedRetryForRun"];
  getSchedulingSuppression: (fresh?: boolean) => Promise<{ suppressed: boolean }>;
  budgets: Pick<ReturnType<typeof budgetService>, "getInvocationBlock">;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function parseNativeSessionGoalControl(
  value: unknown,
): NativeSessionGoalControl | null {
  const candidate = parseObject(value);
  const requestId = readNonEmptyString(candidate.requestId);
  const action = readNonEmptyString(candidate.action);
  if (
    !requestId ||
    !action ||
    !["create", "edit", "replace", "pause", "resume", "clear"].includes(action)
  )
    return null;
  const objective = readNonEmptyString(candidate.objective);
  const tokenBudget =
    candidate.tokenBudget === null
      ? null
      : typeof candidate.tokenBudget === "number" &&
          Number.isSafeInteger(candidate.tokenBudget) &&
          candidate.tokenBudget > 0
        ? candidate.tokenBudget
        : undefined;
  return {
    requestId,
    action: action as NativeSessionGoalControl["action"],
    ...(objective ? { objective } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
  };
}

export function formatIssueIdentifierLink(
  identifier: string | null,
  fallback: string,
) {
  if (!identifier) return fallback;
  const prefix = identifier.split("-")[0];
  if (!prefix || !/^[A-Z][A-Z0-9]*-\d+$/.test(identifier)) return identifier;
  return `[${identifier}](/${prefix}/issues/${identifier})`;
}

const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON =
  "execution_review_participant_recovery";

// Statuses the scheduled monitor dispatcher selects (tickDueIssueMonitors).
const ISSUE_MONITOR_DISPATCH_STATUSES = ["in_progress", "in_review", "blocked"] as const;
const ISSUE_MONITOR_UNFIREABLE_ACTION = "issue.monitor_unfireable";
// Transaction-scoped advisory lock key that serializes the unfireable scan.
const ISSUE_MONITOR_UNFIREABLE_SCAN_LOCK_KEY = "paperclip:issue-monitor-unfireable-scan";

// Construction only binds dependencies. Scheduler calls retain the existing queue admission gates.
export function createHeartbeatScheduling(
  db: Db,
  dependencies: HeartbeatSchedulingDependencies,
) {
  const {
    issuesSvc,
    enqueueWakeup,
    getRun,
    getAgent,
    scheduleBoundedRetryForRun,
    getSchedulingSuppression,
    getWorktreeExecutionCutoff,
    toAgentOrgRow,
    groupAgentOrgRowsByCompany,
    parseHeartbeatPolicy,
    nextTimerHeartbeatAt,
    claimDueTimerHeartbeat,
    budgets,
    getAgentInvokability,
    timerBaselineMs,
  } = dependencies;

  const issueMonitorDispatchColumns = {
    id: issues.id,
    companyId: issues.companyId,
    projectId: issues.projectId,
    goalId: issues.goalId,
    identifier: issues.identifier,
    title: issues.title,
    status: issues.status,
    priority: issues.priority,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
    billingCode: issues.billingCode,
    executionPolicy: issues.executionPolicy,
    executionState: issues.executionState,
    monitorNextCheckAt: issues.monitorNextCheckAt,
    monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
    monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
    monitorAttemptCount: issues.monitorAttemptCount,
    monitorArmGeneration: issues.monitorArmGeneration,
    monitorNotes: issues.monitorNotes,
    monitorScheduledBy: issues.monitorScheduledBy,
  };

  interface IssueMonitorDispatchRow {
    id: string;
    companyId: string;
    projectId: string | null;
    goalId: string | null;
    identifier: string | null;
    title: string;
    status: string;
    priority: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    billingCode: string | null;
    executionPolicy: Record<string, unknown> | null;
    executionState: Record<string, unknown> | null;
    monitorNextCheckAt: Date | null;
    monitorWakeRequestedAt: Date | null;
    monitorLastTriggeredAt: Date | null;
    monitorAttemptCount: number | null;
    monitorArmGeneration: number;
    monitorNotes: string | null;
    monitorScheduledBy: string | null;
  }

  function parseMonitorDate(value: string | null | undefined) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function issueMonitorLimitClearReason(input: {
    monitor: IssueExecutionMonitorPolicy | null;
    nextAttemptCount: number;
    now: Date;
  }): IssueExecutionMonitorClearReason | null {
    const timeoutAt = parseMonitorDate(input.monitor?.timeoutAt ?? null);
    if (timeoutAt && input.now.getTime() >= timeoutAt.getTime()) {
      return "timeout_exceeded";
    }
    const maxAttempts = input.monitor?.maxAttempts ?? null;
    if (maxAttempts !== null && input.nextAttemptCount > maxAttempts) {
      return "max_attempts_exhausted";
    }
    return null;
  }

  function monitorRecoveryPolicy(
    monitor: IssueExecutionMonitorPolicy | null,
  ): IssueExecutionMonitorRecoveryPolicy {
    return monitor?.recoveryPolicy ?? "wake_owner";
  }

  function monitorRecoveryDetails(input: {
    claimed: IssueMonitorDispatchRow;
    scheduledAtIso: string;
    nextAttemptCount: number;
    clearReason: IssueExecutionMonitorClearReason;
    recoveryPolicy: IssueExecutionMonitorRecoveryPolicy;
    monitor: IssueExecutionMonitorPolicy | null;
    source: "manual" | "scheduled";
  }) {
    return {
      identifier: input.claimed.identifier,
      nextCheckAt: input.scheduledAtIso,
      attemptedAttemptCount: input.nextAttemptCount,
      notes: input.claimed.monitorNotes ?? null,
      serviceName: input.monitor?.serviceName ?? null,
      timeoutAt: input.monitor?.timeoutAt ?? null,
      maxAttempts: input.monitor?.maxAttempts ?? null,
      clearReason: input.clearReason,
      recoveryPolicy: input.recoveryPolicy,
      source: input.source,
    };
  }


  function monitorRecoveryComment(input: {
    issue: IssueMonitorDispatchRow;
    clearReason: IssueExecutionMonitorClearReason;
    recoveryPolicy: IssueExecutionMonitorRecoveryPolicy;
    nextAttemptCount: number;
  }) {
    const label = formatIssueIdentifierLink(
      input.issue.identifier,
      input.issue.id,
    );
    const reason =
      input.clearReason === "timeout_exceeded"
        ? "its timeout was reached"
        : "its maximum attempt count was reached";
    return [
      `Paperclip cleared the scheduled external-service monitor for ${label} because ${reason}.`,
      "",
      `- Attempt count: ${input.nextAttemptCount}`,
      `- Recovery policy: ${input.recoveryPolicy}`,
      "",
      "Next action: inspect the external service state, record the result on this issue, and restore an explicit execution or waiting path if more work remains.",
    ].join("\n");
  }

  async function findOpenIssueMonitorRecoveryIssue(
    claimed: IssueMonitorDispatchRow,
  ) {
    return db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, claimed.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.strandedIssueRecovery),
          eq(issues.originId, claimed.id),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .orderBy(desc(issues.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // The recovery issue records its exhaustion episode in `originFingerprint` and is
  // created on its own connection. The episode claim records the issue right after it
  // is created; this lookup covers only a failure between those two writes.
  async function findIssueMonitorRecoveryIssueForExhaustion(
    claimed: IssueMonitorDispatchRow,
    recoveryFingerprint: string,
  ) {
    return db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, claimed.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.strandedIssueRecovery),
          eq(issues.originId, claimed.id),
          eq(issues.originFingerprint, recoveryFingerprint),
        ),
      )
      .orderBy(desc(issues.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // The idempotency key of a recovery wake names one exhaustion episode (issue, clear
  // reason, claimed schedule, episode). A queued or coalesced row with that key means an
  // earlier attempt at this same episode already delivered the wake, so a retry must not
  // send it again.
  async function issueMonitorRecoveryWakeAlreadySent(input: {
    companyId: string;
    agentId: string;
    idempotencyKey: string;
  }) {
    return db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, input.companyId),
          eq(agentWakeupRequests.agentId, input.agentId),
          eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey),
          ne(agentWakeupRequests.status, "skipped"),
        ),
      )
      .limit(1)
      .then((rows) => rows.length > 0);
  }

  const PERMANENT_ISSUE_MONITOR_OWNER_REFUSAL_REASONS = new Set<string>([
    "terminated",
    "pending_approval",
    "missing",
    "unknown_status",
    "manager_missing",
    "manager_company_mismatch",
    "manager_terminated",
    "reporting_cycle",
    "reporting_chain_too_deep",
  ]);

  function isPermanentIssueMonitorOwnerRefusal(err: unknown) {
    if (!(err instanceof HttpError)) return false;
    if (err.status === 404) return true;
    if (err.status !== 409) return false;
    const details = (err.details ?? {}) as { code?: unknown; reason?: unknown; invalidOrgChain?: unknown };
    return (
      details.code === "agent_not_assignable" ||
      details.invalidOrgChain === true ||
      (typeof details.reason === "string" && PERMANENT_ISSUE_MONITOR_OWNER_REFUSAL_REASONS.has(details.reason))
    );
  }

  type IssueMonitorRecoveryClaim = typeof issueMonitorRecoveryClaims.$inferSelect;

  // The claim for one exhaustion episode is inserted (insert-or-skip on the unique
  // issue + arm generation key) in its own transaction before the recovery effect, so
  // it survives a failed completion transaction and a deleted recovery issue.
  async function claimIssueMonitorRecoveryEpisode(input: {
    claimed: IssueMonitorDispatchRow;
    clearReason: IssueExecutionMonitorClearReason;
    recoveryPolicy: IssueExecutionMonitorRecoveryPolicy;
  }): Promise<IssueMonitorRecoveryClaim> {
    const [inserted] = await db
      .insert(issueMonitorRecoveryClaims)
      .values({
        companyId: input.claimed.companyId,
        issueId: input.claimed.id,
        armGeneration: input.claimed.monitorArmGeneration,
        clearReason: input.clearReason,
        scheduledAt: input.claimed.monitorNextCheckAt!,
        recoveryPolicy: input.recoveryPolicy,
      })
      .onConflictDoNothing({
        target: [issueMonitorRecoveryClaims.issueId, issueMonitorRecoveryClaims.armGeneration],
      })
      .returning();
    if (inserted) return inserted;
    const [existing] = await db
      .select()
      .from(issueMonitorRecoveryClaims)
      .where(
        and(
          eq(issueMonitorRecoveryClaims.issueId, input.claimed.id),
          eq(issueMonitorRecoveryClaims.armGeneration, input.claimed.monitorArmGeneration),
        ),
      )
      .limit(1);
    if (!existing) throw new IssueMonitorRearmedDuringRecovery();
    return existing;
  }

  // Records on the claim the part of the effect that committed outside the completion
  // transaction, immediately after it committed.
  async function recordIssueMonitorRecoveryClaim(
    claimId: string,
    patch: Partial<Pick<IssueMonitorRecoveryClaim, "recoveryOutcome" | "recoveryIssueId" | "recoveryWakeQueued">>,
  ) {
    await db.update(issueMonitorRecoveryClaims).set(patch).where(eq(issueMonitorRecoveryClaims.id, claimId));
  }

  async function ensureIssueMonitorResumeOwner(
    tx: Db,
    claimed: IssueMonitorDispatchRow,
    refusalReason: string,
  ) {
    return issueRecoveryActionService(tx).upsertSourceScoped({
      companyId: claimed.companyId,
      sourceIssueId: claimed.id,
      kind: "stranded_assigned_issue",
      ownerType: "board",
      previousOwnerAgentId: claimed.assigneeAgentId,
      returnOwnerAgentId: claimed.assigneeAgentId,
      cause: "issue_monitor_owner_wake_refused",
      fingerprint: `issue_monitor_owner_wake_refused:${claimed.id}:${claimed.monitorArmGeneration}`,
      evidence: {
        source: "issue_monitor",
        monitorNextCheckAt: claimed.monitorNextCheckAt?.toISOString(),
        monitorArmGeneration: claimed.monitorArmGeneration,
        refusalReason,
      },
      nextAction: "Restore an authorized execution or waiting path for this task. Inspect the recorded wake refusal and resolve its cause, then resume the task or assign another owner.",
      wakePolicy: null,
      monitorPolicy: null,
      maxAttempts: null,
      createOnly: true,
    });
  }

  async function performIssueMonitorRecovery(input: {
    tx: Db;
    postCommitPublications: ActivityPublication[];
    claimed: IssueMonitorDispatchRow;
    claim: IssueMonitorRecoveryClaim;
    scheduledAtIso: string;
    nextAttemptCount: number;
    clearReason: IssueExecutionMonitorClearReason;
    recoveryPolicy: IssueExecutionMonitorRecoveryPolicy;
    monitor: IssueExecutionMonitorPolicy | null;
    actorType: "user" | "agent" | "system";
    actorId: string;
    boardApiKeyId?: string | null;
    agentId: string | null;
    runId: string | null;
    activitySource: "manual" | "scheduled";
    onSkip?: (reason: string) => void;
  }) {
    const episodeKey = `${input.claimed.id}:${input.clearReason}:${input.scheduledAtIso}:${input.claim.armGeneration}`;
    const reviewPathLost =
      input.claimed.status === "in_review" &&
      (await issuesSvc
        .listReviewAttention(input.claimed.companyId, [input.claimed])
        .then(
          (attention) => attention.get(input.claimed.id)?.state === "stalled",
        ));
    const reviewPathContext = reviewPathLost
      ? {
          reviewPathLost: true,
          reviewPathConsumedRef: `monitor:${input.claimed.id}:${input.clearReason}:${input.scheduledAtIso}`,
          reviewPathInstruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
        }
      : null;
    const details = monitorRecoveryDetails({
      claimed: input.claimed,
      scheduledAtIso: input.scheduledAtIso,
      nextAttemptCount: input.nextAttemptCount,
      clearReason: input.clearReason,
      recoveryPolicy: input.recoveryPolicy,
      monitor: input.monitor,
      source: input.activitySource,
    });

    if (input.recoveryPolicy === "create_recovery_issue") {
      const recoveryFingerprint = `issue_monitor:${input.clearReason}:${input.scheduledAtIso}:${input.claim.armGeneration}`;
      let recoveryIssueId = input.claim.recoveryIssueId;
      let recoveryIssue: typeof issues.$inferSelect | null = null;
      let reusedRecoveryIssue: boolean;
      if (recoveryIssueId) {
        // This episode's recovery issue already exists, or existed: the claim keeps its
        // id after the issue is resolved or deleted, so it is never opened again.
        recoveryIssue = await db
          .select()
          .from(issues)
          .where(eq(issues.id, recoveryIssueId))
          .then((rows) => rows[0] ?? null);
        reusedRecoveryIssue = input.claim.recoveryOutcome === "recovery_issue_reused";
      } else {
        recoveryIssue =
          (await findIssueMonitorRecoveryIssueForExhaustion(input.claimed, recoveryFingerprint)) ??
          (await findOpenIssueMonitorRecoveryIssue(input.claimed));
        reusedRecoveryIssue = recoveryIssue !== null && recoveryIssue.originFingerprint !== recoveryFingerprint;
        if (!recoveryIssue) {
          const recoveryAssigneeAgentId = await assertAssignableAgent(
            db,
            input.claimed.companyId,
            input.claimed.assigneeAgentId,
            { kind: "work" },
          ).then(
            () => input.claimed.assigneeAgentId,
            (err: unknown) => {
              if (isPermanentIssueMonitorOwnerRefusal(err)) return null;
              throw err;
            },
          );
          recoveryIssue = await issuesSvc.create(input.claimed.companyId, {
            title: `Recover external-service monitor for ${input.claimed.identifier ?? input.claimed.title}`,
            description: monitorRecoveryComment({
              issue: input.claimed,
              clearReason: input.clearReason,
              recoveryPolicy: input.recoveryPolicy,
              nextAttemptCount: input.nextAttemptCount,
            }),
            status: "todo",
            priority: "high",
            parentId: input.claimed.id,
            // Recovery work is structural system machinery tied to the stranded task.
            parentDepthPolicy: "allow_nested",
            projectId: input.claimed.projectId,
            goalId: input.claimed.goalId,
            assigneeAgentId: recoveryAssigneeAgentId,
            // A recovery sweep has no caller to refuse (execution-policy-seat-rules.ts).
            executionPolicySeatRules: "warn",
            originKind: RECOVERY_ORIGIN_KINDS.strandedIssueRecovery,
            originId: input.claimed.id,
            originFingerprint: recoveryFingerprint,
            billingCode: input.claimed.billingCode,
          });
        }
        recoveryIssueId = recoveryIssue.id;
        await recordIssueMonitorRecoveryClaim(input.claim.id, {
          recoveryIssueId,
          recoveryOutcome: reusedRecoveryIssue ? "recovery_issue_reused" : "recovery_issue_created",
        });
      }

      // The recovery issue is the effect; waking its assignee is best effort. A paused or
      // budget-blocked assignee must not undo or repeat the issue creation, and a recovery
      // issue already resolved, hidden or deleted needs no wake.
      const recoveryIssueOpen =
        recoveryIssue !== null &&
        recoveryIssue.hiddenAt === null &&
        recoveryIssue.status !== "done" &&
        recoveryIssue.status !== "cancelled";
      let recoveryWakeQueued = input.claim.recoveryWakeQueued === true;
      const recoveryWakeKey = `issue-monitor-recovery-issue:${episodeKey}`;
      const recoveryAssigneeAgentId = recoveryIssue?.assigneeAgentId ?? null;
      if (!recoveryWakeQueued && recoveryAssigneeAgentId) {
        if (
          await issueMonitorRecoveryWakeAlreadySent({
            companyId: input.claimed.companyId,
            agentId: recoveryAssigneeAgentId,
            idempotencyKey: recoveryWakeKey,
          })
        ) {
          recoveryWakeQueued = true;
        } else if (recoveryIssueOpen) {
          try {
            recoveryWakeQueued = Boolean(
              await enqueueWakeup(recoveryAssigneeAgentId, {
                source: "automation",
                triggerDetail: "system",
                reason: "issue_monitor_recovery_issue",
                idempotencyKey: recoveryWakeKey,
                payload: withRecoveryContext(
                  { issueId: recoveryIssueId, sourceIssueId: input.claimed.id },
                  "status_only",
                ),
                requestedByActorType: input.actorType,
                requestedByActorId: input.actorId,
                contextSnapshot: withRecoveryContext(
                  {
                    issueId: recoveryIssueId,
                    sourceIssueId: input.claimed.id,
                    source: "issue.monitor.recovery_issue",
                    wakeReason: "issue_monitor_recovery_issue",
                  },
                  "status_only",
                ),
              }),
            );
          } catch (err) {
            if (!(err instanceof HttpError && err.status >= 400 && err.status < 500)) throw err;
          }
        }
        if (recoveryWakeQueued) await recordIssueMonitorRecoveryClaim(input.claim.id, { recoveryWakeQueued });
      }

      await logActivityInTransactionBestEffort(input.tx, {
        companyId: input.claimed.companyId,
        actorType: input.actorType,
        actorId: input.actorId,
        boardApiKeyId: input.boardApiKeyId ?? null,
        agentId: input.agentId,
        runId: input.runId,
        action: "issue.monitor_recovery_issue_created",
        entityType: "issue",
        entityId: input.claimed.id,
        details: {
          ...details,
          recoveryIssueId,
          recoveryIdentifier: recoveryIssue?.identifier ?? null,
          recoveryIssueReused: reusedRecoveryIssue,
          recoveryWakeQueued,
        },
      }, input.postCommitPublications);
      return {
        recoveryOutcome: reusedRecoveryIssue ? ("recovery_issue_reused" as const) : ("recovery_issue_created" as const),
      };
    }

    if (input.recoveryPolicy === "escalate_to_board") {
      // Pure database writes: they commit or roll back with the completion transaction,
      // so a retry after a failed completion writes them once again, never twice.
      await input.tx
        .update(issueMonitorRecoveryClaims)
        .set({ recoveryOutcome: "escalated_to_board" })
        .where(eq(issueMonitorRecoveryClaims.id, input.claim.id));
      await insertIssueComment(input.tx, {
        companyId: input.claimed.companyId,
        issueId: input.claimed.id,
        body: monitorRecoveryComment({
          issue: input.claimed,
          clearReason: input.clearReason,
          recoveryPolicy: input.recoveryPolicy,
          nextAttemptCount: input.nextAttemptCount,
        }),
      });

      await logActivityInTransactionBestEffort(input.tx, {
        companyId: input.claimed.companyId,
        actorType: input.actorType,
        actorId: input.actorId,
        boardApiKeyId: input.boardApiKeyId ?? null,
        agentId: input.agentId,
        runId: input.runId,
        action: "issue.monitor_escalated_to_board",
        entityType: "issue",
        entityId: input.claimed.id,
        details,
      }, input.postCommitPublications);
      return { recoveryOutcome: "escalated_to_board" as const };
    }

    // The owner wake commits outside the completion transaction. Once the claim records
    // its outcome, a retry of this episode reports that outcome and does not wake again.
    let wakeOutcome: "owner_wake_queued" | "owner_wake_not_queued";
    let ownerWakeRefusalReason: string | undefined;
    const ownerWakeKey = `issue-monitor-recovery:${episodeKey}`;
    if (input.claim.recoveryOutcome === "owner_wake_queued" || input.claim.recoveryOutcome === "owner_wake_not_queued") {
      wakeOutcome = input.claim.recoveryOutcome;
      if (wakeOutcome === "owner_wake_not_queued") {
        const [refusal] = await db.select({ details: activityLog.details }).from(activityLog).where(and(
          eq(activityLog.companyId, input.claimed.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.claimed.id),
          eq(activityLog.action, "issue.monitor_recovery_wake_refused"),
          sql`${activityLog.details}->>'recoveryClaimId' = ${input.claim.id}`,
        )).limit(1);
        const savedReason = readNonEmptyString(refusal?.details?.refusalReason);
        if (savedReason && (wakeSkipClassForReason(savedReason) !== null || savedReason === "issue_dependencies_blocked")) {
          ownerWakeRefusalReason = savedReason;
          input.onSkip?.(savedReason);
        }
      }
    } else {
      const ownerWakeAlreadySent = await issueMonitorRecoveryWakeAlreadySent({
        companyId: input.claimed.companyId,
        agentId: input.claimed.assigneeAgentId!,
        idempotencyKey: ownerWakeKey,
      });
      const wakeResult = ownerWakeAlreadySent ? true : await (async () => {
        const owner = await getAgent(input.claimed.assigneeAgentId!);
        if (owner) {
          const budgetBlock = await budgets.getInvocationBlock(input.claimed.companyId, owner.id, {
            issueId: input.claimed.id,
            projectId: input.claimed.projectId,
          });
          if (budgetBlock) {
            throw conflict(budgetBlock.reason, { scopeType: budgetBlock.scopeType, scopeId: budgetBlock.scopeId });
          }
          const invokability = await getAgentInvokability(owner);
          if (!invokability.invokable && invokability.reason === "paused") {
            throw conflict(invokability.message, { status: owner.status, reason: invokability.reason });
          }
        }
        return enqueueWakeup(input.claimed.assigneeAgentId!, {
          onSkip: (reason) => {
            if (wakeSkipClassForReason(reason) !== null || reason === "issue_dependencies_blocked") {
              ownerWakeRefusalReason = reason;
              input.onSkip?.(reason);
            }
          },
          issueStateGuard: {
            statuses: [input.claimed.status],
            assigneeAgentId: input.claimed.assigneeAgentId!,
            monitorNextCheckAt: input.scheduledAtIso,
            monitorWakeRequestedAt: input.claimed.monitorWakeRequestedAt!.toISOString(),
          },
          source: "automation",
          triggerDetail: "system",
          reason: "issue_monitor_recovery",
          idempotencyKey: ownerWakeKey,
          payload: withRecoveryContext(
            {
              issueId: input.claimed.id,
              monitorAttemptCount: input.nextAttemptCount,
              monitorNotes: input.claimed.monitorNotes ?? null,
              clearReason: input.clearReason,
              serviceName: input.monitor?.serviceName ?? null,
              timeoutAt: input.monitor?.timeoutAt ?? null,
              maxAttempts: input.monitor?.maxAttempts ?? null,
              ...(reviewPathContext ?? {}),
            },
            "status_only",
          ),
          requestedByActorType: input.actorType,
          requestedByActorId: input.actorId,
          contextSnapshot: withRecoveryContext(
            {
              issueId: input.claimed.id,
              source: "issue.monitor.recovery",
              wakeReason: "issue_monitor_recovery",
              monitorAttemptCount: input.nextAttemptCount,
              monitorNotes: input.claimed.monitorNotes ?? null,
              clearReason: input.clearReason,
              serviceName: input.monitor?.serviceName ?? null,
              timeoutAt: input.monitor?.timeoutAt ?? null,
              maxAttempts: input.monitor?.maxAttempts ?? null,
              ...(reviewPathContext ?? {}),
            },
            "status_only",
          ),
        });
      })().catch((err: unknown) => {
        if (err instanceof HttpError && err.status >= 400 && err.status < 500) return null;
        throw err;
      });
      // enqueueWakeup returns null when it skipped the wake (e.g. the owner does not accept
      // on-demand wakes). Never record or report a queued wake that was not queued.
      wakeOutcome = wakeResult ? "owner_wake_queued" : "owner_wake_not_queued";
      if (wakeOutcome === "owner_wake_not_queued" && ownerWakeRefusalReason) {
        const refusalPublications: ActivityPublication[] = [];
        await db.transaction(async tx => {
          await tx.update(issueMonitorRecoveryClaims).set({ recoveryOutcome: wakeOutcome })
            .where(eq(issueMonitorRecoveryClaims.id, input.claim.id));
          await logActivityInTransaction(tx as unknown as Db, {
            companyId: input.claimed.companyId,
            actorType: input.actorType,
            actorId: input.actorId,
            boardApiKeyId: input.boardApiKeyId ?? null,
            agentId: input.agentId,
            runId: input.runId,
            action: "issue.monitor_recovery_wake_refused",
            entityType: "issue",
            entityId: input.claimed.id,
            details: {
              recoveryClaimId: input.claim.id,
              nextCheckAt: input.scheduledAtIso,
              refusalReason: ownerWakeRefusalReason,
            },
          }, refusalPublications);
        });
        for (const publication of refusalPublications) publishActivity(publication);
      } else {
        await recordIssueMonitorRecoveryClaim(input.claim.id, { recoveryOutcome: wakeOutcome });
      }
    }

    if (wakeOutcome === "owner_wake_not_queued") {
      const resumeOwner = await ensureIssueMonitorResumeOwner(
        input.tx, input.claimed, ownerWakeRefusalReason ?? wakeOutcome,
      );
      await insertIssueComment(input.tx, {
        companyId: input.claimed.companyId,
        issueId: input.claimed.id,
        body: [
          monitorRecoveryComment({
            issue: input.claimed,
            clearReason: input.clearReason,
            recoveryPolicy: input.recoveryPolicy,
            nextAttemptCount: input.nextAttemptCount,
          }),
          "",
          "The owner wake could not be queued. Inspect the agent wake policy, task dependencies, and execution recovery before restoring a monitor.",
          ...(ownerWakeRefusalReason ? [`Wake refusal: ${ownerWakeRefusalReason}.`] : []),
          `Recovery owner: ${resumeOwner.ownerType}. Recovery action: ${resumeOwner.id}.`,
        ].join("\n"),
      });
      return {
        recoveryOutcome: "owner_wake_not_queued" as const,
        refusalReason: ownerWakeRefusalReason,
        recoveryActionId: resumeOwner.id,
      };
    }

    await logActivityInTransactionBestEffort(input.tx, {
      companyId: input.claimed.companyId,
      actorType: input.actorType,
      actorId: input.actorId,
      boardApiKeyId: input.boardApiKeyId ?? null,
      agentId: input.agentId,
      runId: input.runId,
      action: "issue.monitor_recovery_wake_queued",
      entityType: "issue",
      entityId: input.claimed.id,
      details,
    }, input.postCommitPublications);
    return { recoveryOutcome: "owner_wake_queued" as const };
  }

  class IssueMonitorRearmedDuringRecovery extends Error {}

  async function clearIssueMonitorAndRecover(input: {
    claimed: IssueMonitorDispatchRow;
    policy: ReturnType<typeof normalizeIssueExecutionPolicy>;
    scheduledAtIso: string;
    nextAttemptCount: number;
    clearReason: IssueExecutionMonitorClearReason;
    recoveryPolicy: IssueExecutionMonitorRecoveryPolicy;
    monitor: IssueExecutionMonitorPolicy | null;
    now: Date;
    actorType: "user" | "agent" | "system";
    actorId: string;
    boardApiKeyId?: string | null;
    agentId: string | null;
    runId: string | null;
    activitySource: "manual" | "scheduled";
  }) {
    // SUP-23786: the recovery effect runs first and the clear + the single
    // `issue.monitor_exhausted` row commit afterwards, in one transaction, with an
    // outcome derived from what the effect actually did. A failing effect rolls
    // back, releases the dispatch claim and leaves the monitor armed so the next tick
    // retries; it is never cleared with the recovery lost. A per-issue advisory
    // lock serialises overlapping claims of the same due monitor, and the
    // claimed-schedule check inside it means the loser writes and runs nothing.
    //
    // A retry after a completion failure must not repeat an effect. Before the
    // effect, the run claims the exhaustion episode in its own transaction
    // (`issue_monitor_recovery_claims`, unique per issue and arm generation). Every
    // arm or re-arm increments `monitorArmGeneration`, and one arm exhausts at most
    // once, so a later, separate exhaustion gets a new claim even while an earlier
    // completion is still failing. The clear commits only while the claimed arm is
    // still in place; a re-arm during the effect rolls the completion back.
    // An effect that commits outside this transaction (the recovery issue, the
    // wakes) is recorded on the claim right after it commits, and a retry of the
    // same episode replays the recorded effect instead of running it again. The
    // claim does not reference the recovery issue, so deleting that issue never
    // erases it. The board comment and every recovery activity row are written
    // on this transaction, so they commit or roll back with the clear and the
    // exhaustion row. Realtime publications wait until the transaction commits.
    const postCommitPublications: ActivityPublication[] = [];
    let recoveryRefusalReason: string | undefined;
    try {
      const result = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`issue-monitor-exhaustion:${input.claimed.id}`}, 0))`,
        );
        const [current] = await tx
          .select({ monitorNextCheckAt: issues.monitorNextCheckAt, monitorArmGeneration: issues.monitorArmGeneration,
            monitorWakeRequestedAt: issues.monitorWakeRequestedAt })
          .from(issues)
          .where(eq(issues.id, input.claimed.id))
          .limit(1);
        if (
          !current ||
          current.monitorArmGeneration !== input.claimed.monitorArmGeneration ||
          (current.monitorNextCheckAt?.getTime() ?? null) !==
            (input.claimed.monitorNextCheckAt?.getTime() ?? null) ||
          (current.monitorWakeRequestedAt?.getTime() ?? null) !==
            (input.claimed.monitorWakeRequestedAt?.getTime() ?? null)
        ) {
          return { outcome: "skipped" as const, reason: "monitor_rearmed" };
        }

        const claim = await claimIssueMonitorRecoveryEpisode({
          claimed: input.claimed,
          clearReason: input.clearReason,
          recoveryPolicy: input.recoveryPolicy,
        });
        const recovery = await performIssueMonitorRecovery({
          tx: tx as unknown as Db,
          postCommitPublications,
          claimed: input.claimed,
          claim,
          scheduledAtIso: input.scheduledAtIso,
          nextAttemptCount: input.nextAttemptCount,
          clearReason: input.clearReason,
          recoveryPolicy: input.recoveryPolicy,
          monitor: input.monitor,
          actorType: input.actorType,
          actorId: input.actorId,
          boardApiKeyId: input.boardApiKeyId,
          agentId: input.agentId,
          runId: input.runId,
          activitySource: input.activitySource,
          onSkip: (reason) => { recoveryRefusalReason = reason; },
        });

        await notifyIssueReviewState(tx, { companyId: input.claimed.companyId, issueId: input.claimed.id });
        const cleared = await tx
          .update(issues)
          .set({
            ...monitorOnlyDispatchPatch(buildIssueMonitorClearedPatch({
              issue: input.claimed,
              policy: input.policy,
              clearReason: input.clearReason,
              clearedAt: input.now,
              // Only an agent-armed monitor records the sticky "recovery ran" fact that
              // stops the owner agent from re-arming; board-armed state is unchanged.
              exhaustionRecovered: input.monitor?.scheduledBy === "assignee",
            })),
            updatedAt: input.now,
          })
          .where(
            and(
              eq(issues.id, input.claimed.id),
              eq(issues.monitorArmGeneration, input.claimed.monitorArmGeneration),
              eq(issues.monitorNextCheckAt, input.claimed.monitorNextCheckAt!),
              eq(issues.monitorWakeRequestedAt, input.claimed.monitorWakeRequestedAt!),
            ),
          )
          .returning({ id: issues.id });
        if (cleared.length === 0) throw new IssueMonitorRearmedDuringRecovery();

        await logActivityInTransaction(tx as unknown as Db, {
          companyId: input.claimed.companyId,
          actorType: input.actorType,
          actorId: input.actorId,
          boardApiKeyId: input.boardApiKeyId ?? null,
          agentId: input.agentId,
          runId: input.runId,
          action: "issue.monitor_exhausted",
          entityType: "issue",
          entityId: input.claimed.id,
          details: {
            ...monitorRecoveryDetails({
              claimed: input.claimed,
              scheduledAtIso: input.scheduledAtIso,
              nextAttemptCount: input.nextAttemptCount,
              clearReason: input.clearReason,
              recoveryPolicy: input.recoveryPolicy,
              monitor: input.monitor,
              source: input.activitySource,
            }),
            attemptCount: input.claimed.monitorAttemptCount ?? 0,
            recoveryOutcome: recovery.recoveryOutcome,
            ...("refusalReason" in recovery && recovery.refusalReason ? { refusalReason: recovery.refusalReason } : {}),
            ...("recoveryActionId" in recovery ? { recoveryActionId: recovery.recoveryActionId } : {}),
          },
        }, postCommitPublications);
        return { outcome: "skipped" as const, reason: input.clearReason };
      });
      for (const publication of postCommitPublications) publishActivity(publication);
      return result;
    } catch (err) {
      if (err instanceof IssueMonitorRearmedDuringRecovery) {
        return { outcome: "skipped" as const, reason: "monitor_rearmed" };
      }
      await releaseIssueMonitorWithDiagnostic(input.claimed, input, {
        action: "issue.monitor_dispatch_failed",
        reason: "monitor_recovery_failed",
        refusalReason: recoveryRefusalReason,
        ...(err instanceof HttpError ? { httpStatus: err.status } : {}),
        timeoutAt: parseMonitorDate(input.monitor?.timeoutAt ?? null),
      });
      // Unlike a normal fire, which clears on a client error, a recovery refused with a
      // client error defers: the monitor stays armed and a later tick retries. Permanent
      // owner refusals are handled inside the recovery and complete the clear instead.
      if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
        const details = (err.details ?? {}) as { code?: unknown; reason?: unknown };
        logger.warn(
          {
            issueId: input.claimed.id,
            status: err.status,
            code: details.code ?? null,
            reason: details.reason ?? null,
            error: err.message,
          },
          "issue monitor recovery deferred",
        );
        return { outcome: "skipped" as const, reason: "recovery_deferred" };
      }
      throw err;
    }
  }

  function monitorOnlyDispatchPatch<T extends ReturnType<typeof buildIssueMonitorClearedPatch>>(patch: T) {
    // Admission and consumption are separate transactions. Preserve any review
    // policy/state changes made between them; only the monitor belongs to us.
    return {
      ...patch,
      executionPolicy: sql`nullif(${issues.executionPolicy} - 'monitor', '{}'::jsonb)`,
      executionState: sql`jsonb_set(coalesce(${issues.executionState}, ${JSON.stringify(patch.executionState)}::jsonb) - 'monitorDeferral',
        '{monitor}', ${JSON.stringify(patch.executionState?.monitor ?? null)}::jsonb)`,
    };
  }

  function issueMonitorClaimCondition(claimed: IssueMonitorDispatchRow) {
    return and(eq(issues.id, claimed.id), eq(issues.companyId, claimed.companyId),
      eq(issues.assigneeAgentId, claimed.assigneeAgentId!), isNull(issues.assigneeUserId),
      eq(issues.status, claimed.status), eq(issues.monitorNextCheckAt, claimed.monitorNextCheckAt!),
      eq(issues.monitorWakeRequestedAt, claimed.monitorWakeRequestedAt!));
  }

  async function releaseIssueMonitorWithDiagnostic(
    claimed: IssueMonitorDispatchRow,
    input: Pick<Parameters<typeof dispatchClaimedIssueMonitor>[1],
      "now" | "actorType" | "actorId" | "boardApiKeyId" | "agentId" | "runId" | "activitySource">,
    diagnostic: { action: "issue.monitor_deferred" | "issue.monitor_dispatch_failed";
      reason: string; blockerCause?: string; blockerRecoveryActionId?: string | null;
      refusalReason?: string; httpStatus?: number; timeoutAt?: Date | null },
  ) {
    const publications: ActivityPublication[] = [];
    const scheduledAtIso = claimed.monitorNextCheckAt!.toISOString();
    const monitor = normalizeIssueExecutionPolicy(claimed.executionPolicy)?.monitor;
    const attemptCount = (claimed.monitorAttemptCount ?? 0) +
      (input.activitySource === "scheduled" && diagnostic.reason !== "monitor_recovery_failed" ? 1 : 0);
    const resolveReleaseUpdate = (tx: Pick<Db, "select">) =>
      resolveScheduledMonitorDeferralUpdate(tx, {
        companyId: claimed.companyId,
        issueId: claimed.id,
        executionState: claimed.executionState,
        scheduledAtIso,
        now: input.now,
        activitySource: input.activitySource,
        reason: diagnostic.reason,
        attemptCount,
        maxAttempts: monitor?.maxAttempts,
        blockerRecoveryActionId: diagnostic.blockerRecoveryActionId,
        timeoutAt: diagnostic.timeoutAt ?? parseMonitorDate(monitor?.timeoutAt),
      });

    try {
      await db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyStatusCardIssueChange(tx, claimed.companyId);
        const { patch, quietWindowMs } = await resolveReleaseUpdate(tx as unknown as Db);
        const released = await tx.update(issues)
          .set(patch)
          .where(issueMonitorClaimCondition(claimed)).returning({ id: issues.id });
        if (released.length === 0) return;
        // The issue lock serializes diagnostics from competing scheduler instances.
        // Bound recurring reads to this issue's recent indexed activity history.
        const [recent] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.companyId, claimed.companyId), eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, claimed.id), eq(activityLog.action, diagnostic.action),
          gte(activityLog.createdAt, new Date(Date.now() - quietWindowMs)),
          sql`${activityLog.details}->>'nextCheckAt' = ${scheduledAtIso}`,
          sql`${activityLog.details}->>'reason' = ${diagnostic.reason}`,
          sql`coalesce(${activityLog.details}->>'blockerCause', '') = ${diagnostic.blockerCause ?? ""}`,
          sql`coalesce(${activityLog.details}->>'refusalReason', '') = ${diagnostic.refusalReason ?? ""}`,
        )).limit(1);
        if (recent) return;
        await logActivityInTransaction(tx as unknown as Db, {
          companyId: claimed.companyId, actorType: input.actorType, actorId: input.actorId,
          boardApiKeyId: input.boardApiKeyId ?? null, agentId: input.agentId, runId: input.runId, action: diagnostic.action,
          entityType: "issue", entityId: claimed.id,
          details: { nextCheckAt: scheduledAtIso,
            checkedAt: input.now.toISOString(), attemptCount,
            reason: diagnostic.reason, source: input.activitySource,
            ...(diagnostic.blockerCause ? { blockerCause: diagnostic.blockerCause } : {}),
            ...(diagnostic.refusalReason ? { refusalReason: diagnostic.refusalReason } : {}),
            ...(diagnostic.httpStatus ? { httpStatus: diagnostic.httpStatus } : {}),
          },
        }, publications);
      });
      for (const publication of publications) publishActivity(publication);
    } catch (err) {
      // Diagnostics are optional. Release the original claim even if audit storage
      // failed, and never clobber a monitor that was replaced in the meantime.
      await db.transaction(async tx => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyStatusCardIssueChange(tx, claimed.companyId);
        const { patch } = await resolveReleaseUpdate(tx as unknown as Db);
        await tx.update(issues).set(patch)
          .where(issueMonitorClaimCondition(claimed));
      });
      logger.warn({ err, issueId: claimed.id }, "issue monitor diagnostic could not be recorded");
    }
  }

  async function dispatchClaimedIssueMonitor(
    claimed: IssueMonitorDispatchRow,
    input: {
      now: Date;
      source: "automation" | "on_demand";
      triggerDetail: "manual" | "system";
      wakeReason: string;
      actorType: "user" | "agent" | "system";
      actorId: string;
      boardApiKeyId?: string | null;
      agentId: string | null;
      runId: string | null;
      clearOnClientError: boolean;
      activitySource: "manual" | "scheduled";
    },
  ) {
    if (!claimed.assigneeAgentId || !claimed.monitorNextCheckAt) {
      throw conflict("Issue monitor is not ready to dispatch");
    }

    const scheduledAtIso = claimed.monitorNextCheckAt.toISOString();
    const nextAttemptCount = (claimed.monitorAttemptCount ?? 0) + 1;
    const policy = normalizeIssueExecutionPolicy(
      claimed.executionPolicy ?? null,
    );
    const monitor = policy?.monitor ?? null;
    const clearReason = issueMonitorLimitClearReason({
      monitor,
      nextAttemptCount,
      now: input.now,
    });
    const recoveryPolicy = monitorRecoveryPolicy(monitor);
    const monitorMetadata = {
      serviceName: monitor?.serviceName ?? null,
      timeoutAt: monitor?.timeoutAt ?? null,
      maxAttempts: monitor?.maxAttempts ?? null,
      recoveryPolicy: monitor?.recoveryPolicy ?? null,
    };
    const executionState =
      claimed.status === "in_review"
        ? parseIssueExecutionState(claimed.executionState)
        : null;
    const currentParticipant =
      executionState?.status === "pending"
        ? executionState.currentParticipant
        : null;
    const reviewParticipantAgentId =
      currentParticipant?.type === "agent" ? currentParticipant.agentId : null;
    const isProviderQuotaReviewMonitor =
      monitor?.serviceName === PROVIDER_QUOTA_MONITOR_SERVICE_NAME &&
      Boolean(reviewParticipantAgentId);
    const targetAgentId = isProviderQuotaReviewMonitor
      ? reviewParticipantAgentId
      : claimed.assigneeAgentId;
    if (!targetAgentId) {
      throw conflict("Issue monitor has no agent target");
    }
    const wakeReason = isProviderQuotaReviewMonitor
      ? EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON
      : input.wakeReason;
    const reviewRecoveryContext = isProviderQuotaReviewMonitor
      ? {
          retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
          currentStageId: executionState?.currentStageId ?? null,
          currentStageType: executionState?.currentStageType ?? null,
          reviewRecoveryInstruction:
            "The previous reviewer run reached provider quota. Resume this execution-review stage now that the quota wait has elapsed.",
        }
      : {};

    if (clearReason) {
      return clearIssueMonitorAndRecover({
        claimed,
        policy,
        scheduledAtIso,
        nextAttemptCount,
        clearReason,
        recoveryPolicy,
        monitor,
        now: input.now,
        actorType: input.actorType,
        actorId: input.actorId,
        boardApiKeyId: input.boardApiKeyId,
        agentId: input.agentId,
        runId: input.runId,
        activitySource: input.activitySource,
      });
    }

    let refusalReason: string | undefined;
    try {
      // A quota monitor is armed after the source run's bounded retries are
      // spent, so its retry is usually exhausted too; it then wakes the target
      // like any other monitor instead of being consumed with nothing queued.
      let wakeTarget = monitor?.serviceName !== PROVIDER_QUOTA_MONITOR_SERVICE_NAME;
      if (!wakeTarget) {
        // Normalized monitor projections redact externalRef. Read the claimed
        // persisted policy only on this server-owned quota recovery path.
        const sourceRunId = readNonEmptyString(
          parseObject(parseObject(claimed.executionPolicy).monitor).externalRef,
        );
        const sourceRun =
          sourceRunId && isUuidLike(sourceRunId)
            ? await getRun(sourceRunId, { unsafeFullResultJson: true })
            : null;
        if (
          !sourceRun ||
          sourceRun.companyId !== claimed.companyId ||
          sourceRun.agentId !== targetAgentId ||
          sourceRun.contextSnapshot?.issueId !== claimed.id ||
          !["failed", "timed_out", "interrupted", "cancelled"].includes(
            sourceRun.status,
          )
        ) {
          throw conflict(
            "The quota recovery source changed; inspect the current task execution.",
          );
        }
        if (sourceRun.runtimeMode === "native") {
          throw conflict(
            "Native execution recovery owns this provider failure; a quota monitor cannot start a replacement.",
          );
        }
        if (await legacyExecutionNeedsReconciliationWithEvidence(db, sourceRun)) {
          await terminalizeLegacyExecution({
            db,
            run: sourceRun,
            status: sourceRun.status,
          });
        } else {
          const targetAgent = await getAgent(targetAgentId);
          if (!targetAgent)
            throw conflict("The quota recovery agent is unavailable.");
          const scheduled = await scheduleBoundedRetryForRun(
            sourceRun,
            targetAgent,
            {
              now: input.now,
              ...(isProviderQuotaReviewMonitor
                ? {
                    retryReason:
                      EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
                    wakeReason:
                      EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON,
                  }
                : {}),
            },
          );
          if (scheduled.outcome === "not_scheduled")
            throw conflict(scheduled.reason);
          if (scheduled.outcome === "retry_exhausted") wakeTarget = true;
        }
      }
      if (wakeTarget) {
        let executionDeferredCause: string | null = null;
        let executionDeferredRecoveryActionId: string | null = null;
        const wake = await enqueueWakeup(targetAgentId, {
          onSkip: (reason) => {
            if (wakeSkipClassForReason(reason) !== null || reason === "issue_dependencies_blocked") {
              refusalReason = reason;
            }
          },
          issueStateGuard: { statuses: [claimed.status], assigneeAgentId: claimed.assigneeAgentId,
            monitorNextCheckAt: scheduledAtIso, monitorWakeRequestedAt: claimed.monitorWakeRequestedAt!.toISOString(),
            onExecutionDeferred: (cause, recoveryActionId) => {
              executionDeferredCause = cause;
              executionDeferredRecoveryActionId = recoveryActionId ?? null;
            } },
          source: input.source,
          triggerDetail: input.triggerDetail,
          reason: wakeReason,
          idempotencyKey: `issue-monitor:${claimed.id}:${scheduledAtIso}`,
          payload: {
            issueId: claimed.id,
            nextCheckAt: scheduledAtIso,
            monitorAttemptCount: nextAttemptCount,
            monitorNotes: claimed.monitorNotes ?? null,
            ...monitorMetadata,
            ...reviewRecoveryContext,
            source: input.activitySource,
          },
          requestedByActorType: input.actorType,
          requestedByActorId: input.actorId,
          contextSnapshot: {
            issueId: claimed.id,
            source: isProviderQuotaReviewMonitor
              ? "issue.execution_review_recovery"
              : "issue.monitor",
            wakeReason,
            nextCheckAt: scheduledAtIso,
            monitorAttemptCount: nextAttemptCount,
            monitorNotes: claimed.monitorNotes ?? null,
            ...monitorMetadata,
            ...reviewRecoveryContext,
            manualTrigger: input.activitySource === "manual",
          },
        });
        if (!wake) {
          if (refusalReason === "heartbeat.wakeOnDemand.disabled" && monitor?.maxAttempts == null && !monitor?.timeoutAt) {
            const publications: ActivityPublication[] = [];
            await db.transaction(async tx => {
              await notifyIssueReviewState(tx, { companyId: claimed.companyId, issueId: claimed.id });
              await notifyStatusCardIssueChange(tx, claimed.companyId);
              await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
              const cleared = await tx.update(issues).set({
                ...monitorOnlyDispatchPatch(buildIssueMonitorClearedPatch({
                  issue: { ...claimed, monitorAttemptCount: nextAttemptCount },
                  policy, clearReason: "dispatch_skipped", clearedAt: input.now,
                })),
                monitorAttemptCount: nextAttemptCount,
                updatedAt: input.now,
              }).where(issueMonitorClaimCondition(claimed)).returning({ id: issues.id });
              if (cleared.length === 0) return;
              const resumeOwner = await ensureIssueMonitorResumeOwner(tx as unknown as Db, claimed, refusalReason!);
              await insertIssueComment(tx, {
                companyId: claimed.companyId, issueId: claimed.id,
                body: `Paperclip cleared this monitor because heartbeat.wakeOnDemand.disabled prevents the assignee from accepting on-demand wakes. Restore an authorized execution or waiting path through recovery action ${resumeOwner.id}. Recovery owner: ${resumeOwner.ownerType}.`,
              });
              await logActivityInTransaction(tx as unknown as Db, {
                companyId: claimed.companyId, actorType: input.actorType, actorId: input.actorId,
                boardApiKeyId: input.boardApiKeyId ?? null, agentId: input.agentId, runId: input.runId,
                action: "issue.monitor_skipped", entityType: "issue", entityId: claimed.id,
                details: {
                  nextCheckAt: scheduledAtIso, attemptCount: nextAttemptCount, source: input.activitySource,
                  reason: refusalReason, clearReason: "dispatch_skipped", recoveryActionId: resumeOwner.id,
                },
              }, publications);
            });
            for (const publication of publications) publishActivity(publication);
            return { outcome: "skipped" as const, reason: refusalReason };
          }
          const blockerCause = executionDeferredCause &&
            ([...EXECUTION_RECONCILIATION_CAUSES, "execution_owner_active"] as readonly string[]).includes(executionDeferredCause)
            ? executionDeferredCause : undefined;
          const reason = executionDeferredCause ? "execution_reconciliation_required" : "monitor_dispatch_deferred";
          await releaseIssueMonitorWithDiagnostic(claimed, input, {
            action: "issue.monitor_deferred",
            reason,
            refusalReason,
            ...(blockerCause ? { blockerCause } : {}),
            blockerRecoveryActionId: executionDeferredRecoveryActionId,
            timeoutAt: parseMonitorDate(monitor?.timeoutAt ?? null),
          });
          return { outcome: "skipped" as const, reason };
        }
      }

      const consumed = await db.transaction(async tx => {
        await notifyStatusCardIssueChange(tx, claimed.companyId);
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        return tx.update(issues)
        .set({
          ...monitorOnlyDispatchPatch(buildIssueMonitorTriggeredPatch({
            issue: claimed,
            policy,
            triggeredAt: input.now,
          })),
          updatedAt: new Date(),
        })
        .where(issueMonitorClaimCondition(claimed))
        .returning({ id: issues.id });
      });
      if (consumed.length === 0) return { outcome: "triggered" as const };

      await logActivity(db, {
        companyId: claimed.companyId,
        actorType: input.actorType,
        actorId: input.actorId,
        boardApiKeyId: input.boardApiKeyId ?? null,
        agentId: input.agentId,
        runId: input.runId,
        action: "issue.monitor_triggered",
        entityType: "issue",
        entityId: claimed.id,
        details: {
          identifier: claimed.identifier,
          nextCheckAt: scheduledAtIso,
          lastTriggeredAt: input.now.toISOString(),
          attemptCount: nextAttemptCount,
          notes: claimed.monitorNotes ?? null,
          ...monitorMetadata,
          source: input.activitySource,
        },
      });

      return { outcome: "triggered" as const };
    } catch (err) {
      if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
        // An issue with no resolvable responsible user is not a dispatch
        // refusal the monitor caused: keep the monitor armed (diagnostic
        // release) instead of consuming it, so a later tick can retry once
        // the issue has an owner.
        if ((err.details as { code?: string } | undefined)?.code === "responsible_user_unresolved") {
          await releaseIssueMonitorWithDiagnostic(claimed, input, {
            action: "issue.monitor_dispatch_failed", reason: "responsible_user_unresolved",
            httpStatus: err.status,
          });
          return { outcome: "skipped" as const, reason: "responsible_user_unresolved" };
        }
        if (input.clearOnClientError) {
          await db.transaction(async tx => {
            await notifyIssueReviewState(tx, { companyId: claimed.companyId, issueId: claimed.id });
            await tx
            .update(issues)
            .set({
              ...monitorOnlyDispatchPatch(buildIssueMonitorClearedPatch({
                issue: claimed,
                policy,
                clearReason: "dispatch_skipped",
                clearedAt: input.now,
              })),
              updatedAt: new Date(),
            })
            .where(issueMonitorClaimCondition(claimed));
          });

          await logActivity(db, {
            companyId: claimed.companyId,
            actorType: input.actorType,
            actorId: input.actorId,
            boardApiKeyId: input.boardApiKeyId ?? null,
            agentId: input.agentId,
            runId: input.runId,
            action: "issue.monitor_skipped",
            entityType: "issue",
            entityId: claimed.id,
            details: {
              identifier: claimed.identifier,
              nextCheckAt: scheduledAtIso,
              attemptCount: nextAttemptCount,
              notes: claimed.monitorNotes ?? null,
              reason: err.message,
              source: input.activitySource,
            },
          });

          return { outcome: "skipped" as const, reason: err.message };
        }
      }
      await releaseIssueMonitorWithDiagnostic(claimed, input, {
        action: "issue.monitor_dispatch_failed",
        reason: "monitor_dispatch_failed",
        refusalReason,
        ...(err instanceof HttpError ? { httpStatus: err.status } : {}),
        timeoutAt: parseMonitorDate(monitor?.timeoutAt ?? null),
      });
      throw err;
    }
  }

  function noActiveNativeMonitorRun() {
    return sql`not exists (select 1 from ${heartbeatRuns} monitor_run
      where monitor_run.company_id = ${issues.companyId}
        and monitor_run.native_issue_id = ${issues.id}
        and monitor_run.runtime_mode = 'native'
        and (monitor_run.status in ('queued', 'running', 'scheduled_retry')
          or exists (select 1 from ${nativeRunFinalizations} monitor_finalization
            where monitor_finalization.company_id = monitor_run.company_id
              and monitor_finalization.run_id = monitor_run.id
              and monitor_finalization.phase not in ('committed', 'terminal_failure')
              and not (monitor_finalization.result_id is null
                and coalesce(monitor_finalization.failure_detail->>'replacementDenied', '') <> ''))))`;
  }

  async function triggerIssueMonitor(
    issueId: string,
    input?: {
      now?: Date;
      actorType?: "user" | "agent" | "system";
      actorId?: string | null;
      boardApiKeyId?: string | null;
      agentId?: string | null;
      runId?: string | null;
      wakeReason?: string;
    },
  ) {
    const now = input?.now ?? new Date();
    const actorType = input?.actorType ?? "system";
    const actorId =
      input?.actorId ?? (actorType === "system" ? "heartbeat_scheduler" : null);
    if (!actorId) {
      throw conflict("Issue monitor trigger requires an actor");
    }

    const issue = await db
      .select(issueMonitorDispatchColumns)
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!issue) {
      throw notFound("Issue not found");
    }
    if (!issue.monitorNextCheckAt) {
      throw conflict("Issue has no scheduled monitor");
    }
    if (!issue.assigneeAgentId || issue.assigneeUserId) {
      throw conflict("Issue monitor requires an agent assignee");
    }
    if (issue.status === "blocked" && actorType === "user" &&
      normalizeIssueExecutionPolicy(issue.executionPolicy ?? null)?.monitor?.serviceName === PROVIDER_QUOTA_MONITOR_SERVICE_NAME) {
      // Quota recovery schedules a bounded retry directly, rather than using
      // ordinary wake admission. It must not consume a blocked task's monitor.
      throw conflict("Resume this task before checking provider usage.", { code: "blocked_quota_monitor" });
    }
    // Fork: monitors also run on blocked tasks (ISSUE_MONITOR_DISPATCH_STATUSES), for
    // scheduled ticks and manual checks alike.
    if (!(ISSUE_MONITOR_DISPATCH_STATUSES as readonly string[]).includes(issue.status)) {
      throw conflict("Issue monitor can only run while the issue is in progress, in review, or blocked");
    }

    const staleClaimThreshold = new Date(now.getTime() - 5 * 60 * 1000);
    const claimed = await db.transaction(async (tx) => {
      // Do not replace a claim marker while its guarded recovery effect is in flight.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-monitor-exhaustion:${issueId}`}, 0))`);
      await notifyStatusCardIssueChange(tx, issue.companyId);
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
      const [updated] = await tx
        .update(issues)
        .set({
          monitorWakeRequestedAt: now,
        })
        .where(
          and(
            eq(issues.id, issueId),
            noActiveNativeMonitorRun(),
            sql`${issues.monitorNextCheckAt} is not null`,
            isNull(issues.assigneeUserId),
            sql`${issues.assigneeAgentId} is not null`,
            inArray(issues.status, [...ISSUE_MONITOR_DISPATCH_STATUSES]),
            or(
              isNull(issues.monitorWakeRequestedAt),
              lt(issues.monitorWakeRequestedAt, staleClaimThreshold),
            ),
          ),
        )
        .returning();
      return (updated ?? null) as IssueMonitorDispatchRow | null;
    });

    if (!claimed) {
      throw conflict("Issue monitor check is already in progress or waiting for the previous run to settle");
    }

    return dispatchClaimedIssueMonitor(claimed, {
      now,
      source: "on_demand",
      triggerDetail: "manual",
      wakeReason: input?.wakeReason ?? "issue_monitor_due",
      actorType,
      actorId,
      boardApiKeyId: input?.boardApiKeyId ?? null,
      agentId: input?.agentId ?? null,
      runId: input?.runId ?? null,
      clearOnClientError: false,
      activitySource: "manual",
    });
  }

  // A due monitor with no assignee has no agent to wake, so `dispatch` cannot
  // run. For the default `wake_owner` policy the monitor is the card's only
  // wake path, so it must surface a board recovery action instead of staying
  // armed and unreachable (SUP-24059). Other policies keep their previous
  // behaviour: unassigned cards are not selected.
  async function raiseUnassignedIssueMonitorRecovery(
    claimed: IssueMonitorDispatchRow,
    input: { now: Date },
  ) {
    if (claimed.assigneeAgentId || !claimed.monitorNextCheckAt) {
      throw conflict("Issue monitor is not an unassigned due monitor");
    }
    const scheduledAtIso = claimed.monitorNextCheckAt.toISOString();
    const policy = normalizeIssueExecutionPolicy(
      claimed.executionPolicy ?? null,
    );
    const monitor = policy?.monitor ?? null;
    const recoveryActionsSvc = issueRecoveryActionService(db);
    const fingerprint = `no_live_path_unowned:${claimed.companyId}:${claimed.id}`;

    try {
      // Any active or escalated action already gives the board a recovery
      // surface; upserting over a different kind would overwrite it in place.
      const existingAction = await recoveryActionsSvc.getActiveForIssue(
        claimed.companyId,
        claimed.id,
      );
      const createdAction = existingAction
        ? null
        : await recoveryActionsSvc.upsertSourceScoped({
            companyId: claimed.companyId,
            sourceIssueId: claimed.id,
            kind: "no_live_path_unowned",
            ownerType: "board",
            previousOwnerAgentId: null,
            cause: "no_live_path_unowned",
            fingerprint,
            evidence: {
              identifier: claimed.identifier,
              status: claimed.status,
              source: "issue_monitor_unassigned_due",
              monitorNextCheckAt: scheduledAtIso,
              monitorServiceName: monitor?.serviceName ?? null,
              monitorNotes: claimed.monitorNotes ?? null,
            },
            nextAction:
              "A scheduled monitor came due but this issue has no assignee, so no agent could be woken. Assign an owner agent or record an intentional manual resolution.",
            wakePolicy: null,
            monitorPolicy: null,
            maxAttempts: null,
            lastAttemptAt: input.now,
          });

      // Guard the clear with the claimed schedule: the awaits above leave a
      // window in which a re-arm can install a new monitorNextCheckAt, policy
      // and state. A stale clear would delete that schedule and write back the
      // old snapshot (SUP-24186). Zero rows means the re-arm won; leave it.
      const scheduledAt = claimed.monitorNextCheckAt;
      const cleared = await db.transaction(async (tx) => {
        await notifyIssueReviewState(tx, { companyId: claimed.companyId, issueId: claimed.id });
        return tx
          .update(issues)
          .set({
            ...buildIssueMonitorClearedPatch({
              issue: claimed,
              policy,
              clearReason: "invalid_assignee",
              clearedAt: input.now,
            }),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(issues.id, claimed.id),
              eq(issues.monitorNextCheckAt, scheduledAt),
            ),
          )
          .returning({ id: issues.id });
      });

      if (cleared.length === 0) {
        return { outcome: "skipped" as const, reason: "monitor_rearmed" };
      }

      await logActivity(db, {
        companyId: claimed.companyId,
        actorType: "system",
        actorId: "heartbeat_scheduler",
        agentId: null,
        runId: null,
        action: "issue.monitor_skipped",
        entityType: "issue",
        entityId: claimed.id,
        details: {
          identifier: claimed.identifier,
          nextCheckAt: scheduledAtIso,
          attemptCount: claimed.monitorAttemptCount ?? 0,
          notes: claimed.monitorNotes ?? null,
          serviceName: monitor?.serviceName ?? null,
          recoveryPolicy: monitorRecoveryPolicy(monitor),
          clearReason: "invalid_assignee",
          reason: "Issue has no assignee agent; board recovery action raised",
          recoveryActionCreated: Boolean(createdAction),
          source: "scheduled",
        },
      });

      if (createdAction?.kind === "no_live_path_unowned") {
        await logActivity(db, {
          companyId: claimed.companyId,
          actorType: "system",
          actorId: "issue_monitor_unassigned_due",
          action: "issue.no_live_path_unowned_escalated",
          entityType: "issue",
          entityId: claimed.id,
          details: {
            source: "heartbeat.issue_monitor_unassigned_due",
            fingerprint,
          },
        });
      }
      return { outcome: "skipped" as const, reason: "invalid_assignee" };
    } catch (err) {
      await db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        await notifyStatusCardIssueChange(tx, claimed.companyId);
        await tx
          .update(issues)
          .set({ monitorWakeRequestedAt: null, updatedAt: new Date() })
          .where(eq(issues.id, claimed.id));
      });
      throw err;
    }
  }

  // Dispatch eligibility for a scheduled monitor, independent of time and of
  // an in-flight claim: no human assignee, an agent assignee or the default
  // `wake_owner` policy, and a dispatchable status. `tickDueIssueMonitors` and
  // the unfireable scan both derive from this one predicate so the two stay
  // exact complements.
  function issueMonitorEligibleSql() {
    return and(
      isNull(issues.assigneeUserId),
      or(
        sql`${issues.assigneeAgentId} is not null`,
        sql`coalesce(${issues.executionPolicy}->'monitor'->>'recoveryPolicy', 'wake_owner') = 'wake_owner'`,
      ),
      inArray(issues.status, [...ISSUE_MONITOR_DISPATCH_STATUSES]),
    )!;
  }

  // A claim older than five minutes is treated as abandoned and can be taken
  // again. A fresh claim is an in-flight wake, not an unfireable monitor.
  function issueMonitorClaimableSql(now: Date) {
    const staleClaimThreshold = new Date(now.getTime() - 5 * 60 * 1000);
    return or(
      isNull(issues.monitorWakeRequestedAt),
      lt(issues.monitorWakeRequestedAt, staleClaimThreshold),
    )!;
  }

  // The scheduler fires a monitor only when it is due, eligible and claimable.
  function issueMonitorFireableSql(now: Date) {
    return and(
      sql`${issues.monitorNextCheckAt} is not null`,
      lte(issues.monitorNextCheckAt, now),
      eligibleDeferredMonitorCondition(now),
      issueMonitorEligibleSql(),
      issueMonitorClaimableSql(now),
    )!;
  }

  // A due monitor that is not eligible (an issue in `todo`/`backlog`/a closed
  // status, a human assignee, or no assignee with a non-`wake_owner` policy)
  // can never fire, and would otherwise stay armed with no activity row at all.
  // Record one `issue.monitor_unfireable` row per due schedule so the loss is
  // visible in the issue activity API. Detection only: the monitor stays armed
  // and no wake is routed. A due, eligible monitor that only fails the claim
  // check is an in-flight wake and is not reported.
  //
  // A row whose `details.nextCheckAt` equals the current `monitorNextCheckAt`
  // marks that schedule as reported; a re-arm to another time is reported again
  // when it comes due. The scan and its inserts run in one transaction that
  // holds a transaction-scoped advisory lock on a fixed key, so an overlapping
  // tick (the scheduler interval has no in-flight guard) skips the scan instead
  // of racing the NOT EXISTS check and writing a duplicate row.
  function unreportedUnfireableIssueMonitorSql() {
    return sql`not exists (
              select 1 from ${activityLog}
              where ${activityLog.companyId} = ${issues.companyId}
                and ${activityLog.entityType} = 'issue'
                and ${activityLog.entityId} = ${issues.id}::text
                and ${activityLog.action} = ${ISSUE_MONITOR_UNFIREABLE_ACTION}
                and ${activityLog.details}->>'nextCheckAt' = to_char(
                  date_trunc('milliseconds', ${issues.monitorNextCheckAt}) at time zone 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
                )
            )`;
  }

  async function reportUnfireableDueIssueMonitors(now: Date) {
    const publications: ActivityPublication[] = [];
    const reported = await db.transaction(async (tx) => {
      const [lock] = await tx.execute<{ acquired: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${ISSUE_MONITOR_UNFIREABLE_SCAN_LOCK_KEY}, 0)) as acquired`,
      );
      if (!lock?.acquired) return 0;

      const rows = await tx
        .select(issueMonitorDispatchColumns)
        .from(issues)
        .innerJoin(companies, eq(companies.id, issues.companyId))
        .where(
          and(
            eq(companies.status, "active"),
            sql`${issues.monitorNextCheckAt} is not null`,
            lte(issues.monitorNextCheckAt, now),
            sql`not (${issueMonitorEligibleSql()})`,
            unreportedUnfireableIssueMonitorSql(),
          ),
        )
        .orderBy(asc(issues.monitorNextCheckAt), asc(issues.updatedAt))
        .limit(50);

      let count = 0;
      for (const row of rows as IssueMonitorDispatchRow[]) {
        if (!row.monitorNextCheckAt) continue;
        const monitor =
          normalizeIssueExecutionPolicy(row.executionPolicy ?? null)?.monitor ??
          null;
        const recoveryPolicy = monitorRecoveryPolicy(monitor);
        const reasons: string[] = [];
        if (
          !(ISSUE_MONITOR_DISPATCH_STATUSES as readonly string[]).includes(
            row.status,
          )
        ) {
          reasons.push("status_not_dispatchable");
        }
        if (row.assigneeUserId) reasons.push("human_assignee");
        else if (!row.assigneeAgentId && recoveryPolicy !== "wake_owner") {
          reasons.push("no_assignee_agent");
        }
        await logActivityInTransaction(
          tx as unknown as Db,
          {
            companyId: row.companyId,
            actorType: "system",
            actorId: "heartbeat_scheduler",
            agentId: null,
            runId: null,
            action: ISSUE_MONITOR_UNFIREABLE_ACTION,
            entityType: "issue",
            entityId: row.id,
            details: {
              identifier: row.identifier,
              status: row.status,
              assigneeAgentId: row.assigneeAgentId,
              assigneeUserId: row.assigneeUserId,
              nextCheckAt: row.monitorNextCheckAt.toISOString(),
              attemptCount: row.monitorAttemptCount ?? 0,
              notes: row.monitorNotes ?? null,
              serviceName: monitor?.serviceName ?? null,
              recoveryPolicy,
              reason: reasons[0] ?? "not_dispatchable",
              reasons,
              source: "scheduled",
            },
          },
          publications,
        );
        count += 1;
      }
      return count;
    });
    // Publish only after the rows are committed.
    for (const publication of publications) publishActivity(publication);
    return reported;
  }

  async function tickDueIssueMonitors(now: Date, canContinue: () => boolean) {
    const fireable = issueMonitorFireableSql(now);
    const dueMonitors = await db
      .select(issueMonitorDispatchColumns)
      .from(issues)
      .innerJoin(companies, eq(companies.id, issues.companyId))
      .where(and(eq(companies.status, "active"), noActiveNativeMonitorRun(), fireable))
      .orderBy(asc(issues.monitorNextCheckAt), asc(issues.updatedAt))
      .limit(50);

    let triggered = 0;
    let skipped = 0;

    for (const due of dueMonitors) {
      if (!canContinue()) break;
      const claimed = await db.transaction(async (tx) => {
        // Claims and exhaustion effects share one lock so a stale tick cannot
        // invalidate the current claimant's guarded wake before it commits.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-monitor-exhaustion:${due.id}`}, 0))`);
        await notifyStatusCardIssueChange(tx, due.companyId);
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
        const [updated] = await tx
          .update(issues)
          .set({
            monitorWakeRequestedAt: now,
          })
          .where(and(eq(issues.id, due.id), noActiveNativeMonitorRun(), issueMonitorFireableSql(now)))
          .returning();
        return (updated ?? null) as IssueMonitorDispatchRow | null;
      });

      if (!claimed) continue;
      if (!canContinue()) break;

      try {
        const result = claimed.assigneeAgentId
          ? await dispatchClaimedIssueMonitor(claimed, {
              now,
              source: "automation",
              triggerDetail: "system",
              wakeReason: "issue_monitor_due",
              actorType: "system",
              actorId: "heartbeat_scheduler",
              boardApiKeyId: null,
              agentId: null,
              runId: null,
              clearOnClientError: true,
              activitySource: "scheduled",
            })
          : await raiseUnassignedIssueMonitorRecovery(claimed, { now });
        if (result.outcome === "triggered") triggered += 1;
        if (result.outcome === "skipped") skipped += 1;
      } catch (err) {
        logger.error({ err, issueId: claimed.id }, "issue monitor tick failed");
      }
    }

    let unfireable = 0;
    try {
      unfireable = await reportUnfireableDueIssueMonitors(now);
    } catch (err) {
      logger.error({ err }, "issue monitor unfireable scan failed");
    }

    return {
      checked: dueMonitors.length,
      triggered,
      skipped,
      unfireable,
    };
  }

  async function tickIssueMonitors(now = new Date(), canContinue: () => boolean = () => true) {
    if (!canContinue() || (await getSchedulingSuppression(true)).suppressed) {
      return { checked: 0, triggered: 0, skipped: 0 };
    }
    return tickDueIssueMonitors(now, canContinue);
  }

  // Fork: the deadline follows the fork's dispatch eligibility (blocked tasks and
  // unassigned `wake_owner` monitors fire too), and a due unfireable schedule that
  // was not reported yet (SUP-25400) is due now so the tick records it.
  async function nextIssueMonitorAt(): Promise<number | null> {
    if ((await getSchedulingSuppression(true)).suppressed) return null;
    const [row] = await db.select({ at: nextIssueMonitorAtSelectSql() })
      .from(issues).innerJoin(companies, eq(companies.id, issues.companyId))
      .where(and(eq(companies.status, "active"), noActiveNativeMonitorRun(),
        sql`${issues.monitorNextCheckAt} is not null`, nextIssueMonitorWhereCondition(), issueMonitorEligibleSql()));
    const [unfireable] = await db.select({ at: sql<string | null>`min(${issues.monitorNextCheckAt})` })
      .from(issues).innerJoin(companies, eq(companies.id, issues.companyId))
      .where(and(eq(companies.status, "active"), sql`${issues.monitorNextCheckAt} is not null`,
        sql`not (${issueMonitorEligibleSql()})`, unreportedUnfireableIssueMonitorSql()));
    const deadlines = [row?.at, unfireable?.at].filter((at): at is string => at != null)
      .map(at => new Date(at).getTime());
    return deadlines.length ? Math.min(...deadlines) : null;
  }

  async function recoverActiveSessionGoals() {
    if ((await getSchedulingSuppression()).suppressed) {
      return { scanned: 0, enqueued: 0 };
    }
    const sessions = await db
      .select({
        id: agentTaskSessions.id,
        companyId: agentTaskSessions.companyId,
        agentId: agentTaskSessions.agentId,
        issueId: agentTaskSessions.taskKey,
        revision: agentTaskSessions.goalRevision,
      })
      .from(agentTaskSessions)
      .innerJoin(
        issues,
        and(
          eq(issues.id, textAsUuid(agentTaskSessions.taskKey)),
          eq(issues.companyId, agentTaskSessions.companyId),
          eq(issues.assigneeAgentId, agentTaskSessions.agentId),
        ),
      )
      .where(
        and(
          eq(agentTaskSessions.goalDesiredState, "active"),
          eq(agentTaskSessions.goalStatus, "active"),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
    let enqueued = 0;
    for (const session of sessions) {
      const run = await enqueueWakeup(session.agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "goal_control",
        payload: { issueId: session.issueId, intent: "goal_recovery" },
        idempotencyKey: `goal_recovery:${session.id}:${session.revision}`,
        requestedByActorType: "system",
        contextSnapshot: {
          issueId: session.issueId,
          taskKey: session.issueId,
          resumeSessionGoalHeartbeat: true,
          skipIssueComment: true,
        },
      });
      if (run) enqueued += 1;
    }
    return { scanned: sessions.length, enqueued };
  }

  async function recoverPendingSessionGoalActions() {
    if ((await getSchedulingSuppression()).suppressed) {
      return { scanned: 0, enqueued: 0, alreadyQueued: 0, invalid: 0 };
    }
    const pending = await db
      .select({
        id: agentSessionGoalActions.id,
        requestId: agentSessionGoalActions.requestId,
        payload: agentSessionGoalActions.payloadJson,
        companyId: agentTaskSessions.companyId,
        agentId: agentTaskSessions.agentId,
        adapterType: agentTaskSessions.adapterType,
        issueId: agentTaskSessions.taskKey,
      })
      .from(agentSessionGoalActions)
      .innerJoin(
        agentTaskSessions,
        eq(agentTaskSessions.id, agentSessionGoalActions.sessionId),
      )
      .innerJoin(
        issues,
        and(
          eq(issues.id, textAsUuid(agentTaskSessions.taskKey)),
          eq(issues.companyId, agentTaskSessions.companyId),
          eq(issues.assigneeAgentId, agentTaskSessions.agentId),
        ),
      )
      .where(
        inArray(agentSessionGoalActions.status, [
          "pending",
          "delivering",
          "delivered",
        ]),
      )
      .orderBy(asc(agentSessionGoalActions.createdAt));

    let enqueued = 0;
    let alreadyQueued = 0;
    let invalid = 0;
    for (const action of pending) {
      const control = parseNativeSessionGoalControl(action.payload);
      if (!control || control.requestId !== action.requestId) {
        invalid += 1;
        await failRunnerGoalAction(
          db,
          {
            companyId: action.companyId,
            issueId: action.issueId,
            agentId: action.agentId,
            adapterType: action.adapterType,
          },
          action.requestId,
          "session_goal_control_payload_invalid",
        ).catch(() => undefined);
        continue;
      }

      const inFlight = await db
        .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, action.companyId),
            eq(heartbeatRuns.agentId, action.agentId),
            inArray(heartbeatRuns.status, [
              "queued",
              "scheduled_retry",
              "running",
            ]),
          ),
        )
        .then((runs) =>
          runs.some(
            (run) =>
              readNonEmptyString(
                parseObject(run.contextSnapshot).goalControlRequestId,
              ) === action.requestId,
          ),
        );
      if (inFlight) {
        alreadyQueued += 1;
        continue;
      }

      const run = await enqueueWakeup(action.agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "goal_control",
        payload: {
          issueId: action.issueId,
          requestId: action.requestId,
          intent: "goal_control_recovery",
        },
        idempotencyKey: `goal_control_recovery:${action.id}`,
        requestedByActorType: "system",
        contextSnapshot: {
          issueId: action.issueId,
          taskKey: action.issueId,
          // Goal controls reconcile the provider session itself and remain
          // valid after issue terminalization (for example, clearing a
          // completed goal from its retained widget).
          resumeIntent: true,
          goalControlRequestId: action.requestId,
          runnerGoalControl: control,
          skipIssueComment: true,
        },
      });
      if (run) enqueued += 1;
    }
    return { scanned: pending.length, enqueued, alreadyQueued, invalid };
  }

  async function eligibleTimerAgents() {
    const cutoff = await getWorktreeExecutionCutoff();

    const allAgents = await db
      .select({ ...getTableColumns(agents) })
      .from(agents)
      .innerJoin(companies, eq(companies.id, agents.companyId))
      .where(eq(companies.status, "active"));
    const agentsByCompany = groupAgentOrgRowsByCompany(
      allAgents.map(toAgentOrgRow),
    );
    const eligible: Array<{ agent: typeof agents.$inferSelect; intervalSec: number }> = [];

    for (const agent of allAgents) {
      const invokability = evaluateAgentInvokability(
        toAgentOrgRow(agent),
        agentsByCompany.get(agent.companyId) ?? [],
      );
      if (!invokability.invokable) continue;
      if (!supportsUnscopedTimerHeartbeat(agent)) continue;
      const policy = parseHeartbeatPolicy(agent);
      if (!policy.enabled || policy.intervalSec <= 0) continue;

      if (cutoff) {
        const eligibleIssue = await db
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, agent.companyId),
              eq(issues.assigneeAgentId, agent.id),
              inArray(issues.status, ["todo", "in_progress"]),
              gte(issues.createdAt, cutoff),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!eligibleIssue) continue;
      }

      eligible.push({ agent, intervalSec: policy.intervalSec });
    }
    return eligible;
  }

  // Fork: an external_pull agent's `lastHeartbeatAt` is its own check-in, so its
  // timer runs from the metadata claim (`timerBaselineMs`) instead.
  async function timerHeartbeatDeadline(agent: typeof agents.$inferSelect, intervalSec: number, now: Date) {
    const deadline = await nextTimerHeartbeatAt(agent, now);
    if (deadline === null) return null;
    const checkInDueAt = new Date(agent.lastHeartbeatAt ?? agent.createdAt).getTime() + intervalSec * 1000;
    const dueAt = timerBaselineMs(agent) + intervalSec * 1000;
    // A daily cap defers the deadline past the due time; keep that deferral.
    return deadline > checkInDueAt ? Math.max(deadline, dueAt) : dueAt;
  }

  async function nextAgentTimerAt(now = new Date()): Promise<number | null> {
    if ((await getSchedulingSuppression(true)).suppressed) return null;
    let next: number | null = null;
    for (const { agent, intervalSec } of await eligibleTimerAgents()) {
      const deadline = await timerHeartbeatDeadline(agent, intervalSec, now);
      if (deadline !== null) next = next === null ? deadline : Math.min(next, deadline);
    }
    return next;
  }

  async function tickAgentTimers(now = new Date(), canContinue: () => boolean = () => true) {
    if (!canContinue() || (await getSchedulingSuppression(true)).suppressed) return { checked: 0, enqueued: 0, skipped: 0 };
    let checked = 0, enqueued = 0, skipped = 0;
    for (const { agent, intervalSec } of await eligibleTimerAgents()) {
      if (!canContinue()) break;
      checked++;
      const deadline = await timerHeartbeatDeadline(agent, intervalSec, now);
      if (deadline === null || deadline > now.getTime()) continue;
      if (!canContinue()) break;
      const timerClaim = await claimDueTimerHeartbeat(agent, now, intervalSec);
      if (!timerClaim) continue;
      const run = await enqueueWakeup(agent.id, {
        source: "timer", triggerDetail: "system", reason: "heartbeat_timer",
        requestedByActorType: "system", requestedByActorId: "heartbeat_scheduler",
        contextSnapshot: { source: "scheduler", reason: "interval_elapsed", now: now.toISOString(),
          timerClaimWasFirstHeartbeat: timerClaim.wasFirstHeartbeat },
      });
      if (run) enqueued++; else skipped++;
    }
    return { checked, enqueued, skipped };
  }


  async function tickTimers(now = new Date()) {
    const timers = await tickAgentTimers(now);
    const monitors = await tickIssueMonitors(now);
    return { checked: timers.checked + monitors.checked,
      enqueued: timers.enqueued + monitors.triggered, skipped: timers.skipped + monitors.skipped };
  }

  return {
    triggerIssueMonitor,
    tickTimers,
    tickAgentTimers,
    nextAgentTimerAt,
    tickIssueMonitors,
    nextIssueMonitorAt,
    recoverActiveSessionGoals,
    recoverPendingSessionGoalActions,
  };
}
