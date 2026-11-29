import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  invites,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import {
  LOW_TRUST_REVIEW_PRESET,
  LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
} from "@paperclipai/shared";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const pluginId = "plugin-record-id";

function createEventBusStub() {
  return {
    forPlugin() {
      return {
        emit: () => {},
        subscribe: () => {},
        clear: () => {},
      };
    },
  } as any;
}

async function createCompany(db: ReturnType<typeof createDb>, prefix: string) {
  return db
    .insert(companies)
    .values({
      name: `${prefix} ${randomUUID()}`,
      issuePrefix: `${prefix}${randomUUID().slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
}

describeEmbeddedPostgres("plugin-host updatePolicy issue guard", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-update-policy-issue-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(invites);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(issues);
    await db.delete(companies);
    await db.delete(projects);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("rejects an unsatisfiable low-trust authorizationPolicy on the issue branch before any DB write", async () => {
    const company = await createCompany(db, "PIG");
    const targetIssue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Guard target issue",
        status: "todo",
        priority: "medium",
        responsibleUserId: "board-user",
      })
      .returning()
      .then((rows) => rows[0]!);

    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const unsatisfiablePolicy = {
      mode: "low_trust_review",
      reviewPreset: {
        id: "low_trust_review",
        version: 1,
        rawOutputDisposition: LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
      },
    };

    await expect(
      services.authorization.updatePolicy({
        companyId: company.id,
        resourceType: "issue",
        resourceId: targetIssue.id,
        policy: unsatisfiablePolicy,
      }),
    ).rejects.toMatchObject({ status: 422 });

    const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, targetIssue.id) });
    expect(row!.executionPolicy).toBeNull();
    services.dispose();
  });

  it("does not forward an executionPolicy that selects release-assurance authority through a plugin-host issues.update", async () => {
    const company = await createCompany(db, "PRA");
    const [approver] = await db.insert(agents).values({
      companyId: company.id,
      name: "Approval participant",
      role: "engineer",
      status: "active",
      adapterType: "process",
    }).returning();
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Release assurance authority",
        status: "todo",
        priority: "medium",
        executionPolicy: null,
      })
      .returning()
      .then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    // executionPolicy is not an SDK-declared issues.update field: the host drops it.
    await services.issues.update({
      issueId: issue.id,
      companyId: company.id,
      patch: {
        title: "Renamed by the plugin",
        executionPolicy: {
          mode: "normal",
          approvalAuthority: "release_assurance",
          stages: [{
            id: randomUUID(),
            type: "approval",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId: approver!.id }],
          }],
          monitor: null,
        },
      } as never,
    });

    const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, issue.id) });
    expect(row!.title).toBe("Renamed by the plugin");
    expect(row!.executionPolicy).toBeNull();
    services.dispose();
  });

  it("accepts a satisfiable low-trust policy carrying a trustBoundary and writes it", async () => {
    const company = await createCompany(db, "PIG");
    const targetIssue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Satisfiable target issue",
        status: "todo",
        priority: "medium",
        responsibleUserId: "board-user",
      })
      .returning()
      .then((rows) => rows[0]!);

    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const satisfiablePolicy = {
      mode: "low_trust_review",
      reviewPreset: {
        id: "low_trust_review",
        version: 1,
        rawOutputDisposition: LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
      },
      trustBoundary: {
        mode: LOW_TRUST_REVIEW_PRESET,
        companyId: company.id,
        rootIssueId: targetIssue.id,
      },
    };

    const updated = await services.authorization.updatePolicy({
      companyId: company.id,
      resourceType: "issue",
      resourceId: targetIssue.id,
      policy: satisfiablePolicy,
    });

    expect(updated.policy).toMatchObject({
      mode: "low_trust_review",
      trustBoundary: { rootIssueId: targetIssue.id },
    });

    const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, targetIssue.id) });
    expect(row!.executionPolicy).toMatchObject({
      authorizationPolicy: {
        mode: "low_trust_review",
        trustBoundary: { rootIssueId: targetIssue.id },
      },
    });
    services.dispose();
  });

  it("clears the authorizationPolicy when policy is null", async () => {
    const company = await createCompany(db, "PIG");
    const targetIssue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Clear target issue",
        status: "todo",
        priority: "medium",
        responsibleUserId: "board-user",
        executionPolicy: {
          authorizationPolicy: { mode: "low_trust_review" },
        },
      })
      .returning()
      .then((rows) => rows[0]!);

    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const updated = await services.authorization.updatePolicy({
      companyId: company.id,
      resourceType: "issue",
      resourceId: targetIssue.id,
      policy: null,
    });

    expect(updated.policy).toBeNull();

    const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, targetIssue.id) });
    expect(row!.executionPolicy).toEqual({});
    services.dispose();
  });

  // SUP-24563 round 3: the execution state (who is seated in which review
  // stage, and by whom) is written only by the server's execution-policy
  // engine. A plugin that could write it could seat any agent in a review
  // stage, and the live-run cap reads that stage for its reserved slots.
  function pendingStageFor(agentId: string) {
    return {
      status: "pending",
      currentStageId: randomUUID(),
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId },
      returnAssignee: { type: "agent", agentId: randomUUID() },
      deliveryAuthor: { type: "agent", agentId: randomUUID() },
      participantSeat: {
        participant: { type: "agent", agentId },
        seatedBy: { type: "user", userId: "board-user" },
      },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
  }

  it("never writes executionState through a plugin-host issues.update: it can neither seat a stage nor clear one", async () => {
    const company = await createCompany(db, "PES");
    const engineState = pendingStageFor(randomUUID());
    const [blank, seated] = await db
      .insert(issues)
      .values([
        { companyId: company.id, title: "No stage", status: "todo", priority: "medium" },
        { companyId: company.id, title: "Engine stage", status: "in_review", priority: "medium", executionState: engineState },
      ])
      .returning();
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    for (const [issue, executionState] of [[blank!, pendingStageFor(randomUUID())], [seated!, null]] as const) {
      const updated = await services.issues.update({
        issueId: issue.id,
        companyId: company.id,
        patch: { description: "plugin edit", executionState } as never,
      });
      expect(updated.description).toBe("plugin edit");
      const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, issue.id) });
      expect(row!.executionState).toEqual(issue.executionState);
    }
    services.dispose();
  });

  it("refuses a plugin-host issues.create that carries executionState and creates nothing", async () => {
    const company = await createCompany(db, "PEC");
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    await expect(
      services.issues.create({
        companyId: company.id,
        title: "Plugin-made review card",
        status: "in_review",
        executionState: pendingStageFor(randomUUID()),
      } as never),
    ).rejects.toMatchObject({ status: 422 });

    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toEqual([]);
    expect(await db.select().from(activityLog)).toEqual([]);
    services.dispose();
  });

  it.each(["policy", "columns"] as const)("never lets a plugin-host issues.create stamp a monitor as board-scheduled through %s (SUP-24563 N1)", async (shape) => {
    const company = await createCompany(db, "PMB");
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Monitor assignee",
      role: "engineer",
      status: "active",
      adapterType: "process",
    }).returning();
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const issue = await services.issues.create({
      companyId: company.id,
      title: "Plugin-made monitor card",
      status: "in_progress",
      assigneeAgentId: agent!.id,
      ...(shape === "policy" ? {
        executionPolicy: {
          mode: "normal",
          monitor: {
            nextCheckAt: "2027-01-01T00:00:00.000Z",
            scheduledBy: "board",
            recoveryPolicy: "create_recovery_issue",
          },
          stages: [],
        },
      } : {
        monitorNextCheckAt: new Date("2027-01-01T00:00:00.000Z"),
        monitorScheduledBy: "board",
      }),
    } as never);

    try {
      const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, issue.id) });
      const policy = row!.executionPolicy as { monitor?: { scheduledBy?: string } } | null;
      if (shape === "policy") expect(policy?.monitor?.scheduledBy).toBe("assignee");
      expect(row!.monitorScheduledBy).toBe("assignee");
    } finally {
      await db.delete(issues).where(eq(issues.id, issue.id));
      services.dispose();
    }
  });
});

describeEmbeddedPostgres("plugin-host wiki handoff issue update guard (SUP-21752)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const CANONICAL = "33333333-3333-4333-8333-333333333333";
  const INTRUDER = "22222222-2222-4222-8222-222222222222";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-wiki-handoff-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    const { pluginManagedResources: pmr, plugins: plg } = await import("@paperclipai/db");
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(pmr);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(plg);
    await db.delete(projects);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedWikiHandoff() {
    const { pluginManagedResources: pmr, plugins: plg } = await import("@paperclipai/db");
    const company = await createCompany(db, "WKH");
    const pluginRowId = randomUUID();
    await db.insert(plg).values({
      id: pluginRowId,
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
        id: CANONICAL,
        companyId: company.id,
        name: "Wiki Maintainer",
        role: "knowledge-maintainer",
        status: "paused",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
        metadata: { pluginManagedAgent: { pluginKey: "paperclipai.plugin-llm-wiki", agentKey: "wiki-maintainer" } },
      },
      {
        id: INTRUDER,
        companyId: company.id,
        name: "coder-LE",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ] as never);
    await db.insert(pmr).values({
      companyId: company.id,
      pluginId: pluginRowId,
      pluginKey: "paperclipai.plugin-llm-wiki",
      resourceKind: "agent",
      resourceKey: "wiki-maintainer",
      resourceId: CANONICAL,
      defaultsJson: {},
    });
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
        description: "Canonical wiki path wiki/projects/example/reports/2026-10-29.md",
        status: "todo",
        priority: "medium",
        assigneeAgentId: CANONICAL,
      })
      .returning()
      .then((rows) => rows[0]!);
    return { company, issue };
  }

  it("rejects a plugin-host update that moves a Wiki handoff off the canonical maintainer", async () => {
    const { company, issue } = await seedWikiHandoff();
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    await expect(
      services.issues.update({
        issueId: issue.id,
        companyId: company.id,
        patch: { assigneeAgentId: INTRUDER },
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: {
        subGuard: "wiki_handoff",
        reason: "wiki_handoff_non_canonical_assignee",
      },
    });

    const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, issue.id) });
    expect(row!.assigneeAgentId).toBe(CANONICAL);
    services.dispose();
  });

  it("rejects a plugin-host user-only assignee write on an unassigned Wiki handoff", async () => {
    const { company } = await seedWikiHandoff();
    const userId = `board-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "member",
    });
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
        description: "Canonical wiki path wiki/projects/example/reports/2026-10-29.md",
        status: "todo",
        priority: "medium",
        assigneeAgentId: null,
        assigneeUserId: null,
      })
      .returning()
      .then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    await expect(
      services.issues.update({
        issueId: issue.id,
        companyId: company.id,
        patch: { assigneeUserId: userId },
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: {
        subGuard: "wiki_handoff",
        reason: "wiki_handoff_unassigned",
      },
    });

    const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, issue.id) });
    expect(row).toMatchObject({ assigneeAgentId: null, assigneeUserId: null });
    services.dispose();
  });

  it("rejects a plugin-host status-plus-user write on unassigned and user-owned Wiki handoffs", async () => {
    const { company } = await seedWikiHandoff();
    const userId = `board-${randomUUID()}`;
    const otherUserId = `board-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      { companyId: company.id, principalType: "user", principalId: userId, status: "active", membershipRole: "member" },
      { companyId: company.id, principalType: "user", principalId: otherUserId, status: "active", membershipRole: "member" },
    ]);
    const unassigned = await db.insert(issues).values({
      companyId: company.id,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
    }).returning().then((rows) => rows[0]!);
    const userOwned = await db.insert(issues).values({
      companyId: company.id,
      title: "[PPC ER] Weekly Report — handoff to Wiki Maintainer",
      status: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: userId,
    }).returning().then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());
    for (const issue of [unassigned, userOwned]) {
      await expect(services.issues.update({
        issueId: issue.id,
        companyId: company.id,
        patch: { status: "todo", assigneeUserId: otherUserId },
      })).rejects.toMatchObject({ status: 422, details: { reason: "wiki_handoff_unassigned" } });
    }
    services.dispose();
  });

  it("rejects a plugin-host assignee write that self-satisfies an incomplete review stage on any issue", async () => {
    const { company } = await seedWikiHandoff();
    const stageId = randomUUID();
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Ordinary guarded issue",
        status: "in_review",
        priority: "medium",
        assigneeAgentId: CANONICAL,
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [
            {
              id: stageId,
              type: "review",
              approvalsNeeded: 1,
              participants: [{ id: randomUUID(), type: "agent", agentId: INTRUDER, userId: null }],
            },
          ],
        } as never,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: INTRUDER, userId: null },
          returnAssignee: null,
          reviewRequest: null,
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        } as never,
      })
      .returning()
      .then((rows) => rows[0]!);

    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());
    await expect(
      services.issues.update({
        issueId: issue.id,
        companyId: company.id,
        patch: { assigneeAgentId: INTRUDER },
      }),
    ).rejects.toMatchObject({ status: 422 });

    const row = await db.query.issues.findFirst({ where: (i, { eq }) => eq(i.id, issue.id) });
    expect(row!.assigneeAgentId).toBe(CANONICAL);
    services.dispose();
  });

  it("allows a plugin-host update that keeps the canonical maintainer", async () => {
    const { company, issue } = await seedWikiHandoff();
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const updated = await services.issues.update({
      issueId: issue.id,
      companyId: company.id,
      patch: { description: "Updated by the wiki plugin host" },
    });
    expect(updated.assigneeAgentId).toBe(CANONICAL);
    expect(updated.description).toBe("Updated by the wiki plugin host");
    services.dispose();
  });

  it("uses the resulting description when clearing a handoff marker", async () => {
    const { company } = await seedWikiHandoff();
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Ordinary issue",
        description: "Discuss the handoff to Wiki Maintainer process",
        status: "todo",
        priority: "medium",
        assigneeAgentId: CANONICAL,
      })
      .returning()
      .then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const updated = await services.issues.update({
      issueId: issue.id,
      companyId: company.id,
      patch: { description: null, assigneeAgentId: INTRUDER },
    });
    expect(updated.assigneeAgentId).toBe(INTRUDER);
    expect(updated.description).toBeNull();
    services.dispose();
  });
});
