import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documentRevisions,
  documents,
  heartbeatRuns,
  issuePlanDecompositions,
  issueThreadInteractions,
  issues,
  runIdentityContexts,
} from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("accepted plan wake while another plan claim is in flight", () => {
  const adapterType = "ra_plan_wake";
  const captured = new Map<string, AdapterExecutionContext>();
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("ra-plan-wake-");
    db = createDb(temporary.connectionString);
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType,
      supportsLocalAgentJwt: false,
      execute: async (input) => {
        captured.set(input.runId, structuredClone({ runId: input.runId, context: input.context }) as never);
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it.each([true, false])("suppresses the accepted continuation and its identity (other claim=%s)", async (otherClaim) => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), otherId = randomUUID(), owner = randomUUID(), approver = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Plan fixture", issuePrefix: `P${companyId.slice(0, 6)}` });
    for (const id of [owner, approver]) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalId: id, principalType: "user", status: "active", membershipRole: "member" });
    }
    await db.insert(agents).values({ id: agentId, companyId, name: "Planner", adapterType, status: "idle", adapterConfig: {}, runtimeConfig: {} });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Accepted plan", status: "todo", assigneeAgentId: agentId, responsibleUserId: owner, issueNumber: 1 },
      { id: otherId, companyId, title: "Other plan", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: owner, issueNumber: 2, identifier: `P${companyId.slice(0, 6)}-2` },
    ]);
    if (otherClaim) {
      const documentId = randomUUID(), revisionId = randomUUID();
      await db.insert(documents).values({ id: documentId, companyId, title: "Plan", latestBody: "Plan", latestRevisionId: revisionId });
      await db.insert(documentRevisions).values({ id: revisionId, companyId, documentId, revisionNumber: 1, body: "Plan" });
      await db.insert(issuePlanDecompositions).values({ companyId, sourceIssueId: otherId, acceptedPlanRevisionId: revisionId, status: "in_flight", requestFingerprint: "f", ownerAgentId: agentId });
    }
    const [origin] = await db.insert(runIdentityContexts).values({ companyId, runId: randomUUID(), revision: 1, responsibleUserId: approver, cause: "board_message", correlationId: "dispatch", status: "accepted", acceptedAt: new Date() }).returning();
    const [interaction] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation", status: "accepted", sourceIdentityContextId: origin!.id, payload: { version: 1, prompt: "Approve?" } as never }).returning();
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId, interactionId: interaction!.id, interactionKind: "request_confirmation", interactionStatus: "accepted", mutation: "interaction" },
      contextSnapshot: { issueId, workspaceRefreshReason: "accepted_plan_confirmation", interactionId: interaction!.id, interactionKind: "request_confirmation", interactionStatus: "accepted" },
    });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    const [identity] = finished?.activeIdentityContextId
      ? await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, finished.activeIdentityContextId))
      : [];
    const c = (captured.get(run!.id)?.context ?? {}) as Record<string, unknown>;
    const seen = {
      status: finished?.status,
      error: finished?.error ?? null,
      fresh: c.forceFreshSession ?? null,
      routing: (c.acceptedPlanWakeRouting as { otherActiveClaimIssueId?: string } | undefined)?.otherActiveClaimIssueId === otherId,
      interactionKept: c.interactionId !== undefined,
      refreshReason: c.workspaceRefreshReason ?? null,
      identity: identity?.responsibleUserId === owner ? "owner" : identity?.responsibleUserId === approver ? "approver" : "none",
    };
    expect(seen).toMatchObject(otherClaim
      ? { status: "succeeded", fresh: true, routing: true, interactionKept: false, refreshReason: null, identity: "owner" }
      : { status: "succeeded", routing: false, interactionKept: true, identity: "approver" });
  }, 60_000);
});
