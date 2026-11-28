import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { IssueRelationIssueSummary, PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  activityLog,
  agents,
  companies,
  createDb,
  type Db,
  documents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import type { PluginEventBus } from "../services/plugin-event-bus.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const RESTRICTED = "Restricted";

function createEventBusStub(): PluginEventBus {
  // The read paths under test never emit or subscribe.
  const scoped = { emit: async () => {}, subscribe: () => {}, clear: () => {} };
  return { forPlugin: () => scoped } as unknown as PluginEventBus;
}

function manifest(capabilities: string[]) {
  return { id: "paperclip.test", capabilities } as unknown as PaperclipPluginManifestV1;
}

const WITHOUT_ISSUES_READ = [
  "issue.subtree.read",
  "issue.comments.read",
  "issue.relations.read",
  "issue.relations.write",
  "authorization.audit.read",
  "issues.orchestration.read",
];
const WITH_ISSUES_READ = [...WITHOUT_ISSUES_READ, "issues.read"];

describeEmbeddedPostgres("plugin issue read paths for plugins without issues.read", () => {
  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-issue-read-paths-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(issueRelations);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function services(capabilities: string[]) {
    return buildHostServices(db, "plugin-record-id", "paperclip.test", createEventBusStub(), undefined, {
      manifest: manifest(capabilities),
    });
  }

  async function seedTree() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    const rootId = randomUUID();
    const childId = randomUUID();
    await db.insert(issues).values([
      {
        id: rootId,
        companyId,
        title: "Root title",
        description: `${RESTRICTED} root description`,
        status: "todo",
        priority: "medium",
        identifier: "RP-1",
        billingCode: `${RESTRICTED} billing code`,
      },
      {
        id: childId,
        companyId,
        parentId: rootId,
        title: "Child title",
        description: `${RESTRICTED} child description`,
        status: "blocked",
        priority: "high",
        identifier: "RP-2",
      },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: rootId, relatedIssueId: childId, type: "blocks" });
    const [document] = await db
      .insert(documents)
      .values({ companyId, title: "Plan title", format: "markdown", latestBody: `${RESTRICTED} plan body` })
      .returning();
    await db.insert(issueDocuments).values({ companyId, issueId: childId, documentId: document!.id, key: "plan" });
    await db.insert(issueComments).values({
      companyId,
      issueId: rootId,
      authorType: "user",
      authorUserId: "user-1",
      body: `${RESTRICTED} comment body`,
    });
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "user",
        actorId: "user-1",
        action: "issue.updated",
        entityType: "issue",
        entityId: rootId,
        details: {
          identifier: "RP-1",
          title: "Root title",
          status: "todo",
          description: `${RESTRICTED} activity description`,
          internalNoteKey: `${RESTRICTED} suffix-matched text`,
        },
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: "agent-1",
        action: "heartbeat.failed",
        entityType: "heartbeat_run",
        entityId: randomUUID(),
        details: { status: "failed", errorCode: "adapter_failed", error: `${RESTRICTED} run error` },
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
      {
        companyId,
        actorType: "agent",
        actorId: "agent-1",
        action: "environment.lease_released",
        entityType: "environment_lease",
        entityId: randomUUID(),
        details: { status: "released", driver: "local", failureReason: `${RESTRICTED} lease failure` },
        createdAt: new Date("2026-01-03T00:00:01Z"),
      },
    ]);
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Runner",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      contextSnapshot: { issueId: rootId },
      error: `${RESTRICTED} run error text`,
      startedAt: new Date("2026-01-04T00:00:00Z"),
      finishedAt: new Date("2026-01-04T00:01:00Z"),
    });
    return { companyId, rootId, childId, agentId };
  }

  it("returns subtree titles and allow-listed metadata only to a plugin without issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId: childId },
      error: `${RESTRICTED} active run error`,
      startedAt: new Date("2026-01-05T00:00:00Z"),
    });
    const host = services(WITHOUT_ISSUES_READ);

    const subtree = await host.issues.getSubtree({
      issueId: rootId,
      companyId,
      includeRelations: true,
      includeDocuments: true,
      includeActiveRuns: true,
    });

    expect(JSON.stringify(subtree)).not.toContain(RESTRICTED);
    expect(subtree.issueIds).toEqual([rootId, childId]);
    const root = subtree.issues.find((issue) => issue.id === rootId)!;
    expect(root).toMatchObject({ id: rootId, title: "Root title", identifier: "RP-1", status: "todo", priority: "medium" });
    expect(root).toHaveProperty("description", null);
    expect(root).toHaveProperty("billingCode", null);
    expect(root.createdAt).toBeInstanceOf(Date);
    expect(subtree.relations?.[rootId]?.blocks).toEqual([
      expect.objectContaining({ id: childId, identifier: "RP-2", title: "Child title", status: "blocked" }),
    ]);
    expect(subtree.documents?.[childId]).toEqual([
      expect.objectContaining({ key: "plan", title: "Plan title", format: "markdown" }),
    ]);
    expect(subtree.activeRuns?.[childId]).toEqual([
      expect.objectContaining({ issueId: childId, agentId, status: "running", error: null }),
    ]);
    host.dispose();
  });

  it("returns full subtree rows to a plugin with issues.read", async () => {
    const { companyId, rootId } = await seedTree();
    const host = services(WITH_ISSUES_READ);

    const subtree = await host.issues.getSubtree({ issueId: rootId, companyId });

    expect(subtree.issues.find((issue) => issue.id === rootId)).toMatchObject({
      description: `${RESTRICTED} root description`,
      billingCode: `${RESTRICTED} billing code`,
    });
    host.dispose();
  });

  it("returns comment metadata without bodies to a plugin without issues.read", async () => {
    const { companyId, rootId } = await seedTree();
    const host = services(WITHOUT_ISSUES_READ);

    const comments = await host.issues.listComments({ issueId: rootId, companyId });

    expect(comments).toHaveLength(1);
    expect(JSON.stringify(comments)).not.toContain(RESTRICTED);
    expect(comments[0]).toMatchObject({ issueId: rootId, authorType: "user", authorUserId: "user-1" });
    expect(comments[0]).toHaveProperty("body", null);
    host.dispose();
  });

  it("returns comment bodies to a plugin with issues.read", async () => {
    const { companyId, rootId } = await seedTree();
    const host = services(WITH_ISSUES_READ);

    const comments = await host.issues.listComments({ issueId: rootId, companyId });

    expect(comments[0]).toMatchObject({ body: `${RESTRICTED} comment body` });
    host.dispose();
  });

  it("strips issue content from audit entries for a plugin without issues.read", async () => {
    const { companyId, rootId } = await seedTree();
    const host = services(WITHOUT_ISSUES_READ);

    const entries = await host.authorization.searchAudit({ companyId });

    expect(JSON.stringify(entries)).not.toContain(RESTRICTED);
    expect(entries.find((entry) => entry.entityId === rootId)?.details).toEqual({
      identifier: "RP-1",
      title: "Root title",
      status: "todo",
    });
    expect(entries.find((entry) => entry.entityType === "heartbeat_run")?.details).toEqual({
      status: "failed",
      errorCode: "adapter_failed",
    });
    expect(entries.find((entry) => entry.entityType === "environment_lease")?.details).toEqual({
      status: "released",
      driver: "local",
    });
    host.dispose();
  });

  it("returns audit entries unchanged to a plugin with issues.read", async () => {
    const { companyId, rootId } = await seedTree();
    const host = services(WITH_ISSUES_READ);

    const entries = await host.authorization.searchAudit({ companyId });

    expect(entries.find((entry) => entry.entityId === rootId)?.details).toMatchObject({
      description: `${RESTRICTED} activity description`,
    });
    expect(entries.find((entry) => entry.entityType === "heartbeat_run")?.details).toMatchObject({
      error: `${RESTRICTED} run error`,
    });
    expect(entries.find((entry) => entry.entityType === "environment_lease")?.details).toMatchObject({
      failureReason: `${RESTRICTED} lease failure`,
    });
    host.dispose();
  });

  async function seedIssueRunAuditEntry(companyId: string, agentId: string, issueId: string) {
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "running",
        contextSnapshot: { issueId },
        startedAt: new Date("2026-01-06T00:00:00Z"),
      })
      .returning();
    await db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: "user-1",
      action: "heartbeat_run.watchdog_decision",
      entityType: "heartbeat_run",
      entityId: run!.id,
      details: { status: "running", reason: `${RESTRICTED} watchdog reason` },
      createdAt: new Date("2026-01-06T00:00:01Z"),
    });
    return run!.id;
  }

  it("resolves an audit entry's run issue from the run context for a plugin without issues.read", async () => {
    const { companyId, rootId, agentId } = await seedTree();
    const runId = await seedIssueRunAuditEntry(companyId, agentId, rootId);
    const host = services(WITHOUT_ISSUES_READ);

    const entries = await host.authorization.searchAudit({ companyId, entityId: runId });

    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(RESTRICTED);
    expect(entries[0]?.details).toEqual({ status: "running" });
    host.dispose();
  });

  it("returns an issue run's audit entry unchanged to a plugin with issues.read", async () => {
    const { companyId, rootId, agentId } = await seedTree();
    const runId = await seedIssueRunAuditEntry(companyId, agentId, rootId);
    const host = services(WITH_ISSUES_READ);

    const entries = await host.authorization.searchAudit({ companyId, entityId: runId });

    expect(entries[0]?.details).toEqual({ status: "running", reason: `${RESTRICTED} watchdog reason` });
    host.dispose();
  });

  it("strips run error text from the orchestration summary for a plugin without issues.read", async () => {
    const { companyId, rootId, agentId } = await seedTree();
    const host = services(WITHOUT_ISSUES_READ);

    const summary = await host.issues.getOrchestrationSummary({ issueId: rootId, companyId, includeSubtree: true });

    expect(JSON.stringify(summary.runs)).not.toContain(RESTRICTED);
    expect(summary.runs).toHaveLength(1);
    expect(summary.runs[0]).toMatchObject({ issueId: rootId, agentId, status: "failed", invocationSource: "assignment" });
    expect(summary.runs[0]).toHaveProperty("error", null);
    host.dispose();
  });

  it("returns run error text in the orchestration summary to a plugin with issues.read", async () => {
    const { companyId, rootId } = await seedTree();
    const host = services(WITH_ISSUES_READ);

    const summary = await host.issues.getOrchestrationSummary({ issueId: rootId, companyId });

    expect(summary.runs[0]).toMatchObject({ error: `${RESTRICTED} run error text` });
    host.dispose();
  });

  async function seedScheduledRetry(companyId: string, agentId: string, issueId: string) {
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "scheduled_retry",
      contextSnapshot: { issueId },
      scheduledRetryAt: new Date("2026-01-07T00:00:00Z"),
      scheduledRetryAttempt: 1,
      scheduledRetryReason: "transient_failure",
      error: `${RESTRICTED} retry error text`,
      errorCode: "adapter_failed",
    });
  }

  function expectWithheldScheduledRetry(summary: IssueRelationIssueSummary | undefined, agentId: string) {
    expect(summary).toMatchObject({ title: "Child title", identifier: "RP-2", status: "blocked" });
    expect(summary?.scheduledRetry).toMatchObject({ status: "scheduled_retry", agentId, errorCode: "adapter_failed" });
    expect(summary?.scheduledRetry).toHaveProperty("error", null);
    expect(summary?.scheduledRetry).toHaveProperty("agentName", null);
  }

  it("withholds scheduled retry error text from issue relations for a plugin without issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await seedScheduledRetry(companyId, agentId, childId);
    const host = services(WITHOUT_ISSUES_READ);

    const relations = await host.issues.getRelations({ issueId: rootId, companyId });

    expect(JSON.stringify(relations)).not.toContain(RESTRICTED);
    expect(relations.blocks).toHaveLength(1);
    expectWithheldScheduledRetry(relations.blocks[0], agentId);
    host.dispose();
  });

  it("returns scheduled retry error text in issue relations to a plugin with issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await seedScheduledRetry(companyId, agentId, childId);
    const host = services(WITH_ISSUES_READ);

    const relations = await host.issues.getRelations({ issueId: rootId, companyId });

    expect(relations.blocks[0]?.scheduledRetry).toMatchObject({ agentName: "Runner", error: `${RESTRICTED} retry error text` });
    host.dispose();
  });

  it("withholds scheduled retry error text from orchestration relations for a plugin without issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await seedScheduledRetry(companyId, agentId, childId);
    const host = services(WITHOUT_ISSUES_READ);

    const summary = await host.issues.getOrchestrationSummary({ issueId: rootId, companyId, includeSubtree: true });

    expect(JSON.stringify(summary)).not.toContain(RESTRICTED);
    expectWithheldScheduledRetry(summary.relations[rootId]?.blocks[0], agentId);
    expect(summary.costs.billingCode).toBeNull();
    host.dispose();
  });

  it("returns scheduled retry error text in orchestration relations to a plugin with issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await seedScheduledRetry(companyId, agentId, childId);
    const host = services(WITH_ISSUES_READ);

    const summary = await host.issues.getOrchestrationSummary({ issueId: rootId, companyId });

    expect(summary.relations[rootId]?.blocks[0]?.scheduledRetry).toMatchObject({
      error: `${RESTRICTED} retry error text`,
    });
    expect(summary.costs.billingCode).toBe(`${RESTRICTED} billing code`);
    host.dispose();
  });

  it("withholds scheduled retry error text from subtree relations for a plugin without issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await seedScheduledRetry(companyId, agentId, childId);
    const host = services(WITHOUT_ISSUES_READ);

    const subtree = await host.issues.getSubtree({ issueId: rootId, companyId, includeRelations: true });

    expect(JSON.stringify(subtree)).not.toContain(RESTRICTED);
    expectWithheldScheduledRetry(subtree.relations?.[rootId]?.blocks[0], agentId);
    host.dispose();
  });

  it("withholds scheduled retry error text from relation updates for a plugin without issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await seedScheduledRetry(companyId, agentId, childId);
    const host = services(WITHOUT_ISSUES_READ);

    const relations = await host.issues.addBlockers({ issueId: rootId, blockerIssueIds: [], companyId });

    expect(JSON.stringify(relations)).not.toContain(RESTRICTED);
    expectWithheldScheduledRetry(relations.blocks[0], agentId);
    host.dispose();
  });

  it("returns scheduled retry error text from relation updates to a plugin with issues.read", async () => {
    const { companyId, rootId, childId, agentId } = await seedTree();
    await seedScheduledRetry(companyId, agentId, childId);
    const host = services(WITH_ISSUES_READ);

    const relations = await host.issues.addBlockers({ issueId: rootId, blockerIssueIds: [], companyId });

    expect(relations.blocks[0]?.scheduledRetry).toMatchObject({ error: `${RESTRICTED} retry error text` });
    host.dispose();
  });
});
