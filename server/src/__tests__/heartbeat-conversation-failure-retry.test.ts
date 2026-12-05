import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getServerAdapter, registerServerAdapter } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON } from "../services/heartbeat/fork-helpers.js";
import { EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON } from "../services/heartbeat/run-state.js";

const ASSIGNEE_CONVERSATION_RETRY_REASON = "transient_failure";
const ASSIGNEE_CONVERSATION_WAKE_REASON = "transient_failure_retry";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres conversation failure retry tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// A failed legacy turn of a conversation adapter (hermes_local here) is stamped
// `continue_conversation_v1` and still owns its environment lease until executeRun's
// cleanup. Its release must hand the task to a counted, gate-deferrable scheduled retry
// (upstream wake-queue `conversation_retry_requested`), not an immediate successor the
// claim gate cancels as `execution_reconciliation_required`, which the stranded sweep then
// turns into a false board reconciliation hold and a blocked card.
describeEmbeddedPostgres("legacy conversation turn failure retry", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const originalAdapter = getServerAdapter("hermes_local");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-conversation-failure-retry-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Fixture owner",
      email: "owner@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }, 20_000);

  afterAll(async () => {
    registerServerAdapter(originalAdapter);
    await tempDb?.cleanup();
  });

  it("schedules a bounded conversation retry instead of a gate-cancelled successor", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "HermesCoder",
      role: "engineer",
      status: "idle",
      adapterType: "hermes_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Continue the conversation after a failed turn",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    const execute = vi.fn(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "boom: the CLI exited",
    }));
    registerServerAdapter({ ...originalAdapter, execute });
    const heartbeat = heartbeatService(db);
    const issueStatuses = new Set<string>();
    const recordIssueStatus = async () => {
      const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      issueStatuses.add(row.status);
    };

    const first = await heartbeat.invoke(
      agentId,
      "on_demand",
      { issueId, taskId: issueId },
      "manual",
      { actorType: "user", actorId: "responsible-user" },
    );
    expect(first).not.toBeNull();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await recordIssueStatus();

    const source = await heartbeat.getRun(first!.id);
    expect(source).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
    expect(source?.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    const successors = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, first!.id)));
    expect(successors).toHaveLength(1);
    const [retry] = successors;
    expect(retry).toMatchObject({ status: "scheduled_retry", retryOfRunId: first!.id, scheduledRetryAttempt: 1 });
    expect(retry.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    expectAssigneeConversationRetry(retry, first!.id);
    await expectAssigneeWake(retry);
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.errorCode, "execution_reconciliation_required"),
    ))).toEqual([]);

    // The stranded sweep and the unrecoverable-execution settle see a live execution path.
    await heartbeat.reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
    await recordIssueStatus();

    // The lease was released by executeRun's cleanup; the due retry runs the next turn.
    await heartbeat.promoteDueScheduledRetries(retry.scheduledRetryAt!);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await recordIssueStatus();
    expect(execute).toHaveBeenCalledTimes(2);
    expect((await heartbeat.getRun(retry.id))?.status).toBe("failed");

    await heartbeat.reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
    await recordIssueStatus();

    const actions = await db.select({ kind: issueRecoveryActions.kind }).from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(actions.map((action) => action.kind)).not.toContain("legacy_execution_requires_reconciliation");
    expect([...issueStatuses]).not.toContain("blocked");
  }, 60_000);

  function expectAssigneeConversationRetry(
    retry: typeof heartbeatRuns.$inferSelect,
    sourceRunId: string,
  ) {
    expect(retry).toMatchObject({
      status: "scheduled_retry",
      retryOfRunId: sourceRunId,
      scheduledRetryAttempt: 1,
      scheduledRetryReason: ASSIGNEE_CONVERSATION_RETRY_REASON,
    });
    expect(retry.scheduledRetryReason).not.toBe(EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON);
    expect(retry.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    expect(retry.contextSnapshot).toMatchObject({
      retryReason: ASSIGNEE_CONVERSATION_RETRY_REASON,
      wakeReason: ASSIGNEE_CONVERSATION_WAKE_REASON,
    });
    expect(retry.contextSnapshot?.wakeReason).not.toBe(EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON);
  }

  async function expectAssigneeWake(retry: typeof heartbeatRuns.$inferSelect) {
    const [wake] = await db.select({ reason: agentWakeupRequests.reason }).from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, retry.wakeupRequestId!));
    expect(wake?.reason).toBe(ASSIGNEE_CONVERSATION_WAKE_REASON);
    expect(wake?.reason).not.toBe(EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON);
  }

  function expectParticipantConversationRetry(
    retry: typeof heartbeatRuns.$inferSelect,
    sourceRunId: string,
  ) {
    expect(retry).toMatchObject({
      status: "scheduled_retry",
      retryOfRunId: sourceRunId,
      scheduledRetryAttempt: 1,
      scheduledRetryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
    });
    expect(retry.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    expect(retry.contextSnapshot).toMatchObject({
      retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_RETRY_REASON,
      wakeReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON,
    });
  }

  function expectForkContinuation(retry: typeof heartbeatRuns.$inferSelect, sourceRunId: string) {
    expect(retry).toMatchObject({
      retryOfRunId: sourceRunId,
      scheduledRetryAttempt: 0,
    });
    expect(retry.status).not.toBe("scheduled_retry");
    expect(retry.scheduledRetryReason).not.toBe(ASSIGNEE_CONVERSATION_RETRY_REASON);
    expect(retry.contextSnapshot).toMatchObject({
      retryReason: "issue_continuation_needed",
      wakeReason: "issue_continuation_needed",
    });
  }

  async function releaseSeededLegacyTurn(input: {
    review: boolean;
    held: boolean;
    status: "failed" | "timed_out";
    errorCode: string;
    policy: boolean;
    claimedAdapterType: string;
    otherAgentDeferredWake?: boolean;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const stageId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "HermesCoder",
      role: "engineer",
      status: "idle",
      adapterType: "hermes_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Seeded legacy conversation turn",
      status: input.review ? "in_review" : "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      ...(input.review ? {
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId, userId: null },
          returnAssignee: { type: "agent", agentId, userId: null },
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      } : {}),
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: input.status,
      errorCode: input.errorCode,
      error: "local fixture failure",
      runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(),
      executionStage: "running",
      startedAt: new Date(),
      finishedAt: new Date(),
      runnerProfileJson: { adapterDispatch: { adapterType: input.claimedAdapterType } },
      ...(input.policy ? { resultJson: { conversationContinuation: "continue_conversation_v1" } } : {}),
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: input.review ? "execution_review_requested" : "issue_assigned",
      },
    });
    await db.update(issues).set({
      executionRunId: runId,
      executionAgentNameKey: "hermescoder",
      executionLockedAt: new Date(),
    }).where(eq(issues.id, issueId));
    if (input.held) {
      await db.insert(environmentLeases).values({
        companyId,
        heartbeatRunId: runId,
        issueId,
        provider: "local",
        status: "active",
      });
    }
    let otherAgentId: string | null = null;
    let otherAgentWakeId: string | null = null;
    if (input.otherAgentDeferredWake) {
      otherAgentId = randomUUID();
      otherAgentWakeId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId,
        companyId,
        name: "MentionedAgent",
        role: "engineer",
        status: "idle",
        adapterType: "hermes_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true } },
        permissions: {},
      });
      await db.insert(agentWakeupRequests).values({
        id: otherAgentWakeId,
        companyId,
        agentId: otherAgentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_comment_mentioned",
        status: "deferred_issue_execution",
        payload: { issueId },
        requestedByActorType: "agent",
        requestedByActorId: agentId,
      });
    }
    registerServerAdapter({
      ...originalAdapter,
      execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, summary: "local fixture complete" })),
    });
    const heartbeat = heartbeatService(db);
    const source = await heartbeat.getRun(runId);
    expect(source).toMatchObject({ status: input.status, errorCode: input.errorCode, runtimeMode: "legacy" });
    expect(source?.processPid ?? null).toBeNull();
    if (input.policy) {
      expect(source?.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    } else {
      expect(source?.resultJson?.conversationContinuation).toBeUndefined();
    }
    const leases = await db.select({ id: environmentLeases.id, status: environmentLeases.status })
      .from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, runId));
    expect(leases).toHaveLength(input.held ? 1 : 0);
    if (input.held) expect(leases[0]).toMatchObject({ status: "active" });
    await heartbeat.releaseIssueExecutionAndPromote(source!);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const successors = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId),
    ));
    if (!input.otherAgentDeferredWake) expect(successors).toHaveLength(1);
    return {
      companyId, agentId, issueId, runId, heartbeat, successor: successors[0]!, successors, otherAgentId, otherAgentWakeId,
    };
  }

  it("schedules a counted conversation retry when a legacy turn times out", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "HermesCoder",
      role: "engineer",
      status: "idle",
      adapterType: "hermes_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Continue the conversation after a timed-out turn",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    const execute = vi.fn(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: true,
      errorMessage: "boom: the CLI timed out",
    }));
    registerServerAdapter({ ...originalAdapter, execute });
    const heartbeat = heartbeatService(db);
    const issueStatuses = new Set<string>();
    const recordIssueStatus = async () => {
      const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      issueStatuses.add(row.status);
    };

    const first = await heartbeat.invoke(
      agentId,
      "on_demand",
      { issueId, taskId: issueId },
      "manual",
      { actorType: "user", actorId: "responsible-user" },
    );
    expect(first).not.toBeNull();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await recordIssueStatus();

    const source = await heartbeat.getRun(first!.id);
    expect(source).toMatchObject({ status: "timed_out", errorCode: "timeout" });
    expect(source?.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    const successors = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, first!.id)));
    expect(successors).toHaveLength(1);
    const [retry] = successors;
    expectAssigneeConversationRetry(retry, first!.id);
    await expectAssigneeWake(retry);
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.errorCode, "execution_reconciliation_required"),
    ))).toEqual([]);

    await heartbeat.reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
    await recordIssueStatus();

    await heartbeat.promoteDueScheduledRetries(retry.scheduledRetryAt!);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await recordIssueStatus();
    expect(execute).toHaveBeenCalledTimes(2);
    expect((await heartbeat.getRun(retry.id))?.status).toBe("timed_out");

    await heartbeat.reconcileStrandedAssignedIssues();
    await settleUnrecoverableExecutions(db);
    await recordIssueStatus();

    const actions = await db.select({ kind: issueRecoveryActions.kind }).from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(actions.map((action) => action.kind)).not.toContain("legacy_execution_requires_reconciliation");
    expect([...issueStatuses]).not.toContain("blocked");
  }, 60_000);

  it("schedules a review-participant conversation retry with the participant recovery reasons", async () => {
    const { successor, runId } = await releaseSeededLegacyTurn({
      review: true,
      held: true,
      status: "failed",
      errorCode: "adapter_failed",
      policy: true,
      claimedAdapterType: "hermes_local",
    });
    expectParticipantConversationRetry(successor, runId);
    const [wake] = await db.select({ reason: agentWakeupRequests.reason }).from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, successor.wakeupRequestId!));
    expect(wake?.reason).toBe(EXECUTION_REVIEW_PARTICIPANT_RECOVERY_WAKE_REASON);
    expect(wake?.reason).not.toBe(ASSIGNEE_CONVERSATION_WAKE_REASON);
  }, 60_000);

  it("does not schedule a conversation retry without conversation policy", async () => {
    const { successor, runId } = await releaseSeededLegacyTurn({
      review: false,
      held: false,
      status: "failed",
      errorCode: "adapter_failed",
      policy: false,
      claimedAdapterType: "process",
    });
    expectForkContinuation(successor, runId);
  }, 60_000);

  it("schedules a conversation retry for a retryable failure with no lease owner", async () => {
    const { successor, runId } = await releaseSeededLegacyTurn({
      review: false,
      held: false,
      status: "failed",
      errorCode: "adapter_failed",
      policy: true,
      claimedAdapterType: "hermes_local",
    });
    expectAssigneeConversationRetry(successor, runId);
    await expectAssigneeWake(successor);
  }, 60_000);

  it("schedules a conversation retry for a non-retryable failure that still holds its environment lease", async () => {
    const { successor, runId } = await releaseSeededLegacyTurn({
      review: false,
      held: true,
      status: "failed",
      errorCode: "setup_failed",
      policy: true,
      claimedAdapterType: "hermes_local",
    });
    expectAssigneeConversationRetry(successor, runId);
    await expectAssigneeWake(successor);
  }, 60_000);

  it("keeps issue continuation when a non-retryable failure has released its owner", async () => {
    const { successor, runId } = await releaseSeededLegacyTurn({
      review: false,
      held: false,
      status: "failed",
      errorCode: "setup_failed",
      policy: true,
      claimedAdapterType: "hermes_local",
    });
    expectForkContinuation(successor, runId);
  }, 60_000);

  it("schedules the assignee conversation retry while another agent's deferred wake stays deferred", async () => {
    const seeded = await releaseSeededLegacyTurn({
      review: false,
      held: true,
      status: "failed",
      errorCode: "adapter_failed",
      policy: true,
      claimedAdapterType: "hermes_local",
      otherAgentDeferredWake: true,
    });
    expect(seeded.successors).toHaveLength(1);
    const successor = seeded.successors[0]!;
    expect(successor).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryAttempt: 1,
      retryOfRunId: seeded.runId,
    });
    expect(successor.resultJson).toMatchObject({ conversationContinuation: "continue_conversation_v1" });
    expectAssigneeConversationRetry(successor, seeded.runId);
    await expectAssigneeWake(successor);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, seeded.otherAgentWakeId!));
    expect(wake).toMatchObject({
      id: seeded.otherAgentWakeId,
      agentId: seeded.otherAgentId,
      status: "deferred_issue_execution",
      reason: "issue_comment_mentioned",
      runId: null,
      error: null,
      finishedAt: null,
    });
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, seeded.companyId),
      eq(heartbeatRuns.agentId, seeded.otherAgentId!),
    ))).toEqual([]);
  }, 60_000);
});
