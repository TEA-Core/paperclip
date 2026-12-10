export function stripServerProvenance(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (metadata == null) return null;
  if (!Object.prototype.hasOwnProperty.call(metadata, "serverProvenance")) return metadata;
  const { serverProvenance: _reserved, ...rest } = metadata;
  return rest;
}

export type DeliveryProvenance = {
  actor: "pr-delivery";
  companyId: string;
  issueId: string;
  host: string;
  repository: string;
  prNumber: number;
  headRef: string;
  headSha?: string;
  mergeCommitSha?: string;
  mergedAt?: string;
};

export function prDeliveryServerProvenance(input: Omit<DeliveryProvenance, "actor">): DeliveryProvenance {
  return { actor: "pr-delivery", ...input };
}

export function trustedDeliveryProvenance(
  metadata: Record<string, unknown>,
  issue: { id: string; companyId: string },
): DeliveryProvenance | null {
  const stamp = metadata.serverProvenance;
  if (!stamp || typeof stamp !== "object" || Array.isArray(stamp)) return null;
  const record = stamp as DeliveryProvenance;
  if (record.actor !== "pr-delivery" || record.companyId !== issue.companyId || record.issueId !== issue.id) return null;
  if (typeof record.host !== "string" || !record.host || record.repository !== metadata.repository) return null;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record.repository)) return null;
  if (!Number.isSafeInteger(record.prNumber) || record.prNumber <= 0 || record.prNumber !== Number(metadata.prNumber)) return null;
  if (typeof record.headRef !== "string" || !record.headRef || record.headRef !== metadata.headRef) return null;
  return record;
}

export function trustedMergedDelivery(
  metadata: Record<string, unknown>,
  issue: { id: string; companyId: string },
  sha: string,
): DeliveryProvenance | null {
  const stamp = trustedDeliveryProvenance(metadata, issue);
  if (!stamp || typeof stamp.mergeCommitSha !== "string" || !/^[a-f0-9]{40}$/i.test(stamp.mergeCommitSha)) return null;
  if (typeof metadata.mergeCommitSha !== "string" || stamp.mergeCommitSha.toLowerCase() !== metadata.mergeCommitSha.toLowerCase()) return null;
  if (!stamp.mergeCommitSha.toLowerCase().startsWith(sha.toLowerCase())) return null;
  if (typeof stamp.mergedAt !== "string" || !stamp.mergedAt.trim() || stamp.mergedAt !== metadata.mergedAt) return null;
  return stamp;
}

