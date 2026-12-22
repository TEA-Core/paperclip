const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
const capWarning = "token count capped at Number.MAX_SAFE_INTEGER; actual usage may be higher";

export const hasCappedTokenCount = (usage: Record<string, unknown>) => ["inputTokens", "cachedInputTokens", "outputTokens"]
  .some(key => (amount(usage[key]) ?? 0) >= Number.MAX_SAFE_INTEGER);

export const withCappedTokenEvidence = (provenance: Record<string, unknown>) => {
  const evidence = text(provenance.evidence);
  return { ...provenance,
    evidence: evidence ? `${evidence.slice(0, 1000 - capWarning.length - 2)}; ${capWarning}` : capWarning };
};
