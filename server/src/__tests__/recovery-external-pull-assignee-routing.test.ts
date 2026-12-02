import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { recoveryService } from "../services/recovery/service.ts";
import { issueService } from "../services/issues.ts";
import { logActivity } from "../services/activity-log.ts";
import {
  EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS,
  EXTERNAL_PULL_RECOVERY_EXEMPTION_CLEARED_ACTION,
  EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS,
} from "../services/recovery/external-pull-exemption.ts";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres external-pull recovery routing tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

// A process-adapter agent that declares `external_pull` work delivery runs
// outside Paperclip and pulls its own queue. Its parked cards are not stranded:
// the stillborn-backlog sweep, the stranded-assigned sweep and the
// exhausted-recovery drain (which mints `stranded_issue_recovery` cards) must
// leave them with their owner and never route them up the manager ladder to
// the company's CTO/CEO. An ordinary invoked agent keeps today's recovery.
describeEmbeddedPostgres("recovery sweeps leave external-pull assignees' cards with their owner", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-external-pull-routing-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.execute(sql`truncate table companies cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  type Fleet = {
    companyId: string;
    ctoId: string;
    ceoId: string;
    externalAgentId: string;
    coderId: string;
  };

  async function seedFleet(): Promise<Fleet> {
    const companyId = randomUUID();
    const ctoId = randomUUID();
    const ceoId = randomUUID();
    const externalAgentId = randomUUID();
    const coderId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: ceoId,
        companyId,
        name: "exec-CEO",
        role: "ceo",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: ctoId,
        companyId,
        name: "exec-CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
        reportsTo: ceoId,
      },
    ]);
    await db.insert(agents).values([
      {
        id: externalAgentId,
        companyId,
        name: "firstmate-primary",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: { command: "/bin/echo" },
        runtimeConfig: { workDelivery: "external_pull" },
        permissions: {},
        reportsTo: ceoId,
      },
      {
        id: coderId,
        companyId,
        name: "coder-invoked",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
        reportsTo: ctoId,
      },
    ]);
    return { companyId, ctoId, ceoId, externalAgentId, coderId };
  }

  function makeSweep() {
    const enqueueWakeup = vi.fn(async () => null);
    return { svc: recoveryService(db, { enqueueWakeup }), enqueueWakeup };
  }

  function wokenAgentIds(enqueueWakeup: ReturnType<typeof vi.fn>) {
    return enqueueWakeup.mock.calls.map((call) => call[0] as string);
  }

  async function issueRow(issueId: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    return row ?? null;
  }

  async function recoveryActionRows(issueId: string) {
    return db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
  }

  async function recoveryChildren(issueId: string) {
    return db
      .select()
      .from(issues)
      .where(and(eq(issues.originKind, "stranded_issue_recovery"), eq(issues.originId, issueId)));
  }

  async function wakeRowsFor(agentIds: string[]) {
    return db.select().from(agentWakeupRequests).where(inArray(agentWakeupRequests.agentId, agentIds));
  }

  async function setAgentStatus(agentId: string, status: "paused" | "terminated") {
    await db.update(agents).set({ status }).where(eq(agents.id, agentId));
  }

  // Moves the card's last activity past the exemption age bound.
  // Moves the card's start (and last write) past the exemption age bound. The
  // clock counts only activity by someone other than the assignee.
  async function ageCardPastExemption(issueId: string) {
    const old = new Date(Date.now() - EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS - 60 * 60_000);
    await db.update(issues).set({ createdAt: old, updatedAt: old }).where(eq(issues.id, issueId));
  }

  // A comment as the comment route writes it: the issue row's updatedAt moves
  // and an `issue.comment_added` activity row names the actor.
  async function commentOnCard(
    companyId: string,
    issueId: string,
    actor: { agentId: string } | { userId: string },
  ) {
    await issueService(db).addComment(issueId, "Still on it.", actor);
    await logActivity(db, {
      companyId,
      actorType: "agentId" in actor ? "agent" : "user",
      actorId: "agentId" in actor ? actor.agentId : actor.userId,
      agentId: "agentId" in actor ? actor.agentId : null,
      action: "issue.comment_added",
      entityType: "issue",
      entityId: issueId,
      details: {},
    });
  }

  async function createRouteApp(actor: Record<string, unknown>) {
    const { errorHandler } = await import("../middleware/index.js");
    const { issueTreeControlRoutes } = await import("../routes/issue-tree-control.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: Record<string, unknown> }).actor = actor;
      next();
    });
    app.use("/api", issueTreeControlRoutes(db));
    app.use(errorHandler);
    return app;
  }

  function boardActor(companyId: string) {
    return { type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: [companyId] };
  }

  async function clearExemptionAsBoard(companyId: string, issueId: string) {
    const app = await createRouteApp(boardActor(companyId));
    const res = await request(app).post(`/api/issues/${issueId}/recovery/external-pull-exemption/clear`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }

  async function expectBoardOnlyAction(actions: Array<typeof issueRecoveryActions.$inferSelect>) {
    expect(actions).toHaveLength(1);
    expect(actions[0].ownerType).toBe("board");
    expect(actions[0].ownerAgentId).toBeNull();
  }

  async function expectNotReassigned(fleet: Fleet, issueId: string) {
    const issue = await issueRow(issueId);
    expect(issue?.assigneeAgentId).toBe(fleet.externalAgentId);
    expect(issue?.checkoutRunId ?? null).toBeNull();
    expect(await recoveryChildren(issueId)).toHaveLength(0);
    expect(await wakeRowsFor([fleet.ctoId, fleet.ceoId, fleet.coderId])).toHaveLength(0);
  }

  async function expectLeftWithOwner(fleet: Fleet, issueId: string, expected: { status: string }) {
    const issue = await issueRow(issueId);
    expect(issue?.status).toBe(expected.status);
    expect(issue?.assigneeAgentId).toBe(fleet.externalAgentId);
    expect(issue?.checkoutRunId ?? null).toBeNull();
    expect(await recoveryChildren(issueId)).toHaveLength(0);
    expect(await wakeRowsFor([fleet.ctoId, fleet.ceoId])).toHaveLength(0);
  }

  // --- stillborn_assigned_backlog -----------------------------------------

  async function seedBacklogCard(companyId: string, assigneeAgentId: string) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Parked backlog card",
      status: "backlog",
      priority: "high",
      assigneeAgentId,
      createdAt: new Date(Date.now() - 120_000),
    });
    return issueId;
  }

  it("stillborn backlog: does not block or re-home a parked card of an external-pull assignee", async () => {
    const fleet = await seedFleet();
    const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStillbornAssignedBacklog();

    expect(result.reported).toBe(0);
    expect(result.issueIds).toEqual([]);
    await expectLeftWithOwner(fleet, issueId, { status: "backlog" });
    expect(await recoveryActionRows(issueId)).toHaveLength(0);
    expect(wokenAgentIds(enqueueWakeup)).not.toContain(fleet.ctoId);
    expect(wokenAgentIds(enqueueWakeup)).not.toContain(fleet.ceoId);
  });

  it.each(["paused", "terminated"] as const)(
    "stillborn backlog: surfaces a %s external-pull assignee's card to the board without re-homing it",
    async (status) => {
      const fleet = await seedFleet();
      await setAgentStatus(fleet.externalAgentId, status);
      const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
      const { svc, enqueueWakeup } = makeSweep();

      const result = await svc.reconcileStillbornAssignedBacklog();

      expect(result.reported).toBe(1);
      expect(result.issueIds).toEqual([issueId]);
      expect((await issueRow(issueId))?.status).toBe("blocked");
      await expectNotReassigned(fleet, issueId);
      const actions = await recoveryActionRows(issueId);
      expect(actions).toHaveLength(1);
      expect(actions[0].cause).toBe("stillborn_assigned_backlog");
      expect(actions[0].ownerType).toBe("board");
      expect(actions[0].ownerAgentId).toBeNull();
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it.each(["paused", "terminated"] as const)(
    "stale recovery wake sweep: keeps a %s external-pull assignee's board escalation board-owned",
    async (status) => {
      const fleet = await seedFleet();
      await setAgentStatus(fleet.externalAgentId, status);
      const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
      const { svc, enqueueWakeup } = makeSweep();
      await svc.reconcileStillbornAssignedBacklog();
      // Let the board escalation go stale so the wake sweep re-resolves it.
      await db
        .update(issueRecoveryActions)
        .set({ lastAttemptAt: new Date(Date.now() - 24 * 60 * 60_000) })
        .where(eq(issueRecoveryActions.sourceIssueId, issueId));

      const result = await svc.reconcileStaleRecoveryActionWakes();

      expect(result.rerouted).toBe(0);
      await expectBoardOnlyAction(await recoveryActionRows(issueId));
      await expectNotReassigned(fleet, issueId);
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it("stillborn backlog: the assignee's own comment does not reset the exemption clock", async () => {
    const fleet = await seedFleet();
    const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
    await ageCardPastExemption(issueId);
    await commentOnCard(fleet.companyId, issueId, { agentId: fleet.externalAgentId });
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStillbornAssignedBacklog();

    expect(result.reported).toBe(1);
    expect((await issueRow(issueId))?.status).toBe("blocked");
    await expectNotReassigned(fleet, issueId);
    await expectBoardOnlyAction(await recoveryActionRows(issueId));
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stillborn backlog: a board comment restarts the exemption clock", async () => {
    const fleet = await seedFleet();
    const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
    await ageCardPastExemption(issueId);
    await commentOnCard(fleet.companyId, issueId, { userId: "board-user" });
    const { svc } = makeSweep();

    const result = await svc.reconcileStillbornAssignedBacklog();

    expect(result.reported).toBe(0);
    expect((await issueRow(issueId))?.status).toBe("backlog");
    expect(await recoveryActionRows(issueId)).toHaveLength(0);
  });

  it("stillborn backlog: surfaces a live external-pull assignee's card to the board once it is older than the exemption bound", async () => {
    const fleet = await seedFleet();
    const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
    await ageCardPastExemption(issueId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStillbornAssignedBacklog();

    expect(result.reported).toBe(1);
    expect((await issueRow(issueId))?.status).toBe("blocked");
    await expectNotReassigned(fleet, issueId);
    await expectBoardOnlyAction(await recoveryActionRows(issueId));
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stillborn backlog: surfaces a live external-pull assignee's card to the board after a board override", async () => {
    const fleet = await seedFleet();
    const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
    await clearExemptionAsBoard(fleet.companyId, issueId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStillbornAssignedBacklog();

    expect(result.reported).toBe(1);
    expect((await issueRow(issueId))?.status).toBe("blocked");
    await expectNotReassigned(fleet, issueId);
    await expectBoardOnlyAction(await recoveryActionRows(issueId));
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stillborn backlog: exempt parked cards do not starve an ordinary agent's card out of the candidate window", async () => {
    const fleet = await seedFleet();
    const createdAt = new Date(Date.now() - 120_000);
    await db.insert(issues).values(
      Array.from({ length: 100 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        companyId: fleet.companyId,
        title: `Parked external card ${index}`,
        status: "backlog",
        priority: "high",
        assigneeAgentId: fleet.externalAgentId,
        createdAt,
      })),
    );
    const ordinaryIssueId = "ffffffff-ffff-4fff-bfff-ffffffffffff";
    await db.insert(issues).values({
      id: ordinaryIssueId,
      companyId: fleet.companyId,
      title: "Stillborn ordinary card",
      status: "backlog",
      priority: "high",
      assigneeAgentId: fleet.coderId,
      createdAt,
    });
    const { svc } = makeSweep();

    const first = await svc.reconcileStillbornAssignedBacklog();
    const second = await svc.reconcileStillbornAssignedBacklog();

    expect([...first.issueIds, ...second.issueIds]).toEqual([ordinaryIssueId]);
    expect((await issueRow(ordinaryIssueId))?.status).toBe("blocked");
    const parked = await db
      .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(eq(issues.assigneeAgentId, fleet.externalAgentId));
    expect(parked).toHaveLength(100);
    expect(parked.every((row) => row.status === "backlog")).toBe(true);
  });

  it("stillborn backlog: still escalates a parked card of an ordinary invoked agent", async () => {
    const fleet = await seedFleet();
    const issueId = await seedBacklogCard(fleet.companyId, fleet.coderId);
    const { svc } = makeSweep();

    const result = await svc.reconcileStillbornAssignedBacklog();

    expect(result.reported).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    const issue = await issueRow(issueId);
    expect(issue?.status).toBe("blocked");
    // Today's routing: the manager ladder re-homes the card to the CTO.
    expect(issue?.assigneeAgentId).toBe(fleet.ctoId);
    const actions = await recoveryActionRows(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0].cause).toBe("stillborn_assigned_backlog");
  });

  // --- stranded_assigned_issue --------------------------------------------

  async function seedStrandedCard(companyId: string, assigneeAgentId: string) {
    const issueId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const finishedAt = new Date("2026-03-19T00:05:00.000Z");
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId: assigneeAgentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      status: "failed",
      runId,
      claimedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      error: "Budget exceeded; refusing to dispatch.",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: assigneeAgentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      wakeupRequestId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
      finishedAt,
      updatedAt: finishedAt,
      errorCode: "budget_blocked",
      error: "Budget exceeded; refusing to dispatch.",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Parked in-progress card",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId,
      checkoutRunId: runId,
      executionRunId: null,
      responsibleUserId: "responsible-user",
      startedAt: new Date("2026-03-19T00:00:00.000Z"),
      updatedAt: finishedAt,
    });
    return { issueId, runId };
  }

  async function externalPullNotices(issueId: string) {
    const rows = await db
      .select({ body: issueComments.body, authorType: issueComments.authorType })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    return rows.filter((row) => row.authorType === "system" && row.body.includes("external_pull_recovery_notice:"));
  }

  it("stranded assigned issue: surfaces an in_progress card of a live external-pull assignee to the board without re-homing it", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();
    await svc.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    expect(result.noLivePathOwnerUnavailable).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    expect((await issueRow(issueId))?.status).toBe("in_progress");
    await expectNotReassigned(fleet, issueId);
    const actions = await recoveryActionRows(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("no_live_path_owner_unavailable");
    expect(actions[0].ownerType).toBe("board");
    expect(actions[0].ownerAgentId).toBeNull();
    const notices = await externalPullNotices(issueId);
    expect(notices).toHaveLength(1);
    expect(notices[0].body).toContain("firstmate-primary");
    expect(notices[0].body).toContain("external_pull_recovery_notice:active_card:");
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  async function checkIn(agentId: string, msAgo = 60_000) {
    await db.update(agents).set({ lastHeartbeatAt: new Date(Date.now() - msAgo) }).where(eq(agents.id, agentId));
  }

  it.each(["todo", "in_progress"] as const)(
    "stranded assigned issue: a recently checked-in external-pull owner is a live path for its idle %s card",
    async (status) => {
      const fleet = await seedFleet();
      const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
      await db.update(issues).set({ status, checkoutRunId: null }).where(eq(issues.id, issueId));
      await checkIn(fleet.externalAgentId);
      const { svc, enqueueWakeup } = makeSweep();

      const result = await svc.reconcileStrandedAssignedIssues();

      expect(result.noLivePathOwnerUnavailable).toBe(0);
      expect(result.escalated).toBe(0);
      expect(result.issueIds).toEqual([]);
      expect(await recoveryActionRows(issueId)).toHaveLength(0);
      expect(await externalPullNotices(issueId)).toHaveLength(0);
      await expectLeftWithOwner(fleet, issueId, { status });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it("stranded assigned issue: an owner whose check-in is older than the liveness window still gets the board hold", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    await checkIn(fleet.externalAgentId, EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS + 60_000);
    const { svc } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.noLivePathOwnerUnavailable).toBe(1);
    const actions = await recoveryActionRows(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("no_live_path_owner_unavailable");
    expect(actions[0].ownerType).toBe("board");
  });

  it("stranded assigned issue: a paused owner's recent check-in does not make it live", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    await checkIn(fleet.externalAgentId);
    await setAgentStatus(fleet.externalAgentId, "paused");
    const { svc } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.noLivePathOwnerUnavailable).toBe(1);
    expect(await recoveryActionRows(issueId)).toHaveLength(1);
  });

  it("stranded assigned issue: a board override still surfaces a live owner's card", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    await checkIn(fleet.externalAgentId);
    await clearExemptionAsBoard(fleet.companyId, issueId);
    const { svc } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.noLivePathOwnerUnavailable).toBe(1);
    const actions = await recoveryActionRows(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("no_live_path_owner_unavailable");
  });

  it("stranded assigned issue: resolves an existing owner-unavailable hold once its owner checks in", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    const { svc } = makeSweep();

    await svc.reconcileStrandedAssignedIssues();
    const [hold] = await recoveryActionRows(issueId);
    expect(hold.kind).toBe("no_live_path_owner_unavailable");
    expect(hold.status).not.toBe("resolved");

    await checkIn(fleet.externalAgentId);
    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.externalPullOwnerLiveHoldsCleared).toBe(1);
    const actions = await recoveryActionRows(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0].id).toBe(hold.id);
    expect(actions[0].status).toBe("resolved");
    expect(actions[0].outcome).toBe("restored");
    expect(actions[0].resolutionNote).toContain("external_pull owner checked in");

    // The owner goes silent again: the card is held again after the window.
    await checkIn(fleet.externalAgentId, EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS + 60_000);
    await db.update(issues).set({ updatedAt: new Date(Date.now() - 60 * 60_000) }).where(eq(issues.id, issueId));
    const later = await svc.reconcileStrandedAssignedIssues();
    expect(later.noLivePathOwnerUnavailable).toBe(1);
    const reopened = await recoveryActionRows(issueId);
    expect(reopened.filter((action) => action.status !== "resolved")).toHaveLength(1);
  });

  async function checkInViaRoute(fleet: Fleet) {
    const { errorHandler } = await import("../middleware/index.js");
    const { agentRoutes } = await import("../routes/agents.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: Record<string, unknown> }).actor = {
        type: "agent",
        agentId: fleet.externalAgentId,
        companyId: fleet.companyId,
        source: "agent_key",
      };
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    return request(app).post("/api/agents/me/check-in").send({});
  }

  async function checkInActivity(agentId: string) {
    return db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.entityId, agentId), eq(activityLog.action, "agent.external_pull_checked_in")));
  }

  it("check-in: resolves the owner-unavailable hold on its card and records how many it resolved", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    const { svc } = makeSweep();
    await svc.reconcileStrandedAssignedIssues();
    const [hold] = await recoveryActionRows(issueId);
    expect(hold.kind).toBe("no_live_path_owner_unavailable");

    const res = await checkInViaRoute(fleet);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.recoveryHoldsResolved).toBe(1);
    const [resolved] = await recoveryActionRows(issueId);
    expect(resolved.id).toBe(hold.id);
    expect(resolved.status).toBe("resolved");
    expect(resolved.outcome).toBe("restored");
    const rows = await checkInActivity(fleet.externalAgentId);
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ becameLive: true, recoveryHoldsResolved: 1 });

    const refresh = await checkInViaRoute(fleet);
    expect(refresh.body.recoveryHoldsResolved).toBe(0);
    expect(await checkInActivity(fleet.externalAgentId)).toHaveLength(1);
  });

  it("check-in: a refresh while already live that resolves a hold still records it", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    const { svc } = makeSweep();
    await svc.reconcileStrandedAssignedIssues();
    await checkIn(fleet.externalAgentId);

    const res = await checkInViaRoute(fleet);

    expect(res.body.recoveryHoldsResolved).toBe(1);
    const rows = await checkInActivity(fleet.externalAgentId);
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ becameLive: false, recoveryHoldsResolved: 1 });
  });

  it("check-in: leaves the hold on a card the board overrode", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    await clearExemptionAsBoard(fleet.companyId, issueId);
    const { svc } = makeSweep();
    await svc.reconcileStrandedAssignedIssues();

    const res = await checkInViaRoute(fleet);

    expect(res.body.recoveryHoldsResolved).toBe(0);
    const actions = await recoveryActionRows(issueId);
    expect(actions.filter((action) => action.status !== "resolved")).toHaveLength(1);
  });

  async function createIssueRoutesApp() {
    const { errorHandler } = await import("../middleware/index.js");
    const { issueRoutes } = await import("../routes/issues.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: Record<string, unknown> }).actor = { type: "board", source: "local_implicit" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  it("stranded assigned issue: posts a new notice after the card moves to todo and back to in_progress", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    const { svc, enqueueWakeup } = makeSweep();
    await svc.reconcileStrandedAssignedIssues();

    const app = await createIssueRoutesApp();
    expect((await request(app).patch(`/api/issues/${issueId}`).send({ status: "todo" })).status).toBe(200);
    expect((await request(app).patch(`/api/issues/${issueId}`).send({ status: "in_progress" })).status).toBe(200);
    await db
      .update(issueRecoveryActions)
      .set({ status: "cancelled", outcome: "cancelled", resolvedAt: new Date() })
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    await db
      .update(issues)
      .set({ checkoutRunId: null, executionRunId: null, updatedAt: new Date(Date.now() - 60 * 60_000) })
      .where(eq(issues.id, issueId));
    const second = await svc.reconcileStrandedAssignedIssues();

    expect(second.noLivePathOwnerUnavailable).toBe(1);
    expect(await externalPullNotices(issueId)).toHaveLength(2);
    await expectNotReassigned(fleet, issueId);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stranded assigned issue: keeps the active-card board hold open through a read projection", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    const { svc } = makeSweep();
    await svc.reconcileStrandedAssignedIssues();

    const app = await createIssueRoutesApp();
    const res = await request(app).get(`/api/issues/${issueId}`);

    expect(res.status).toBe(200);
    const actions = await recoveryActionRows(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("no_live_path_owner_unavailable");
    expect(actions[0].status).toBe("active");
  });

  it("stranded assigned issue: posts one notice per park episode even when the board hold is replaced", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    const { svc, enqueueWakeup } = makeSweep();

    await svc.reconcileStrandedAssignedIssues();
    await db
      .update(issueRecoveryActions)
      .set({ status: "cancelled", outcome: "cancelled", resolvedAt: new Date() })
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    await db.update(issues).set({ updatedAt: new Date(Date.now() - 60 * 60_000) }).where(eq(issues.id, issueId));
    const second = await svc.reconcileStrandedAssignedIssues();

    expect(second.noLivePathOwnerUnavailable).toBe(1);
    expect(await externalPullNotices(issueId)).toHaveLength(1);
    await expectNotReassigned(fleet, issueId);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stranded assigned issue: leaves an in_progress card of a live external-pull assignee alone while a wake interaction is pending", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
    await db.insert(issueThreadInteractions).values({
      companyId: fleet.companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Ship it?" },
    });
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.noLivePathOwnerUnavailable).toBe(0);
    expect(result.issueIds).not.toContain(issueId);
    expect((await issueRow(issueId))?.status).toBe("in_progress");
    await expectNotReassigned(fleet, issueId);
    expect(await recoveryActionRows(issueId)).toHaveLength(0);
    expect(await externalPullNotices(issueId)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  async function seedParkedReviewCard(companyId: string, assigneeAgentId: string) {
    const { issueId } = await seedStrandedCard(companyId, assigneeAgentId);
    await db
      .update(issues)
      // Past the no-live-path grace window, well inside the exemption bound.
      .set({ status: "in_review", checkoutRunId: null, updatedAt: new Date(Date.now() - 60 * 60_000) })
      .where(eq(issues.id, issueId));
    return issueId;
  }

  it("stranded assigned issue: skips a parked in_review card of a live external-pull assignee", async () => {
    const fleet = await seedFleet();
    const issueId = await seedParkedReviewCard(fleet.companyId, fleet.externalAgentId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.issueIds).not.toContain(issueId);
    expect((await issueRow(issueId))?.status).toBe("in_review");
    await expectNotReassigned(fleet, issueId);
    expect(await recoveryActionRows(issueId)).toHaveLength(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stranded assigned issue: surfaces a parked in_review card to the board once it is older than the exemption bound", async () => {
    const fleet = await seedFleet();
    const issueId = await seedParkedReviewCard(fleet.companyId, fleet.externalAgentId);
    await ageCardPastExemption(issueId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.noLivePathOwnerUnavailable).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    expect((await issueRow(issueId))?.status).toBe("in_review");
    await expectNotReassigned(fleet, issueId);
    const actions = await recoveryActionRows(issueId);
    await expectBoardOnlyAction(actions);
    expect(actions[0].kind).toBe("no_live_path_owner_unavailable");
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stranded assigned issue: surfaces a parked in_review card to the board after a board override", async () => {
    const fleet = await seedFleet();
    const issueId = await seedParkedReviewCard(fleet.companyId, fleet.externalAgentId);
    await clearExemptionAsBoard(fleet.companyId, issueId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.noLivePathOwnerUnavailable).toBe(1);
    expect((await issueRow(issueId))?.status).toBe("in_review");
    await expectNotReassigned(fleet, issueId);
    const actions = await recoveryActionRows(issueId);
    await expectBoardOnlyAction(actions);
    expect(actions[0].kind).toBe("no_live_path_owner_unavailable");
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each(["paused", "terminated"] as const)(
    "stranded assigned issue: surfaces a %s external-pull assignee's card to the board without re-homing it",
    async (status) => {
      const fleet = await seedFleet();
      await setAgentStatus(fleet.externalAgentId, status);
      const { issueId } = await seedStrandedCard(fleet.companyId, fleet.externalAgentId);
      await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, issueId));
      const { svc, enqueueWakeup } = makeSweep();

      const result = await svc.reconcileStrandedAssignedIssues();

      expect(result.noLivePathOwnerUnavailable).toBe(1);
      expect(result.issueIds).toEqual([issueId]);
      expect((await issueRow(issueId))?.status).toBe("in_progress");
      await expectNotReassigned(fleet, issueId);
      const actions = await recoveryActionRows(issueId);
      expect(actions).toHaveLength(1);
      expect(actions[0].kind).toBe("no_live_path_owner_unavailable");
      expect(actions[0].ownerType).toBe("board");
      expect(actions[0].ownerAgentId).toBeNull();
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it("stranded assigned issue: still escalates a card of an ordinary invoked agent", async () => {
    const fleet = await seedFleet();
    const { issueId } = await seedStrandedCard(fleet.companyId, fleet.coderId);
    const { svc } = makeSweep();

    const result = await svc.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    const issue = await issueRow(issueId);
    expect(issue?.status).toBe("blocked");
    const actions = await recoveryActionRows(issueId);
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("stranded_assigned_issue");
  });

  // --- stranded_issue_recovery (exhausted-recovery drain) -----------------

  function exhaustedMonitorExecutionState(attemptCount: number) {
    return {
      status: "idle",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      deliveryAuthor: null,
      reviewRequest: null,
      completedStageIds: [],
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      monitor: {
        status: "triggered",
        nextCheckAt: null,
        lastTriggeredAt: "2026-11-01T12:08:00.000Z",
        attemptCount,
        notes: null,
        scheduledBy: "assignee",
        kind: null,
        serviceName: null,
        externalRef: null,
        timeoutAt: null,
        maxAttempts: 3,
        recoveryPolicy: null,
        clearedAt: null,
        clearReason: null,
      },
    };
  }

  async function seedExhaustedBlockedCard(companyId: string, assigneeAgentId: string) {
    const issueId = randomUUID();
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Blocked behind an exhausted recovery action",
      status: "blocked",
      priority: "high",
      assigneeAgentId,
      // The assignee's own monitor already spent its bounds, so the drain
      // cannot arm a board monitor and falls back to a recovery card.
      monitorAttemptCount: 10,
      monitorScheduledBy: "assignee",
      executionState: exhaustedMonitorExecutionState(10),
      updatedAt: old,
    });
    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId,
      sourceIssueId: issueId,
      kind: "stranded_assigned_issue",
      status: "escalated",
      ownerType: "board",
      previousOwnerAgentId: assigneeAgentId,
      cause: "stillborn_assigned_backlog",
      fingerprint: `stillborn:${issueId}`,
      attemptCount: 5,
      maxAttempts: 5,
      nextAction: "Rule on the parked card.",
      outcome: "exhausted",
      evidence: { identifier: null },
      lastAttemptAt: old,
    });
    return issueId;
  }

  it("stranded issue recovery: does not mint a CTO/CEO-owned recovery card for an external-pull assignee", async () => {
    const fleet = await seedFleet();
    const issueId = await seedExhaustedBlockedCard(fleet.companyId, fleet.externalAgentId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileExhaustedRecoveryDrain({ companyId: fleet.companyId });

    expect(result.recoveryIssueMinted).toBe(0);
    await expectLeftWithOwner(fleet, issueId, { status: "blocked" });
    const [action] = await recoveryActionRows(issueId);
    expect(action.recoveryIssueId).toBeNull();
    expect(wokenAgentIds(enqueueWakeup)).not.toContain(fleet.ctoId);
    expect(wokenAgentIds(enqueueWakeup)).not.toContain(fleet.ceoId);
  });

  it.each(["paused", "terminated"] as const)(
    "stranded issue recovery: leaves a %s external-pull assignee's card on its board action without re-homing it",
    async (status) => {
      const fleet = await seedFleet();
      await setAgentStatus(fleet.externalAgentId, status);
      const issueId = await seedExhaustedBlockedCard(fleet.companyId, fleet.externalAgentId);
      const { svc, enqueueWakeup } = makeSweep();

      const result = await svc.reconcileExhaustedRecoveryDrain({ companyId: fleet.companyId });

      expect(result.recoveryIssueMinted).toBe(0);
      expect((await issueRow(issueId))?.status).toBe("blocked");
      await expectNotReassigned(fleet, issueId);
      const [action] = await recoveryActionRows(issueId);
      expect(action.ownerType).toBe("board");
      expect(action.status).toBe("escalated");
      expect(action.recoveryIssueId).toBeNull();
      expect(enqueueWakeup).not.toHaveBeenCalled();
    },
  );

  it("stranded issue recovery: never mints a ladder card for an in_progress source of a live external-pull assignee", async () => {
    const fleet = await seedFleet();
    const issueId = await seedExhaustedBlockedCard(fleet.companyId, fleet.externalAgentId);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileExhaustedRecoveryDrain({ companyId: fleet.companyId });
    await svc.reconcileExhaustedRecoveryDrain({ companyId: fleet.companyId });

    expect(result.recoveryIssueMinted).toBe(0);
    expect(await recoveryChildren(issueId)).toHaveLength(0);
    expect((await issueRow(issueId))?.status).toBe("in_progress");
    await expectNotReassigned(fleet, issueId);
    const [action] = await recoveryActionRows(issueId);
    expect(action.ownerType).toBe("board");
    expect(action.recoveryIssueId).toBeNull();
    const notices = await externalPullNotices(issueId);
    expect(notices).toHaveLength(1);
    expect(notices[0].body).toContain("firstmate-primary");
    expect(notices[0].body).toContain(
      `external_pull_recovery_notice:recovery_exhausted:in_progress:${fleet.externalAgentId}:${action.id}`,
    );
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("stranded issue recovery: never mints a ladder card for a parked source even past the exemption bound", async () => {
    const fleet = await seedFleet();
    const issueId = await seedExhaustedBlockedCard(fleet.companyId, fleet.externalAgentId);
    await ageCardPastExemption(issueId);
    const { svc, enqueueWakeup } = makeSweep();

    const result = await svc.reconcileExhaustedRecoveryDrain({ companyId: fleet.companyId });

    expect(result.recoveryIssueMinted).toBe(0);
    await expectNotReassigned(fleet, issueId);
    const [action] = await recoveryActionRows(issueId);
    expect(action.ownerType).toBe("board");
    expect(action.recoveryIssueId).toBeNull();
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  // --- board override route -------------------------------------------------

  it("board override: records the override for one card and refuses an agent actor", async () => {
    const fleet = await seedFleet();
    const issueId = await seedBacklogCard(fleet.companyId, fleet.externalAgentId);
    const agentApp = await createRouteApp({
      type: "agent",
      agentId: fleet.externalAgentId,
      companyId: fleet.companyId,
      source: "agent_key",
      runId: null,
    });

    const refused = await request(agentApp)
      .post(`/api/issues/${issueId}/recovery/external-pull-exemption/clear`)
      .send({});
    expect(refused.status).toBe(403);

    await clearExemptionAsBoard(fleet.companyId, issueId);
    const rows = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, EXTERNAL_PULL_RECOVERY_EXEMPTION_CLEARED_ACTION)));
    expect(rows).toHaveLength(1);
    expect(rows[0].actorType).toBe("user");
  });

  it("stranded issue recovery: still mints a recovery card for an ordinary invoked agent", async () => {
    const fleet = await seedFleet();
    const issueId = await seedExhaustedBlockedCard(fleet.companyId, fleet.coderId);
    const { svc } = makeSweep();

    const result = await svc.reconcileExhaustedRecoveryDrain({ companyId: fleet.companyId });

    expect(result.recoveryIssueMinted).toBe(1);
    const children = await recoveryChildren(issueId);
    expect(children).toHaveLength(1);
    expect(children[0].assigneeAgentId).toBe(fleet.ctoId);
    const [action] = await recoveryActionRows(issueId);
    expect(action.recoveryIssueId).toBe(children[0].id);
  });
});
