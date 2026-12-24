const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

export const hasCappedTokenCount = (usage: Record<string, unknown>) => ["inputTokens", "cachedInputTokens", "cacheWriteTokens", "outputTokens"]
  .some(key => (amount(usage[key]) ?? 0) >= Number.MAX_SAFE_INTEGER);

export const withCappedTokenProvenance = (provenance: Record<string, unknown>) => ({ ...provenance, tokenCountCapped: true });
