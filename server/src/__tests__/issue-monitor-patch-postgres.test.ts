import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentApiKeys, agents, authUsers, boardApiKeys, companies, createDb, executionWorkspaces,
  heartbeatRunEvents, heartbeatRuns, issueComments, issues, projects,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import type * as IssueServiceModule from "../services/issues.js";
import type * as HeartbeatModule from "../services/heartbeat.js";
import type { EmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
} from "../services/issue-execution-policy.js";
import { errorHandler } from "../middleware/error-handler.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// Keep real service reads, locks and writes. Commit a reassignment after
// checkout authorization, but before the monitor update takes its row lock.
const interleave = vi.hoisted(() => ({ afterRead: null as null | (() => Promise<void>) }));
const wakeup = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../services/issues.js", async (importOriginal) => {
  const actual = await importOriginal<typeof IssueServiceModule>();
  return {
    ...actual,
    issueService: (...args: Parameters<typeof actual.issueService>) => {
      const service = actual.issueService(...args);
      return {
        ...service,
        assertCheckoutOwner: async (...readArgs: Parameters<typeof service.assertCheckoutOwner>) => {
          const row = await service.assertCheckoutOwner(...readArgs);
          const hook = interleave.afterRead;
          interleave.afterRead = null;
          await hook?.();
          return row;
        },
      };
    },
  };
});
vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));
// Never launch adapters when a regression or mutant admits a forbidden write.
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof HeartbeatModule>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => ({
      ...actual.heartbeatService(...args), wakeup,
    }),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
const monitor = { nextCheckAt: "2099-12-01T12:00:00.000Z" };

describePostgres("monitor PATCH persisted authorization", () => {
  let db: Db;
  let tempDb: EmbeddedPostgresTestDatabase;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-monitor-patch-");
    db = createDb(tempDb.connectionString);
  }, 20_000);
  afterEach(async () => {
    interleave.afterRead = null;
    wakeup.mockClear();
    await db.delete(agentApiKeys);
    await db.delete(boardApiKeys);
    await db.delete(authUsers);
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => tempDb?.cleanup());

  async function seed() {
    const [company] = await db.insert(companies).values({
      name: "Monitor authorization", issuePrefix: `M${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning();
    const seats = await db.insert(agents).values(["Assignee", "Successor", "Approver"].map((name) => ({
      companyId: company!.id, name, role: "engineer", status: "active", adapterType: "process",
    }))).returning();
    const [assignee, successor, approver] = seats;
    const [issue] = await db.insert(issues).values({
      companyId: company!.id, title: "Original title", status: "in_progress",
      assigneeAgentId: assignee!.id,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company!.id, agentId: assignee!.id, status: "running",
      contextSnapshot: { issueId: issue!.id },
    }).returning();
    // A running assignee already owns checkout; refusal must not be obscured
    // by the separate legacy checkout-adoption write.
    await db.update(issues).set({
      checkoutRunId: run!.id, executionRunId: run!.id, executionLockedAt: new Date(),
    }).where(eq(issues.id, issue!.id));
    const actor: Express.Request["actor"] = {
      type: "agent", agentId: assignee!.id, companyId: company!.id,
      runId: run!.id, source: "agent_jwt",
    };
    return { company: company!, issue: issue!, run: run!, successor: successor!, approver: approver!, actor };
  }

  async function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  async function stored(issueId: string) {
    return db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
  }

  async function assertNoIssueSideEffects(issueId: string) {
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toEqual([]);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, issueId))).toEqual([]);
    expect(wakeup).not.toHaveBeenCalled();
  }

  it.each([
    { spelling: "alias", operation: "arm" }, { spelling: "alias", operation: "clear" },
    { spelling: "nested", operation: "arm" }, { spelling: "nested", operation: "clear" },
  ])("refuses a former assignee's $spelling $operation after a committed reassignment", async ({ spelling, operation }) => {
    const { issue, successor, actor } = await seed();
    if (operation === "clear") {
      await db.update(issues).set({ executionPolicy: { monitor }, monitorNextCheckAt: new Date(monitor.nextCheckAt) })
        .where(eq(issues.id, issue.id));
    }
    let reassigned: typeof issues.$inferSelect | undefined;
    interleave.afterRead = async () => {
      [reassigned] = await db.update(issues).set({ assigneeAgentId: successor.id })
        .where(eq(issues.id, issue.id)).returning();
    };
    const value = operation === "clear" ? null : monitor;
    const res = await request(await appFor(actor)).patch(`/api/issues/${issue.id}`)
      .send(spelling === "alias" ? { monitor: value } : { executionPolicy: { monitor: value } });
    expect(reassigned?.assigneeAgentId).toBe(successor.id);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details.code).toBe("issue_execution_policy_conflict");
    expect(await stored(issue.id)).toEqual(reassigned);
    await assertNoIssueSideEffects(issue.id);
  });

  it("locks an explicit nested monitor:null that equals the pre-lock snapshot", async () => {
    const { issue, successor, actor } = await seed();
    let reassigned: typeof issues.$inferSelect | undefined;
    interleave.afterRead = async () => {
      [reassigned] = await db.update(issues).set({ assigneeAgentId: successor.id })
        .where(eq(issues.id, issue.id)).returning();
    };
    const res = await request(await appFor(actor)).patch(`/api/issues/${issue.id}`)
      .send({ executionPolicy: { monitor: null } });
    expect(reassigned?.assigneeAgentId).toBe(successor.id);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details.code).toBe("issue_execution_policy_conflict");
    expect(await stored(issue.id)).toEqual(reassigned);
    await assertNoIssueSideEffects(issue.id);
  });

  it.each(["alias", "nested"])("allows the unchanged assignee to arm through %s", async (spelling) => {
    const { issue, actor } = await seed();
    const res = await request(await appFor(actor)).patch(`/api/issues/${issue.id}`)
      .send(spelling === "alias" ? { monitor } : { executionPolicy: { monitor } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await stored(issue.id)).monitorNextCheckAt).toEqual(new Date(monitor.nextCheckAt));
  });

  it.each(["done", "cancelled"])("records a future verification lost when closing as %s", async (status) => {
    const { issue, actor, run } = await seed();
    await db.update(heartbeatRuns).set({ startedAt: new Date("2026-11-04T09:00:00Z") })
      .where(eq(heartbeatRuns.id, run.id));
    await db.update(issues).set({
      deliveryRequirement: "record_only",
      executionPolicy: { monitor: { ...monitor, recoveryPolicy: "wake_owner", notes: "Verify deployment tomorrow" } },
      monitorNextCheckAt: new Date(monitor.nextCheckAt),
    }).where(eq(issues.id, issue.id));
    const res = await request(await appFor(actor)).patch(`/api/issues/${issue.id}`).send({
      status,
      comment: "Closed at Tier 2 (live): record-only probe `fixture-check` target fixture observed 2026-11-04T09:15:00Z result: pass exit 0 verification fixture accepted",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe(status);
    expect(res.body.monitorNextCheckAt).toBeNull();
    const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id));
    const clears = rows.filter((row) => row.action === "issue.monitor_cleared");
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({
      actorType: "agent", actorId: actor.agentId, agentId: actor.agentId, runId: actor.runId,
      details: {
        previousNextCheckAt: monitor.nextCheckAt,
        recoveryPolicy: "wake_owner",
        reason: "cleared_by_close_future_check",
        notes: "Verify deployment tomorrow",
      },
    });
  });

  it.each(["done", "cancelled"])("clears a past-due watchdog on %s without a disposition", async (status) => {
    const { issue, actor, run } = await seed();
    await db.update(heartbeatRuns).set({ startedAt: new Date("2026-11-04T09:00:00Z") })
      .where(eq(heartbeatRuns.id, run.id));
    const nextCheckAt = "2020-01-01T00:00:00.000Z";
    await db.update(issues).set({
      deliveryRequirement: "record_only",
      executionPolicy: { monitor: { nextCheckAt, recoveryPolicy: "wake_owner" } },
      monitorNextCheckAt: new Date(nextCheckAt),
    }).where(eq(issues.id, issue.id));
    const res = await request(await appFor(actor)).patch(`/api/issues/${issue.id}`).send({
      status,
      comment: "Closed at Tier 2 (live): record-only probe `fixture-check` target fixture observed 2026-11-04T09:15:00Z result: pass exit 0 verification fixture accepted",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe(status);
    expect(res.body.monitorNextCheckAt).toBeNull();
    const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id));
    const clears = rows.filter((row) => row.action === "issue.monitor_cleared");
    expect(clears).toHaveLength(1);
    expect(clears[0]!.details).toEqual({
      identifier: issue.identifier,
      previousNextCheckAt: nextCheckAt,
      reason: status,
      notes: null,
    });
  });

  it("writes one clear row when a future check is armed between the close read and the row lock", async () => {
    const { issue, actor, run } = await seed();
    await db.update(heartbeatRuns).set({ startedAt: new Date("2026-11-04T09:00:00Z") })
      .where(eq(heartbeatRuns.id, run.id));
    const pastDueCheckAt = "2020-01-01T00:00:00.000Z";
    await db.update(issues).set({
      deliveryRequirement: "record_only",
      executionPolicy: { monitor: { nextCheckAt: pastDueCheckAt, recoveryPolicy: "wake_owner" } },
      monitorNextCheckAt: new Date(pastDueCheckAt),
    }).where(eq(issues.id, issue.id));
    interleave.afterRead = async () => {
      await db.update(issues).set({
        executionPolicy: { monitor: { ...monitor, recoveryPolicy: "wake_owner" } },
        monitorNextCheckAt: new Date(monitor.nextCheckAt),
      }).where(eq(issues.id, issue.id));
    };
    const res = await request(await appFor(actor)).patch(`/api/issues/${issue.id}`).send({
      status: "done",
      comment: "Closed at Tier 2 (live): record-only probe `fixture-check` target fixture observed 2026-11-04T09:15:00Z result: pass exit 0 verification fixture accepted",
    });
    const clears = (await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id)))
      .filter((row) => row.action === "issue.monitor_cleared");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.monitorNextCheckAt).toBeNull();
    expect(clears).toHaveLength(1);
    expect(clears[0]!.details).toMatchObject({
      previousNextCheckAt: monitor.nextCheckAt,
      reason: "cleared_by_close_future_check",
    });
  });

  // An approver agent holds a pending final review stage on a card whose future
  // monitor check is lost when the approving comment closes it.
  async function seedApprovalClose() {
    const { issue, approver } = await seed();
    const stageId = randomUUID();
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: approver.id,
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
      deliveryRequirement: "record_only",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: approver.id }] }],
        monitor: { ...monitor, recoveryPolicy: "wake_owner", notes: "Verify deployment tomorrow" },
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: approver.id },
        returnAssignee: { type: "agent", agentId: issue.assigneeAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
      monitorNextCheckAt: new Date(monitor.nextCheckAt),
    }).where(eq(issues.id, issue.id));
    const [approverRun] = await db.insert(heartbeatRuns).values({
      companyId: issue.companyId, agentId: approver.id, status: "running",
      startedAt: new Date("2026-11-04T09:00:00Z"), contextSnapshot: { issueId: issue.id },
    }).returning();
    return { issue, approver, approverRun: approverRun! };
  }

  const approvalComment = {
    body: "## Review: APPROVED\n\nClosed at Tier 2 (live): record-only probe `fixture-check` target fixture observed 2026-11-04T09:15:00Z result: pass exit 0 verification fixture accepted",
  };

  async function seedAgentKey(companyId: string, agentId: string, responsibleUserId: string) {
    const [key] = await db.insert(agentApiKeys).values({
      companyId, agentId, name: "monitor-key", keyHash: randomUUID(), responsibleUserId,
    }).returning();
    return key!.id;
  }

  async function monitorClears(issueId: string) {
    return (await db.select().from(activityLog).where(eq(activityLog.entityId, issueId)))
      .filter((row) => row.action === "issue.monitor_cleared");
  }

  it("records a future verification lost when a review approval comment closes the issue", async () => {
    const { issue, approver, approverRun } = await seedApprovalClose();
    const approverActor: Express.Request["actor"] = {
      type: "agent", agentId: approver.id, companyId: issue.companyId,
      runId: approverRun.id, source: "agent_jwt",
    };
    const res = await request(await appFor(approverActor)).post(`/api/issues/${issue.id}/comments`).send(approvalComment);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const closed = await stored(issue.id);
    expect(closed.status).toBe("done");
    expect(closed.monitorNextCheckAt).toBeNull();
    const clears = await monitorClears(issue.id);
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({
      actorType: "agent", actorId: approver.id, agentId: approver.id, runId: approverRun.id,
      details: {
        previousNextCheckAt: monitor.nextCheckAt,
        recoveryPolicy: "wake_owner",
        reason: "cleared_by_close_future_check",
        notes: "Verify deployment tomorrow",
      },
    });
  });

  it("attributes the lost check to the agent key's responsible user when a PATCH closes the issue", async () => {
    const { issue, actor, run } = await seed();
    await db.update(heartbeatRuns).set({ startedAt: new Date("2026-11-04T09:00:00Z") })
      .where(eq(heartbeatRuns.id, run.id));
    await db.update(issues).set({
      deliveryRequirement: "record_only",
      executionPolicy: { monitor: { ...monitor, recoveryPolicy: "wake_owner" } },
      monitorNextCheckAt: new Date(monitor.nextCheckAt),
    }).where(eq(issues.id, issue.id));
    const keyId = await seedAgentKey(issue.companyId, actor.agentId!, "key-owner");
    const res = await request(await appFor({ ...actor, source: "agent_key", keyId })).patch(`/api/issues/${issue.id}`).send({
      status: "done", comment: approvalComment.body,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const clears = await monitorClears(issue.id);
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({ actorType: "agent", agentId: actor.agentId, runId: run.id, responsibleUserId: "key-owner" });
  });

  it("attributes the lost check to the agent key's responsible user when an approval comment closes the issue", async () => {
    const { issue, approver, approverRun } = await seedApprovalClose();
    const keyId = await seedAgentKey(issue.companyId, approver.id, "key-owner");
    const res = await request(await appFor({
      type: "agent", agentId: approver.id, companyId: issue.companyId,
      runId: approverRun.id, source: "agent_key", keyId,
    })).post(`/api/issues/${issue.id}/comments`).send(approvalComment);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const clears = await monitorClears(issue.id);
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({ agentId: approver.id, runId: approverRun.id, responsibleUserId: "key-owner" });
  });

  // The approval comment forwards the acting run to the close write, so Stop on
  // that run revokes the close: a cancelled run cannot approve and close.
  it.each(["cancelled", "requested stop"])("refuses an approval comment from a %s run and keeps the monitor", async (kind) => {
    const { issue, approver, approverRun } = await seedApprovalClose();
    await db.update(heartbeatRuns).set(kind === "cancelled"
      ? { status: "cancelled", finishedAt: new Date() }
      : { resultJson: { executionCancellation: { state: "requested" } } })
      .where(eq(heartbeatRuns.id, approverRun.id));
    const res = await request(await appFor({
      type: "agent", agentId: approver.id, companyId: issue.companyId,
      runId: approverRun.id, source: "agent_jwt",
    })).post(`/api/issues/${issue.id}/comments`).send(approvalComment);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.details?.code).toBe("agent_run_cancelled");
    const after = await stored(issue.id);
    expect(after.status).toBe("in_review");
    expect(after.monitorNextCheckAt).toEqual(new Date(monitor.nextCheckAt));
    expect(await monitorClears(issue.id)).toEqual([]);
  });

  it.each([
    { label: "future", nextCheckAt: monitor.nextCheckAt, recorded: true },
    { label: "past-due", nextCheckAt: "2020-01-01T00:00:00.000Z", recorded: false },
  ])("service callers that close with a $label monitor record only a lost future check", async ({ nextCheckAt, recorded }) => {
    const { issue } = await seed();
    const policy = normalizeIssueExecutionPolicy({ monitor: { nextCheckAt, recoveryPolicy: "wake_owner" } });
    await db.update(issues).set({
      executionPolicy: policy ? { ...policy } : null,
      monitorNextCheckAt: new Date(nextCheckAt),
    }).where(eq(issues.id, issue.id));
    const current = await stored(issue.id);
    const transition = applyIssueExecutionPolicyTransition({
      issue: current,
      policy: normalizeIssueExecutionPolicy(current.executionPolicy ?? null),
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { agentId: null, userId: "board-user" },
    });
    const updated = await issueService(db).update(issue.id, {
      ...transition.patch,
      status: "cancelled",
      actorUserId: "board-user",
    });
    expect(updated?.status).toBe("cancelled");
    expect(updated?.monitorNextCheckAt).toBeNull();
    const clears = (await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id)))
      .filter((row) => row.action === "issue.monitor_cleared");
    if (!recorded) {
      expect(clears).toEqual([]);
      return;
    }
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({
      actorType: "user", actorId: "board-user", agentId: null, runId: null,
      details: {
        previousNextCheckAt: nextCheckAt,
        recoveryPolicy: "wake_owner",
        reason: "cleared_by_close_future_check",
      },
    });
  });

  // The execution-policy transition is what clears the monitor columns; service
  // callers spread its patch into the issue update.
  async function closePatch(issueId: string, status: string, actor: { agentId: string | null; userId: string | null } = { agentId: null, userId: "board-user" }) {
    const current = await stored(issueId);
    return applyIssueExecutionPolicyTransition({
      issue: current,
      policy: normalizeIssueExecutionPolicy(current.executionPolicy ?? null),
      requestedStatus: status,
      requestedAssigneePatch: {},
      actor,
    }).patch;
  }

  async function armedIssue(fields: Partial<typeof issues.$inferInsert> = {}) {
    const { issue, run, actor } = await seed();
    await db.update(issues).set({
      executionPolicy: { monitor: { ...monitor, recoveryPolicy: "wake_owner", notes: "policy note" } },
      monitorNextCheckAt: new Date(monitor.nextCheckAt),
      ...fields,
    }).where(eq(issues.id, issue.id));
    return { issue, run, actor };
  }

  it.each([
    {
      label: "agent with run and key",
      write: (c: { agentId: string; runId: string; keyId: string }) => ({
        actorAgentId: c.agentId, actorRunId: c.runId, actorAgentApiKeyId: c.keyId,
      }),
      expected: (c: { agentId: string; runId: string }) => ({
        actorType: "agent", actorId: c.agentId, agentId: c.agentId, runId: c.runId, responsibleUserId: "key-owner",
      }),
    },
    {
      label: "agent without a run",
      write: (c: { agentId: string; runId: string; keyId: string }) => ({
        actorAgentId: c.agentId, actorAgentApiKeyId: c.keyId,
      }),
      expected: (c: { agentId: string }) => ({
        actorType: "agent", actorId: c.agentId, agentId: c.agentId, runId: null, responsibleUserId: "key-owner",
      }),
    },
    {
      label: "user with a run id that is not the user's",
      write: (c: { agentId: string; runId: string; keyId: string }) => ({
        actorUserId: "board-user", actorRunId: c.runId,
      }),
      expected: () => ({
        actorType: "user", actorId: "board-user", agentId: null, runId: null, responsibleUserId: "board-user",
      }),
    },
    {
      label: "system caller",
      write: () => ({}),
      expected: () => ({
        actorType: "system", actorId: "issue_service", agentId: null, runId: null,
      }),
    },
  ])("records a lost future check for a $label close", async ({ write, expected }) => {
    const { issue, run, actor } = await armedIssue();
    const keyId = await seedAgentKey(issue.companyId, actor.agentId!, "key-owner");
    const ctx = { agentId: actor.agentId!, runId: run.id, keyId };
    const updated = await issueService(db).update(issue.id, {
      ...await closePatch(issue.id, "cancelled"), status: "cancelled", ...write(ctx),
    });
    expect(updated?.status).toBe("cancelled");
    const clears = await monitorClears(issue.id);
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject(expected(ctx));
  });

  it("records the board key on a lost future check closed by a board user", async () => {
    const { issue } = await armedIssue();
    await db.insert(authUsers).values({
      id: "board-user", name: "Board User", email: "board-user@example.com",
      createdAt: new Date(), updatedAt: new Date(),
    });
    const [boardKey] = await db.insert(boardApiKeys).values({
      userId: "board-user", name: "board-key", keyHash: randomUUID(), scope: "all_access",
    }).returning();
    await issueService(db).update(issue.id, {
      ...await closePatch(issue.id, "cancelled"), status: "cancelled",
      actorUserId: "board-user", boardApiKeyId: boardKey!.id,
    });
    const clears = await monitorClears(issue.id);
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({ actorType: "user", actorId: "board-user", boardApiKeyId: boardKey!.id });
  });

  it("refuses a close from a cancelled run and keeps the armed check", async () => {
    const { issue, run, actor } = await armedIssue();
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    await expect(issueService(db).update(issue.id, {
      status: "done", actorAgentId: actor.agentId!, actorRunId: run.id,
    })).rejects.toMatchObject({ details: { code: "agent_run_cancelled" } });
    const after = await stored(issue.id);
    expect(after.status).toBe("in_progress");
    expect(after.monitorNextCheckAt).toEqual(new Date(monitor.nextCheckAt));
    expect(await monitorClears(issue.id)).toEqual([]);
  });

  it.each([
    {
      label: "policy first",
      fields: { monitorNotes: "column note" },
      state: { recoveryPolicy: "escalate_to_board", notes: "state note" },
      expected: { recoveryPolicy: "wake_owner", notes: "policy note" },
      policy: true,
    },
    {
      label: "state recovery policy and column notes without a policy monitor",
      fields: { monitorNotes: "column note" },
      state: { recoveryPolicy: "escalate_to_board", notes: "state note" },
      expected: { recoveryPolicy: "escalate_to_board", notes: "column note" },
      policy: false,
    },
    {
      label: "state notes when no column notes exist",
      fields: { monitorNotes: null },
      state: { recoveryPolicy: null, notes: "state note" },
      expected: { recoveryPolicy: null, notes: "state note" },
      policy: false,
    },
    {
      label: "no recorded policy or notes",
      fields: { monitorNotes: null },
      state: null,
      expected: { recoveryPolicy: null, notes: null },
      policy: false,
    },
  ])("falls back for the lost check's recovery policy and notes: $label", async ({ fields, state, expected, policy }) => {
    const { issue } = await armedIssue({
      ...fields,
      executionPolicy: policy ? { monitor: { ...monitor, recoveryPolicy: "wake_owner", notes: "policy note" } } : null,
      executionState: state ? {
        status: "idle", currentStageId: null, currentStageIndex: null, currentStageType: null,
        currentParticipant: null, returnAssignee: null, completedStageIds: [],
        lastDecisionId: null, lastDecisionOutcome: null,
        monitor: {
          status: "scheduled", nextCheckAt: monitor.nextCheckAt, lastTriggeredAt: null, attemptCount: 0,
          scheduledBy: "assignee", clearedAt: null, clearReason: null, ...state,
        },
      } : null,
    });
    await issueService(db).update(issue.id, {
      ...(policy ? await closePatch(issue.id, "cancelled") : {}), status: "cancelled", monitorNextCheckAt: null,
    });
    const clears = await monitorClears(issue.id);
    expect(clears).toHaveLength(1);
    expect(clears[0]!.details).toMatchObject(expected);
  });

  it.each([
    { label: "an unchanged terminal status clears", seedStatus: "done", status: "done", armed: false },
    { label: "a move that is not a close clears", seedStatus: "in_progress", status: "backlog", armed: false },
    { label: "a close that leaves armed", seedStatus: "in_progress", status: "cancelled", armed: true },
  ])("records nothing when $label the check", async ({ seedStatus, status, armed }) => {
    const { issue } = await armedIssue({ status: seedStatus });
    const updated = await issueService(db).update(issue.id, {
      status, monitorNextCheckAt: armed ? new Date(monitor.nextCheckAt) : null,
    });
    expect(updated?.monitorNextCheckAt).toEqual(armed ? new Date(monitor.nextCheckAt) : null);
    expect(await monitorClears(issue.id)).toEqual([]);
  });

  it.each([
    { principal: "board", spelling: "alias", value: monitor },
    { principal: "board", spelling: "alias", value: null },
    { principal: "board", spelling: "nested", value: null },
    { principal: "board", spelling: "title-only", value: null },
    { principal: "agent", spelling: "alias", value: monitor },
    { principal: "agent", spelling: "alias", value: null },
    { principal: "agent", spelling: "nested", value: null },
    { principal: "agent", spelling: "title-only", value: null },
  ])("$principal $spelling PATCH refuses release-assurance changes without committing anything", async ({ principal, spelling, value }) => {
    const { company, issue, actor, approver } = await seed();
    await db.update(issues).set({
      executionPolicy: {
        approvalAuthority: "release_assurance",
        stages: [{ id: randomUUID(), type: "approval", approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: approver.id }] }],
        monitor,
      },
      monitorNextCheckAt: new Date(monitor.nextCheckAt),
    }).where(eq(issues.id, issue.id));
    const before = await stored(issue.id);
    const runsBefore = await db.select().from(heartbeatRuns);
    const caller: Express.Request["actor"] = principal === "agent" ? actor : {
      type: "board", userId: "local-board", companyIds: [company.id], source: "local_implicit", isInstanceAdmin: false,
    };
    const res = await request(await appFor(caller)).patch(`/api/issues/${issue.id}`).send({
      title: "Must not commit",
      ...(spelling === "title-only" ? {} : { comment: "Must not commit" }),
      ...(spelling === "alias" ? { monitor: value }
        : spelling === "nested" ? { executionPolicy: { monitor: value } } : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("release_assurance");
    expect(await stored(issue.id)).toEqual(before);
    await assertNoIssueSideEffects(issue.id);
    expect(await db.select().from(heartbeatRuns)).toEqual(runsBefore);
  });

  it("enforces the run cap for an alias-only agent PATCH", async () => {
    const { company, issue, run, actor } = await seed();
    const [source] = await db.insert(issues).values({ companyId: company.id, title: "Run source" }).returning();
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: source!.id } }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(activityLog).values(Array.from({ length: 20 }, () => ({
      companyId: company.id, actorType: "agent", actorId: actor.agentId!, agentId: actor.agentId!,
      runId: run.id, action: "issue.cross_issue_influence_observed", entityType: "issue", entityId: issue.id,
    })));
    const before = await stored(issue.id);
    const res = await request(await appFor(actor)).patch(`/api/issues/${issue.id}`).send({ monitor });
    expect(res.status, JSON.stringify(res.body)).toBe(429);
    expect(await stored(issue.id)).toEqual(before);
    const audit = await db.select().from(activityLog).where(eq(activityLog.runId, run.id));
    expect(audit.filter((row) => row.action === "issue.cross_issue_influence_cap_rejected")).toHaveLength(1);
  });
});
