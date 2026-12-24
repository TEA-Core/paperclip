import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, ne } from "drizzle-orm";
import {
  activityLog,
  companies,
  createDb,
  executionWorkspaces,
  issueWorkProducts,
  issues,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { prDeliveryService } from "../services/pr-delivery.js";
import { prDeliverySignature } from "../routes/issues.js";

describe("prDeliverySignature (unit)", () => {
  it("returns null for non-pull_request types", () => {
    expect(prDeliverySignature({ type: "artifact", url: "https://github.com/o/r/pull/1", metadata: {} })).toBeNull();
  });

  it("resolves both from metadata when they form a complete valid pair", () => {
    const result = prDeliverySignature({
      type: "pull_request",
      url: "https://github.com/other/repo/pull/999",
      metadata: { repository: "TEA-Core/paperclip", prNumber: 438 },
    });
    expect(result).toEqual({ repository: "TEA-Core/paperclip", prNumber: 438, externalId: "TEA-Core/paperclip#438" });
  });

  it("resolves both from URL when metadata is a mixed source (repository valid, prNumber absent)", () => {
    const result = prDeliverySignature({
      type: "pull_request",
      url: "https://github.com/TEA-Core/Trading-Signal-Platform/pull/3417",
      metadata: { repository: "TEA-Core/paperclip" },
    });
    expect(result).toEqual({ repository: "TEA-Core/Trading-Signal-Platform", prNumber: 3417, externalId: "TEA-Core/Trading-Signal-Platform#3417" });
  });

  it("resolves both from URL when metadata is a mixed source (prNumber valid, repository absent)", () => {
    const result = prDeliverySignature({
      type: "pull_request",
      url: "https://github.com/TEA-Core/Trading-Signal-Platform/pull/3417",
      metadata: { prNumber: 999 },
    });
    expect(result).toEqual({ repository: "TEA-Core/Trading-Signal-Platform", prNumber: 3417, externalId: "TEA-Core/Trading-Signal-Platform#3417" });
  });

  it("resolves both from URL when metadata has no valid fields", () => {
    const result = prDeliverySignature({
      type: "pull_request",
      url: "https://github.com/TEA-Core/paperclip/pull/438",
      metadata: { foo: "bar" },
    });
    expect(result).toEqual({ repository: "TEA-Core/paperclip", prNumber: 438, externalId: "TEA-Core/paperclip#438" });
  });

  it("returns null when neither metadata nor URL yields a complete pair", () => {
    expect(
      prDeliverySignature({
        type: "pull_request",
        url: "https://example.com/not-a-github-url",
        metadata: { repository: "only/repo" },
      }),
    ).toBeNull();
  });

  it("returns null when metadata pair is incomplete and URL is null", () => {
    expect(
      prDeliverySignature({
        type: "pull_request",
        url: null,
        metadata: { repository: "TEA-Core/paperclip" },
      }),
    ).toBeNull();
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres PR-delivery tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const REPOSITORY = "TEA-Core/Trading-Signal-Platform";
const PR_NUMBER = 3417;
const EXTERNAL_ID = `${REPOSITORY}#${PR_NUMBER}`;
const PR_URL = `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`;

describeEmbeddedPostgres("prDeliveryService", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let projectId!: string;
  let sourceIssueId!: string;
  let childIds!: string[];
  let sharedExecutionWorkspaceId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-pr-delivery-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Carrier Co",
      issuePrefix: "SUP",
      requireBoardApprovalForNewAgents: false,
    });
    projectId = randomUUID();
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: REPOSITORY,
      status: "in_progress",
    });

    sourceIssueId = randomUUID();
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      title: "Carrier source",
      status: "done",
    });
    childIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const childId of childIds) {
      await db.insert(issues).values({
        id: childId,
        companyId,
        projectId,
        title: "Carrier child",
        status: "done",
        parentId: sourceIssueId,
      });
    }
    const [sharedWorkspace] = await db
      .insert(executionWorkspaces)
      .values({
        id: randomUUID(),
        companyId,
        projectId,
        mode: "shared_workspace",
        strategyType: "git_worktree",
        name: "carrier-workspace",
        status: "active",
        branchName: "carrier-branch",
        repoUrl: `https://github.com/${REPOSITORY}`,
        sourceIssueId,
      })
      .returning();
    sharedExecutionWorkspaceId = sharedWorkspace!.id;
    await db
      .update(issues)
      .set({ executionWorkspaceId: sharedExecutionWorkspaceId })
      .where(eq(issues.companyId, companyId));
  }, 20_000);

  afterEach(async () => {
    await db
      .update(issues)
      .set({ executionWorkspaceId: sharedExecutionWorkspaceId, status: "done" })
      .where(eq(issues.companyId, companyId));
    await db
      .delete(executionWorkspaces)
      .where(
        and(
          eq(executionWorkspaces.companyId, companyId),
          ne(executionWorkspaces.id, sharedExecutionWorkspaceId),
        ),
      );
    await db.delete(issueWorkProducts);
    await db.delete(activityLog);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function input() {
    return {
      companyId,
      sourceIssueId,
      repository: REPOSITORY,
      prNumber: PR_NUMBER,
      headRef: "carrier-branch",
      baseRef: "main",
      headSha: "abc123",
      url: PR_URL,
    };
  }

  async function readRows() {
    return db
      .select()
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, companyId),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      );
  }

  async function readActivity() {
    return db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
  }

  async function assignOwnedWorkspace(issueId: string) {
    const [workspace] = await db
      .insert(executionWorkspaces)
      .values({
        id: randomUUID(),
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "child-workspace",
        status: "active",
        branchName: "carrier-branch",
        repoUrl: `https://github.com/${REPOSITORY}`,
        sourceIssueId: issueId,
      })
      .returning();
    await db
      .update(issues)
      .set({ executionWorkspaceId: workspace!.id })
      .where(eq(issues.id, issueId));
  }

  it("records a ready_for_review row only on the issue owning the PR branch at PR-open", async () => {
    const service = prDeliveryService(db);
    const result = await service.recordAtOpen(input());

    expect(result.writtenIssueIds).toEqual([sourceIssueId]);
    expect(result.status).toBe("ready_for_review");
    expect(result.metadata).toMatchObject({
      prNumber: PR_NUMBER,
      repository: REPOSITORY,
      headRef: "carrier-branch",
      baseRef: "main",
      headSha: "abc123",
    });

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.issueId).toBe(sourceIssueId);
    expect(rows.some((row) => childIds.includes(row.issueId))).toBe(false);
    for (const row of rows) {
      expect(row.status).toBe("ready_for_review");
      expect(row.provider).toBe("github");
      expect(row.externalId).toBe(EXTERNAL_ID);
      expect(row.url).toBe(PR_URL);
      expect((row.metadata as Record<string, unknown>).prNumber).toBe(PR_NUMBER);
      expect((row.metadata as Record<string, unknown>).repository).toBe(REPOSITORY);
    }
  });

  it("recordAtOpen excludes live descendants borrowing the carrier owner's branch", async () => {
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.companyId, companyId));
    const service = prDeliveryService(db);

    const result = await service.recordAtOpen(input());

    expect(result.writtenIssueIds).toEqual([sourceIssueId]);
    const rows = await readRows();
    expect(rows.map((row) => row.issueId)).toEqual([sourceIssueId]);
    expect(rows.some((row) => childIds.includes(row.issueId))).toBe(false);
  });

  it.each([
    ["keeps the board author when re-recording the same open PR", "ready_for_review", "user"],
    ["clears the board author when re-recording revives a closed link", "closed", null],
  ])("recordAtOpen %s (SUP-25804)", async (_label, status, authorType) => {
    const service = prDeliveryService(db);
    await service.recordAtOpen(input());
    await db.update(issueWorkProducts).set({ status, authorType: "user", authorUserId: "board-user" });

    await service.recordAtOpen(input());

    expect(await readRows()).toMatchObject([{ status: "ready_for_review", authorType }]);
  });

  it("is idempotent: re-recording does not create duplicate rows", async () => {
    const service = prDeliveryService(db);
    await service.recordAtOpen(input());
    await service.recordAtOpen(input());

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(new Set(rows.map((row) => row.issueId)).size).toBe(1);
  });

  it("refresh stamps every row merged with mergedAt + mergeCommitSha sourced from GitHub", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      })),
    });
    await service.recordAtOpen(input());

    const refreshed = await service.refreshMergeState(input());
    expect(refreshed.merged).toBe(true);
    expect(refreshed.mergedAt).toBe("2026-08-31T17:26:58Z");
    expect(refreshed.mergeCommitSha).toBe("3fc37fe91c6190ab695a651224ad057db0a38aba");

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.status).toBe("merged");
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.mergedAt).toBe("2026-08-31T17:26:58Z");
      expect(metadata.mergeCommitSha).toBe("3fc37fe91c6190ab695a651224ad057db0a38aba");
      // open-time metadata is preserved alongside the merge stamp
      expect(metadata.prNumber).toBe(PR_NUMBER);
      expect(metadata.headRef).toBe("carrier-branch");
    }
  });

  it("refresh records delivered net LOC plus raw additions/deletions when the snapshot carries them", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
        additions: 320,
        deletions: 140,
      })),
    });
    await service.recordAtOpen(input());
    await service.refreshMergeState(input());

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.status).toBe("merged");
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.additions).toBe(320);
      expect(metadata.deletions).toBe(140);
      expect(metadata.deliveredNetLoc).toBe(180);
    }
  });

  it("refresh records no LOC when the snapshot lacks additions/deletions (never a 0)", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      })),
    });
    await service.recordAtOpen(input());
    await service.refreshMergeState(input());

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.status).toBe("merged");
      const metadata = row.metadata as Record<string, unknown>;
      // A missing measurement is recorded as absent, not as a bogus 0.
      expect(metadata.additions).toBeUndefined();
      expect(metadata.deletions).toBeUndefined();
      expect(metadata.deliveredNetLoc).toBeUndefined();
      // The merge marker is still stamped: only the LOC measurement is absent.
      expect(metadata.mergedAt).toBe("2026-08-31T17:26:58Z");
      expect(metadata.mergeCommitSha).toBe("3fc37fe91c6190ab695a651224ad057db0a38aba");
    }
  });

  it("refresh records a genuine zero-diff as deliveredNetLoc 0, distinct from absent", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
        additions: 0,
        deletions: 0,
      })),
    });
    await service.recordAtOpen(input());
    await service.refreshMergeState(input());

    const rows = await readRows();
    for (const row of rows) {
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.additions).toBe(0);
      expect(metadata.deletions).toBe(0);
      expect(metadata.deliveredNetLoc).toBe(0);
    }
  });

  it("never merges an open PR: rows stay ready_for_review with no mergedAt", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "open" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
      })),
    });
    await service.recordAtOpen(input());

    const refreshed = await service.refreshMergeState(input());
    expect(refreshed.merged).toBe(false);
    expect(refreshed.mergedAt).toBeNull();

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.status).toBe("ready_for_review");
      expect((row.metadata as Record<string, unknown>).mergedAt).toBeUndefined();
      expect((row.metadata as Record<string, unknown>).mergeCommitSha).toBeUndefined();
    }
  });

  it("refresh is a no-op for issues that never recorded a delivery row", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      })),
    });
    // No recordAtOpen first: refresh must not fabricate rows.
    const refreshed = await service.refreshMergeState(input());
    expect(refreshed.merged).toBe(true);
    expect(refreshed.rows.every((row) => row.found === false)).toBe(true);
    expect(await readRows()).toHaveLength(0);
  });

  it("recordCarrierFanOut does not write onto descendants that do not own the head ref", async () => {
    const service = prDeliveryService(db);
    const result = await service.recordCarrierFanOut({
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "carrier-branch" },
    });

    expect(result.writtenIssueIds).toEqual([]);
    expect(await readRows()).toHaveLength(0);
  });

  it("recordCarrierFanOut excludes live descendants borrowing the carrier owner's branch", async () => {
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.companyId, companyId));
    const service = prDeliveryService(db);

    const result = await service.recordCarrierFanOut({
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "carrier-branch" },
    });

    expect(result.writtenIssueIds).toEqual([]);
    expect(await readRows()).toHaveLength(0);
  });

  it("does not write either fan-out path when the legitimate branch differs from the head ref", async () => {
    const ownerIssueId = childIds[0]!;
    await assignOwnedWorkspace(ownerIssueId);
    const service = prDeliveryService(db);

    const atOpen = await service.recordAtOpen({ ...input(), headRef: "different-branch" });
    expect(atOpen.writtenIssueIds).toEqual([]);

    const fanOut = await service.recordCarrierFanOut({
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "different-branch" },
    });
    expect(fanOut.writtenIssueIds).toEqual([]);
    expect(await readRows()).toHaveLength(0);
  });

  it("recordCarrierFanOut writes only a descendant that owns the recorded head ref", async () => {
    const ownerIssueId = childIds[0]!;
    await assignOwnedWorkspace(ownerIssueId);

    const service = prDeliveryService(db);
    const result = await service.recordCarrierFanOut({
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "carrier-branch" },
    });

    expect(result.writtenIssueIds).toEqual([ownerIssueId]);
    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.issueId).toBe(ownerIssueId);
    expect(rows[0]!.externalId).toBe(EXTERNAL_ID);
    expect(rows[0]!.status).toBe("ready_for_review");
    expect(rows[0]!.isPrimary).toBe(false);
    expect(rows[0]!.url).toBe(PR_URL);
  });

  it("removes stale provenance from a merged descendant when the resolver cannot confirm the PR", async () => {
    const ownerIssueId = childIds[0]!;
    await assignOwnedWorkspace(ownerIssueId);
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId: ownerIssueId,
      type: "pull_request",
      provider: "github",
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "merged",
      isPrimary: false,
      metadata: {
        repository: REPOSITORY,
        prNumber: PR_NUMBER,
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "deadbeef",
        headRef: "carrier-branch",
        serverProvenance: {
          actor: "pr-delivery",
          repository: REPOSITORY,
          prNumber: PR_NUMBER,
          mergedAt: "2026-08-31T17:26:58Z",
          mergeCommitSha: "deadbeef",
        },
      },
    });
    const resolvePullRequestDetails = vi.fn(async () => ({ state: "unknown" as const }));
    const service = prDeliveryService(db, { resolvePullRequestDetails });

    await service.recordCarrierFanOut({
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "carrier-branch" },
    });

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("merged");
    expect((rows[0]!.metadata as Record<string, unknown>).serverProvenance).toBeUndefined();
    expect(resolvePullRequestDetails).toHaveBeenCalledTimes(1);
  });

  it("recordCarrierFanOut is idempotent on the owning descendant", async () => {
    const ownerIssueId = childIds[0]!;
    await assignOwnedWorkspace(ownerIssueId);

    const service = prDeliveryService(db);
    const fanIn = {
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "carrier-branch" },
    };
    await service.recordCarrierFanOut(fanIn);
    await service.recordCarrierFanOut(fanIn);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.issueId).toBe(ownerIssueId);
  });

  it("sweepMergeState flips every delivery row to merged with mergedAt + mergeCommitSha", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      })),
    });
    await service.recordAtOpen(input());
    expect((await readRows()).every((row) => row.status === "ready_for_review")).toBe(true);

    const swept = await service.sweepMergeState();
    expect(swept.checked).toBe(1);
    expect(swept.flipped).toBe(1);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.status).toBe("merged");
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.mergedAt).toBe("2026-08-31T17:26:58Z");
      expect(metadata.mergeCommitSha).toBe("3fc37fe91c6190ab695a651224ad057db0a38aba");
      expect(metadata.prNumber).toBe(PR_NUMBER);
      expect(metadata.mergeStateCheckedAt).toBeTruthy();
    }
  });

  it("sweepMergeState records delivered net LOC when the snapshot carries it", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
        additions: 250,
        deletions: 90,
      })),
    });
    await service.recordAtOpen(input());
    const swept = await service.sweepMergeState();
    expect(swept.flipped).toBe(1);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.status).toBe("merged");
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.additions).toBe(250);
      expect(metadata.deletions).toBe(90);
      expect(metadata.deliveredNetLoc).toBe(160);
    }
  });

  it("sweepMergeState never merges an open PR and stamps a cooldown marker", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "open" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
      })),
    });
    await service.recordAtOpen(input());

    const swept = await service.sweepMergeState();
    expect(swept.flipped).toBe(0);

    const rows = await readRows();
    expect(rows).toHaveLength(1);
    for (const row of rows) {
      expect(row.status).toBe("ready_for_review");
      expect((row.metadata as Record<string, unknown>).mergeStateCheckedAt).toBeTruthy();
      expect((row.metadata as Record<string, unknown>).mergedAt).toBeUndefined();
    }
  });

  it("sweepMergeState honors the cooldown: a just-checked row is not re-resolved", async () => {
    const resolve = vi.fn(async () => ({
      state: "open" as const,
      headRef: "carrier-branch",
      headSha: "abc123",
    }));
    const service = prDeliveryService(db, { resolvePullRequestDetails: resolve });
    await service.recordAtOpen(input());

    expect((await service.sweepMergeState()).checked).toBe(1);
    // Within the 5-minute cooldown window the same rows are skipped; the live
    // resolver is not called again.
    expect((await service.sweepMergeState()).checked).toBe(0);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("recordAtOpen + recordCarrierFanOut never downgrade a merged row on re-delivery", async () => {
    await assignOwnedWorkspace(childIds[0]!);
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      })),
    });
    await service.recordAtOpen(input());
    await service.refreshMergeState(input());

    // Simulate a re-delivery: the live route re-records the open row on the
    // source and the fan-out re-mirrors it onto the owning descendant.
    await service.recordAtOpen(input());
    await service.recordCarrierFanOut({
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "carrier-branch" },
    });

    const rows = await readRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // A recorded merge must stay merged; the merge marker is not clobbered
      // by the open-time reset (the false-`unknown` this card prevents).
      expect(row.status).toBe("merged");
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.mergedAt).toBe("2026-08-31T17:26:58Z");
      expect(metadata.mergeCommitSha).toBe("3fc37fe91c6190ab695a651224ad057db0a38aba");
    }
  });

  it("sweepMergeState continues past a row whose resolver throws", async () => {
    let threwOnce = false;
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => {
        if (!threwOnce) {
          threwOnce = true;
          throw new Error("transient GitHub API failure");
        }
        return {
          state: "merged" as const,
          headRef: "carrier-branch",
          headSha: "abc123",
          mergedAt: "2026-08-31T17:26:58Z",
          mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
        };
      }),
    });
    await assignOwnedWorkspace(childIds[0]!);
    await service.recordAtOpen(input());

    const swept = await service.sweepMergeState();
    // One row's resolution threw and was caught; the remaining row still
    // flipped — the failure did not abort the sweep and strand later rows.
    expect(swept.checked).toBe(2);
    expect(swept.flipped).toBe(1);

    const rows = await readRows();
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.status === "merged")).toHaveLength(1);
    expect(rows.filter((row) => row.status === "ready_for_review")).toHaveLength(1);
    // pr-delivery-sweep-catch-no-cooldown-stamp: the row whose resolver threw
    // must still carry the cooldown marker, so it cools down instead of being
    // re-selected every tick under NULLS FIRST.
    const failedRow = rows.find((row) => row.status === "ready_for_review")!;
    expect((failedRow.metadata as Record<string, unknown>).mergeStateCheckedAt).toBeTruthy();
  });

  it("carrier fan-out is scoped to the source issue's company", async () => {
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: "Other Co",
      issuePrefix: "OTH",
      requireBoardApprovalForNewAgents: false,
    });
    // A descendant whose parent is the carrier source but that lives in a
    // different company: it must NOT be part of the fan-out tree.
    const outsiderId = randomUUID();
    await db.insert(issues).values({
      id: outsiderId,
      companyId: otherCompanyId,
      title: "Outsider child",
      status: "done",
      parentId: sourceIssueId,
    });

    const service = prDeliveryService(db);
    const tree = await service.listCarrierIssueIds(companyId, sourceIssueId);
    expect(tree).not.toContain(outsiderId);
    expect(tree.sort()).toEqual([sourceIssueId, ...childIds].sort());

    await service.recordAtOpen(input());
    // Only the branch owner carries the row; the outsider got none.
    const all = await db
      .select()
      .from(issueWorkProducts)
      .where(eq(issueWorkProducts.externalId, EXTERNAL_ID));
    expect(all).toHaveLength(1);
    expect(all.every((row) => row.companyId === companyId)).toBe(true);
  });

  it("logs a created activity entry only for the branch owner at PR-open", async () => {
    const service = prDeliveryService(db);
    await service.recordAtOpen(input());

    const activity = await readActivity();
    expect(activity).toHaveLength(1);
    for (const entry of activity) {
      expect(entry.action).toBe("issue.work_product_created");
      expect(entry.entityType).toBe("issue");
      expect(entry.actorType).toBe("system");
      const details = entry.details as Record<string, unknown>;
      expect(details.type).toBe("pull_request");
      expect(details.externalId).toBe(EXTERNAL_ID);
      expect(details.status).toBe("ready_for_review");
      expect(details.workProductId).toBeTruthy();
    }
    expect(activity.map((entry) => entry.entityId)).toEqual([sourceIssueId]);
  });

  it("logs a created activity entry only for the owning descendant in the carrier fan-out", async () => {
    const ownerIssueId = childIds[0]!;
    await assignOwnedWorkspace(ownerIssueId);
    const service = prDeliveryService(db);
    await service.recordCarrierFanOut({
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "ready_for_review",
      reviewState: "none",
      metadata: { prNumber: PR_NUMBER, repository: REPOSITORY, headRef: "carrier-branch" },
    });

    const activity = await readActivity();
    expect(activity).toHaveLength(1);
    for (const entry of activity) {
      expect(entry.action).toBe("issue.work_product_created");
      expect(entry.entityId).toBe(ownerIssueId);
      const details = entry.details as Record<string, unknown>;
      expect(details.externalId).toBe(EXTERNAL_ID);
      expect(details.carrierFanOut).toBe(true);
    }
  });

  it("logs an updated activity entry when refresh flips every row to merged", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      })),
    });
    await service.recordAtOpen(input());
    await db.delete(activityLog);
    await service.refreshMergeState(input());

    const activity = await readActivity();
    expect(activity).toHaveLength(1);
    for (const entry of activity) {
      expect(entry.action).toBe("issue.work_product_updated");
      const details = entry.details as Record<string, unknown>;
      expect(details.status).toBe("merged");
      expect(details.mergedAt).toBe("2026-08-31T17:26:58Z");
      expect(details.mergeCommitSha).toBe("3fc37fe91c6190ab695a651224ad057db0a38aba");
    }
  });

  it("logs no activity when a refresh resolves the PR as open (no row mutation)", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "open" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
      })),
    });
    await service.recordAtOpen(input());
    await db.delete(activityLog);
    await service.refreshMergeState(input());

    expect(await readActivity()).toHaveLength(0);
  });

  it("logs an updated activity entry when the sweep flips a row to merged", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: vi.fn(async () => ({
        state: "merged" as const,
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      })),
    });
    await service.recordAtOpen(input());
    await db.delete(activityLog);
    const swept = await service.sweepMergeState();

    expect(swept.flipped).toBe(1);
    const activity = await readActivity();
    expect(activity).toHaveLength(1);
    for (const entry of activity) {
      expect(entry.action).toBe("issue.work_product_updated");
      expect(entry.actorType).toBe("system");
      const details = entry.details as Record<string, unknown>;
      expect(details.externalId).toBe(EXTERNAL_ID);
      expect(details.status).toBe("merged");
      expect(details.mergedAt).toBe("2026-08-31T17:26:58Z");
    }
  });
});
