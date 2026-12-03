import { issueWorkProducts } from "@paperclipai/db";

export const NON_DELIVERING_WORK_PRODUCT_STATUSES = new Set(["closed", "failed", "archived"]);

const WORK_PRODUCT_EXTERNAL_ID_PR = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]*)$/;
const WORK_PRODUCT_URL_PR = /^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/*$/i;
const WORK_PRODUCT_REPOSITORY = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

type WorkProductRow = typeof issueWorkProducts.$inferSelect;
type WorkProductPatch = Partial<typeof issueWorkProducts.$inferInsert>;
type WorkProductLinkFields = Pick<WorkProductRow, "provider" | "status" | "externalId" | "url" | "metadata">;

export type WorkProductLinkAuthor = Pick<WorkProductRow, "authorType" | "authorUserId" | "authorAgentId">;

export const SYSTEM_WORK_PRODUCT_WRITER: WorkProductLinkAuthor = {
  authorType: null,
  authorUserId: null,
  authorAgentId: null,
};

export function pullRequestKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

/** A forge host as WHATWG URL parsing lowercases it, with www.github.com as github.com. */
export function forgeHostKey(host: string): string {
  return host === "www.github.com" ? "github.com" : host;
}

/** The forge host key of a work product's URL, or null when the URL cannot be parsed. */
function workProductUrlHost(url: string): string | null {
  try {
    return forgeHostKey(new URL(url).hostname);
  } catch {
    return null;
  }
}

/**
 * The pull requests a `pull_request` work product links, by external id, URL, or
 * repository and PR number. A row with a closed, failed or archived status links
 * nothing.
 *
 * SUP-25791: a work product links a PR on the repository's forge host only. A
 * work product from another provider, or whose URL cannot be parsed, links
 * nothing. A null `host` means the row has no URL, so it names no forge host.
 */
export function workProductPullRequestLinks(row: WorkProductLinkFields): { host: string | null; key: string }[] {
  if (NON_DELIVERING_WORK_PRODUCT_STATUSES.has(row.status)) return [];
  if (row.provider.toLowerCase() !== "github") return [];
  const host = row.url ? workProductUrlHost(row.url) : null;
  if (row.url && host === null) return [];
  const keys: string[] = [];
  const metadata = row.metadata ?? {};
  const repository = typeof metadata.repository === "string" ? WORK_PRODUCT_REPOSITORY.exec(metadata.repository) : null;
  const prNumber = metadata.prNumber;
  if (repository && typeof prNumber === "number" && Number.isSafeInteger(prNumber) && prNumber > 0) {
    keys.push(pullRequestKey(repository[1]!, repository[2]!, prNumber));
  }
  for (const match of [WORK_PRODUCT_EXTERNAL_ID_PR.exec(row.externalId ?? ""), WORK_PRODUCT_URL_PR.exec(row.url ?? "")]) {
    if (match) keys.push(pullRequestKey(match[1]!, match[2]!, Number(match[3])));
  }
  return keys.map((key) => ({ host, key }));
}

export function workProductLinkAuthorPatch(
  existing: WorkProductRow,
  patch: WorkProductPatch,
  writer: WorkProductLinkAuthor,
): WorkProductLinkAuthor | Record<string, never> {
  const next = {
    ...existing,
    ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
  } as WorkProductRow;
  if (next.type !== "pull_request") return {};
  const before = existing.type === "pull_request" ? workProductPullRequestLinks(existing) : [];
  const addsLink = workProductPullRequestLinks(next).some(
    (link) => !before.some((old) => old.key === link.key && (old.host === null || old.host === link.host)),
  );
  return addsLink ? writer : {};
}
