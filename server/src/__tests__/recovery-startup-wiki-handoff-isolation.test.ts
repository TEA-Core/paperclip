import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
  pluginManagedResources,
  plugins,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import { issueService } from "../services/issues.js";
import { recoveryService } from "../services/recovery/service.js";

const issueUpdateHook = vi.hoisted(() => ({
  failures: new Map<string, () => Error>(),
}));

vi.mock("../services/issues.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issues.js")>("../services/issues.js");
  return {
    ...actual,
    issueService: (...args: Parameters<typeof actual.issueService>) => {
      const service = actual.issueService(...args);
      const update = service.update.bind(service);
      service.update = async (...updateArgs: Parameters<typeof update>) => {
        const issueId = updateArgs[0];
        const failure = issueUpdateHook.failures.get(issueId);
        if (failure) throw failure();
        return update(...updateArgs);
      };
      return service;
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping startup wiki-handoff recovery tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("startup recovery wiki handoff isolation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-startup-wiki-guard-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    issueUpdateHook.failures.clear();
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(agentWakeupRequests);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(pluginManagedResources);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(plugins);
    await db.delete(companies);
  });
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const maintainerId = randomUUID();
    const intruderId = randomUUID();
    const coderId = randomUUID();
    const prefix = `WG${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Startup Wiki Guard",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const pluginId = randomUUID();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclipai.plugin-llm-wiki",
      packageName: "@paperclipai/plugin-llm-wiki",
      version: "0.1.0",
      apiVersion: 1,
      categories: [],
      manifestJson: {} as never,
      status: "ready",
      installOrder: 1,
    });
    await db.insert(agents).values([
      {
        id: maintainerId,
        companyId,
        name: "Wiki Maintainer",
        role: "knowledge-maintainer",
        status: "paused",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: intruderId,
        companyId,
        name: "coder-LE",
        role: "engineer",
        status: "paused",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: coderId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "idle",
        capabilities: "Implement and verify repository changes.",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ] as never);
    await db.insert(pluginManagedResources).values({
      companyId,
      pluginId,
      pluginKey: "paperclipai.plugin-llm-wiki",
      resourceKind: "agent",
      resourceKey: "wiki-maintainer",
      resourceId: maintainerId,
      defaultsJson: {},
    });
    return { companyId, maintainerId, intruderId, coderId, prefix };
  }

  function reviewState(agentId: string, stageId: string) {
    return {
      status: "pending",
      currentStageId: stageId,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId, userId: null },
      returnAssignee: { type: "agent", agentId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
  }

  async function seedWikiHandoff(input: {
    companyId: string;
    prefix: string;
    intruderId: string;
    issueNumber: number;
  }) {
    const issueId = randomUUID();
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      description: null,
      status: "in_review",
      priority: "medium",
      assigneeAgentId: input.intruderId,
      issueNumber: input.issueNumber,
      identifier: `${input.prefix}-${input.issueNumber}`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: stageId,
            type: "review",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: input.intruderId, userId: null }],
          },
        ],
      },
      executionState: reviewState(input.intruderId, stageId),
    });
    return issueId;
  }

  async function seedOrdinaryStranded(input: {
    companyId: string;
    prefix: string;
    coderId: string;
    issueNumber: number;
  }) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "Ordinary stranded card",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: input.coderId,
      issueNumber: input.issueNumber,
      identifier: `${input.prefix}-${input.issueNumber}`,
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: input.companyId,
      agentId: input.coderId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "model_not_found: requested model does not exist",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-11-07T10:00:00.000Z"),
      finishedAt: new Date("2026-11-07T10:01:00.000Z"),
      contextSnapshot: { issueId },
    });
    return issueId;
  }

  it("parks a non-canonical Wiki handoff without throwing and still processes the other stranded card", async () => {
    const seeded = await seedCompany();
    const wikiIssueId = await seedWikiHandoff({ ...seeded, issueNumber: 1 });
    const ordinaryIssueId = await seedOrdinaryStranded({ ...seeded, issueNumber: 2 });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(result.issueIds).toEqual(expect.arrayContaining([wikiIssueId, ordinaryIssueId]));
    const [wiki, ordinary] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, wikiIssueId)).then((rows) => rows[0]),
      db.select().from(issues).where(eq(issues.id, ordinaryIssueId)).then((rows) => rows[0]),
    ]);
    expect(wiki).toMatchObject({ status: "blocked", assigneeAgentId: seeded.intruderId });
    expect(ordinary?.status).toBe("blocked");
  });

  async function seedQuotaRun(input: { companyId: string; agentId: string; issueId: string }) {
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "manual",
      status: "failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      error: "Provider quota exceeded for this model.",
      errorCode: "adapter_failed",
      startedAt: new Date("2026-11-07T10:00:00.000Z"),
      finishedAt: new Date("2026-11-07T10:01:00.000Z"),
      contextSnapshot: { issueId: input.issueId },
    });
  }

  it("arms a provider-quota monitor on a non-canonical Wiki handoff in_progress instead of stranding it", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 31,
      identifier: `${seeded.prefix}-31`,
    });
    await seedQuotaRun({ companyId: seeded.companyId, agentId: seeded.coderId, issueId });
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    try {
      const result = await recoveryService(db, { enqueueWakeup: vi.fn(async () => null) }).reconcileStrandedAssignedIssues();
      expect(result.providerQuotaMonitored).toBe(1);
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue).toMatchObject({ status: "in_progress", assigneeAgentId: seeded.coderId, monitorScheduledBy: "assignee" });
      expect(issue?.monitorNextCheckAt).toBeInstanceOf(Date);
      expect(issue?.executionPolicy).toMatchObject({ monitor: { serviceName: "AI provider quota" } });
      expect(errorSpy).not.toHaveBeenCalledWith(expect.objectContaining({ issueId }), expect.stringContaining("skipped a card"));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("arms a provider-quota monitor on a non-canonical Wiki handoff in_review with an invokable participant", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 32,
      identifier: `${seeded.prefix}-32`,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: seeded.coderId, userId: null }] }],
      },
      executionState: reviewState(seeded.coderId, stageId),
    });
    await seedQuotaRun({ companyId: seeded.companyId, agentId: seeded.coderId, issueId });
    const result = await recoveryService(db, { enqueueWakeup: vi.fn(async () => null) }).reconcileStrandedAssignedIssues();
    expect(result.providerQuotaMonitored).toBe(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status: "in_review", assigneeAgentId: seeded.coderId, monitorScheduledBy: "assignee" });
    expect(issue?.monitorNextCheckAt).toBeInstanceOf(Date);
    expect(issue?.executionPolicy).toMatchObject({ monitor: { serviceName: "AI provider quota" }, stages: [{ id: stageId }] });
  });

  it("arms an exhausted board monitor on a non-canonical Wiki handoff instead of losing the board item", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 33,
      identifier: `${seeded.prefix}-33`,
    });
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId: seeded.companyId,
      sourceIssueId: issueId,
      kind: "workspace_validation",
      status: "escalated",
      ownerType: "board",
      previousOwnerAgentId: seeded.coderId,
      cause: "workspace_validation_failed",
      fingerprint: "wiki-handoff-exhausted",
      attemptCount: 5,
      maxAttempts: 5,
      nextAction: "Repair the failure.",
      outcome: "exhausted",
      evidence: { identifier: `${seeded.prefix}-33` },
      lastAttemptAt: new Date("2026-11-07T10:00:00.000Z"),
    });
    const result = await recoveryService(db, { enqueueWakeup: vi.fn(async () => null) }).reconcileExhaustedRecoveryDrain();
    expect(result.monitorArmed).toBe(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ assigneeAgentId: seeded.coderId, monitorScheduledBy: "board" });
    expect(issue?.monitorNextCheckAt).toBeInstanceOf(Date);
  });

  it("refuses a monitor-only Wiki handoff write without a reason, allows it with one, and still refuses non-monitor changes carrying a reason", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    const stageId = randomUUID();
    const basePolicy = {
      mode: "normal" as const,
      commentRequired: true,
      stages: [{ id: stageId, type: "review" as const, approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent" as const, agentId: seeded.coderId, userId: null }] }],
    };
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 34,
      identifier: `${seeded.prefix}-34`,
      executionPolicy: basePolicy,
    });
    const monitorPolicy = {
      ...basePolicy,
      monitor: {
        nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
        notes: "Provider usage quota reached.",
        scheduledBy: "assignee" as const,
        kind: "external_service" as const,
        serviceName: "AI provider quota",
        externalRef: randomUUID(),
        timeoutAt: null,
        maxAttempts: null,
        recoveryPolicy: "wake_owner" as const,
      },
    };
    const svc = issueService(db);
    await expect(svc.update(issueId, { executionPolicy: monitorPolicy, monitorNextCheckAt: new Date(monitorPolicy.monitor.nextCheckAt) }))
      .rejects.toMatchObject({ status: 422, details: { reason: "wiki_handoff_non_canonical_assignee" } });
    await expect(svc.update(issueId, {
      executionPolicy: monitorPolicy,
      monitorNextCheckAt: new Date(monitorPolicy.monitor.nextCheckAt),
      monitorScheduledBy: "assignee",
      monitorNotes: monitorPolicy.monitor.notes,
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    } as never)).resolves.toMatchObject({ assigneeAgentId: seeded.coderId, monitorScheduledBy: "assignee" });
    await expect(svc.update(issueId, {
      executionPolicy: monitorPolicy,
      assigneeAgentId: seeded.maintainerId,
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    } as never)).rejects.toMatchObject({ status: 422 });
    await expect(svc.update(issueId, {
      executionPolicy: { ...monitorPolicy, stages: [] },
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    } as never)).rejects.toMatchObject({ status: 422 });
  });

  it.each([
    ["executionState.status", (s: Record<string, unknown>) => { s.status = "completed"; }],
    ["executionState.currentStageId", (s: Record<string, unknown>) => { s.currentStageId = randomUUID(); }],
    ["executionState.currentStageIndex", (s: Record<string, unknown>) => { s.currentStageIndex = 1; }],
    ["executionState.currentStageType", (s: Record<string, unknown>) => { s.currentStageType = "approval"; }],
    ["executionState.currentParticipant.agentId", (s: Record<string, unknown>) => { (s.currentParticipant as Record<string, unknown>).agentId = randomUUID(); }],
    ["executionState.currentParticipant.type", (s: Record<string, unknown>) => { s.currentParticipant = { type: "user", agentId: null, userId: `board-${randomUUID()}` }; }],
    ["executionState.returnAssignee.agentId", (s: Record<string, unknown>) => { (s.returnAssignee as Record<string, unknown>).agentId = randomUUID(); }],
    ["executionState.deliveryAuthor.agentId", (s: Record<string, unknown>) => { s.deliveryAuthor = { type: "agent", agentId: randomUUID(), userId: null }; }],
    ["executionState.participantSeat.participant.agentId", (s: Record<string, unknown>) => { s.participantSeat = { participant: { type: "agent", agentId: randomUUID(), userId: null }, seatedBy: null }; }],
    ["executionState.participantSeat.seatedBy.agentId", (s: Record<string, unknown>) => { s.participantSeat = { participant: s.currentParticipant, seatedBy: { type: "agent", agentId: randomUUID(), userId: null } }; }],
    ["executionState.completedStageIds", (s: Record<string, unknown>) => { s.completedStageIds = [randomUUID()]; }],
    ["executionState.skippedStageIds", (s: Record<string, unknown>) => { s.skippedStageIds = [randomUUID()]; }],
    ["executionState.lastDecisionId", (s: Record<string, unknown>) => { s.lastDecisionId = randomUUID(); }],
    ["executionState.lastDecisionOutcome", (s: Record<string, unknown>) => { s.lastDecisionOutcome = "approved"; }],
    ["executionState.changesRequestedCount", (s: Record<string, unknown>) => { s.changesRequestedCount = 1; }],
    ["executionState.deliveredHeadSha", (s: Record<string, unknown>) => { s.deliveredHeadSha = "a".repeat(40); }],
    ["executionState.pendingSince", (s: Record<string, unknown>) => { s.pendingSince = new Date().toISOString(); }],
    ["executionPolicy.stages.participants.agentId", (_s: Record<string, unknown>, p: Record<string, unknown>) => { ((p.stages as Array<Record<string, unknown>>)[0].participants as Array<Record<string, unknown>>)[0].agentId = randomUUID(); }],
    ["executionPolicy.stages.type", (_s: Record<string, unknown>, p: Record<string, unknown>) => { (p.stages as Array<Record<string, unknown>>)[0].type = "approval"; }],
    ["executionPolicy.mode", (_s: Record<string, unknown>, p: Record<string, unknown>) => { p.mode = "auto"; }],
    ["executionPolicy.returnAssigneeAgentId", (_s: Record<string, unknown>, p: Record<string, unknown>) => { p.returnAssigneeAgentId = ((p.stages as Array<Record<string, unknown>>)[0].participants as Array<Record<string, unknown>>)[0].agentId; }],
    ["executionPolicy.maxReviewRounds", (_s: Record<string, unknown>, p: Record<string, unknown>) => { p.maxReviewRounds = 9; }],
  ])("refuses a reasoned monitor write that also changes %s", async (_field, mutate) => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    const stageId = randomUUID();
    const storedState = reviewState(seeded.coderId, stageId);
    const storedPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: seeded.coderId, userId: null }] }],
    };
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 41,
      identifier: `${seeded.prefix}-41`,
      executionPolicy: storedPolicy,
      executionState: storedState,
    });
    const nextState = JSON.parse(JSON.stringify(storedState)) as Record<string, unknown>;
    const nextPolicy = JSON.parse(JSON.stringify(storedPolicy)) as Record<string, unknown>;
    (mutate as (s: Record<string, unknown>, p: Record<string, unknown>) => void)(nextState, nextPolicy);
    const monitor = {
      nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
      notes: "Provider usage quota reached.",
      scheduledBy: "assignee" as const,
      kind: "external_service" as const,
      serviceName: "AI provider quota",
      externalRef: randomUUID(),
      timeoutAt: null,
      maxAttempts: null,
      recoveryPolicy: "wake_owner" as const,
    };
    await expect(issueService(db).update(issueId, {
      executionPolicy: { ...nextPolicy, monitor },
      executionState: nextState,
      monitorNextCheckAt: new Date(monitor.nextCheckAt),
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    } as never)).rejects.toMatchObject({ status: 422, details: { reason: "wiki_handoff_non_canonical_assignee" } });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.monitorNextCheckAt).toBeNull();
  });

  it("refuses a reasoned monitor write whose idle state carries decision history instead of the exact blank form", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 42,
      identifier: `${seeded.prefix}-42`,
      executionPolicy: { mode: "normal", commentRequired: true, stages: [] },
    });
    const idleWithHistory = {
      status: "idle",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      reviewRequest: null,
      completedStageIds: [],
      skippedStageIds: [randomUUID()],
      lastDecisionId: randomUUID(),
      lastDecisionOutcome: "approved",
    };
    await expect(issueService(db).update(issueId, {
      executionPolicy: {
        mode: "normal", commentRequired: true, stages: [],
        monitor: {
          nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
          notes: "Provider usage quota reached.", scheduledBy: "assignee" as const,
          kind: "external_service" as const, serviceName: "AI provider quota",
          externalRef: randomUUID(), timeoutAt: null, maxAttempts: null, recoveryPolicy: "wake_owner" as const,
        },
      },
      executionState: idleWithHistory,
      monitorNextCheckAt: new Date(Date.now() + 60_000),
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    } as never)).rejects.toMatchObject({ status: 422 });
  });

  it("does not arm an exhausted board monitor on a Wiki handoff waiting on a human reviewer", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_review",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 43,
      identifier: `${seeded.prefix}-43`,
      executionPolicy: {
        mode: "normal", commentRequired: true,
        stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "user", agentId: null, userId: "board-user" }] }],
      },
      executionState: {
        status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
        currentParticipant: { type: "user", agentId: null, userId: "board-user" },
        returnAssignee: { type: "agent", agentId: seeded.coderId, userId: null },
        reviewRequest: null, completedStageIds: [], skippedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
      },
    });
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(), companyId: seeded.companyId, sourceIssueId: issueId,
      kind: "workspace_validation", status: "escalated", ownerType: "board",
      previousOwnerAgentId: seeded.coderId, cause: "workspace_validation_failed",
      fingerprint: "wiki-handoff-human-wait", attemptCount: 5, maxAttempts: 5,
      nextAction: "Repair the failure.", outcome: "exhausted",
      evidence: { identifier: `${seeded.prefix}-43` }, lastAttemptAt: new Date("2026-11-07T10:00:00.000Z"),
    });
    const result = await recoveryService(db, { enqueueWakeup: vi.fn(async () => null) }).reconcileExhaustedRecoveryDrain();
    expect(result.monitorArmed).toBe(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.monitorNextCheckAt).toBeNull();
  });

  it("does not arm an exhausted board monitor on a Wiki handoff with a live execution run", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: seeded.companyId, agentId: seeded.coderId,
      invocationSource: "manual", status: "running",
      startedAt: new Date("2026-11-07T10:00:00.000Z"),
      contextSnapshot: { issueId: randomUUID() },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      executionRunId: runId,
      issueNumber: 44,
      identifier: `${seeded.prefix}-44`,
    });
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(), companyId: seeded.companyId, sourceIssueId: issueId,
      kind: "workspace_validation", status: "escalated", ownerType: "board",
      previousOwnerAgentId: seeded.coderId, cause: "workspace_validation_failed",
      fingerprint: "wiki-handoff-live-run", attemptCount: 5, maxAttempts: 5,
      nextAction: "Repair the failure.", outcome: "exhausted",
      evidence: { identifier: `${seeded.prefix}-44` }, lastAttemptAt: new Date("2026-11-07T10:00:00.000Z"),
    });
    const result = await recoveryService(db, { enqueueWakeup: vi.fn(async () => null) }).reconcileExhaustedRecoveryDrain();
    expect(result.monitorArmed).toBe(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.monitorNextCheckAt).toBeNull();
  });

  async function seedExhaustedWikiIssue(input: {
    seeded: Awaited<ReturnType<typeof seedCompany>>;
    issueNumber: number;
    fingerprint: string;
    extraIssue?: Record<string, unknown>;
    executionState?: Record<string, unknown> | null;
    executionPolicy?: Record<string, unknown> | null;
  }) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: input.seeded.coderId,
      issueNumber: input.issueNumber,
      identifier: `${input.seeded.prefix}-${input.issueNumber}`,
      executionState: input.executionState ?? undefined,
      executionPolicy: input.executionPolicy ?? undefined,
      ...(input.extraIssue ?? {}),
    } as never);
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(), companyId: input.seeded.companyId, sourceIssueId: issueId,
      kind: "workspace_validation", status: "escalated", ownerType: "board",
      previousOwnerAgentId: input.seeded.coderId, cause: "workspace_validation_failed",
      fingerprint: input.fingerprint, attemptCount: 5, maxAttempts: 5,
      nextAction: "Repair the failure.", outcome: "exhausted",
      evidence: { identifier: `${input.seeded.prefix}-${input.issueNumber}` },
      lastAttemptAt: new Date("2026-11-07T10:00:00.000Z"),
    });
    return issueId;
  }

  it("refuses a monitor write whose reason is only whitespace", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress", priority: "medium", assigneeAgentId: seeded.coderId,
      issueNumber: 51, identifier: `${seeded.prefix}-51`,
      executionPolicy: { mode: "normal", commentRequired: true, stages: [] },
    });
    await expect(issueService(db).update(issueId, {
      executionPolicy: {
        mode: "normal", commentRequired: true, stages: [],
        monitor: {
          nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
          notes: "Provider usage quota reached.", scheduledBy: "assignee" as const,
          kind: "external_service" as const, serviceName: "AI provider quota",
          externalRef: randomUUID(), timeoutAt: null, maxAttempts: null, recoveryPolicy: "wake_owner" as const,
        },
      },
      monitorNextCheckAt: new Date(Date.now() + 60_000),
      wikiHandoffMonitorWriteReason: "   ",
    } as never)).rejects.toMatchObject({ status: 422, details: { reason: "wiki_handoff_non_canonical_assignee" } });
  });

  it("refuses a reasoned flat-monitor write that carries no executionPolicy key", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress", priority: "medium", assigneeAgentId: seeded.coderId,
      issueNumber: 52, identifier: `${seeded.prefix}-52`,
      executionPolicy: { mode: "normal", commentRequired: true, stages: [] },
    });
    await expect(issueService(db).update(issueId, {
      monitorNextCheckAt: new Date(Date.now() + 60_000),
      monitorScheduledBy: "assignee",
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    } as never)).rejects.toMatchObject({ status: 422, details: { reason: "wiki_handoff_non_canonical_assignee" } });
  });

  it("refuses a reasoned monitor write that changes a raw non-schema state field", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    const stageId = randomUUID();
    const storedState = {
      ...reviewState(seeded.coderId, stageId),
      legacyCustomField: { status: "pending", decisionId: randomUUID() },
    };
    const storedPolicy = {
      mode: "normal", commentRequired: true,
      stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: seeded.coderId, userId: null }] }],
    };
    await db.insert(issues).values({
      id: issueId, companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_review", priority: "medium", assigneeAgentId: seeded.coderId,
      issueNumber: 53, identifier: `${seeded.prefix}-53`,
      executionPolicy: storedPolicy, executionState: storedState,
    });
    const changedState = {
      ...JSON.parse(JSON.stringify(storedState)),
      legacyCustomField: { status: "approved", decisionId: randomUUID() },
    };
    await expect(issueService(db).update(issueId, {
      executionPolicy: {
        ...storedPolicy,
        monitor: {
          nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
          notes: "Provider usage quota reached.", scheduledBy: "assignee" as const,
          kind: "external_service" as const, serviceName: "AI provider quota",
          externalRef: randomUUID(), timeoutAt: null, maxAttempts: null, recoveryPolicy: "wake_owner" as const,
        },
      },
      executionState: changedState,
      monitorNextCheckAt: new Date(Date.now() + 60_000),
      wikiHandoffMonitorWriteReason: "provider_quota_recovery_monitor",
    } as never)).rejects.toMatchObject({ status: 422, details: { reason: "wiki_handoff_non_canonical_assignee" } });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.monitorNextCheckAt).toBeNull();
  });

  it("does not arm an exhausted board monitor on a Wiki handoff bound to a live run only by checkoutRunId", async () => {
    const seeded = await seedCompany();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: seeded.companyId, agentId: seeded.coderId,
      invocationSource: "manual", status: "running",
      startedAt: new Date("2026-11-07T10:00:00.000Z"), contextSnapshot: { issueId: randomUUID() },
    });
    const issueId = await seedExhaustedWikiIssue({
      seeded, issueNumber: 54, fingerprint: "wiki-handoff-checkout-run",
      extraIssue: { checkoutRunId: runId },
    });
    const result = await recoveryService(db, { enqueueWakeup: vi.fn(async () => null) }).reconcileExhaustedRecoveryDrain();
    expect(result.monitorArmed).toBe(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.monitorNextCheckAt).toBeNull();
  });

  it("does not arm an exhausted board monitor on a Wiki handoff whose live run is bound only by contextSnapshot.issueId", async () => {
    const seeded = await seedCompany();
    const issueId = await seedExhaustedWikiIssue({
      seeded, issueNumber: 55, fingerprint: "wiki-handoff-context-run",
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId: seeded.companyId, agentId: seeded.coderId,
      invocationSource: "manual", status: "running",
      startedAt: new Date("2026-11-07T10:00:00.000Z"), contextSnapshot: { issueId },
    });
    const result = await recoveryService(db, { enqueueWakeup: vi.fn(async () => null) }).reconcileExhaustedRecoveryDrain();
    expect(result.monitorArmed).toBe(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.monitorNextCheckAt).toBeNull();
  });

  it("does not let an explicit executionPolicy: undefined null the policy past the Wiki handoff guard", async () => {
    const seeded = await seedCompany();
    const issueId = randomUUID();
    const basePolicy = { mode: "normal" as const, commentRequired: true, stages: [] };
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      issueNumber: 35,
      identifier: `${seeded.prefix}-35`,
      executionPolicy: basePolicy,
    });
    await expect(issueService(db).update(issueId, { executionPolicy: undefined } as never))
      .rejects.toMatchObject({ status: 422, details: { reason: "wiki_handoff_non_canonical_assignee" } });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.executionPolicy).toMatchObject(basePolicy);
  });

  it.each([
    {
      family: "stranded assigned",
      sweep: "recovery.reconcile_stranded_assigned_issues",
    },
    {
      family: "orphan blocker",
      sweep: "recovery.reconcile_unassigned_blocking_issue",
    },
  ])("skips one injected write failure in the $family sweep, processes the later card, and logs the skip", async ({ sweep }) => {
    const seeded = await seedCompany();
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    try {
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never) });
      if (sweep === "recovery.reconcile_stranded_assigned_issues") {
        const failingIssueId = await seedWikiHandoff({ ...seeded, issueNumber: 3 });
        const ordinaryIssueId = await seedOrdinaryStranded({ ...seeded, issueNumber: 4 });
        issueUpdateHook.failures.set(failingIssueId, () => new Error(`injected recovery write failure for ${failingIssueId}`));
        const result = await recovery.reconcileStrandedAssignedIssues();
        expect(result.issueIds).toContain(ordinaryIssueId);
        expect(result.issueIds).not.toContain(failingIssueId);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.objectContaining({ issueId: failingIssueId, sweep }),
          expect.stringContaining("skipped a card"),
        );
        return;
      }
      const downstreamId = randomUUID();
      await db.insert(issues).values({
        id: downstreamId,
        companyId: seeded.companyId,
        title: "Downstream card",
        status: "blocked",
        priority: "medium",
        issueNumber: 8,
        identifier: `${seeded.prefix}-8`,
      });
      const failingIssueId = await seedOrphanBlocker({ ...seeded, creatorId: seeded.coderId, issueNumber: 9, downstreamId });
      const ordinaryIssueId = await seedOrphanBlocker({ ...seeded, creatorId: seeded.coderId, issueNumber: 10, downstreamId });
      issueUpdateHook.failures.set(failingIssueId, () => new Error(`injected recovery write failure for ${failingIssueId}`));
      const result = await recovery.reconcileStrandedAssignedIssues();
      expect(result.orphanBlockersAssigned).toBe(1);
      expect(result.issueIds).toContain(ordinaryIssueId);
      expect(result.issueIds).not.toContain(failingIssueId);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ issueId: failingIssueId, sweep }),
        expect.stringContaining("skipped a card"),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("rethrows a lost database connection instead of skipping every card", async () => {
    const seeded = await seedCompany();
    const failingIssueId = await seedWikiHandoff({ ...seeded, issueNumber: 6 });
    await seedOrdinaryStranded({ ...seeded, issueNumber: 7 });
    issueUpdateHook.failures.set(failingIssueId, () =>
      Object.assign(new Error("write CONNECTION_CLOSED db.example.internal:5432"), { code: "CONNECTION_CLOSED" }),
    );
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    await expect(recovery.reconcileStrandedAssignedIssues()).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
  });

  async function seedOrphanBlocker(input: {
    companyId: string;
    prefix: string;
    creatorId: string;
    issueNumber: number;
    downstreamId: string;
    title?: string;
    projectId?: string;
    deliveryRequirement?: "record_only" | "repository_delivery";
    returnAssigneeAgentId?: string;
    parentId?: string;
    executionWorkspaceId?: string;
  }) {
    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId,
      companyId: input.companyId,
      title: input.title ?? `Orphan blocker ${input.issueNumber}`,
      status: "todo",
      priority: "medium",
      createdByAgentId: input.creatorId,
      issueNumber: input.issueNumber,
      identifier: `${input.prefix}-${input.issueNumber}`,
      projectId: input.projectId,
      parentId: input.parentId,
      executionWorkspaceId: input.executionWorkspaceId,
      deliveryRequirement: input.deliveryRequirement,
      executionState: input.returnAssigneeAgentId
        ? { returnAssignee: { type: "agent", agentId: input.returnAssigneeAgentId, userId: null } }
        : null,
    });
    await db.insert(issueRelations).values({
      companyId: input.companyId,
      issueId: blockerId,
      relatedIssueId: input.downstreamId,
      type: "blocks",
    });
    return blockerId;
  }

  it("routes repository-delivery orphan blockers to execution-capable recovery owners", async () => {
    const seeded = await seedCompany();
    const leadId = randomUUID();
    const projectId = randomUUID();
    await db.update(agents).set({
      capabilities: "Read-only. NOT: implement, never reviewer.",
    }).where(eq(agents.id, seeded.coderId));
    await db.update(agents).set({
      status: "error",
      capabilities: "Implement and verify repository changes.",
    }).where(eq(agents.id, seeded.maintainerId));
    await db.insert(agents).values({
      id: leadId,
      companyId: seeded.companyId,
      name: "coder-LE",
      role: "engineer",
      status: "idle",
      capabilities: "Implement surgical unblock fixes and verify repository changes.",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId: seeded.companyId,
      name: "Repository delivery recovery",
      leadAgentId: leadId,
    });
    const downstreamId = randomUUID();
    await db.insert(issues).values({
      id: downstreamId,
      companyId: seeded.companyId,
      title: "Downstream card",
      status: "blocked",
      priority: "medium",
      issueNumber: 21,
      identifier: `${seeded.prefix}-21`,
    });
    const returnBlockerId = await seedOrphanBlocker({
      ...seeded,
      creatorId: seeded.coderId,
      issueNumber: 22,
      downstreamId,
      projectId,
      deliveryRequirement: "repository_delivery",
      returnAssigneeAgentId: seeded.maintainerId,
    });
    const leadBlockerId = await seedOrphanBlocker({
      ...seeded,
      creatorId: seeded.coderId,
      issueNumber: 23,
      downstreamId,
      projectId,
      deliveryRequirement: "repository_delivery",
      returnAssigneeAgentId: seeded.intruderId,
    });
    const enqueueWakeup = vi.fn(async (_agentId: string) => ({ id: randomUUID() }) as never);

    const result = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues();

    expect(result.orphanBlockersAssigned).toBe(2);
    expect(enqueueWakeup.mock.calls.map(([agentId]) => agentId).sort()).toEqual(
      [seeded.maintainerId, leadId].sort(),
    );
    const recoveredIssues = await db.select().from(issues).where(eq(issues.companyId, seeded.companyId));
    expect(recoveredIssues.find((issue) => issue.id === returnBlockerId)?.assigneeAgentId).toBe(seeded.maintainerId);
    expect(recoveredIssues.find((issue) => issue.id === leadBlockerId)?.assigneeAgentId).toBe(leadId);
    expect(recoveredIssues.find((issue) => issue.id === downstreamId)).toMatchObject({
      status: "blocked",
      assigneeAgentId: null,
    });
    const comments = await db.select().from(issueComments).where(eq(issueComments.companyId, seeded.companyId));
    const returnComment = comments.find((comment) => comment.issueId === returnBlockerId);
    expect(returnComment?.body).toContain("Recovery route: return_assignee");
    expect(returnComment?.body).toContain("creator rejected: cannot execute repository_delivery");
    const leadComment = comments.find((comment) => comment.issueId === leadBlockerId);
    expect(leadComment?.body).toContain("Recovery route: project_lead");
    expect(leadComment?.body).toContain("project lead engineer");
    expect(leadComment?.body).toContain("recorded return assignee rejected: cannot execute repository_delivery");
    expect(leadComment?.body).toContain("creator rejected: cannot execute repository_delivery");
  });

  it("reports an eligible return assignee losing status rank instead of claiming none was recorded", async () => {
    const seeded = await seedCompany();
    await db.update(agents).set({ status: "error" }).where(eq(agents.id, seeded.maintainerId));
    const downstreamId = randomUUID();
    await db.insert(issues).values({
      id: downstreamId,
      companyId: seeded.companyId,
      title: "Downstream card",
      status: "blocked",
      priority: "medium",
      issueNumber: 24,
      identifier: `${seeded.prefix}-24`,
    });
    const blockerId = await seedOrphanBlocker({
      ...seeded,
      creatorId: seeded.coderId,
      issueNumber: 25,
      downstreamId,
      deliveryRequirement: "record_only",
      returnAssigneeAgentId: seeded.maintainerId,
    });
    const enqueueWakeup = vi.fn(async (_agentId: string) => ({ id: randomUUID() }) as never);

    const result = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues();

    expect(result.orphanBlockersAssigned).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(seeded.coderId, expect.anything());
    const comment = await db.select().from(issueComments).where(eq(issueComments.issueId, blockerId)).then((rows) => rows[0]);
    expect(comment?.body).toContain("Recovery route: creator");
    expect(comment?.body).toContain("creator status idle outranked recorded return assignee status error");
    expect(comment?.body).not.toContain("no usable return assignee was recorded");
    const activities = await db.select().from(activityLog).where(eq(activityLog.entityId, blockerId));
    const recoveryActivity = activities.find((entry) =>
      (entry.details as { reassignSource?: string } | null)?.reassignSource === "creator"
    );
    expect(recoveryActivity?.details).toMatchObject({
      reassignSource: "creator",
      reassignReason: "creator status idle outranked recorded return assignee status error",
    });
  });

  it.each([
    { runStatus: "running", retryReason: null, workspaceReference: "context" },
    { runStatus: "running", retryReason: null, workspaceReference: "issue_binding" },
    { runStatus: "scheduled_retry", retryReason: "execution_workspace_occupied", workspaceReference: "context" },
    { runStatus: "scheduled_retry", retryReason: "execution_workspace_occupied", workspaceReference: "issue_binding" },
  ])("leaves a workspace-inheriting orphan blocker parked for its parent's $runStatus execution path via $workspaceReference", async ({ runStatus, retryReason, workspaceReference }) => {
    const seeded = await seedCompany();
    const projectId = randomUUID();
    const parentId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runId = randomUUID();
    await db.insert(projects).values({
      id: projectId,
      companyId: seeded.companyId,
      name: "Inherited workspace recovery",
    });
    await db.insert(issues).values({
      id: parentId,
      companyId: seeded.companyId,
      projectId,
      title: "Parent occupying inherited workspace",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.maintainerId,
      issueNumber: 26,
      identifier: `${seeded.prefix}-26`,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId: seeded.companyId,
      projectId,
      sourceIssueId: parentId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Inherited worktree",
    });
    await db.update(issues).set({ executionWorkspaceId }).where(eq(issues.id, parentId));
    const blockerId = await seedOrphanBlocker({
      ...seeded,
      creatorId: seeded.coderId,
      issueNumber: 27,
      downstreamId: parentId,
      projectId,
      parentId,
      executionWorkspaceId,
      deliveryRequirement: "record_only",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: seeded.companyId,
      agentId: seeded.maintainerId,
      invocationSource: "automation",
      status: runStatus,
      startedAt: runStatus === "running" ? new Date() : null,
      scheduledRetryAt: retryReason ? new Date(Date.now() + 60_000) : null,
      scheduledRetryAttempt: retryReason ? 1 : 0,
      scheduledRetryReason: retryReason,
      contextSnapshot: {
        issueId: parentId,
        ...(workspaceReference === "context" ? { executionWorkspaceId } : {}),
      },
    });
    if (workspaceReference === "issue_binding") {
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, parentId));
    }
    const enqueueWakeup = vi.fn(async (_agentId: string) => ({ id: randomUUID() }) as never);

    const result = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues();

    expect(result.orphanBlockersAssigned).toBe(0);
    expect(result.issueIds).not.toContain(blockerId);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    await expect(db.select().from(issues).where(eq(issues.id, blockerId)).then((rows) => rows[0])).resolves.toMatchObject({
      assigneeAgentId: null,
      assigneeUserId: null,
      executionWorkspaceId,
    });
  });

  it("continues the orphan-blocker sweep when one blocker's assignee write throws", async () => {
    const seeded = await seedCompany();
    const downstreamId = randomUUID();
    await db.insert(issues).values({
      id: downstreamId,
      companyId: seeded.companyId,
      title: "Downstream card",
      status: "blocked",
      priority: "medium",
      issueNumber: 18,
      identifier: `${seeded.prefix}-18`,
    });
    const refusedBlockerId = await seedOrphanBlocker({ ...seeded, creatorId: seeded.coderId, issueNumber: 19, downstreamId });
    const ordinaryBlockerId = await seedOrphanBlocker({ ...seeded, creatorId: seeded.coderId, issueNumber: 20, downstreamId });
    issueUpdateHook.failures.set(refusedBlockerId, () => new Error("injected assignee write failure"));
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    try {
      const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never) });
      const result = await recovery.reconcileStrandedAssignedIssues();
      expect(result.orphanBlockersAssigned).toBe(1);
      expect(result.issueIds).toContain(ordinaryBlockerId);
      expect(result.issueIds).not.toContain(refusedBlockerId);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          issueId: refusedBlockerId,
          sweep: "recovery.reconcile_unassigned_blocking_issue",
        }),
        expect.stringContaining("skipped a card"),
      );
      const [refused, ordinary] = await Promise.all([
        db.select().from(issues).where(eq(issues.id, refusedBlockerId)).then((rows) => rows[0]),
        db.select().from(issues).where(eq(issues.id, ordinaryBlockerId)).then((rows) => rows[0]),
      ]);
      expect(refused?.assigneeAgentId).toBeNull();
      expect(ordinary?.assigneeAgentId).toBe(seeded.coderId);
    } finally {
      errorSpy.mockRestore();
    }
  });

  async function seedExhaustedInReview(input: {
    companyId: string;
    prefix: string;
    agentId: string;
    issueNumber: number;
    wikiHandoff: boolean;
  }) {
    const issueId = input.wikiHandoff
      ? await seedWikiHandoff({
          companyId: input.companyId,
          prefix: input.prefix,
          intruderId: input.agentId,
          issueNumber: input.issueNumber,
        })
      : randomUUID();
    if (!input.wikiHandoff) {
      await db.insert(issues).values({
        id: issueId,
        companyId: input.companyId,
        title: "Ordinary in-review card",
        status: "in_review",
        priority: "medium",
        assigneeAgentId: input.agentId,
        issueNumber: input.issueNumber,
        identifier: `${input.prefix}-${input.issueNumber}`,
      });
    }
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId: input.companyId,
      sourceIssueId: issueId,
      kind: "workspace_validation",
      status: "escalated",
      ownerType: "board",
      previousOwnerAgentId: input.agentId,
      cause: "workspace_validation_failed",
      fingerprint: `workspace:provision:failure:${issueId}`,
      attemptCount: 5,
      maxAttempts: 5,
      nextAction: "Repair the worktree provisioning failure.",
      outcome: "exhausted",
      evidence: { identifier: null },
      lastAttemptAt: new Date("2026-11-07T09:00:00.000Z"),
    });
    return issueId;
  }

  it("arms the exhausted-recovery drain monitor on a non-canonical Wiki handoff as well as the ordinary card", async () => {
    const seeded = await seedCompany();
    const wikiIssueId = await seedExhaustedInReview({ ...seeded, agentId: seeded.intruderId, issueNumber: 11, wikiHandoff: true });
    const ordinaryIssueId = await seedExhaustedInReview({ ...seeded, agentId: seeded.coderId, issueNumber: 12, wikiHandoff: false });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    const result = await recovery.reconcileExhaustedRecoveryDrain();

    expect(result.checked).toBe(2);
    expect(result.issueIds).toContain(ordinaryIssueId);
    expect(result.issueIds).toContain(wikiIssueId);
    const [wiki, ordinary] = await Promise.all([
      db.select().from(issues).where(eq(issues.id, wikiIssueId)).then((rows) => rows[0]),
      db.select().from(issues).where(eq(issues.id, ordinaryIssueId)).then((rows) => rows[0]),
    ]);
    expect(wiki?.monitorNextCheckAt).not.toBeNull();
    expect(ordinary?.monitorNextCheckAt).not.toBeNull();
  });

  it("continues the stale-lock sweep when one card's raw row write is refused by the database", async () => {
    const seeded = await seedCompany();
    const seedLockedCard = async (title: string, issueNumber: number) => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: seeded.companyId,
        agentId: seeded.coderId,
        invocationSource: "manual",
        status: "failed",
        startedAt: new Date("2026-11-07T10:00:00.000Z"),
        finishedAt: new Date("2026-11-07T10:01:00.000Z"),
      });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: seeded.companyId,
        title,
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: seeded.coderId,
        checkoutRunId: runId,
        issueNumber,
        identifier: `${seeded.prefix}-${issueNumber}`,
      });
      return issueId;
    };
    const refusedIssueId = await seedLockedCard("Refused stale lock", 13);
    const ordinaryIssueId = await seedLockedCard("Ordinary stale lock", 14);
    await db.execute(sql`
      create or replace function test_refuse_stale_lock_clear() returns trigger as $$
      begin
        if new.title = 'Refused stale lock' and new.checkout_run_id is null then
          raise exception 'injected stale lock write refusal';
        end if;
        return new;
      end
      $$ language plpgsql
    `);
    await db.execute(sql`
      create trigger test_refuse_stale_lock_clear before update on issues
      for each row execute function test_refuse_stale_lock_clear()
    `);
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => null) });

    try {
      const result = await recovery.sweepStaleIssueLocks();

      expect(result.issueIds).toEqual([ordinaryIssueId]);
      const [refused, ordinary] = await Promise.all([
        db.select().from(issues).where(eq(issues.id, refusedIssueId)).then((rows) => rows[0]),
        db.select().from(issues).where(eq(issues.id, ordinaryIssueId)).then((rows) => rows[0]),
      ]);
      expect(refused?.checkoutRunId).not.toBeNull();
      expect(ordinary?.checkoutRunId).toBeNull();
    } finally {
      await db.execute(sql`drop trigger if exists test_refuse_stale_lock_clear on issues`);
    }
  });

  const EXCLUDED_WIKI_GUARD_KEYS: Array<[string, Record<string, unknown>]> = [
    ["statusVersion", { statusVersion: 1 }],
    ["monitorNextCheckAt", { monitorNextCheckAt: new Date("2026-11-08T00:00:00.000Z") }],
    ["monitorWakeRequestedAt", { monitorWakeRequestedAt: new Date("2026-11-08T00:00:00.000Z") }],
    ["monitorLastTriggeredAt", { monitorLastTriggeredAt: new Date("2026-11-08T00:00:00.000Z") }],
    ["monitorAttemptCount", { monitorAttemptCount: 1 }],
    ["monitorNotes", { monitorNotes: "note" }],
    ["monitorScheduledBy", { monitorScheduledBy: "assignee" }],
    ["executionPolicy", { executionPolicy: { mode: "normal", commentRequired: true, stages: [] } }],
    ["priority", { priority: "low" }],
    ["labelIds", { labelIds: [] }],
  ];

  it.each(["non-canonical assignee", "unassigned", "user-assigned"] as const)(
    "refuses every excluded key written alone on a %s Wiki handoff",
    async (shape) => {
      const seeded = await seedCompany();
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: seeded.companyId,
        title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
        status: "in_review",
        priority: "medium",
        assigneeAgentId: shape === "non-canonical assignee" ? seeded.intruderId : null,
        assigneeUserId: shape === "user-assigned" ? `board-${randomUUID()}` : null,
        issueNumber: 21,
        identifier: `${seeded.prefix}-21`,
      });
      const svc = issueService(db);
      const reason = shape === "non-canonical assignee" ? "wiki_handoff_non_canonical_assignee" : "wiki_handoff_unassigned";

      for (const [key, patch] of EXCLUDED_WIKI_GUARD_KEYS) {
        await expect(svc.update(issueId, patch), key).rejects.toMatchObject({
          status: 422,
          details: expect.objectContaining({ reason }),
        });
      }
      await expect(
        db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]),
      ).resolves.toMatchObject({
        priority: "medium",
        statusVersion: 0,
        monitorNextCheckAt: null,
        monitorAttemptCount: 0,
        monitorNotes: null,
        monitorScheduledBy: null,
      });
    },
  );

  it("still refuses an explicit non-canonical assignee write on a Wiki handoff", async () => {
    const seeded = await seedCompany();
    const wikiIssueId = await seedWikiHandoff({ ...seeded, issueNumber: 5 });
    const svc = issueService(db);

    await expect(svc.update(wikiIssueId, { status: "blocked", blockedByIssueIds: [] })).resolves.toMatchObject({
      status: "blocked",
      assigneeAgentId: seeded.intruderId,
    });
    await expect(svc.update(wikiIssueId, { assigneeAgentId: seeded.coderId })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ reason: "wiki_handoff_non_canonical_assignee" }),
    });
  });
});
