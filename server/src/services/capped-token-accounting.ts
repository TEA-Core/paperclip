const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;

export const hasCappedTokenCount = (usage: Record<string, unknown>) => ["inputTokens", "cachedInputTokens", "outputTokens"]
  .some(key => (amount(usage[key]) ?? 0) >= Number.MAX_SAFE_INTEGER);

export const withCappedTokenEvidence = (provenance: Record<string, unknown>) => ({
  ...provenance,
  evidence: [text(provenance.evidence), "token count capped at Number.MAX_SAFE_INTEGER; actual usage may be higher"]
    .filter(Boolean).join("; "),
});
