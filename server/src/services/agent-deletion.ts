import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { notifyAttentionRetentionWork } from "./retention-work-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { agents, agentApiKeys, agentRuntimeState, issues,
  budgetReservations, caseHandoffs, costEvents, financeEvents, heartbeatRuns, principalPermissionGrants,
  decisionQueues, decisionQueueItems, decisionTriage, decisionTriageEvents, decisionRetention,
  mcpOauthGrants, dotAgentBindings, dotRunnerAssignments, museAgentBindings, museCredentials, museRunnerAssignments,
  type Db } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { clearPrimaryAgent } from "./primary-agent.js";

export async function deleteAgentDependencies(tx: Db, companyId: string, id: string) {
  // Lifecycle callers use READ COMMITTED. Fence admissions before inspecting
  // holds, so the next statement sees any admission that committed while waiting.
  await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, id))).for("update");
  const [retainedHandoff] = await tx.select({ id: caseHandoffs.id }).from(caseHandoffs).where(and(
    eq(caseHandoffs.companyId, companyId), or(eq(caseHandoffs.fromAgentId, id), eq(caseHandoffs.toAgentId, id)),
  )).limit(1);
  if (retainedHandoff) throw conflict("Saved case handoff history requires this agent record. Keep the agent terminated instead of permanently deleting it", {
    code: "agent_case_history_retained",
  });
  const [decisionHold] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.agentId, id),
    eq(budgetReservations.state, "held"), sql`${budgetReservations.decisionInvocationId} is not null`,
  )).limit(1);
  if (decisionHold) throw conflict("Wait for active decisions or resolve their unknown charges in Costs before deleting this agent", {
    code: "agent_decision_accounting_pending",
  });
  const [classifierHold] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.agentId, id),
    eq(budgetReservations.state, "held"), sql`${budgetReservations.promptInjectionInvocationId} is not null`,
  )).limit(1);
  if (classifierHold) throw conflict("Wait for active prompt injection checks or resolve their unknown charges in Costs before deleting this agent", {
    code: "agent_prompt_injection_accounting_pending",
  });
  const [fastResponseHold] = await tx.select({ id: budgetReservations.id }).from(budgetReservations).where(and(
    eq(budgetReservations.companyId, companyId), eq(budgetReservations.agentId, id),
    eq(budgetReservations.state, "held"), sql`${budgetReservations.fastResponseRequestId} is not null`,
  )).limit(1);
  if (fastResponseHold) throw conflict("Wait for active fast responses or resolve their unknown charges in Costs before deleting this agent", {
    code: "agent_fast_response_accounting_pending",
  });
  const agentRuns = sql`select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.agentId} = ${id}`;
  const [retainedCost] = await tx.select({ id: costEvents.id }).from(costEvents).where(and(
    eq(costEvents.companyId, companyId), or(eq(costEvents.agentId, id), sql`${costEvents.heartbeatRunId} in (${agentRuns})`),
  )).limit(1);
  const [retainedFinance] = await tx.select({ id: financeEvents.id }).from(financeEvents).where(and(
    eq(financeEvents.companyId, companyId), or(eq(financeEvents.agentId, id), sql`${financeEvents.heartbeatRunId} in (${agentRuns})`),
  )).limit(1);
  if (retainedCost || retainedFinance) throw conflict("Cost history requires this agent record. Keep the agent terminated instead of permanently deleting it", {
    code: "agent_cost_history_retained",
  });
  await notifyAttentionRetentionWork(tx, { companyId });
  await notifyExternalConversationSettlement(tx, { companyId });
  await issueThreadInteractionService(tx).cancelPendingForDeletedAddressee(companyId, id);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
  await notifyStatusCardIssueChange(tx, companyId);
  await tx.update(agents).set({ reportsTo: null }).where(eq(agents.reportsTo, id));
  await tx
    .update(issues)
    .set({ assigneeAgentId: null, createdByAgentId: null })
    .where(or(eq(issues.assigneeAgentId, id), eq(issues.createdByAgentId, id)));
  // Tombstoning retains every historical row, including landing debt,
  // without deleting the agent/run FK targets or detaching their identity.
  await tx.delete(agentApiKeys).where(eq(agentApiKeys.agentId, id));
  // Decision-table actor rows carry check constraints tying the 'agent'
  // actor type to a non-null agent FK. Re-label this agent's rows as
  // system-owned before the FKs detach (migration 0222) so the rows
  // survive agent deletion with their history intact.
  await tx
    .update(decisionQueues)
    .set({ createdByType: "system", createdByAgentId: null })
    .where(eq(decisionQueues.createdByAgentId, id));
  await tx
    .update(decisionQueueItems)
    .set({ addedByType: "system", addedByAgentId: null })
    .where(eq(decisionQueueItems.addedByAgentId, id));
  // decision_triage_actor_check has no 'system' branch, so triage state
  // rows this agent set cannot be re-labeled; delete them instead.
  await tx.delete(decisionTriage).where(eq(decisionTriage.setByAgentId, id));
  await tx
    .update(decisionTriageEvents)
    .set({ actorType: "system", actorAgentId: null })
    .where(eq(decisionTriageEvents.actorAgentId, id));
  await tx
    .update(decisionRetention)
    .set({ archivedByType: "system", archivedByAgentId: null })
    .where(eq(decisionRetention.archivedByAgentId, id));
  await tx.delete(agentRuntimeState).where(eq(agentRuntimeState.agentId, id));
  await tx.delete(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.companyId, companyId),
    eq(principalPermissionGrants.principalType, "agent"),
    eq(principalPermissionGrants.principalId, id),
  ));
  // The fork keeps a tombstone row, so upstream's ON DELETE effects from
  // agents never fire. Apply them here: clear personal primaries, revoke the
  // agent's OAuth grants and Dot/Muse bindings with their credentials, and
  // fence its live Dot/Muse assignments.
  await clearPrimaryAgent(tx, companyId, id);
  const revokedAt = new Date();
  await tx.update(mcpOauthGrants).set({ revokedAt })
    .where(and(eq(mcpOauthGrants.agentId, id), isNull(mcpOauthGrants.revokedAt)));
  await tx.update(dotAgentBindings).set({
    status: "revoked", generation: sql`${dotAgentBindings.generation} + 1`, revokedAt,
    pairingCodeHash: null, challengeHash: null, updatedAt: revokedAt,
  }).where(and(eq(dotAgentBindings.agentId, id), isNull(dotAgentBindings.revokedAt)));
  await tx.update(dotRunnerAssignments).set({ status: "fenced" })
    .where(and(eq(dotRunnerAssignments.agentId, id), inArray(dotRunnerAssignments.status, ["offered", "accepted"])));
  await tx.update(museAgentBindings).set({
    status: "revoked", revision: sql`${museAgentBindings.revision} + 1`, revokedAt,
    ticketHash: null, challengeHash: null, updatedAt: revokedAt,
  }).where(and(eq(museAgentBindings.agentId, id), isNull(museAgentBindings.revokedAt)));
  await tx.update(museCredentials).set({ revokedAt }).where(and(
    isNull(museCredentials.revokedAt),
    inArray(museCredentials.bindingId, tx.select({ id: museAgentBindings.id }).from(museAgentBindings)
      .where(and(eq(museAgentBindings.companyId, companyId), eq(museAgentBindings.agentId, id)))),
  ));
  await tx.update(museRunnerAssignments).set({ status: "fenced" })
    .where(and(eq(museRunnerAssignments.agentId, id), inArray(museRunnerAssignments.status, ["offered", "claimed", "accepted"])));
}
