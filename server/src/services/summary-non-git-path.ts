import os from "node:os";
import path from "node:path";
import { realpath } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { executionWorkspaces, issues, type Db } from "@paperclipai/db";

/** OS temp namespace for project-summary directories. Never a child of the instance root. */
export const SUMMARY_NONGIT_NAMESPACE = "paperclip-summary-nongit";

/** Metadata flag the existing local-directory cleanup already understands. */
export const SUMMARY_NONGIT_CREATED_BY_RUNTIME = "createdByRuntime";

/** Marks a row the summary creator or its recovery path provisioned. */
export const SUMMARY_NONGIT_METADATA_KEY = "paperclipSummaryNonGit";

export function summaryNonGitRoot(): string {
  return path.join(os.tmpdir(), SUMMARY_NONGIT_NAMESPACE);
}

export function summaryNonGitDirectory(companyId: string, issueId: string): string {
  return path.join(summaryNonGitRoot(), companyId, issueId);
}

/** True only for a path inside the summary temp namespace, not the rest of the temp directory. */
export function isSummaryNonGitWorkspacePath(candidate: string): boolean {
  const root = path.resolve(summaryNonGitRoot());
  const resolved = path.resolve(candidate);
  const rel = path.relative(root, resolved);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export async function isRealSummaryNonGitWorkspacePath(candidate: string): Promise<boolean> {
  const canonicalize = async (input: string): Promise<string | null> => {
    const missing: string[] = [];
    let cursor = path.resolve(input);
    while (true) {
      const resolved = await realpath(cursor).catch(() => null);
      if (resolved) return path.join(resolved, ...missing.reverse());
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  };
  const [root, resolved] = await Promise.all([canonicalize(summaryNonGitRoot()), canonicalize(candidate)]);
  if (!root || !resolved) return false;
  const rel = path.relative(root, resolved);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Marker, namespace path, and a terminal source issue. One rule for sweep, route, and helper. */
export async function summaryNonGitReclaimAllowed(workspace: {
  providerType?: string | null;
  metadata?: Record<string, unknown> | null;
  cwd?: string | null;
  sourceIssueId?: string | null;
  companyId?: string | null;
}, db: Db): Promise<boolean> {
  if (workspace.providerType != null && workspace.providerType !== "local_fs") return false;
  if (workspace.metadata?.[SUMMARY_NONGIT_CREATED_BY_RUNTIME] !== true) return false;
  if (workspace.metadata?.[SUMMARY_NONGIT_METADATA_KEY] !== true) return false;
  if (typeof workspace.cwd !== "string" || !(await isRealSummaryNonGitWorkspacePath(workspace.cwd))) return false;
  if (!workspace.sourceIssueId || !workspace.companyId) return false;
  const [issue] = await db.select({ status: issues.status }).from(issues).where(and(
    eq(issues.id, workspace.sourceIssueId),
    eq(issues.companyId, workspace.companyId),
  ));
  return issue?.status === "done" || issue?.status === "cancelled";
}

/** Deletes the workspace row after runtime cleanup removed its directory. */
export async function deleteReclaimedSummaryWorkspaceRow(
  db: Db,
  workspace: { id: string; companyId: string; providerType?: string | null; metadata?: Record<string, unknown> | null; cwd?: string | null },
): Promise<void> {
  if (!(await summaryNonGitReclaimAllowed(workspace, db))) return;
  await db.delete(executionWorkspaces).where(and(
    eq(executionWorkspaces.id, workspace.id),
    eq(executionWorkspaces.companyId, workspace.companyId),
  ));
}
