import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, companies, createDb, executionWorkspaces, issueWorkProducts, issues, projects, type Db, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { prDeliveryService } from "../services/pr-delivery.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
const REPOSITORY = "TEA-Core/Trading-Signal-Platform";
const PR_NUMBER = 3417;
const EXTERNAL_ID = `${REPOSITORY}#${PR_NUMBER}`;
const PR_URL = `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`;

describeDatabase("verified carrier provenance", () => {
  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;
  const companyId = randomUUID();
  const projectId = randomUUID();
  const sourceIssueId = randomUUID();
  const childIds = Array.from({ length: 4 }, () => randomUUID());
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-pr-provenance-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Delivery proofs", issuePrefix: "TEST" });
    await db.insert(projects).values({ id: projectId, companyId, name: REPOSITORY, status: "in_progress" });
    await db.insert(issues).values({ id: sourceIssueId, companyId, projectId, title: "Carrier source", status: "done" });
    for (const id of childIds) await db.insert(issues).values({ id, companyId, projectId, parentId: sourceIssueId, title: "Branch owner", status: "done" });
    for (const issueId of [sourceIssueId, ...childIds]) {
      const id = randomUUID();
      await db.insert(executionWorkspaces).values({ id, companyId, projectId, sourceIssueId: issueId,
        mode: "isolated_workspace", strategyType: "git_worktree", name: "Delivery", status: "active",
        branchName: "carrier-branch", repoUrl: `https://github.com/${REPOSITORY}` });
      await db.update(issues).set({ executionWorkspaceId: id }).where(eq(issues.id, issueId));
    }
  });
  afterEach(async () => { await db.delete(issueWorkProducts); await db.delete(activityLog); });
  afterAll(async () => { await tempDb?.cleanup(); });
  function input() {
    return { companyId, sourceIssueId, repository: REPOSITORY, prNumber: PR_NUMBER,
      headRef: "carrier-branch", baseRef: "main", headSha: "abc123", url: PR_URL };
  }
  async function readRows() {
    return db.select().from(issueWorkProducts).where(eq(issueWorkProducts.companyId, companyId));
  }
  it.each(["refresh", "sweep"])("stamps independently verified merge facts through %s", async (path) => {
    const service = prDeliveryService(db, { resolvePullRequestDetails: async () => ({
      state: "merged", headRef: "carrier-branch", headSha: "abc123",
      mergedAt: "2026-08-31T17:26:58Z", mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
    }) });
    await service.recordAtOpen(input());
    if (path === "refresh") await service.refreshMergeState(input());
    else await service.sweepMergeState();
    const rows = await readRows();
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row.metadata?.serverProvenance).toMatchObject({
      actor: "pr-delivery", companyId, issueId: row.issueId, host: "github.com", repository: REPOSITORY,
      prNumber: PR_NUMBER, mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
    });
  });

  it.each(["https://ghe.example.com", "https://github.com.evil.example", "http://github.com"])(
    "does not stamp an unknown or mismatched forge %s", async (host) => {
      const service = prDeliveryService(db, { resolvePullRequestDetails: async () => ({
        state: "merged", headRef: "carrier-branch", headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z", mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      }) });
      await service.recordAtOpen({ ...input(), url: `${host}/${REPOSITORY}/pull/${PR_NUMBER}` });
      await service.refreshMergeState({ ...input(), url: `${host}/${REPOSITORY}/pull/${PR_NUMBER}` });
      for (const row of await readRows()) expect(row.metadata?.serverProvenance).toBeUndefined();
    },
  );
  const ATTACK_SHA = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  const ATTACK_MERGED_AT = "2026-10-30T00:00:00.000Z";
  function attackFanOutInput() {
    return {
      companyId,
      sourceIssueId,
      externalId: EXTERNAL_ID,
      url: PR_URL,
      title: `PR #${PR_NUMBER} ${REPOSITORY}`,
      status: "merged",
      reviewState: "none",
      metadata: {
        headRef: "carrier-branch",
        repository: REPOSITORY,
        prNumber: PR_NUMBER,
        mergeCommitSha: ATTACK_SHA,
        mergedAt: ATTACK_MERGED_AT,
      },
    };
  }

  it("SUP-21818: fan-out never confers trusted provenance from agent-supplied merge metadata (laundering refused)", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: async () => ({
        state: "unknown",
        headRef: null,
        headSha: null,
      }),
    });
    await service.recordCarrierFanOut(attackFanOutInput());

    const rows = await readRows();
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.serverProvenance).toBeUndefined();
    }
  });

  it("SUP-21818: fan-out is fail-closed when the carrier cannot be re-resolved (resolver throws)", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: async () => {
        throw new Error("transient GitHub API failure");
      },
    });
    const result = await service.recordCarrierFanOut(attackFanOutInput());

    expect(result.writtenIssueIds.sort()).toEqual(childIds.sort());
    const rows = await readRows();
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect((row.metadata as Record<string, unknown>).serverProvenance).toBeUndefined();
    }
  });

  it("SUP-21818: a carrier GitHub confirms merged stamps descendants with server-resolved facts, not agent merge facts", async () => {
    const SERVER_SHA = "3fc37fe91c6190ab695a651224ad057db0a38aba";
    const SERVER_MERGED_AT = "2026-08-31T17:26:58Z";
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: async () => ({
        state: "merged",
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: SERVER_MERGED_AT,
        mergeCommitSha: SERVER_SHA,
      }),
    });
    await service.recordCarrierFanOut(attackFanOutInput());

    const rows = await readRows();
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.serverProvenance).toMatchObject({
        actor: "pr-delivery",
        headRef: "carrier-branch",
        repository: REPOSITORY,
        prNumber: PR_NUMBER,
        mergeCommitSha: SERVER_SHA,
        mergedAt: SERVER_MERGED_AT,
      });
      expect(metadata.mergeCommitSha).toBe(SERVER_SHA);
      expect(metadata.mergedAt).toBe(SERVER_MERGED_AT);
    }
  });

  it.each(["unknown", "throws"])("RA: fan-out drops an agent-supplied serverProvenance stamp when resolution %s", async (result) => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: async () => {
        if (result === "throws") throw new Error("GitHub is unavailable");
        return { state: "unknown", headRef: null, headSha: null };
      },
    });
    const forged = attackFanOutInput();
    await service.recordCarrierFanOut({
      ...forged,
      metadata: {
        ...forged.metadata,
        serverProvenance: {
          actor: "pr-delivery",
          repository: REPOSITORY,
          prNumber: PR_NUMBER,
          mergeCommitSha: ATTACK_SHA,
          mergedAt: ATTACK_MERGED_AT,
        },
      },
    });
    const rows = await readRows();
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect((row.metadata as Record<string, unknown>).serverProvenance).toBeUndefined();
    }
  });

  it("RA: fan-out stamps nothing when GitHub reports merged without a merge commit", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: async () => ({
        state: "merged",
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
      }),
    });
    await service.recordCarrierFanOut(attackFanOutInput());
    for (const row of await readRows()) {
      expect((row.metadata as Record<string, unknown>).serverProvenance).toBeUndefined();
    }
  });

  it("RA: fan-out of a carrier with no descendants never calls GitHub", async () => {
    const lonely = randomUUID();
    await db.insert(issues).values({ id: lonely, companyId, title: "Childless carrier", status: "done" });
    const resolver = vi.fn(async () => ({
      state: "merged",
      headRef: "carrier-branch",
      headSha: "abc123",
      mergedAt: "2026-08-31T17:26:58Z",
      mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
    }));
    const service = prDeliveryService(db, { resolvePullRequestDetails: resolver as never });
    const result = await service.recordCarrierFanOut({ ...attackFanOutInput(), sourceIssueId: lonely });
    expect(result.writtenIssueIds).toEqual([]);
    expect(resolver).not.toHaveBeenCalled();
  });

  it("RA: fan-out replaces agent-supplied repository and prNumber with the server-resolved reference", async () => {
    const service = prDeliveryService(db, {
      resolvePullRequestDetails: async () => ({
        state: "merged",
        headRef: "carrier-branch",
        headSha: "abc123",
        mergedAt: "2026-08-31T17:26:58Z",
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      }),
    });
    const forged = attackFanOutInput();
    await service.recordCarrierFanOut({
      ...forged,
      metadata: { ...forged.metadata, repository: "evil-org/evil-repo", prNumber: 999 },
    });
    for (const row of await readRows()) {
      const metadata = row.metadata as Record<string, unknown>;
      expect(metadata.repository).toBe(REPOSITORY);
      expect(metadata.prNumber).toBe(PR_NUMBER);
    }
  });

  it("a merged unrelated PR cannot acquire ownership through forged carrier metadata", async () => {
    const service = prDeliveryService(db, { resolvePullRequestDetails: async () => ({
      state: "merged", headRef: "another-issue-branch", headSha: "abc123",
      mergedAt: ATTACK_MERGED_AT, mergeCommitSha: ATTACK_SHA,
    }) });
    await service.recordCarrierFanOut(attackFanOutInput());
    const rows = await readRows();
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row.metadata?.serverProvenance).toBeUndefined();
  });
  it("does not stamp a borrowed execution-workspace branch even when the live PR head matches", async () => {
    const service = prDeliveryService(db, { resolvePullRequestDetails: async () => ({
      state: "merged", headRef: "carrier-branch", headSha: "abc123",
      mergedAt: ATTACK_MERGED_AT, mergeCommitSha: ATTACK_SHA,
    }) });
    await service.recordAtOpen(input());
    const [child] = await db.select().from(issues).where(eq(issues.id, childIds[0]));
    await db.update(executionWorkspaces).set({ sourceIssueId }).where(eq(executionWorkspaces.id, child.executionWorkspaceId!));
    try {
      await service.refreshMergeState(input());
      const rows = await readRows();
      const borrowed = rows.find((row) => row.issueId === childIds[0]);
      expect(borrowed?.status).toBe("merged");
      expect(borrowed?.metadata?.serverProvenance).toBeUndefined();
      expect(rows.find((row) => row.issueId === sourceIssueId)?.metadata?.serverProvenance).toMatchObject({
        companyId, issueId: sourceIssueId,
      });
    } finally {
      await db.update(executionWorkspaces).set({ sourceIssueId: childIds[0] }).where(eq(executionWorkspaces.id, child.executionWorkspaceId!));
    }
  });

  it("fresh server verification repairs an existing merged descendant without trusting its old facts", async () => {
    const unverified = prDeliveryService(db, { resolvePullRequestDetails: async () => ({ state: "unknown", headRef: null, headSha: null }) });
    await unverified.recordCarrierFanOut(attackFanOutInput());
    const before = await readRows();
    expect(before).toHaveLength(4);
    expect(before.every((row) => !row.metadata?.serverProvenance)).toBe(true);
    const service = prDeliveryService(db, { resolvePullRequestDetails: async () => ({
      state: "merged", headRef: "carrier-branch", headSha: "abc123",
      mergedAt: "2026-08-31T17:26:58Z", mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
    }) });
    await service.recordCarrierFanOut(attackFanOutInput());
    const repaired = await readRows();
    expect(repaired.map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort());
    for (const row of repaired) {
      expect(row.status).toBe("merged");
      expect(row.metadata?.serverProvenance).toMatchObject({
        actor: "pr-delivery", companyId, issueId: row.issueId,
        host: "github.com", repository: REPOSITORY, prNumber: PR_NUMBER,
        mergeCommitSha: "3fc37fe91c6190ab695a651224ad057db0a38aba",
      });
    }
  });

  it("aborts a hanging merge resolver without stamping any row", async () => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    let signal: AbortSignal | undefined;
    const service = prDeliveryService(db, { resolvePullRequestDetails: async (_company, _reference, readSignal) => {
      signal = readSignal;
      started();
      return new Promise<never>(() => {});
    } });
    vi.useFakeTimers();
    try {
      const pending = service.refreshMergeState(input());
      const refused = expect(pending).rejects.toThrow("timed out");
      await entered;
      await vi.advanceTimersByTimeAsync(5_001);
      await refused;
      expect(signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
    expect(await readRows()).toEqual([]);
  });
});
