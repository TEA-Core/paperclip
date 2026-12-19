import os from "node:os";
import path from "node:path";
import { realpath } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { executionWorkspaces, type Db } from "@paperclipai/db";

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

/** Both the runtime-created marker and a path inside the summary temp namespace. */
export async function summaryNonGitReclaimAllowed(workspace: {
  providerType?: string | null;
  metadata?: Record<string, unknown> | null;
  cwd?: string | null;
}): Promise<boolean> {
  if (workspace.providerType != null && workspace.providerType !== "local_fs") return false;
  if (workspace.metadata?.[SUMMARY_NONGIT_CREATED_BY_RUNTIME] !== true) return false;
  if (workspace.metadata?.[SUMMARY_NONGIT_METADATA_KEY] !== true) return false;
  return typeof workspace.cwd === "string" && await isRealSummaryNonGitWorkspacePath(workspace.cwd);
}

/** Deletes the workspace row after runtime cleanup removed its directory. */
export async function deleteReclaimedSummaryWorkspaceRow(
  db: Db,
  workspace: { id: string; companyId: string; providerType?: string | null; metadata?: Record<string, unknown> | null; cwd?: string | null },
): Promise<void> {
  if (!(await summaryNonGitReclaimAllowed(workspace))) return;
  await db.delete(executionWorkspaces).where(and(
    eq(executionWorkspaces.id, workspace.id),
    eq(executionWorkspaces.companyId, workspace.companyId),
  ));
}
