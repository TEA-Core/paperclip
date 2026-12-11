import { and, eq } from "drizzle-orm";
import { issueWorkProducts, projectWorkspaces, type Db } from "@paperclipai/db";
import { parseRepoUrl } from "./merge-arming.js";
import { forgeHostKey } from "./work-product-links.js";
import { trustedMergedDelivery } from "./pr-delivery-provenance.js";

export async function loadMergedExternalWorkProductRepository(
  db: Db,
  issue: { id: string; companyId: string; projectId?: string | null },
  sha: string,
  projectRepo: { hostname: string; owner: string; repo: string },
): Promise<{ hostname: string; owner: string; repo: string } | null> {
  if (!issue.projectId) return null;
  const rows = await db.select({
    status: issueWorkProducts.status,
    metadata: issueWorkProducts.metadata,
    isPrimary: issueWorkProducts.isPrimary,
    updatedAt: issueWorkProducts.updatedAt,
  }).from(issueWorkProducts).where(and(
    eq(issueWorkProducts.companyId, issue.companyId),
    eq(issueWorkProducts.issueId, issue.id),
    eq(issueWorkProducts.type, "pull_request"),
  ));
  const candidates = rows.filter((row) => row.status === "merged" && trustedMergedDelivery(row.metadata ?? {}, issue, sha))
    .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || b.updatedAt.getTime() - a.updatedAt.getTime());
  if (candidates.length === 0) return null;
  const workspaces = await db.select({ repoUrl: projectWorkspaces.repoUrl }).from(projectWorkspaces).where(and(
    eq(projectWorkspaces.companyId, issue.companyId),
    eq(projectWorkspaces.projectId, issue.projectId),
  ));
  for (const row of candidates) {
    const stamp = trustedMergedDelivery(row.metadata ?? {}, issue, sha)!;
    for (const workspace of workspaces) {
      const repo = parseRepoUrl(workspace.repoUrl);
      if (!repo || forgeHostKey(repo.hostname) !== stamp.host || `${repo.owner}/${repo.repo}`.toLowerCase() !== stamp.repository.toLowerCase()) continue;
      if (forgeHostKey(repo.hostname) === forgeHostKey(projectRepo.hostname) && repo.owner.toLowerCase() === projectRepo.owner.toLowerCase() && repo.repo.toLowerCase() === projectRepo.repo.toLowerCase()) continue;
      return repo;
    }
  }
  return null;
}
