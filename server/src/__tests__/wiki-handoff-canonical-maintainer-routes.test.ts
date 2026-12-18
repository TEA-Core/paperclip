import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  pluginEntities,
  pluginManagedResources,
  plugins,
  projects,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueRoutes } from "../routes/issues.js";
import type { StorageService } from "../storage/types.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres Wiki handoff canonical-maintainer route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

const HANDOFF_TITLE = "[PPC ER] Weekly Report — 2026-11-21 — handoff to Wiki Maintainer";
const PLUGIN_KEY = "paperclipai.plugin-llm-wiki";
const AGENT_KEY = "wiki-maintainer";
const REVIEWER_USER_ID = "board-user";
const REVIEW_STAGE_ID = "11111111-1111-4111-8111-111111111111";
const REVIEW_PARTICIPANT_ID = "22222222-2222-4222-8222-222222222222";

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as StorageService));
  app.use(errorHandler);
  return app;
}

function boardActor(companyId: string): Express.Request["actor"] {
  return {
    type: "board",
    userId: REVIEWER_USER_ID,
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "operator", status: "active" }],
    isInstanceAdmin: true,
    source: "local_implicit",
  };
}

function userReviewPolicy() {
  return {
    mode: "normal",
    commentRequired: true,
    stages: [
      {
        id: REVIEW_STAGE_ID,
        type: "review",
        approvalsNeeded: 1,
        participants: [{ id: REVIEW_PARTICIPANT_ID, type: "user", userId: REVIEWER_USER_ID }],
      },
    ],
  };
}

function maintainerMetadata(pluginId: string) {
  return {
    paperclipManagedResource: {
      pluginId,
      pluginKey: PLUGIN_KEY,
      resourceKind: "agent",
      resourceKey: AGENT_KEY,
    },
    pluginManagedAgent: {
      pluginId,
      pluginKey: PLUGIN_KEY,
      agentKey: AGENT_KEY,
      displayName: "Wiki Maintainer",
    },
  };
}
describeEmbeddedPostgres("Wiki handoff canonical maintainer lookup (SUP-24936)", () => {
  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-wiki-handoff-canonical-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    // An admitted assignee write dispatches a fire-and-forget wakeup; drain it
    // before tearing rows down so it cannot race the deletes.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    await db.delete(plugins);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedWikiCompany(resourceId: "maintainer" | "stale" | "unresolvable") {
    const nonce = randomUUID().slice(0, 8);
    const [company] = await db.insert(companies).values({
      name: `Wiki ${nonce}`,
      issuePrefix: `WM${nonce.slice(0, 4).toUpperCase()}`,
      defaultResponsibleUserId: REVIEWER_USER_ID,
      requireBoardApprovalForNewAgents: false,
    }).returning();
    const pluginId = randomUUID();
    const agentBase = {
      companyId: company!.id,
      role: "engineer",
      status: "idle" as const,
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: { pluginTools: [PLUGIN_KEY] },
    };
    const [maintainer, intruder, stale, emitter] = await db.insert(agents).values([
      {
        ...agentBase,
        name: "Wiki Maintainer",
        metadata: maintainerMetadata(pluginId),
      },
      { ...agentBase, name: "coder-LE", metadata: {} },
      { ...agentBase, name: "Stale Maintainer", metadata: {} },
      { ...agentBase, name: "writer-Reporter", role: "pm", metadata: {} },
    ]).returning();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: PLUGIN_KEY,
      packageName: "@paperclipai/plugin-llm-wiki",
      version: "0.1.0",
      apiVersion: 1,
      categories: [],
      manifestJson: {} as never,
      status: "ready",
      installOrder: 1,
    });
    await db.insert(pluginEntities).values({
      pluginId,
      companyId: company!.id,
      entityType: "managed_agent",
      scopeKind: "company",
      scopeId: company!.id,
      externalId: `managed:agent:${company!.id}:${AGENT_KEY}`,
      title: "Wiki Maintainer",
      status: "resolved",
      data: {
        pluginKey: PLUGIN_KEY,
        resourceKind: "agent",
        resourceKey: AGENT_KEY,
        agentId: maintainer!.id,
      },
    });
    await db.insert(pluginManagedResources).values({
      companyId: company!.id,
      pluginId,
      pluginKey: PLUGIN_KEY,
      resourceKind: "agent",
      resourceKey: AGENT_KEY,
      resourceId: resourceId === "maintainer" ? maintainer!.id : resourceId === "stale" ? stale!.id : randomUUID(),
      defaultsJson: {},
    });
    await db.insert(companyMemberships).values({
      companyId: company!.id,
      principalType: "user",
      principalId: REVIEWER_USER_ID,
      status: "active",
      membershipRole: "operator",
    });
    return { company: company!, maintainer: maintainer!, intruder: intruder!, stale: stale!, emitter: emitter! };
  }

  let issueCounter = 0;
  async function seedUnassignedHandoff(companyId: string) {
    issueCounter += 1;
    const [emitter] = await db.select({ id: agents.id }).from(agents).where(and(
      eq(agents.companyId, companyId),
      eq(agents.name, "writer-Reporter"),
      eq(agents.role, "pm"),
    )).limit(1);
    const [issue] = await db.insert(issues).values({
      companyId,
      title: HANDOFF_TITLE,
      description: "interrupted create stub",
      originKind: "manual",
      originId: null,
      originRunId: randomUUID(),
      createdByAgentId: emitter!.id,
      createdByUserId: null,
      status: "backlog",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
      issueNumber: issueCounter,
      identifier: `WM-${issueCounter}`,
      executionPolicy: userReviewPolicy(),
      executionState: null,
    }).returning();
    return issue!;
  }

  async function readAssignee(issueId: string) {
    const [row] = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        executionState: issues.executionState,
      })
      .from(issues)
      .where(eq(issues.id, issueId));
    return row;
  }

  it.each(["retitled", "reused"])("refuses a field write on a %s title-shaped manual card", async (shape) => {
    const { company } = await seedWikiCompany("maintainer");
    issueCounter += 1;
    const [manual] = await db.insert(issues).values({
      companyId: company.id,
      title: shape === "retitled" ? "Unrelated manual follow-up" : HANDOFF_TITLE,
      description: "Ordinary manually created work",
      originKind: "manual",
      originId: null,
      createdByUserId: REVIEWER_USER_ID,
      status: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
      issueNumber: issueCounter,
      identifier: `WM-${issueCounter}`,
      executionPolicy: userReviewPolicy(),
      executionState: null,
    }).returning();
    const app = createApp(db, { ...boardActor(company.id), isInstanceAdmin: false });
    const res = await request(app).patch(`/api/issues/${manual!.id}`).send({
      ...(shape === "retitled" ? { title: HANDOFF_TITLE } : {}),
      description: "Repair an unrelated manual card",
    });
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ reason: "wiki_handoff_unassigned" });
    expect(await readAssignee(manual!.id)).toMatchObject({
      assigneeAgentId: null,
      assigneeUserId: null,
      status: "todo",
    });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, company.id))).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, company.id))).toEqual([]);
  });

  it("ignores a foreign marked maintainer when resolving the company-local fallback", async () => {
    const { company, maintainer } = await seedWikiCompany("unresolvable");
    await db.delete(pluginManagedResources);
    await db.delete(pluginEntities);
    const [foreignCompany] = await db.insert(companies).values({
      name: "Foreign Wiki company",
      issuePrefix: `FW${randomUUID().slice(0, 6).toUpperCase()}`,
    }).returning();
    await db.insert(agents).values({
      companyId: foreignCompany!.id,
      name: "Foreign Wiki Maintainer",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      metadata: maintainer.metadata,
    });
    const stub = await seedUnassignedHandoff(company.id);
    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: maintainer.id });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBe(maintainer.id);
  });

  it.each(["engineer", "pm"] as const)("refuses a title-shaped card created by a non-emitter %s agent", async (role) => {
    const { company, intruder } = await seedWikiCompany("maintainer");
    await db.update(agents).set({ role }).where(eq(agents.id, intruder.id));
    const stub = await seedUnassignedHandoff(company.id);
    await db.update(issues).set({
      createdByAgentId: intruder.id,
      createdByUserId: null,
      status: "todo",
    }).where(eq(issues.id, stub.id));
    const res = await request(createApp(db, { ...boardActor(company.id), isInstanceAdmin: false }))
      .patch(`/api/issues/${stub.id}`).send({ description: "Not a Reporter handoff" });
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ reason: "wiki_handoff_unassigned" });
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, company.id))).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, company.id))).toEqual([]);
  });

  it.each([{}, { comment: "Observation only" }])("keeps a field-less PATCH unassigned: %j", async (body) => {
    const { company } = await seedWikiCompany("maintainer");
    const stub = await seedUnassignedHandoff(company.id);
    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send(body);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await readAssignee(stub.id)).toMatchObject({
      assigneeAgentId: null,
      assigneeUserId: null,
      status: "backlog",
    });
  });

  it("does not treat an unmarked resource target as the Wiki Maintainer", async () => {
    const { company, maintainer, intruder } = await seedWikiCompany("maintainer");
    await db.update(pluginManagedResources).set({ resourceId: intruder.id });
    const app = createApp(db, boardActor(company.id));
    const stub = await seedUnassignedHandoff(company.id);
    const refused = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: intruder.id });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();

    const assigned = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: maintainer.id });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBe(maintainer.id);
  });

  it("fails closed when a live unmarked reference has no marked binding and another agent carries a forged marker", async () => {
    const { company, intruder, stale } = await seedWikiCompany("maintainer");
    await db.delete(pluginEntities);
    await db.update(pluginManagedResources).set({ resourceId: stale.id });
    await db.update(agents).set({ metadata: {} }).where(eq(agents.companyId, company.id));
    await db.update(agents).set({ metadata: maintainerMetadata(randomUUID()) }).where(eq(agents.id, intruder.id));
    const app = createApp(db, boardActor(company.id));
    const stub = await seedUnassignedHandoff(company.id);
    const repaired = await request(app).patch(`/api/issues/${stub.id}`).send({ description: "Repair pointer" });
    expect(repaired.status, JSON.stringify(repaired.body)).toBe(422);
    const explicit = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: intruder.id });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(422);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();
  });

  it("admits an explicit assignment of a paused canonical maintainer without a status", async () => {
    const { company, maintainer } = await seedWikiCompany("maintainer");
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, maintainer.id));
    const stub = await seedUnassignedHandoff(company.id);
    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: maintainer.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBe(maintainer.id);
  });

  it("preserves the no-reference, no-marked-agent field write unassigned", async () => {
    const { company, maintainer } = await seedWikiCompany("maintainer");
    await db.delete(pluginManagedResources);
    await db.delete(pluginEntities);
    await db.update(agents).set({ metadata: {} }).where(eq(agents.id, maintainer.id));
    const stub = await seedUnassignedHandoff(company.id);
    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`).send({ description: "Repair pointer" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();
  });

  it("refuses a field write when two agents are marked without a resource reference", async () => {
    const { company, intruder } = await seedWikiCompany("maintainer");
    await db.delete(pluginManagedResources);
    await db.delete(pluginEntities);
    await db.update(agents).set({ metadata: maintainerMetadata(randomUUID()) }).where(eq(agents.id, intruder.id));
    const stub = await seedUnassignedHandoff(company.id);
    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`).send({ description: "Repair pointer" });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();
  });

  it.each(["operator", "reporter", "board-created", "other-agent-created"] as const)(
    "refuses the exact backlog four-field repair without an assignee for %s and leaves the stub unassigned",
    async (source) => {
      const { company, maintainer, intruder, emitter } = await seedWikiCompany("maintainer");
      const [project] = await db.insert(projects).values({
        companyId: company.id,
        name: "Weekly reports",
      }).returning();
      const stub = await seedUnassignedHandoff(company.id);
      const runId = source === "reporter" ? randomUUID() : undefined;
      await db.update(issues).set({
        title: "[PPC ER] Weekly Report - 2026-11-21 - handoff to Wiki Maintainer",
        projectId: project!.id,
        deliveryRequirement: "record_only",
        createdByAgentId: source === "board-created" ? null : source === "other-agent-created" ? intruder.id : emitter.id,
        createdByUserId: source === "board-created" ? REVIEWER_USER_ID : null,
        ...(runId ? { originRunId: runId } : {}),
      }).where(eq(issues.id, stub.id));
      if (runId) {
        await db.insert(heartbeatRuns).values({
          id: runId,
          companyId: company.id,
          agentId: emitter.id,
          status: "running",
          startedAt: new Date(),
          contextSnapshot: { issueId: stub.id },
        });
      }
      const actor: Express.Request["actor"] = runId
        ? { type: "agent", agentId: emitter.id, companyId: company.id, source: "agent_key", runId }
        : { ...boardActor(company.id), isInstanceAdmin: false };
      const patch = request(createApp(db, actor)).patch(`/api/issues/${stub.id}`);
      if (runId) patch.set("X-Paperclip-Run-Id", runId);

      try {
        const res = await patch.send({
          description: "Weekly report handoff pointer",
          projectId: project!.id,
          executionPolicy: userReviewPolicy(),
          deliveryRequirement: "record_only",
        });

        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.details).toMatchObject({
          guard: "assignee_review_gate",
          subGuard: "wiki_handoff",
          reason: "wiki_handoff_unassigned",
        });
        expect(await readAssignee(stub.id)).toMatchObject({
          assigneeAgentId: null,
          assigneeUserId: null,
          status: "backlog",
        });
        const [stored] = await db.select({ description: issues.description }).from(issues).where(eq(issues.id, stub.id));
        expect(stored?.description).toBe(stub.description);
        expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, company.id))).toEqual([]);
        expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, maintainer.id))).toEqual([]);
      } finally {
        if (runId) await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
      }
    },
  );

  it("keeps a Reporter recovery PATCH that carries no repair field refused and unassigned", async () => {
    const { company, emitter } = await seedWikiCompany("maintainer");
    const stub = await seedUnassignedHandoff(company.id);
    const runId = randomUUID();
    await db.update(issues).set({ originRunId: runId }).where(eq(issues.id, stub.id));
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: company.id,
      agentId: emitter.id,
      status: "running",
      startedAt: new Date(),
      contextSnapshot: { issueId: stub.id },
    });

    try {
      const res = await request(createApp(db, { type: "agent", agentId: emitter.id, companyId: company.id, source: "agent_key", runId }))
        .patch(`/api/issues/${stub.id}`)
        .set("X-Paperclip-Run-Id", runId)
        .send({ priority: "high" });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({ reason: "wiki_handoff_unassigned" });
      expect(await readAssignee(stub.id)).toMatchObject({ assigneeAgentId: null, assigneeUserId: null, status: "backlog" });
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    }
  });

  it("refuses a status-carrying field write on an unassigned handoff", async () => {
    const { company } = await seedWikiCompany("maintainer");
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Weekly reports" }).returning();
    const stub = await seedUnassignedHandoff(company.id);

    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({
        description: "Weekly report handoff pointer",
        projectId: project!.id,
        executionPolicy: userReviewPolicy(),
        deliveryRequirement: "record_only",
        status: "todo",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      guard: "assignee_review_gate",
      subGuard: "wiki_handoff",
      reason: "wiki_handoff_unassigned",
    });
    const stored = await readAssignee(stub.id);
    expect(stored?.assigneeAgentId).toBeNull();
    expect(stored?.status).toBe("backlog");
  });

  it("refuses a field write when the resolver finds no live canonical maintainer", async () => {
    const { company, maintainer } = await seedWikiCompany("unresolvable");
    await db.update(agents).set({ metadata: {} }).where(eq(agents.id, maintainer.id));
    await db.delete(pluginEntities);
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Weekly reports" }).returning();
    const stub = await seedUnassignedHandoff(company.id);

    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({
        description: "Weekly report handoff pointer",
        projectId: project!.id,
        executionPolicy: userReviewPolicy(),
        deliveryRequirement: "record_only",
      });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      guard: "assignee_review_gate",
      subGuard: "wiki_handoff",
      reason: "wiki_handoff_unassigned",
    });
    const stored = await readAssignee(stub.id);
    expect(stored?.assigneeAgentId).toBeNull();
    expect(stored?.assigneeUserId).toBeNull();
    expect(stored?.status).toBe("backlog");
  });

  it.each(["bound", "metadata-fallback"] as const)(
    "admits the live replacement when a terminated maintainer remains in the %s lookup",
    async (lookup) => {
      const { company, maintainer } = await seedWikiCompany(lookup === "bound" ? "maintainer" : "unresolvable");
      await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, maintainer.id));
      if (lookup === "metadata-fallback") await db.delete(pluginEntities);
      const [replacement] = await db.insert(agents).values({
        companyId: company.id,
        name: "Replacement Wiki Maintainer",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        metadata: maintainer.metadata,
      }).returning();
      const stub = await seedUnassignedHandoff(company.id);
      const res = await request(createApp(db, boardActor(company.id)))
        .patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: replacement!.id });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await readAssignee(stub.id)).toMatchObject({
        assigneeAgentId: replacement!.id,
        assigneeUserId: null,
        status: "backlog",
      });
    },
  );

  it("admits an assignee write of the metadata-marked Wiki Maintainer when the resource row is unresolvable", async () => {
    const { company, maintainer } = await seedWikiCompany("unresolvable");
    const stub = await seedUnassignedHandoff(company.id);

    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({
        assigneeAgentId: maintainer.id,
        status: "todo",
        executionPolicy: userReviewPolicy(),
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.details?.reason).not.toBe("wiki_handoff_unassigned");
    const stored = await readAssignee(stub.id);
    expect(stored?.assigneeAgentId).toBe(maintainer.id);
  });

  it("does not let forged metadata on a non-canonical agent outrank the resource row", async () => {
    const { company, maintainer, intruder } = await seedWikiCompany("maintainer");
    await db.update(agents).set({ metadata: maintainerMetadata(randomUUID()) }).where(eq(agents.id, intruder.id));
    const stub = await seedUnassignedHandoff(company.id);

    const forged = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({ assigneeAgentId: intruder.id, status: "in_review", executionPolicy: userReviewPolicy() });
    expect(forged.status, JSON.stringify(forged.body)).toBe(422);
    expect(forged.body.details).toMatchObject({
      guard: "assignee_review_gate",
      subGuard: "wiki_handoff",
      canonicalMaintainerAgentId: maintainer.id,
    });
    const stored = await readAssignee(stub.id);
    expect(stored?.assigneeAgentId).toBeNull();
    expect(stored?.executionState).toBeNull();
  });

  it("refuses every assignee write when two agents are marked and the resource row is unresolvable", async () => {
    const { company, maintainer, intruder } = await seedWikiCompany("unresolvable");
    await db.update(agents).set({ metadata: maintainerMetadata(randomUUID()) }).where(eq(agents.id, intruder.id));
    await db.delete(pluginEntities);
    const stub = await seedUnassignedHandoff(company.id);

    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({ assigneeAgentId: maintainer.id, status: "todo", executionPolicy: userReviewPolicy() });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ guard: "assignee_review_gate", subGuard: "wiki_handoff" });
    const stored = await readAssignee(stub.id);
    expect(stored?.assigneeAgentId).toBeNull();
  });

  it("keeps the Wiki Maintainer as the return assignee when a wiki handoff enters human review", async () => {
    const { company, maintainer } = await seedWikiCompany("maintainer");
    const stub = await seedUnassignedHandoff(company.id);

    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({
        assigneeAgentId: maintainer.id,
        status: "in_review",
        executionPolicy: userReviewPolicy(),
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const stored = await readAssignee(stub.id);
    expect(stored?.status).toBe("in_review");
    expect(stored?.assigneeAgentId).toBeNull();
    expect(stored?.assigneeUserId).toBe(REVIEWER_USER_ID);
    const state = stored?.executionState as { returnAssignee?: { type?: string; agentId?: string } } | null;
    expect(state?.returnAssignee).toMatchObject({ type: "agent", agentId: maintainer.id });
  });

  it.each(["unassigned", "assigned to a non-Maintainer agent"] as const)(
    "keeps the Wiki Maintainer as the return assignee when a non-Maintainer agent sends a %s handoff into human review",
    async (shape) => {
      const { company, maintainer, intruder, emitter } = await seedWikiCompany("maintainer");
      const stub = await seedUnassignedHandoff(company.id);
      const caller = shape === "unassigned" ? emitter : intruder;
      if (shape !== "unassigned") {
        await db.update(issues).set({ assigneeAgentId: intruder.id }).where(eq(issues.id, stub.id));
      }
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: company.id,
        agentId: caller.id,
        status: "running",
        startedAt: new Date(),
        contextSnapshot: { issueId: stub.id },
      });

      try {
        const res = await request(createApp(db, { type: "agent", agentId: caller.id, companyId: company.id, source: "agent_key", runId }))
          .patch(`/api/issues/${stub.id}`)
          .set("X-Paperclip-Run-Id", runId)
          .send({
            assigneeAgentId: maintainer.id,
            status: "in_review",
            executionPolicy: userReviewPolicy(),
          });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const stored = await readAssignee(stub.id);
        expect(stored?.status).toBe("in_review");
        expect(stored?.assigneeAgentId).toBeNull();
        expect(stored?.assigneeUserId).toBe(REVIEWER_USER_ID);
        const state = stored?.executionState as { returnAssignee?: { type?: string; agentId?: string } } | null;
        expect(state?.returnAssignee).toMatchObject({ type: "agent", agentId: maintainer.id });
      } finally {
        await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
      }
    },
  );

  it("still refuses a non-canonical assignee on a wiki handoff", async () => {
    const { company, intruder } = await seedWikiCompany("maintainer");
    const stub = await seedUnassignedHandoff(company.id);

    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({ assigneeAgentId: intruder.id });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      guard: "assignee_review_gate",
      subGuard: "wiki_handoff",
      reason: "wiki_handoff_non_canonical_assignee",
      assigneeAgentId: intruder.id,
    });
    const stored = await readAssignee(stub.id);
    expect(stored?.assigneeAgentId).toBeNull();
  });

  async function patchAsAgent(
    companyId: string,
    agentId: string,
    issueId: string,
    body: Record<string, unknown>,
  ) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      startedAt: new Date(),
      contextSnapshot: { issueId },
    });
    try {
      return await request(createApp(db, { type: "agent", agentId, companyId, source: "agent_key", runId }))
        .patch(`/api/issues/${issueId}`)
        .set("X-Paperclip-Run-Id", runId)
        .send(body);
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    }
  }

  it("refuses a non-Maintainer agent that reasserts itself into human review and would keep itself as the return assignee", async () => {
    const { company, intruder } = await seedWikiCompany("maintainer");
    const stub = await seedUnassignedHandoff(company.id);
    await db.update(issues).set({ assigneeAgentId: intruder.id }).where(eq(issues.id, stub.id));

    const res = await patchAsAgent(company.id, intruder.id, stub.id, {
      assigneeAgentId: intruder.id,
      status: "in_review",
      executionPolicy: userReviewPolicy(),
    });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ guard: "assignee_review_gate", subGuard: "wiki_handoff" });
    expect(await readAssignee(stub.id)).toMatchObject({
      status: "backlog",
      assigneeAgentId: intruder.id,
      executionState: null,
    });
  });

  it("grants no field authority after the return-assignee stamp: a later agent field write on the stamped card is refused", async () => {
    const { company, maintainer, intruder } = await seedWikiCompany("maintainer");
    const stub = await seedUnassignedHandoff(company.id);
    const stamped = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`)
      .send({ assigneeAgentId: maintainer.id, status: "in_review", executionPolicy: userReviewPolicy() });
    expect(stamped.status, JSON.stringify(stamped.body)).toBe(200);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();

    const res = await patchAsAgent(company.id, intruder.id, stub.id, { description: "Rewritten by an unrelated agent" });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ guard: "assignee_review_gate", subGuard: "wiki_handoff" });
    const [stored] = await db.select({ description: issues.description }).from(issues).where(eq(issues.id, stub.id));
    expect(stored?.description).toBe(stub.description);
  });

  it("refuses an assignment of either marked agent when two agents are marked and no resource references exist", async () => {
    const { company, maintainer, intruder } = await seedWikiCompany("maintainer");
    await db.delete(pluginManagedResources);
    await db.delete(pluginEntities);
    await db.update(agents).set({ metadata: maintainerMetadata(randomUUID()) }).where(eq(agents.id, intruder.id));
    const app = createApp(db, boardActor(company.id));
    const stub = await seedUnassignedHandoff(company.id);

    for (const candidate of [maintainer, intruder]) {
      const res = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: candidate.id });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
    }
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();
  });

  it("refuses a live unmarked resource target even when no other agent is marked", async () => {
    const { company, intruder } = await seedWikiCompany("maintainer");
    await db.delete(pluginEntities);
    await db.update(agents).set({ metadata: {} }).where(eq(agents.companyId, company.id));
    await db.update(pluginManagedResources).set({ resourceId: intruder.id });
    const stub = await seedUnassignedHandoff(company.id);

    const res = await request(createApp(db, boardActor(company.id)))
      .patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: intruder.id });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBeNull();
  });

  it("does not count an agent marked by another plugin as a marked Wiki Maintainer", async () => {
    const { company, maintainer, intruder } = await seedWikiCompany("maintainer");
    await db.delete(pluginManagedResources);
    await db.delete(pluginEntities);
    await db.update(agents).set({
      metadata: {
        pluginManagedAgent: { pluginId: randomUUID(), pluginKey: "other.plugin", agentKey: AGENT_KEY },
      },
    }).where(eq(agents.id, intruder.id));
    const app = createApp(db, boardActor(company.id));
    const stub = await seedUnassignedHandoff(company.id);

    const foreign = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: intruder.id });
    expect(foreign.status, JSON.stringify(foreign.body)).toBe(422);
    const canonical = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: maintainer.id });
    expect(canonical.status, JSON.stringify(canonical.body)).toBe(200);
    expect((await readAssignee(stub.id))?.assigneeAgentId).toBe(maintainer.id);
  });

  it("prefers the managed-resource row over a plugin entity binding that names a different marked agent", async () => {
    const { company, maintainer, intruder } = await seedWikiCompany("maintainer");
    await db.update(agents).set({ metadata: maintainerMetadata(randomUUID()) }).where(eq(agents.id, intruder.id));
    await db.update(pluginEntities).set({
      data: { pluginKey: PLUGIN_KEY, resourceKind: "agent", resourceKey: AGENT_KEY, agentId: intruder.id },
    });
    const app = createApp(db, boardActor(company.id));
    const stub = await seedUnassignedHandoff(company.id);

    const bound = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: intruder.id });
    expect(bound.status, JSON.stringify(bound.body)).toBe(422);
    expect(bound.body.details).toMatchObject({ canonicalMaintainerAgentId: maintainer.id });
    const resource = await request(app).patch(`/api/issues/${stub.id}`).send({ assigneeAgentId: maintainer.id });
    expect(resource.status, JSON.stringify(resource.body)).toBe(200);
  });
  it.each([
    ["description-only", "noncreator Reporter"],
    ["four-field", "noncreator Reporter"],
    ["description-only", "unrelated engineer"],
    ["four-field", "unrelated engineer"],
  ] as const)("refuses a field write from a noncreator agent: %s repair by %s", async (shape, caller) => {
    const { company, maintainer, intruder, stale } = await seedWikiCompany("maintainer");
    const stub = await seedUnassignedHandoff(company.id);
    const callerAgent = caller === "noncreator Reporter" ? stale : intruder;
    if (caller === "noncreator Reporter") {
      await db.update(agents).set({ name: "Writer Reporter", role: "pm" }).where(eq(agents.id, callerAgent.id));
    }
    const [project] = await db.insert(projects).values({
      companyId: company.id,
      name: "Weekly reports",
    }).returning();
    await db.update(issues).set({
      title: "[PPC ER] Weekly Report - 2026-11-21 - handoff to Wiki Maintainer",
      projectId: project!.id,
      deliveryRequirement: "record_only",
    }).where(eq(issues.id, stub.id));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: company.id,
      agentId: callerAgent.id,
      status: "running",
      startedAt: new Date(),
      contextSnapshot: { issueId: stub.id },
    });
    const actor: Express.Request["actor"] = {
      type: "agent",
      agentId: callerAgent.id,
      companyId: company.id,
      source: "agent_key",
      runId,
    };
    const body = shape === "four-field"
      ? {
          description: "Unauthorized handoff repair",
          projectId: project!.id,
          executionPolicy: userReviewPolicy(),
          deliveryRequirement: "record_only",
        }
      : { description: "Unauthorized handoff repair" };
    let res!: request.Response;
    try {
      res = await request(createApp(db, actor))
        .patch(`/api/issues/${stub.id}`)
        .set("X-Paperclip-Run-Id", runId)
        .send(body);
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    }
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      guard: "assignee_review_gate",
      subGuard: "wiki_handoff",
      reason: "wiki_handoff_unassigned",
    });
    const [stored] = await db.select().from(issues).where(eq(issues.id, stub.id));
    expect(stored).toMatchObject({
      assigneeAgentId: null,
      assigneeUserId: null,
      status: "backlog",
      description: stub.description,
      projectId: project!.id,
      deliveryRequirement: "record_only",
    });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, company.id))).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, maintainer.id))).toEqual([]);
  });
});
