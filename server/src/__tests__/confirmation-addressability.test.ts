import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, approvals, authUsers, chatConversations, chatEndpoints, chatPublications, companies, companyMemberships, companySecretProposals, companySecrets,
  createDb, heartbeatRuns, issueApprovals, issueRecoveryActions, issueThreadInteractionIdempotencyKeys, issueThreadInteractions, issues, toolActionRequests,
  toolApplications, toolConnections, toolInvocations, toolOauthStates, toolPolicies,
} from "@paperclipai/db";
import type { Db, EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import type { NativeExecutionInput } from "../vendor/paperclip-runner/index.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../vendor/paperclip-runner/testing.js";
import { PaperclipControlPlanePort } from "../services/native-runtime/paperclip-control-plane-port.js";
import { finalizeNativeRun } from "../services/native-runtime/native-run-finalizer.js";
import { completionContracts, nativeRunFinalizations, statusDecisions } from "@paperclipai/db";
import { resolveConfirmationRunUser } from "../services/interaction-addressability.js";
import type { CreateIssueThreadInteractionInput } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { createSecretProposalsService } from "../services/secret-proposals.js";
import { createToolGatewayService, ToolGatewayHttpError } from "../services/tool-gateway.js";
import { toolAccessService } from "../services/tool-access.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { synchronizeCompletedProviderPlan } from "../services/native-runtime/native-session-executor.js";
import { documentService } from "../services/documents.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("confirmation addressability", () => {
  let temporary: EmbeddedPostgresTestDatabase;
  let db: Db;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("confirmation-addressability-");
    db = createDb(temporary.connectionString, { maxConnections: 1 });
  }, 60_000);
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  async function fixture(owner: string | null = null) {
    const [company] = await db.insert(companies).values({ name: "Addressability", issuePrefix: `A${randomUUID().slice(0, 6)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "Worker", adapterType: "paperclip_runner", status: "active" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company!.id, title: "Approval work", status: "in_progress", workMode: "standard", assigneeAgentId: agent!.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company!.id, agentId: agent!.id, status: "running", runtimeMode: "native", nativeIssueId: issue!.id, responsibleUserId: owner, invocationSource: "assignment", contextSnapshot: { issueId: issue!.id } }).returning();
    await db.update(issues).set({ executionRunId: run!.id }).where(eq(issues.id, issue!.id));
    return { companyId: company!.id, agentId: agent!.id, issueId: issue!.id, runId: run!.id };
  }
  interface Fixture { companyId: string; agentId: string; issueId: string; runId: string }
  function scope(f: Fixture) { return { id: f.issueId, companyId: f.companyId }; }
  async function member(f: Fixture, userId: string = randomUUID(), status = "active", principalType = "user") {
    await db.insert(authUsers).values({ id: userId, name: "Reviewer", email: `${randomUUID()}@example.test`, createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalId: userId, principalType, status, membershipRole: "owner" });
    return userId;
  }
  async function cards(f: Fixture) { return db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId)); }
  async function refusals(f: Fixture) { return db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.thread_interaction_create_refused"))); }
  function confirmation(extra: Record<string, unknown> = {}): CreateIssueThreadInteractionInput {
    return { kind: "request_confirmation", continuationPolicy: "none", payload: { version: 1, prompt: "Approve?" }, ...extra } as CreateIssueThreadInteractionInput;
  }

  it.each([undefined, "anyone", "human_only", "board_only", "board_or_agents"])("refuses a missing recipient under policy %s", async resolverPolicy => {
    const f = await fixture();
    await expect(issueThreadInteractionService(db).create(scope(f), confirmation({ resolverPolicy }), { systemId: "addressability-test" }))
      .rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
    expect(await cards(f)).toEqual([]);
    expect(await refusals(f)).toHaveLength(1);
  });

  it.each(["request_checkbox_confirmation", "request_item_verdicts"] as const)("refuses an unaddressed sibling %s", async kind => {
    const f = await fixture();
    const payload = kind === "request_checkbox_confirmation"
      ? { version: 1, prompt: "Approve?", options: [{ id: "one", label: "One" }] }
      : { version: 1, prompt: "Review", items: [{ id: "one", label: "One" }] };
    await expect(issueThreadInteractionService(db).create(scope(f), { kind, resolverPolicy: "human_only", continuationPolicy: "none", payload } as CreateIssueThreadInteractionInput, { systemId: "addressability-test" }))
      .rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
    expect(await cards(f)).toEqual([]);
  });

  it.each(["ghost", "ghost-member", "foreign", "archived", "suspended", "agent-membership", "viewer"])("refuses %s recipients even with unrelated active members", async variant => {
    const f = await fixture(); const other = await fixture(); const userId = randomUUID();
    await member(f);
    if (variant === "ghost-member") await db.insert(companyMemberships).values({
      companyId: f.companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner",
    });
    else if (variant !== "ghost") await member(variant === "foreign" ? other : f, userId,
      variant === "archived" || variant === "suspended" ? variant : "active", variant === "agent-membership" ? "agent" : "user");
    if (variant === "viewer") await db.update(companyMemberships).set({ membershipRole: "viewer" })
      .where(and(eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, userId)));
    if (variant === "archived" || variant === "suspended") await db.insert(companyMemberships).values({ companyId: other.companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    await expect(issueThreadInteractionService(db).create(scope(f), confirmation({ addresseeUserId: userId }), { systemId: "addressability-test" }))
      .rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable",
        recipientReason: variant === "ghost-member" ? "user_not_found" : variant === "viewer" ? "not_authorized" : "membership_inactive" } });
    expect(await cards(f)).toEqual([]);
    expect(await refusals(f)).toHaveLength(1);
  });

  it.each(["user", "agent", "system"] as const)("attributes durable refusal to the actual %s actor", async type => {
    const f = await fixture(); const userId = await member(f);
    const actor = type === "agent" ? { agentId: f.agentId, runId: f.runId } : type === "user" ? { userId } : { systemId: "refusal-system", runId: f.runId };
    const key = `refused:${f.issueId}`;
    await expect(issueThreadInteractionService(db).create(scope(f), confirmation({ idempotencyKey: key }), actor)).rejects.toMatchObject({ status: 422 });
    expect(await refusals(f)).toEqual([expect.objectContaining({ actorType: type, actorId: type === "agent" ? f.agentId : type === "user" ? userId : "refusal-system", agentId: type === "agent" ? f.agentId : null, runId: type === "user" ? null : f.runId, details: expect.objectContaining({ idempotencyKey: key }) })]);
  });

  it.each(["local_trusted", "authenticated"])("uses implicit local-board authority only in local_trusted: %s", async mode => {
    const cloudEnvKeys = ["PAPERCLIP_MANAGED_CONFIG", "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN"] as const;
    const previousCloudEnv = mode === "local_trusted" ? cloudEnvKeys.map(key => ({
      key,
      defined: Object.prototype.hasOwnProperty.call(process.env, key),
      value: process.env[key],
    })) : [];
    if (mode === "local_trusted") for (const key of cloudEnvKeys) delete process.env[key];
    try {
      vi.stubEnv("PAPERCLIP_DEPLOYMENT_MODE", mode);
      const f = await fixture();
      const result = issueThreadInteractionService(db).create(scope(f), confirmation({ resolverPolicy: "human_only", addresseeUserId: "local-board" }), { systemId: "addressability-test" });
      if (mode === "local_trusted") expect(await result).toMatchObject({ addresseeUserId: "local-board", status: "pending" });
      else await expect(result).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
    } finally {
      for (const { key, defined, value } of previousCloudEnv) {
        if (defined) process.env[key] = value!;
        else delete process.env[key];
      }
    }
  });

  it("requires a human for human_only, but keeps an addressed anyone agent reviewer working", async () => {
    const f = await fixture(); const [reviewer] = await db.insert(agents).values({ companyId: f.companyId, name: "Reviewer", adapterType: "paperclip_runner", status: "active" }).returning();
    await expect(issueThreadInteractionService(db).create(scope(f), confirmation({ resolverPolicy: "human_only", addresseeAgentId: reviewer!.id }), { systemId: "addressability-test" })).rejects.toMatchObject({ status: 422 });
    expect(await issueThreadInteractionService(db).create(scope(f), confirmation({ resolverPolicy: "anyone", addresseeAgentId: reviewer!.id }), { systemId: "addressability-test" })).toMatchObject({ addresseeAgentId: reviewer!.id, status: "pending" });
  });

  it("refuses a not_creator confirmation addressed to its creator", async () => {
    const f = await fixture(); const creator = await member(f); const other = await member(f);
    const service = issueThreadInteractionService(db);
    await expect(service.create(scope(f), confirmation({ resolverPolicy: "not_creator", addresseeUserId: creator }), { userId: creator }))
      .rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable", reason: "creator_is_addressee" } });
    expect(await cards(f)).toEqual([]);
    expect(await refusals(f)).toHaveLength(1);
    expect(await service.create(scope(f), confirmation({ resolverPolicy: "not_creator", addresseeUserId: other }), { userId: creator }))
      .toMatchObject({ addresseeUserId: other, status: "pending" });
  });

  it("replays a legacy ownerless card without minting or refusing again", async () => {
    const f = await fixture(); const key = `legacy:${f.issueId}`;
    const userId = await member(f);
    const legacy = await issueThreadInteractionService(db).create(scope(f), confirmation({ idempotencyKey: key, addresseeUserId: userId }), { systemId: "addressability-test" });
    await db.update(issueThreadInteractions).set({ addresseeUserId: null }).where(eq(issueThreadInteractions.id, legacy.id));
    expect(await issueThreadInteractionService(db).create(scope(f), confirmation({ idempotencyKey: key }), { systemId: "addressability-test" })).toMatchObject({ id: legacy!.id });
    expect(await cards(f)).toHaveLength(1); expect(await refusals(f)).toEqual([]);
  });

  it("keeps a real active human approval resolvable only by its addressee", async () => {
    const f = await fixture(); const userId = await member(f); const otherUserId = await member(f);
    const service = issueThreadInteractionService(db);
    const card = await service.create(scope(f), confirmation({ addresseeUserId: userId }), { systemId: "addressability-test" });
    await expect(service.acceptInteraction({ ...scope(f), goalId: null, projectId: null }, card.id, {}, { userId: otherUserId })).rejects.toMatchObject({ status: 403 });
    await expect(service.acceptInteraction({ ...scope(f), goalId: null, projectId: null }, card.id, {}, { agentId: f.agentId, runId: f.runId })).rejects.toMatchObject({ status: 403, details: { code: "interaction_addressee_mismatch" } });
    expect(await service.acceptInteraction({ ...scope(f), goalId: null, projectId: null }, card.id, {}, { userId })).toMatchObject({ interaction: { status: "accepted", resolvedByUserId: userId } });
  });

  it.each([null, "ghost-user"])("settles refused tool approval without orphan state on repeated calls: %s", async owner => {
    const f = await fixture(owner);
    await db.insert(toolPolicies).values({ companyId: f.companyId, name: "Ask first", policyType: "require_approval", selectors: { toolName: "mcp-remote-fixture:update_note" } });
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "addressability-test-key" });
    const session = await gateway.createSession({ companyId: f.companyId, agentId: f.agentId, runId: f.runId });
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters: { noteId: "n1", body: "review me" } }).then(() => null, error => error);
      expect(error).toBeInstanceOf(ToolGatewayHttpError);
      expect(error).toMatchObject({ reasonCode: "interaction_unaddressable" });
      if (attempt === 0) expect(error.status).toBe(422);
      expect(await db.select().from(toolActionRequests).where(and(eq(toolActionRequests.companyId, f.companyId), eq(toolActionRequests.status, "pending")))).toEqual([]);
      expect(await db.select().from(toolInvocations).where(and(eq(toolInvocations.companyId, f.companyId), eq(toolInvocations.status, "awaiting_approval")))).toEqual([]);
      expect(await db.select().from(approvals).where(and(eq(approvals.companyId, f.companyId), inArray(approvals.status, ["pending", "revision_requested"])))).toEqual([]);
      expect(await db.select().from(issueApprovals).where(eq(issueApprovals.companyId, f.companyId))).toEqual([]);
      expect(await cards(f)).toEqual([]);
    }
  });

  it.each(["live", "captured"])("addresses tool approvals using the %s authority boundary", async variant => {
    const f = await fixture(); const live = await member(f); const captured = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: captured }).where(eq(heartbeatRuns.id, f.runId));
    if (variant === "captured") await initializeRunIdentity(db, {
      companyId: f.companyId, runId: f.runId, issueId: f.issueId, responsibleUserId: captured, cause: "instruction",
    });
    await db.insert(toolPolicies).values({ companyId: f.companyId, name: "Ask first", policyType: "require_approval", selectors: { toolName: "mcp-remote-fixture:update_note" } });
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "addressability-test-key" });
    const session = await gateway.createSession({ companyId: f.companyId, agentId: f.agentId, runId: f.runId });
    await db.update(heartbeatRuns).set({ responsibleUserId: live }).where(eq(heartbeatRuns.id, f.runId));
    await expect(gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters: { noteId: "n1", body: "review me" } })).rejects.toMatchObject({ reasonCode: "approval_required" });
    expect(await cards(f)).toEqual([expect.objectContaining({ addresseeUserId: variant === "live" ? live : captured })]);
  });

  it("creates an addressed gateway tool approval and refuses the wrong human", async () => {
    const f = await fixture(); const owner = await member(f); const other = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: owner }).where(eq(heartbeatRuns.id, f.runId));
    await db.insert(toolPolicies).values({ companyId: f.companyId, name: "Ask first", policyType: "require_approval", selectors: { toolName: "mcp-remote-fixture:update_note" } });
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "addressability-test-key" });
    const session = await gateway.createSession({ companyId: f.companyId, agentId: f.agentId, runId: f.runId });
    await expect(gateway.executeTool({ sessionToken: session.token, tool: "mcp-remote-fixture:update_note", parameters: { noteId: "n1", body: "review me" } }))
      .rejects.toMatchObject({ reasonCode: "approval_required" });
    const [card] = await cards(f);
    expect(card).toMatchObject({ kind: "request_confirmation", status: "pending", addresseeUserId: owner });
    await expect(issueThreadInteractionService(db).acceptInteraction({ ...scope(f), goalId: null, projectId: null }, card!.id, {}, { userId: other }))
      .rejects.toMatchObject({ status: 403 });
    expect(await cards(f)).toEqual([expect.objectContaining({ id: card!.id, status: "pending", addresseeUserId: owner })]);
  });

  it.each([null, "ghost-owner"])("refuses secret-binding cards before storing an unanswerable proposal: %s", async owner => {
    const f = await fixture(owner); const service = createSecretProposalsService(db);
    const [dependency] = await db.insert(companySecretProposals).values({ companyId: f.companyId, kind: "secret", proposedName: "test/source", proposedKey: "SOURCE", justification: "Test", proposedByAgentId: f.agentId, originRunId: f.runId, expiresAt: new Date(Date.now() + 60_000) }).returning();
    await expect(service.createBinding({ companyId: f.companyId, heartbeatRunId: f.runId }, { secretProposalId: dependency!.id, configPath: "access.SOURCE", justification: "Bind", bindingTargetPolicy: "self_and_reports" })).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
    expect(await cards(f)).toEqual([]);
    expect(await db.select().from(companySecretProposals).where(and(eq(companySecretProposals.companyId, f.companyId), eq(companySecretProposals.kind, "binding")))).toEqual([]);
    expect(await refusals(f)).toHaveLength(1);
  });

  it("refuses an ownerless secret binding before the proposal insert is attempted", async () => {
    const f = await fixture();
    const [dependency] = await db.insert(companySecretProposals).values({ companyId: f.companyId, kind: "secret", proposedName: "test/source", proposedKey: "SOURCE", justification: "Test", proposedByAgentId: f.agentId, originRunId: f.runId, expiresAt: new Date(Date.now() + 60_000) }).returning();
    await db.execute(sql`CREATE FUNCTION reject_binding_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.kind = 'binding' THEN RAISE EXCEPTION 'binding insert reached before addressability check'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`CREATE TRIGGER reject_binding_insert BEFORE INSERT ON company_secret_proposals
      FOR EACH ROW EXECUTE FUNCTION reject_binding_insert()`);
    try {
      await expect(createSecretProposalsService(db).createBinding({ companyId: f.companyId, heartbeatRunId: f.runId }, {
        secretProposalId: dependency!.id, configPath: "access.SOURCE", justification: "Bind", bindingTargetPolicy: "self_and_reports",
      })).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
      expect(await db.select().from(companySecrets).where(eq(companySecrets.companyId, f.companyId))).toEqual([]);
      expect(await db.select().from(companySecretProposals).where(and(eq(companySecretProposals.companyId, f.companyId), eq(companySecretProposals.kind, "binding")))).toEqual([]);
      expect(await cards(f)).toEqual([]);
      expect(await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, f.companyId))).toEqual([]);
      expect(await refusals(f)).toHaveLength(1);
    } finally {
      await db.execute(sql`DROP TRIGGER reject_binding_insert ON company_secret_proposals`);
      await db.execute(sql`DROP FUNCTION reject_binding_insert()`);
    }
  });

  it("allows an ownerless binding proposal with no origin issue and no confirmation", async () => {
    const f = await fixture(); await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
    const [dependency] = await db.insert(companySecretProposals).values({ companyId: f.companyId, kind: "secret", proposedName: "test/source", proposedKey: "SOURCE", justification: "Test", proposedByAgentId: f.agentId, originRunId: f.runId, expiresAt: new Date(Date.now() + 60_000) }).returning();
    expect(await createSecretProposalsService(db).createBinding({ companyId: f.companyId, heartbeatRunId: f.runId }, { secretProposalId: dependency!.id, configPath: "access.SOURCE", justification: "Bind", bindingTargetPolicy: "self_and_reports" })).toMatchObject({ kind: "binding", interactionId: null });
    expect(await cards(f)).toEqual([]); expect(await refusals(f)).toEqual([]);
  });

  it.each([null, "active"])("native confirmation uses the real run owner and closes refusal after rollback: %s", async owner => {
    const f = await fixture(); const userId = owner ? await member(f) : null;
    await db.update(heartbeatRuns).set({ responsibleUserId: userId }).where(eq(heartbeatRuns.id, f.runId));
    const authority = new PaperclipRunnerToolAuthority(db, { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, runId: f.runId });
    const promise = authority.execute({ tool: "request_human_input", callId: "approval", arguments: { interactionKind: "confirmation", idempotencyKey: "native-approval", title: "Approve", prompt: "Approve?", continuationPolicy: "none", payload: {} } });
    if (userId) { await promise; expect(await cards(f)).toEqual([expect.objectContaining({ addresseeUserId: userId })]); }
    else { await expect(promise).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } }); expect(await cards(f)).toEqual([]); expect(await refusals(f)).toHaveLength(1); }
  });

  it.each([null, "active"])("synchronized provider plans fail closed against the real service: %s", async owner => {
    const f = await fixture(); const userId = owner ? await member(f) : null;
    await db.update(heartbeatRuns).set({ responsibleUserId: userId }).where(eq(heartbeatRuns.id, f.runId));
    const synchronize = () => synchronizeCompletedProviderPlan({ db, execution: { binding: { ...f, issueId: f.issueId }, task: { workMode: "planning" }, executionMode: "plan", planningContext: { baseRevisionId: null }, provider: { kind: "codex" } } as unknown as NativeExecutionInput, event: { sourceEventId: randomUUID(), turnId: "turn", eventType: "plan.updated", payload: { complete: true, planId: "plan", revision: 1, markdown: "# Plan\n\nDo the work." } } });
    if (userId) { expect(await synchronize()).toMatchObject({ status: "synchronized", confirmationId: expect.any(String) }); expect(await cards(f)).toEqual([expect.objectContaining({ addresseeUserId: userId, effectiveResolverPolicy: "human_only" })]); }
    else { await expect(synchronize()).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } }); expect(await cards(f)).toEqual([]); expect(await refusals(f)).toHaveLength(1); }
    expect((await documentService(db).getIssueDocumentByKey(f.issueId, "plan"))?.body).toBe("# Plan\n\nDo the work.");
  });

  it.each([true, false])("replays the same provider revision through its legacy plan card with owner %s", async retainOwner => {
    const f = await fixture(); const owner = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: owner }).where(eq(heartbeatRuns.id, f.runId));
    const execution = { binding: { ...f, issueId: f.issueId }, task: { workMode: "planning" }, executionMode: "plan", planningContext: { baseRevisionId: null }, provider: { kind: "codex" } } as unknown as NativeExecutionInput;
    const event = { sourceEventId: randomUUID(), turnId: "turn", eventType: "plan.updated", payload: { complete: true, planId: "legacy-plan", revision: 1, markdown: "# Plan\n\nDo the work." } };
    const first = await synchronizeCompletedProviderPlan({ db, execution, event });
    const existingId = first?.confirmationId;
    expect(existingId).toEqual(expect.any(String));
    await db.update(issueThreadInteractions).set({ addresseeUserId: null, requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone" })
      .where(eq(issueThreadInteractions.id, existingId!));
    const [legacy] = await cards(f);
    if (!retainOwner) await db.update(heartbeatRuns).set({ responsibleUserId: null }).where(eq(heartbeatRuns.id, f.runId));
    const replay = await synchronizeCompletedProviderPlan({ db, execution, event });
    expect(replay).toMatchObject({ status: "already_synchronized", confirmationId: existingId });
    expect(await cards(f)).toEqual([legacy]);
    expect(await refusals(f)).toEqual([]);
  });

  it("refuses a new ownerless plan revision after an existing legacy replay", async () => {
    const f = await fixture(); const owner = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: owner }).where(eq(heartbeatRuns.id, f.runId));
    const execution = { binding: { ...f, issueId: f.issueId }, task: { workMode: "planning" }, executionMode: "plan", planningContext: { baseRevisionId: null }, provider: { kind: "codex" } } as unknown as NativeExecutionInput;
    const event = { sourceEventId: randomUUID(), turnId: "turn", eventType: "plan.updated", payload: { complete: true, planId: "legacy-plan", revision: 1, markdown: "# Plan\n\nDo the work." } };
    const first = await synchronizeCompletedProviderPlan({ db, execution, event });
    await db.update(issueThreadInteractions).set({ addresseeUserId: null, requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone" })
      .where(eq(issueThreadInteractions.id, first!.confirmationId!));
    await db.update(heartbeatRuns).set({ responsibleUserId: null }).where(eq(heartbeatRuns.id, f.runId));
    await expect(synchronizeCompletedProviderPlan({ db, execution, event: { ...event, sourceEventId: randomUUID(), payload: { ...event.payload, revision: 2 } } }))
      .rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
    expect(await cards(f)).toEqual([expect.objectContaining({ id: first!.confirmationId })]);
    expect(await refusals(f)).toHaveLength(1);
  });

  it("does not use a different revision alias to replay a legacy plan card", async () => {
    const f = await fixture(); const owner = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: owner }).where(eq(heartbeatRuns.id, f.runId));
    const execution = { binding: { ...f, issueId: f.issueId }, task: { workMode: "planning" }, executionMode: "plan", planningContext: { baseRevisionId: null }, provider: { kind: "codex" } } as unknown as NativeExecutionInput;
    const event = { sourceEventId: randomUUID(), turnId: "turn", eventType: "plan.updated", payload: { complete: true, planId: "legacy-plan", revision: 1, markdown: "# Plan\n\nDo the work." } };
    const first = await synchronizeCompletedProviderPlan({ db, execution, event });
    const [card] = await cards(f);
    await db.update(issueThreadInteractions).set({ addresseeUserId: null, requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone" })
      .where(eq(issueThreadInteractions.id, card!.id));
    await db.insert(issueThreadInteractionIdempotencyKeys).values({ companyId: f.companyId, issueId: f.issueId, interactionId: card!.id,
      idempotencyKey: card!.idempotencyKey!.replace(":1:", ":2:") });
    await db.update(heartbeatRuns).set({ responsibleUserId: null }).where(eq(heartbeatRuns.id, f.runId));
    expect(await synchronizeCompletedProviderPlan({ db, execution, event: { ...event, sourceEventId: randomUUID(), payload: { ...event.payload, revision: 2 } } }))
      .toMatchObject({ status: "approval_failed", confirmationId: null });
    expect(await cards(f)).toEqual([expect.objectContaining({ id: first!.confirmationId })]);
  });

  it("does not reuse a nonlegacy plan card when its owner disappears", async () => {
    const f = await fixture(); const owner = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: owner }).where(eq(heartbeatRuns.id, f.runId));
    const execution = { binding: { ...f, issueId: f.issueId }, task: { workMode: "planning" }, executionMode: "plan", planningContext: { baseRevisionId: null }, provider: { kind: "codex" } } as unknown as NativeExecutionInput;
    const event = { sourceEventId: randomUUID(), turnId: "turn", eventType: "plan.updated", payload: { complete: true, planId: "current-plan", revision: 1, markdown: "# Plan\n\nDo the work." } };
    const first = await synchronizeCompletedProviderPlan({ db, execution, event });
    await db.update(heartbeatRuns).set({ responsibleUserId: null }).where(eq(heartbeatRuns.id, f.runId));
    expect(await synchronizeCompletedProviderPlan({ db, execution, event }))
      .toMatchObject({ status: "approval_failed", confirmationId: null });
    expect(await cards(f)).toEqual([expect.objectContaining({ id: first!.confirmationId, addresseeUserId: owner })]);
  });

  it("does not replay an addressed legacy-shaped plan row after its owner disappears", async () => {
    const f = await fixture(); const owner = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: owner }).where(eq(heartbeatRuns.id, f.runId));
    const execution = { binding: { ...f, issueId: f.issueId }, task: { workMode: "planning" }, executionMode: "plan", planningContext: { baseRevisionId: null }, provider: { kind: "codex" } } as unknown as NativeExecutionInput;
    const event = { sourceEventId: randomUUID(), turnId: "turn", eventType: "plan.updated", payload: { complete: true, planId: "addressed-legacy-shape", revision: 1, markdown: "# Plan\n\nDo the work." } };
    const first = await synchronizeCompletedProviderPlan({ db, execution, event });
    await db.update(issueThreadInteractions).set({ requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone" })
      .where(eq(issueThreadInteractions.id, first!.confirmationId!));
    await db.update(heartbeatRuns).set({ responsibleUserId: null }).where(eq(heartbeatRuns.id, f.runId));
    expect(await synchronizeCompletedProviderPlan({ db, execution, event }))
      .toMatchObject({ status: "approval_failed", confirmationId: null });
    expect(await cards(f)).toEqual([expect.objectContaining({ id: first!.confirmationId, addresseeUserId: owner })]);
  });

  it("does not enqueue chat publication for an ownerless legacy plan replay", async () => {
    const f = await fixture(); const owner = await member(f);
    const applicationId = randomUUID(); const connectionId = randomUUID();
    await db.insert(toolApplications).values({ id: applicationId, companyId: f.companyId, applicationKey: `chat:slack:${f.issueId}`, name: "Review channel", type: "chat", status: "active" });
    await db.insert(toolConnections).values({ id: connectionId, companyId: f.companyId, applicationId, name: "Review channel", uid: `chat-${connectionId}`, connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true });
    const [endpoint] = await db.insert(chatEndpoints).values({ companyId: f.companyId, connectionId, provider: "slack", publicId: randomUUID(), assignedAgentId: f.agentId, status: "active", capabilities: {
      threads: true, directMessages: true, nativeStreaming: false, messageEdits: true, messageDeletes: false,
      reactions: true, files: true, cards: true, actions: true, modals: true, slashCommands: true,
      ephemeralMessages: true, proactiveDirectMessages: true,
    } }).returning();
    await db.insert(chatConversations).values({ companyId: f.companyId, endpointId: endpoint!.id, issueId: f.issueId,
      externalConversationId: `review-${f.issueId}`, externalThreadId: `review:thread:${f.issueId}`, externalLabel: "Review thread", state: "active" });
    const service = issueThreadInteractionService(db);
    const input = confirmation({ idempotencyKey: `runner-plan-approval:v1:${f.runId}:1`, resolverPolicy: "human_only",
      addresseeUserId: owner, sourceRunId: f.runId });
    const actor = { agentId: f.agentId, runId: f.runId };
    const card = await service.create(scope(f), input, actor);
    expect(await db.select().from(chatPublications).where(eq(chatPublications.issueId, f.issueId))).toHaveLength(1);
    await db.delete(chatPublications).where(eq(chatPublications.issueId, f.issueId));
    await db.update(issueThreadInteractions).set({ requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", addresseeUserId: null })
      .where(eq(issueThreadInteractions.id, card.id));
    expect(await service.create(scope(f), { ...input, addresseeUserId: null }, actor)).toMatchObject({ id: card.id });
    expect(await db.select().from(chatPublications).where(eq(chatPublications.issueId, f.issueId))).toEqual([]);
  });


  it("refuses a foreign native run before borrowing its human owner", async () => {
    const f = await fixture(); const other = await fixture(); const userId = await member(f);
    await db.update(heartbeatRuns).set({ companyId: other.companyId, responsibleUserId: userId }).where(eq(heartbeatRuns.id, f.runId));
    const authority = new PaperclipRunnerToolAuthority(db, { ...f, issueId: f.issueId });
    await expect(authority.execute({ tool: "request_human_input", callId: "foreign-approval",
      arguments: { interactionKind: "confirmation", idempotencyKey: "foreign-approval", title: "Approve",
        prompt: "Approve?", continuationPolicy: "none", payload: {} } }))
      .rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
    expect(await cards(f)).toEqual([]);
  });
  it.each([null, "active"])("finalizes real human-review requests without retrying deterministic refusal: %s", async owner => {
    const f = await fixture(); const userId = owner ? await member(f) : null;
    const contractId = randomUUID(); const sessionId = randomUUID(); const instanceId = randomUUID();
    const sha = `contract-${contractId}`;
    await db.update(issues).set({ responsibleUserId: userId }).where(eq(issues.id, f.issueId));
    await db.insert(completionContracts).values({ id: contractId, companyId: f.companyId, issueId: f.issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "addressability-v1", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "addressability-v1", objective: "Complete the task", criteria: [{ id: "objective", requirement: "Complete the task" }] },
      canonicalSha256: sha, createdByActorType: "system", createdByActorId: "addressability-test" });
    await db.update(heartbeatRuns).set({ responsibleUserId: userId, nativeSessionId: sessionId, runnerInstanceId: instanceId,
      completionContractId: contractId, completionContractSha256: sha }).where(eq(heartbeatRuns.id, f.runId));
    const port = new PaperclipControlPlanePort(db, { companyId: f.companyId, issueId: f.issueId, runId: f.runId,
      agentId: f.agentId, sessionId, completionContractId: contractId, completionContractSha256: sha,
      sourceInstanceId: instanceId, controlPlaneSourceInstanceId: "addressability-test" });
    await port.openRun({ identity: { runId: f.runId, sessionId, companyId: f.companyId, issueId: f.issueId, agentId: f.agentId },
      backendKind: "mock", sourceInstanceId: instanceId });
    await port.completeRun({ result: { ...CONTROL_PLANE_CONFORMANCE_RESULT, reportedWorkDisposition: "needs_review",
      attentionRequests: [{ kind: "review", summary: "Review the release.", ownerClass: "human" }] },
      terminal: { ...CONTROL_PLANE_CONFORMANCE_TERMINAL, reportedWorkDisposition: "needs_review" }, callerResultId: `${f.runId}:result` });
    await finalizeNativeRun({ db, runId: f.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    const [finalization] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.runId));
    if (userId) {
      expect(finalization).toMatchObject({ phase: "committed" });
      expect(await cards(f)).toEqual([expect.objectContaining({ addresseeUserId: userId, status: "pending" })]);
      expect(await refusals(f)).toEqual([]);
    } else {
      expect(finalization).toMatchObject({ phase: "terminal_failure", failureCode: "interaction_unaddressable", nextAttemptAt: null });
      expect(await cards(f)).toEqual([]);
      expect(await db.select().from(statusDecisions).where(eq(statusDecisions.runId, f.runId))).toEqual([]);
      expect(await refusals(f)).toEqual([expect.objectContaining({ actorType: "system", actorId: "native-status-committer", runId: f.runId })]);
      expect(await db.select({ status: issues.status }).from(issues).where(eq(issues.id, f.issueId))).toEqual([{ status: "in_review" }]);
      expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId)))
        .toEqual([expect.objectContaining({ ownerType: "board", cause: "interaction_unaddressable" })]);
    }
  });
  it.each(["no-run", "missing-owner", "foreign-run"] as const)("keeps the session fallback without borrowing another company's run: %s", async variant => {
    const f = await fixture(); const userId = await member(f); const other = await fixture();
    const foreignUser = await member(other);
    await db.update(heartbeatRuns).set({ responsibleUserId: foreignUser }).where(eq(heartbeatRuns.id, other.runId));
    const recipient = await resolveConfirmationRunUser(db, { companyId: f.companyId, responsibleUserId: userId,
      runId: variant === "no-run" ? null : variant === "foreign-run" ? other.runId : f.runId });
    const card = await issueThreadInteractionService(db).create(scope(f), confirmation({ addresseeUserId: recipient }), { systemId: "addressability-test" });
    expect(card.addresseeUserId).toBe(userId);
  });

  it("addresses a secret binding to the real run owner, not the issue owner", async () => {
    const f = await fixture(); const userId = await member(f); const issueOwner = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: userId }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issues).set({ responsibleUserId: issueOwner }).where(eq(issues.id, f.issueId));
    const [dependency] = await db.insert(companySecretProposals).values({ companyId: f.companyId, kind: "secret", proposedName: "test/source", proposedKey: "SOURCE", justification: "Test", proposedByAgentId: f.agentId, originRunId: f.runId, expiresAt: new Date(Date.now() + 60_000) }).returning();
    const proposal = await createSecretProposalsService(db).createBinding({ companyId: f.companyId, heartbeatRunId: f.runId }, {
      secretProposalId: dependency!.id, configPath: "access.SOURCE", justification: "Bind", bindingTargetPolicy: "self_and_reports",
    });
    expect(await cards(f)).toEqual([expect.objectContaining({ id: proposal.interactionId, addresseeUserId: userId })]);
  });

  it.each(["active", "ghost", "suspended"] as const)("checks direct connection-intent reachability: %s", async variant => {
    const f = await fixture();
    const userId = variant === "ghost" ? "ghost-intent-user" : await member(f, randomUUID(), variant === "suspended" ? "suspended" : "active");
    const operation = issueThreadInteractionService(db).createConnectionIntent(scope(f), {
      sourceRunId: f.runId, addresseeUserId: userId, idempotencyKey: `connection:${f.runId}`,
      payload: { version: 1, serviceSlug: "github", serviceName: "GitHub", serviceLogoUrl: null,
        requestingAgentId: f.agentId, requestingAgentName: "Worker", phase: "requested" },
    });
    if (variant === "active") {
      expect(await operation).toMatchObject({ status: "pending", addresseeUserId: userId });
    } else {
      await expect(operation).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
      expect(await cards(f)).toEqual([]);
      expect(await refusals(f)).toEqual([expect.objectContaining({ actorType: "agent", actorId: f.agentId, runId: f.runId })]);
    }
  });

  it.each(["ghost", "suspended"] as const)("refuses direct OAuth cards before storing pending state: %s", async variant => {
    vi.stubEnv("PAPERCLIP_TOOL_OAUTH_SLACK_CLIENT_ID", "slack-client-id");
    vi.stubEnv("PAPERCLIP_TOOL_OAUTH_SLACK_CLIENT_SECRET", "slack-client-secret");
    const f = await fixture();
    const userId = variant === "ghost" ? "ghost-oauth-user" : await member(f, randomUUID(), "suspended");
    const access = toolAccessService(db, { remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }] });
    const connection = await access.connectGalleryApp(f.companyId, { galleryKey: "slack", name: "Slack authorization" });
    await expect(access.startOAuth(f.companyId, connection.connectionId, {
      redirectUri: "https://paperclip.example.test/api/tools/oauth/callback",
      actor: { actorType: "agent", actorId: f.agentId, sessionId: f.runId },
      issueId: f.issueId, subjectUserId: userId, scopes: ["channels:read"],
    })).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
    expect(await cards(f)).toEqual([]);
    expect(await db.select().from(toolOauthStates).where(eq(toolOauthStates.companyId, f.companyId))).toEqual([]);
    expect(await refusals(f)).toHaveLength(1);
  });

  it("prefers the live run owner over a different session fallback", async () => {
    const f = await fixture(); const stale = await member(f); const live = await member(f);
    await db.update(heartbeatRuns).set({ responsibleUserId: live }).where(eq(heartbeatRuns.id, f.runId));
    const addresseeUserId = await resolveConfirmationRunUser(db, { ...f, responsibleUserId: stale });
    const card = await issueThreadInteractionService(db).create(scope(f), confirmation({ addresseeUserId }), { systemId: "addressability-test" });
    expect(card.addresseeUserId).toBe(live);
  });

  it("revalidates an OAuth recipient revoked after client setup before minting the card", async () => {
    vi.stubEnv("PAPERCLIP_TOOL_OAUTH_SLACK_CLIENT_ID", "slack-client-id");
    vi.stubEnv("PAPERCLIP_TOOL_OAUTH_SLACK_CLIENT_SECRET", "slack-client-secret");
    const f = await fixture(); const userId = await member(f);
    const access = toolAccessService(db, { remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }] });
    const connection = await access.connectGalleryApp(f.companyId, { galleryKey: "slack", name: "Slack authorization" });
    await db.execute(sql`CREATE FUNCTION revoke_oauth_fixture_recipient() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE company_memberships SET status = 'suspended'
          WHERE company_id = NEW.company_id AND principal_type = 'user' AND principal_id = NEW.subject_user_id;
        RETURN NEW;
      END $$`);
    await db.execute(sql`CREATE TRIGGER revoke_oauth_fixture_recipient BEFORE INSERT ON tool_oauth_states
      FOR EACH ROW EXECUTE FUNCTION revoke_oauth_fixture_recipient()`);
    try {
      await expect(access.startOAuth(f.companyId, connection.connectionId, {
        redirectUri: "https://paperclip.example.test/api/tools/oauth/callback",
        actor: { actorType: "agent", actorId: f.agentId, sessionId: f.runId },
        issueId: f.issueId, subjectUserId: userId, scopes: ["channels:read"],
      })).rejects.toMatchObject({ status: 422, details: { code: "interaction_unaddressable" } });
      expect(await cards(f)).toEqual([]);
      expect(await db.select().from(toolOauthStates).where(eq(toolOauthStates.companyId, f.companyId))).toEqual([]);
      expect(await refusals(f)).toHaveLength(1);
    } finally {
      await db.execute(sql`DROP TRIGGER revoke_oauth_fixture_recipient ON tool_oauth_states`);
      await db.execute(sql`DROP FUNCTION revoke_oauth_fixture_recipient()`);
    }
  });
});
