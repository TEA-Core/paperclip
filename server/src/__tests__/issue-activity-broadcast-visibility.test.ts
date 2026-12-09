import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  instanceUserRoles,
  issues,
} from "@paperclipai/db";
import { issueActivityChangesTaskIdentity, type LiveEvent, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { logActivity, setPluginEventBus } from "../services/activity-log.js";
import { publishLiveEvent } from "../services/live-events.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { deletedIssueActivityDetails } from "../services/issue-access-input.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping issue activity broadcast visibility tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

const RESTRICTED_TITLE = "Restricted issue title";
const RESTRICTED_DESCRIPTION = "Restricted issue description body";
const RESTRICTED_DOCUMENT_TITLE = "Restricted document title";

type Db = ReturnType<typeof createDb>;

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

async function seedCompany(db: Db) {
  const company = await db
    .insert(companies)
    .values({
      name: `Broadcast visibility ${randomUUID()}`,
      issuePrefix: `BV${randomUUID().slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
  const userId = `user-${randomUUID()}`;
  const now = new Date();
  await db.insert(authUsers).values({
    id: userId,
    name: "Responsible user",
    email: `${userId}@example.test`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(companyMemberships).values({
    companyId: company.id,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole: "owner",
  });
  return { company, userId };
}

async function seedAgent(db: Db, companyId: string) {
  return db
    .insert(agents)
    .values({
      companyId,
      name: `Agent ${randomUUID()}`,
      role: "engineer",
      permissions: {},
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    })
    .returning()
    .then((rows) => rows[0]!);
}

async function seedIssue(db: Db, companyId: string, input: { title: string; description: string }) {
  return db
    .insert(issues)
    .values({
      companyId,
      title: input.title,
      description: input.description,
      status: "todo",
      priority: "medium",
    })
    .returning()
    .then((rows) => rows[0]!);
}

async function seedAgentKey(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    responsibleUserId: string;
    scopeConfig: Record<string, unknown> | null;
  },
) {
  const token = `pcp_test_${randomUUID()}`;
  await db.insert(agentApiKeys).values({
    agentId: input.agentId,
    companyId: input.companyId,
    name: "broadcast-visibility",
    keyHash: hashToken(token),
    responsibleUserId: input.responsibleUserId,
    scopeConfig: input.scopeConfig as never,
  });
  return token;
}

function logIssueCreated(db: Db, companyId: string, issue: { id: string; title: string; identifier: string | null; description: string | null }) {
  return logActivity(db, {
    companyId,
    actorType: "system",
    actorId: "system",
    action: "issue.created",
    entityType: "issue",
    entityId: issue.id,
    details: {
      title: issue.title,
      identifier: issue.identifier,
      description: issue.description,
    },
  });
}

function pluginManifest(id: string, capabilities: string[]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "0.0.1",
    displayName: id,
    description: "Broadcast visibility test plugin",
    author: "Paperclip",
    categories: ["automation"],
    capabilities,
    entrypoints: { worker: "./dist/worker.js" },
  } as unknown as PaperclipPluginManifestV1;
}

describeEmbeddedPostgres("issue activity broadcast visibility", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let server: Server | null = null;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-activity-broadcast-visibility-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    if (server) {
      const closing = server;
      server = null;
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    }
    await db.delete(activityLog);
    await db.delete(agentApiKeys);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(instanceUserRoles);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function startLiveEventsServer(
    options: { resolveSessionFromHeaders?: () => Promise<BetterAuthSessionResult | null> } = {},
  ) {
    const httpServer = createServer();
    setupLiveEventsWebSocketServer(httpServer, db, { deploymentMode: "authenticated", ...options });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    server = httpServer;
    return (httpServer.address() as AddressInfo).port;
  }

  /** Connects with an agent key, or with the stubbed board session when `token` is null. */
  async function connect(port: number, companyId: string, token: string | null) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/companies/${companyId}/events/ws`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    sockets.push(socket);
    const received: LiveEvent[] = [];
    socket.on("message", (data) => {
      received.push(JSON.parse(data.toString()) as LiveEvent);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
      socket.once("unexpected-response", (_req, res) => reject(new Error(`upgrade rejected: ${res.statusCode}`)));
    });
    return received;
  }

  const isActivityFor = (issueId: string) => (event: LiveEvent) =>
    event.type === "activity.logged" && event.payload.entityId === issueId;

  // Upstream (#10633) owns live-event privacy: a scoped agent key cannot
  // subscribe, an event about an issue, project or run the subscriber cannot
  // read is not delivered, and every `activity.logged` payload carries only
  // its identifiers (clients read details through viewer-filtered HTTP reads).
  // The fork recipient filter still runs after upstream's filter.
  async function seedScopedAndReaderKeys(companyId: string, userId: string, ownIssueId: string) {
    const scopedAgent = await seedAgent(db, companyId);
    const readerAgent = await seedAgent(db, companyId);
    // A skill-test key may read only its own harness issue.
    const scopedToken = await seedAgentKey(db, {
      companyId,
      agentId: scopedAgent.id,
      responsibleUserId: userId,
      scopeConfig: { kind: "skill_test", issueId: ownIssueId },
    });
    const readerToken = await seedAgentKey(db, {
      companyId,
      agentId: readerAgent.id,
      responsibleUserId: userId,
      scopeConfig: null,
    });
    return { scopedAgent, readerAgent, scopedToken, readerToken };
  }

  /** A private issue only its creating user can read; no agent holds a grant. */
  async function seedPrivateIssue(companyId: string, creatorUserId: string) {
    return db
      .insert(issues)
      .values({
        companyId,
        title: RESTRICTED_TITLE,
        description: RESTRICTED_DESCRIPTION,
        status: "todo",
        priority: "medium",
        visibility: "private",
        createdByUserId: creatorUserId,
      })
      .returning()
      .then((rows) => rows[0]!);
  }

  const sessionFor = (userId: string) => async () => ({
    session: { id: `session-${randomUUID()}`, userId },
    user: { id: userId },
  });

  // Upstream attaches the actor identity (never details) once the task read check has passed; these fixtures are system-authored.
  // Toast actions also carry the readable task's identifier (upstream #18802); these fixtures have none.
  // Upstream #19931 also attaches the closed taskIdentityChanged boolean (no task content).
  const toastActions = new Set(["issue.created", "issue.updated", "issue.comment_added"]);
  const identifiersOnly = (action: string, entityType: string, entityId: string, taskIdentityChanged = issueActivityChangesTaskIdentity(action, undefined)) => ({
    action, entityType, entityId, ...(entityType === "issue" ? { actorType: "system", actorId: "system" } : {}),
    ...(entityType === "issue" ? { taskIdentityChanged } : {}),
    ...(entityType === "issue" && toastActions.has(action) ? { issueIdentifier: null } : {}),
  });

  it("refuses a scoped agent key at upgrade and sends a reader only activity identifiers", async () => {
    const { company, userId } = await seedCompany(db);
    const issue = await seedIssue(db, company.id, {
      title: RESTRICTED_TITLE,
      description: RESTRICTED_DESCRIPTION,
    });
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { scopedToken, readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);

    const port = await startLiveEventsServer();
    await expect(connect(port, company.id, scopedToken)).rejects.toThrow("upgrade rejected: 403");
    const readerEvents = await connect(port, company.id, readerToken);

    await logIssueCreated(db, company.id, issue);
    await waitFor(() => readerEvents.some(isActivityFor(issue.id)));

    expect(readerEvents.find(isActivityFor(issue.id))?.payload).toEqual(identifiersOnly("issue.created", "issue", issue.id));
    expect(JSON.stringify(readerEvents)).not.toContain(RESTRICTED_TITLE);
    expect(JSON.stringify(readerEvents)).not.toContain(RESTRICTED_DESCRIPTION);
  });

  it("sends no referenced-issue titles in activity identifiers", async () => {
    const { company, userId } = await seedCompany(db);
    const restrictedIssue = await seedIssue(db, company.id, {
      title: RESTRICTED_TITLE,
      description: RESTRICTED_DESCRIPTION,
    });
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);

    const port = await startLiveEventsServer();
    const readerEvents = await connect(port, company.id, readerToken);

    const restrictedSummary = { id: restrictedIssue.id, identifier: restrictedIssue.identifier, title: RESTRICTED_TITLE };
    const ownSummary = { id: ownIssue.id, identifier: ownIssue.identifier, title: ownIssue.title };
    await logActivity(db, {
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "issue.document_updated",
      entityType: "issue",
      entityId: ownIssue.id,
      details: {
        key: "plan",
        addedReferencedIssues: [restrictedSummary, ownSummary],
        currentReferencedIssues: [restrictedSummary, ownSummary],
        blockedByIssues: [restrictedSummary],
      },
    });

    await waitFor(() => readerEvents.some(isActivityFor(ownIssue.id)));
    expect(readerEvents.find(isActivityFor(ownIssue.id))?.payload)
      .toEqual(identifiersOnly("issue.document_updated", "issue", ownIssue.id));
    expect(JSON.stringify(readerEvents)).not.toContain(RESTRICTED_TITLE);
  });

  it("sends no document quote or document title in activity identifiers", async () => {
    const { company, userId } = await seedCompany(db);
    const issue = await seedIssue(db, company.id, {
      title: RESTRICTED_TITLE,
      description: RESTRICTED_DESCRIPTION,
    });
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);

    const port = await startLiveEventsServer();
    const readerEvents = await connect(port, company.id, readerToken);

    for (const [action, details] of [
      ["issue.document_annotation_thread_created", { key: "plan", documentKey: "plan", threadId: "thread-1", quote: RESTRICTED_DESCRIPTION }],
      ["issue.document_updated", { key: "plan", documentId: "doc-1", title: RESTRICTED_DOCUMENT_TITLE, revisionNumber: 2 }],
    ] as const) {
      await logActivity(db, {
        companyId: company.id,
        actorType: "system",
        actorId: "system",
        action,
        entityType: "issue",
        entityId: issue.id,
        details,
      });
    }
    await logIssueCreated(db, company.id, ownIssue);
    await waitFor(() => readerEvents.some(isActivityFor(ownIssue.id)));

    expect(readerEvents.filter(isActivityFor(issue.id)).map((event) => event.payload)).toEqual([
      identifiersOnly("issue.document_annotation_thread_created", "issue", issue.id),
      identifiersOnly("issue.document_updated", "issue", issue.id),
    ]);
    expect(JSON.stringify(readerEvents)).not.toContain(RESTRICTED_DESCRIPTION);
    expect(JSON.stringify(readerEvents)).not.toContain(RESTRICTED_DOCUMENT_TITLE);
  });

  it("sends no nested issue-update details in activity identifiers", async () => {
    const { company, userId } = await seedCompany(db);
    const issue = await seedIssue(db, company.id, {
      title: RESTRICTED_TITLE,
      description: RESTRICTED_DESCRIPTION,
    });
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);

    const port = await startLiveEventsServer();
    const readerEvents = await connect(port, company.id, readerToken);

    await logActivity(db, {
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        title: RESTRICTED_TITLE,
        status: "in_progress",
        description: RESTRICTED_DESCRIPTION,
        changes: { description: { from: "Restricted previous description", to: RESTRICTED_DESCRIPTION } },
        _previous: { description: "Restricted previous description" },
      },
    });

    await waitFor(() => readerEvents.some(isActivityFor(issue.id)));
    // The logged details carry a title, so the closed identity boolean is true.
    expect(readerEvents.find(isActivityFor(issue.id))?.payload).toEqual(identifiersOnly("issue.updated", "issue", issue.id, true));
    expect(JSON.stringify(readerEvents)).not.toContain("Restricted previous description");
    expect(JSON.stringify(readerEvents)).not.toContain(RESTRICTED_TITLE);
  });

  it("sends activity about a non-issue entity as identifiers only", async () => {
    const { company, userId } = await seedCompany(db);
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { scopedAgent, readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);

    const port = await startLiveEventsServer();
    const readerEvents = await connect(port, company.id, readerToken);

    await logActivity(db, {
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "agent.updated",
      entityType: "agent",
      entityId: scopedAgent.id,
      details: {
        name: "Renamed agent",
        changes: { name: { from: "Old agent", to: "Renamed agent" } },
        reason: "Free-text reason for the rename",
      },
    });

    const isAgentActivity = (event: LiveEvent) => event.payload.entityType === "agent";
    await waitFor(() => readerEvents.some(isAgentActivity));
    expect(readerEvents.find(isAgentActivity)?.payload).toEqual(identifiersOnly("agent.updated", "agent", scopedAgent.id));
  });

  it("sends run output that names no issue in full to a subscriber that can read the run", async () => {
    const { company, userId } = await seedCompany(db);
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { readerAgent, readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);
    // The run's context names no issue, so it is company-scoped.
    const run = await db
      .insert(heartbeatRuns)
      .values({ companyId: company.id, agentId: readerAgent.id, status: "running", contextSnapshot: {} })
      .returning()
      .then((rows) => rows[0]!);

    const port = await startLiveEventsServer();
    const readerEvents = await connect(port, company.id, readerToken);

    const progress = {
      runId: run.id,
      agentId: readerAgent.id,
      issueId: null,
      phase: "working",
      message: "Run progress message",
      lastAssistantSnippet: "Run assistant snippet",
    };
    publishLiveEvent({ companyId: company.id, type: "heartbeat.run.progress", payload: progress });
    publishLiveEvent({ companyId: company.id, type: "agent.status", payload: { agentId: readerAgent.id, status: "idle" } });

    const isAgentStatus = (event: LiveEvent) => event.type === "agent.status";
    await waitFor(() => readerEvents.some(isAgentStatus));
    expect(readerEvents.map((event) => event.payload)).toEqual([progress, { agentId: readerAgent.id, status: "idle" }]);
  });

  it("does not deliver run and goal events about an issue the subscriber cannot read", async () => {
    const { company, userId } = await seedCompany(db);
    const privateIssue = await seedPrivateIssue(company.id, userId);
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    // The non-reader is an unscoped agent key; the private issue grants it nothing.
    const { readerAgent: nonReaderAgent, readerToken: nonReaderToken } =
      await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);
    const run = await db
      .insert(heartbeatRuns)
      .values({ companyId: company.id, agentId: nonReaderAgent.id, status: "running", contextSnapshot: { issueId: privateIssue.id } })
      .returning()
      .then((rows) => rows[0]!);

    // The issue's creator reads it through a board session.
    const port = await startLiveEventsServer({ resolveSessionFromHeaders: sessionFor(userId) });
    const nonReaderEvents = await connect(port, company.id, nonReaderToken);
    const readerEvents = await connect(port, company.id, null);

    const progress = {
      runId: run.id,
      agentId: nonReaderAgent.id,
      issueId: privateIssue.id,
      phase: "working",
      message: RESTRICTED_DESCRIPTION,
      currentToolName: "Bash",
      lastAssistantSnippet: RESTRICTED_DESCRIPTION,
    };
    // A run event that does not name its issue still concerns the run's issue.
    const status = {
      runId: run.id,
      agentId: nonReaderAgent.id,
      issueId: null,
      status: "failed",
      errorCode: "adapter_failed",
      error: RESTRICTED_DESCRIPTION,
    };
    const goal = {
      issueId: privateIssue.id,
      agentId: nonReaderAgent.id,
      revision: 3,
      goal: { objective: RESTRICTED_DESCRIPTION, status: "active", iterations: 2 },
    };
    publishLiveEvent({ companyId: company.id, type: "heartbeat.run.progress", payload: progress });
    publishLiveEvent({ companyId: company.id, type: "heartbeat.run.status", payload: status });
    publishLiveEvent({ companyId: company.id, type: "agent.session.goal.changed", payload: goal });
    // An event without issue content reaches every subscriber and marks the end of the batch.
    publishLiveEvent({ companyId: company.id, type: "agent.status", payload: { agentId: nonReaderAgent.id, status: "idle" } });

    const isAgentStatus = (event: LiveEvent) => event.type === "agent.status";
    await waitFor(() => nonReaderEvents.some(isAgentStatus));
    await waitFor(() => readerEvents.some(isAgentStatus));

    expect(nonReaderEvents.map((event) => event.payload)).toEqual([{ agentId: nonReaderAgent.id, status: "idle" }]);
    expect(readerEvents.map((event) => event.payload)).toEqual([
      progress,
      status,
      goal,
      { agentId: nonReaderAgent.id, status: "idle" },
    ]);
  });

  it("stops delivering events to a non-member session once its instance-admin role is removed", async () => {
    const { company } = await seedCompany(db);
    const firstIssue = await seedIssue(db, company.id, { title: RESTRICTED_TITLE, description: RESTRICTED_DESCRIPTION });
    const secondIssue = await seedIssue(db, company.id, { title: "Second issue", description: RESTRICTED_DESCRIPTION });
    // An instance admin with no company membership is admitted only through the role.
    const adminUserId = `admin-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: adminUserId,
      name: "Instance admin",
      email: `${adminUserId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(instanceUserRoles).values({ userId: adminUserId, role: "instance_admin" });

    const port = await startLiveEventsServer({ resolveSessionFromHeaders: sessionFor(adminUserId) });
    const events = await connect(port, company.id, null);

    await logIssueCreated(db, company.id, firstIssue);
    await waitFor(() => events.some(isActivityFor(firstIssue.id)));
    expect(events.find(isActivityFor(firstIssue.id))?.payload).toEqual({
      ...identifiersOnly("issue.created", "issue", firstIssue.id),
      recentSubtaskParentIds: [],
    });

    // Authorization is checked at delivery time, not cached from the upgrade.
    await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, adminUserId));
    await logIssueCreated(db, company.id, secondIssue);
    // A non-member session receives nothing once the role is gone, so no later
    // delivery can mark this event as decided; a short settle window is the only
    // observable proof of non-delivery on the socket.
    await delay(750);
    expect(events.some(isActivityFor(secondIssue.id))).toBe(false);
  });

  it("sends a key without a responsible user only activity identifiers and drops events about a missing issue", async () => {
    const { company, userId } = await seedCompany(db);
    const issue = await seedIssue(db, company.id, { title: RESTRICTED_TITLE, description: RESTRICTED_DESCRIPTION });
    const agent = await seedAgent(db, company.id);
    // The HTTP API refuses every request from a key that names no responsible user.
    const orphanToken = `pcp_test_${randomUUID()}`;
    await db.insert(agentApiKeys).values({
      agentId: agent.id,
      companyId: company.id,
      name: "no-responsible-user",
      keyHash: hashToken(orphanToken),
      responsibleUserId: null,
    });
    const readerToken = await seedAgentKey(db, {
      companyId: company.id,
      agentId: agent.id,
      responsibleUserId: userId,
      scopeConfig: null,
    });

    const port = await startLiveEventsServer();
    const orphanEvents = await connect(port, company.id, orphanToken);
    const readerEvents = await connect(port, company.id, readerToken);

    const missingIssueId = randomUUID();
    await logIssueCreated(db, company.id, issue);
    await logActivity(db, {
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "issue.deleted",
      entityType: "issue",
      entityId: missingIssueId,
      details: { title: RESTRICTED_TITLE },
    });
    await logActivity(db, {
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "agent.updated",
      entityType: "agent",
      entityId: agent.id,
      details: {},
    });

    const isAgentActivity = (event: LiveEvent) => event.payload.entityType === "agent";
    await waitFor(() => orphanEvents.some(isAgentActivity));
    await waitFor(() => readerEvents.some(isAgentActivity));

    expect(orphanEvents.find(isActivityFor(issue.id))?.payload).toEqual(identifiersOnly("issue.created", "issue", issue.id));
    expect(JSON.stringify(orphanEvents)).not.toContain(RESTRICTED_TITLE);
    expect(orphanEvents.some(isActivityFor(missingIssueId))).toBe(false);
    expect(readerEvents.some(isActivityFor(missingIssueId))).toBe(false);
    expect(readerEvents.find(isActivityFor(issue.id))?.payload).toEqual(identifiersOnly("issue.created", "issue", issue.id));
  });

  it("does not deliver activity about an issue whose row is already deleted", async () => {
    const { company, userId } = await seedCompany(db);
    const issue = await seedIssue(db, company.id, { title: RESTRICTED_TITLE, description: RESTRICTED_DESCRIPTION });
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { scopedAgent, readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);

    const port = await startLiveEventsServer();
    const readerEvents = await connect(port, company.id, readerToken);

    // The row is gone before the activity is published, as in DELETE /issues/:id.
    const details = deletedIssueActivityDetails(issue);
    await db.delete(issues).where(eq(issues.id, issue.id));
    await logActivity(db, {
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "issue.deleted",
      entityType: "issue",
      entityId: issue.id,
      details,
    });
    await logActivity(db, {
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "agent.updated",
      entityType: "agent",
      entityId: scopedAgent.id,
      details: {},
    });

    const isAgentActivity = (event: LiveEvent) => event.payload.entityType === "agent";
    await waitFor(() => readerEvents.some(isAgentActivity));
    expect(readerEvents.some(isActivityFor(issue.id))).toBe(false);
    expect(JSON.stringify(readerEvents)).not.toContain(RESTRICTED_TITLE);
  });

  it("withholds the issue description from a plugin that cannot read the issue", async () => {
    const { company } = await seedCompany(db);
    const restrictedIssue = await seedIssue(db, company.id, {
      title: RESTRICTED_TITLE,
      description: RESTRICTED_DESCRIPTION,
    });
    const bus = createPluginEventBus();
    setPluginEventBus(bus);

    const deliveries = new Map<string, PluginEvent[]>();
    async function subscribePlugin(pluginKey: string, capabilities: string[]) {
      const received: PluginEvent[] = [];
      deliveries.set(pluginKey, received);
      const services = buildHostServices(
        db,
        randomUUID(),
        pluginKey,
        bus,
        (method, params) => {
          if (method === "onEvent") received.push((params as { event: PluginEvent }).event);
        },
        { manifest: pluginManifest(pluginKey, capabilities) },
      );
      await services.events.subscribe({ eventPattern: "issue.created" });
      return { received, services };
    }

    const nonReader = await subscribePlugin("paperclip.broadcast-non-reader", ["events.subscribe"]);
    const reader = await subscribePlugin("paperclip.broadcast-reader", ["events.subscribe", "issues.read"]);

    try {
      await logIssueCreated(db, company.id, restrictedIssue);
      await waitFor(() => nonReader.received.length > 0 && reader.received.length > 0);

      const nonReaderEvent = nonReader.received[0]!;
      expect(nonReaderEvent.entityId).toBe(restrictedIssue.id);
      expect(JSON.stringify(nonReader.received)).not.toContain(RESTRICTED_DESCRIPTION);
      expect(nonReaderEvent.payload).toMatchObject({ title: RESTRICTED_TITLE });

      // A plugin granted issues.read still receives the full payload.
      expect(reader.received[0]!.payload).toMatchObject({
        title: RESTRICTED_TITLE,
        description: RESTRICTED_DESCRIPTION,
      });
    } finally {
      nonReader.services.dispose();
      reader.services.dispose();
    }
  });

  it("gives a plugin without issues.read only the title of an ordinary issue and live-event subscribers only activity identifiers", async () => {
    const { company, userId } = await seedCompany(db);
    const ordinaryIssue = await seedIssue(db, company.id, {
      title: "Ordinary issue title",
      description: "Ordinary issue description body",
    });
    const ownIssue = await seedIssue(db, company.id, {
      title: "Skill-test harness issue",
      description: "Visible to the scoped key",
    });
    const { readerToken } = await seedScopedAndReaderKeys(company.id, userId, ownIssue.id);
    const port = await startLiveEventsServer();
    const liveEvents = await connect(port, company.id, readerToken);
    const bus = createPluginEventBus();
    setPluginEventBus(bus);

    async function subscribePlugin(pluginKey: string, capabilities: string[]) {
      const received: PluginEvent[] = [];
      const services = buildHostServices(
        db,
        randomUUID(),
        pluginKey,
        bus,
        (method, params) => {
          if (method === "onEvent") received.push((params as { event: PluginEvent }).event);
        },
        { manifest: pluginManifest(pluginKey, capabilities) },
      );
      await services.events.subscribe({ eventPattern: "issue.created" });
      await services.events.subscribe({ eventPattern: "issue.comment.created" });
      return { received, services };
    }

    const nonReader = await subscribePlugin("paperclip.ordinary-non-reader", ["events.subscribe"]);
    const reader = await subscribePlugin("paperclip.ordinary-reader", ["events.subscribe", "issues.read"]);
    const commentDetails = {
      commentId: randomUUID(),
      bodySnippet: "Ordinary comment body",
      identifier: ordinaryIssue.identifier,
      issueTitle: ordinaryIssue.title,
    };

    try {
      await logIssueCreated(db, company.id, ordinaryIssue);
      await logActivity(db, {
        companyId: company.id,
        actorType: "system",
        actorId: "system",
        action: "issue.comment_added",
        entityType: "issue",
        entityId: ordinaryIssue.id,
        details: commentDetails,
      });
      await logIssueCreated(db, company.id, ownIssue);
      const isComment = (event: PluginEvent) => event.eventType === "issue.comment.created";
      await waitFor(() => nonReader.received.some(isComment) && reader.received.some(isComment));
      await waitFor(() => liveEvents.some(isActivityFor(ownIssue.id)));

      const nonReaderCreated = nonReader.received.find((event) => event.eventType === "issue.created");
      expect(nonReaderCreated?.payload).toMatchObject({ title: ordinaryIssue.title, identifier: ordinaryIssue.identifier });
      expect(nonReaderCreated?.payload).not.toHaveProperty("description");
      const nonReaderComment = nonReader.received.find(isComment);
      expect(nonReaderComment?.entityId).toBe(ordinaryIssue.id);
      expect(nonReaderComment?.payload).toMatchObject({
        commentId: commentDetails.commentId,
        identifier: ordinaryIssue.identifier,
        issueTitle: ordinaryIssue.title,
      });
      expect(nonReaderComment?.payload).not.toHaveProperty("bodySnippet");
      expect(JSON.stringify(nonReader.received)).not.toContain("Ordinary issue description body");
      expect(JSON.stringify(nonReader.received)).not.toContain(commentDetails.bodySnippet);

      // A plugin with issues.read receives the ordinary issue's events unchanged.
      expect(reader.received.find((event) => event.eventType === "issue.created")?.payload).toMatchObject({
        title: ordinaryIssue.title,
        description: ordinaryIssue.description,
      });
      expect(reader.received.find(isComment)?.payload).toMatchObject(commentDetails);

      // A live-events subscriber gets the identifiers of each entry only.
      expect(liveEvents.filter(isActivityFor(ordinaryIssue.id)).map((event) => event.payload)).toEqual([
        identifiersOnly("issue.created", "issue", ordinaryIssue.id),
        identifiersOnly("issue.comment_added", "issue", ordinaryIssue.id),
      ]);
      expect(JSON.stringify(liveEvents)).not.toContain(commentDetails.bodySnippet);
    } finally {
      nonReader.services.dispose();
      reader.services.dispose();
    }
  });
});
