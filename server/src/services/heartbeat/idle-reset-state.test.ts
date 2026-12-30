import { describe, expect, it } from "vitest";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { readIdleQuotaSchedule } from "./idle-quota-schedule.js";
import { readIdleRetrySchedule } from "./idle-retry-schedule.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const ISSUE_ID = "33333333-3333-4333-8333-333333333333";
const RUN_ID = "44444444-4444-4444-8444-444444444444";
const SOURCE_ID = "55555555-5555-4555-8555-555555555555";
const WAKE_ID = "66666666-6666-4666-8666-666666666666";
const RESET_STATE = { deliveredByAgentIds: [AGENT_ID] };
const IDLE_STATE = {
  status: "idle", currentStageId: null, currentStageIndex: null, currentStageType: null,
  currentParticipant: null, returnAssignee: null, completedStageIds: [],
  lastDecisionId: null, lastDecisionOutcome: null,
};

const owner = () => ({ reconciled: true, revision: "1" } as never);

// Minimal select chain: each select() call resolves to the next queued rows.
function fakeTx(rowSets: unknown[][]) {
  let call = 0;
  const select = () => {
    const rows = rowSets[call++] ?? [];
    const chain: Record<string, unknown> = {};
    for (const method of ["from", "leftJoin", "where", "orderBy", "limit"]) {
      chain[method] = () => chain;
    }
    chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve);
    return chain;
  };
  return { select } as never;
}

describe("idle quota schedule with a reset execution state", () => {
  it("does not block on a row holding only the delivery history", async () => {
    const nextCheckAt = new Date(Date.now() + 60_000);
    const row = {
      issue: {
        id: ISSUE_ID, companyId: COMPANY_ID, status: "in_progress",
        assigneeAgentId: AGENT_ID, assigneeUserId: null, hiddenAt: null,
        executionRunId: null, checkoutRunId: null, conversationAgentId: null,
        monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null, monitorAttemptCount: 0,
        executionState: RESET_STATE,
        executionPolicy: {
          stages: [],
          monitor: {
            nextCheckAt: nextCheckAt.toISOString(),
            serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
            externalRef: SOURCE_ID,
          },
        },
      },
      source: {
        id: SOURCE_ID, companyId: COMPANY_ID, agentId: AGENT_ID, status: "failed",
        finishedAt: new Date(), costAccountingPending: false, runtimeMode: "legacy",
        contextSnapshot: { issueId: ISSUE_ID },
      },
      target: { id: AGENT_ID, companyId: COMPANY_ID, status: "idle" },
      company: { id: COMPANY_ID, status: "active" },
    };
    const schedule = await readIdleQuotaSchedule(fakeTx([[row]]), Date.now(), owner);
    expect(schedule.blocked).toBe(false);
    expect(schedule.issueWaits).toEqual([
      { kind: "provider_quota", issueId: ISSUE_ID, sourceRunId: SOURCE_ID, targetAgentId: AGENT_ID, reviewer: false },
    ]);
  });

  it("does not block on a valid idle execution state", async () => {
    const nextCheckAt = new Date(Date.now() + 60_000);
    const row = {
      issue: {
        id: ISSUE_ID, companyId: COMPANY_ID, status: "in_progress",
        assigneeAgentId: AGENT_ID, assigneeUserId: null, hiddenAt: null,
        executionRunId: null, checkoutRunId: null, conversationAgentId: null,
        monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null, monitorAttemptCount: 0,
        executionState: IDLE_STATE,
        executionPolicy: {
          stages: [],
          monitor: {
            nextCheckAt: nextCheckAt.toISOString(),
            serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
            externalRef: SOURCE_ID,
          },
        },
      },
      source: {
        id: SOURCE_ID, companyId: COMPANY_ID, agentId: AGENT_ID, status: "failed",
        finishedAt: new Date(), costAccountingPending: false, runtimeMode: "legacy",
        contextSnapshot: { issueId: ISSUE_ID },
      },
      target: { id: AGENT_ID, companyId: COMPANY_ID, status: "idle" },
      company: { id: COMPANY_ID, status: "active" },
    };
    const schedule = await readIdleQuotaSchedule(fakeTx([[row]]), Date.now(), owner);
    expect(schedule.blocked).toBe(false);
  });
});

describe("idle retry schedule with a reset execution state", () => {
  it("does not block on a row holding only the delivery history", async () => {
    const row = {
      run: {
        id: RUN_ID, companyId: COMPANY_ID, agentId: AGENT_ID, scopeKind: "issue", issueId: ISSUE_ID,
        nativeIssueId: null, nativeSessionId: null, scopedContinuation: false,
        responsibleUserId: null, responsibleUserActive: false, agentMemberActive: true,
        processPid: null, processGroupId: null, processStartedAt: null, hasProcessSettlement: false,
        controllerBootId: null, controllerLeaseExpiresAt: null, wakeupRequestId: WAKE_ID,
        status: "scheduled_retry", scheduledRetryAt: new Date(Date.now() + 60_000),
        runtimeMode: "legacy", startedAt: null, finishedAt: null, costAccountingPending: false,
        resultJson: {},
      },
      source: {
        id: SOURCE_ID, companyId: COMPANY_ID, agentId: AGENT_ID, scopeKind: "issue", issueId: ISSUE_ID,
        contextIssueId: ISSUE_ID, contextStageId: null, scopedContinuation: false,
        nativeIssueId: null, nativeSessionId: null, hasCancellation: false, safePreparationFailure: false,
        status: "failed", runtimeMode: "legacy", processPid: null, processGroupId: null,
        processStartedAt: null, startedAt: new Date(), finishedAt: new Date(), legacyProcessSettlement: null,
        controllerBootId: null, controllerLeaseExpiresAt: null, settled: true, executionStage: null,
      },
      wake: {
        id: WAKE_ID, companyId: COMPANY_ID, agentId: AGENT_ID, runId: RUN_ID,
        status: "queued", finishedAt: null,
      },
      agent: { id: AGENT_ID, companyId: COMPANY_ID, status: "idle" },
      company: { id: COMPANY_ID, status: "active" },
      issue: {
        id: ISSUE_ID, companyId: COMPANY_ID, assigneeAgentId: AGENT_ID, assigneeUserId: null,
        status: "in_progress", hiddenAt: null, executionRunId: null, checkoutRunId: null,
        conversationAgentId: null, monitorNextCheckAt: null, monitorWakeRequestedAt: null,
        executionState: RESET_STATE, executionPolicy: { monitor: null, stages: [] },
      },
    };
    const schedule = await readIdleRetrySchedule(fakeTx([[row], []]), Date.now(), owner);
    expect(schedule.blocked).toBe(false);
    expect(schedule.runIds).toEqual([RUN_ID]);
  });

  it("does not block on a valid idle execution state", async () => {
    const row = {
      run: {
        id: RUN_ID, companyId: COMPANY_ID, agentId: AGENT_ID, scopeKind: "issue", issueId: ISSUE_ID,
        nativeIssueId: null, nativeSessionId: null, scopedContinuation: false,
        responsibleUserId: null, responsibleUserActive: false, agentMemberActive: true,
        processPid: null, processGroupId: null, processStartedAt: null, hasProcessSettlement: false,
        controllerBootId: null, controllerLeaseExpiresAt: null, wakeupRequestId: WAKE_ID,
        status: "scheduled_retry", scheduledRetryAt: new Date(Date.now() + 60_000),
        runtimeMode: "legacy", startedAt: null, finishedAt: null, costAccountingPending: false,
        resultJson: {},
      },
      source: {
        id: SOURCE_ID, companyId: COMPANY_ID, agentId: AGENT_ID, scopeKind: "issue", issueId: ISSUE_ID,
        contextIssueId: ISSUE_ID, contextStageId: null, scopedContinuation: false,
        nativeIssueId: null, nativeSessionId: null, hasCancellation: false, safePreparationFailure: false,
        status: "failed", runtimeMode: "legacy", processPid: null, processGroupId: null,
        processStartedAt: null, startedAt: new Date(), finishedAt: new Date(), legacyProcessSettlement: null,
        controllerBootId: null, controllerLeaseExpiresAt: null, settled: true, executionStage: null,
      },
      wake: {
        id: WAKE_ID, companyId: COMPANY_ID, agentId: AGENT_ID, runId: RUN_ID,
        status: "queued", finishedAt: null,
      },
      agent: { id: AGENT_ID, companyId: COMPANY_ID, status: "idle" },
      company: { id: COMPANY_ID, status: "active" },
      issue: {
        id: ISSUE_ID, companyId: COMPANY_ID, assigneeAgentId: AGENT_ID, assigneeUserId: null,
        status: "in_progress", hiddenAt: null, executionRunId: null, checkoutRunId: null,
        conversationAgentId: null, monitorNextCheckAt: null, monitorWakeRequestedAt: null,
        executionState: IDLE_STATE, executionPolicy: { monitor: null, stages: [] },
      },
    };
    const schedule = await readIdleRetrySchedule(fakeTx([[row], []]), Date.now(), owner);
    expect(schedule.blocked).toBe(false);
    expect(schedule.runIds).toEqual([RUN_ID]);
  });
});
