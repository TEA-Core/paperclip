export function deliveryAgentHistory(state: unknown): string[] {
  const executionState = state as {
    deliveredByAgentIds?: unknown;
    deliveryAuthor?: { type?: unknown; agentId?: unknown } | null;
  } | null | undefined;
  const ids = Array.isArray(executionState?.deliveredByAgentIds)
    ? executionState.deliveredByAgentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const author = executionState?.deliveryAuthor;
  if (author?.type === "agent" && typeof author.agentId === "string" && author.agentId && !ids.includes(author.agentId)) {
    ids.push(author.agentId);
  }
  return ids;
}
