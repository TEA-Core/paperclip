import { issues } from "@paperclipai/db";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  enrichWorkProductMetadataWithDiff,
  refreshPullRequestWorkProductMetadata,
  workProductDiffSummaryFromEventPayload,
  workProductService,
} from "../services/work-products.ts";
import { SYSTEM_WORK_PRODUCT_WRITER } from "../services/work-product-links.js";

function createWorkProductRow(overrides: Partial<Record<string, unknown>> = {}) {
  const now = new Date("2026-03-17T00:00:00.000Z");
  return {
    id: "work-product-1",
    companyId: "company-1",
    projectId: "project-1",
    issueId: "issue-1",
    executionWorkspaceId: null,
    runtimeServiceId: null,
    type: "pull_request",
    provider: "github",
    externalId: null,
    title: "PR 1",
    url: "https://example.com/pr/1",
    status: "open",
    reviewState: "draft",
    isPrimary: true,
    healthStatus: "unknown",
    summary: null,
    metadata: null,
    createdByRunId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function workProductReads(existing: { id: string; companyId: string; issueId: string }, issueIds: readonly string[] = [existing.issueId]) {
  return vi.fn(() => ({
    from: vi.fn((table: unknown) => {
      const rows = table === issues ? issueIds.map(id => ({ id })) : [existing];
      return {
        where: vi.fn(() => Object.assign(Promise.resolve(rows), {
          for: vi.fn(async () => rows),
          orderBy: vi.fn(() => ({ for: vi.fn(async () => rows) })),
        })),
      };
    }),
  }));
}

function retentionReads(insideTransaction: () => boolean, issueIds: readonly string[] = ["issue-1"]) {
  return vi.fn(async (query: SQL) => {
    const statement = new PgDialect().sqlToQuery(query);
    expect(insideTransaction()).toBe(true);
    expect(statement.params).toContain("company-1");
    const issueId = statement.params.find((value) => typeof value === "string" && issueIds.includes(value));
    expect(issueId).toBeDefined();
    if (statement.sql.includes("origin_kind")) return [{ id: issueId, originKind: null, originId: null }];
    if (statement.sql.includes("with recursive affected")) return [{ issueId }];
    throw new Error(`Unexpected work-product fixture query: ${statement.sql}`);
  });
}

describe("workProductService", () => {
  it("extracts runner totals and enriches work-product metadata", () => {
    const summary = workProductDiffSummaryFromEventPayload({
      schema: "paperclip.workspace.diff.v1",
      totals: { files: 3, additions: 17, deletions: 5 },
    });

    expect(summary).toEqual({ changedFiles: 3, additions: 17, deletions: 5 });
    expect(enrichWorkProductMetadataWithDiff({ repo: "paperclipai/paperclip" }, summary)).toEqual({
      repo: "paperclipai/paperclip",
      changedFiles: 3,
      additions: 17,
      deletions: 5,
    });

    const prpEvent = {
      schema: "paperclip.prp.event.v1",
      payload: { totals: { files: 2, additions: 9, deletions: 4 } },
    };
    expect(workProductDiffSummaryFromEventPayload({ prpEvent })).toEqual({
      changedFiles: 2,
      additions: 9,
      deletions: 4,
    });
    expect(workProductDiffSummaryFromEventPayload(prpEvent)).toEqual({
      changedFiles: 2,
      additions: 9,
      deletions: 4,
    });
  });

  it("refreshes pull-request state without mutating the stored work product", async () => {
    const product = createWorkProductRow({
      companyId: "company-1",
      url: "https://github.com/paperclipai/paperclip/pull/42",
      metadata: {
        repo: "paperclipai/paperclip",
        number: 42,
        additions: 17,
        deletions: 5,
        changedFiles: 3,
        state: "open",
        draft: false,
      },
    }) as any;
    const resolve = vi.fn(async () => ({
      state: "open" as const,
      workProductState: "merged" as const,
      draft: false,
      headRef: "feature/rich-cards",
      headSha: "abc123",
      baseRef: "master",
      additions: 20,
      deletions: 7,
      changedFiles: 4,
    }));

    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], resolve);

    expect(resolve).toHaveBeenCalledWith("company-1", {
      host: "github.com",
      owner: "paperclipai",
      repo: "paperclip",
      number: 42,
    });
    expect(refreshed?.metadata).toMatchObject({
      state: "merged",
      draft: false,
      baseRef: "master",
      headRef: "feature/rich-cards",
      additions: 20,
      deletions: 7,
      changedFiles: 4,
    });
    expect(product.metadata.state).toBe("open");
  });

  it.each([
    { url: "https://github.com/example/private-repo/pull/42" },
    { repository: "example/private-repo", number: 42 },
  ])("refreshes a PR whose identity is stored only in metadata: %j", async (metadata) => {
    const product = createWorkProductRow({ url: null, metadata }) as any;
    const resolve = vi.fn(async () => ({ state: "merged" as const, workProductState: "merged" as const, headRef: null, headSha: null }));
    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], resolve);
    expect(resolve).toHaveBeenCalledWith("company-1", {
      host: "github.com", owner: "example", repo: "private-repo", number: 42,
    });
    expect(refreshed.metadata).toMatchObject({ state: "merged" });
    expect(product.metadata).toEqual(metadata);
  });

  it("retains the saved PR when the provider cannot access it", async () => {
    const product = createWorkProductRow({ url: null, metadata: { url: "https://github.com/example/private-repo/pull/42" } }) as any;
    const resolve = vi.fn(async () => { throw new Error("Not found"); });
    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], resolve);
    expect(refreshed).toBe(product);
  });

  it("resolves GitHub commit stats when runner diff events are unavailable", async () => {
    const resolveCommitDetails = vi.fn(async () => ({ additions: 13, deletions: 2, changedFiles: 3 }));
    const svc = workProductService({} as any, { resolveCommitDetails });

    await expect(svc.resolveCommitDiffSummary("company-1", {
      provider: "github",
      url: "https://github.com/paperclipai/paperclip/commit/9c12ae7b41e5",
      metadata: null,
    })).resolves.toEqual({ additions: 13, deletions: 2, changedFiles: 3 });
    expect(resolveCommitDetails).toHaveBeenCalledWith("company-1", {
      host: "github.com",
      owner: "paperclipai",
      repo: "paperclip",
      sha: "9c12ae7b41e5",
    });
  });

  it("uses a transaction when creating a new primary work product", async () => {
    const updatedWhere = vi.fn(async () => undefined);
    const updateSet = vi.fn(() => ({ where: updatedWhere }));
    const txUpdate = vi.fn(() => ({ set: updateSet }));

    const insertedRow = createWorkProductRow();
    const insertReturning = vi.fn(async () => [insertedRow]);
    const insertValues = vi.fn(() => ({ returning: insertReturning }));
    const txInsert = vi.fn(() => ({ values: insertValues }));

    // SUP-25804 F1: creating a primary takes the promotion lock first
    // (select ... order by id for update), then demotes, then inserts.
    const lockFor = vi.fn(async () => []);
    const lockOrderBy = vi.fn(() => ({ for: lockFor }));
    const lockWhere = vi.fn(() => ({ orderBy: lockOrderBy }));
    const lockFrom = vi.fn(() => ({ where: lockWhere }));
    const txSelect = vi.fn(() => ({ from: lockFrom }));

    let transactionOpen = false;
    const tx = {
      select: txSelect,
      execute: retentionReads(() => transactionOpen),
      update: txUpdate,
      insert: txInsert,
      transaction: async (read: (input: unknown) => Promise<unknown>) => read(tx),
    };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => {
      transactionOpen = true;
      try { return await callback(tx); } finally { transactionOpen = false; }
    });

    const svc = workProductService({ transaction } as any);
    const result = await svc.createForIssue("issue-1", "company-1", {
      type: "pull_request",
      provider: "github",
      title: "PR 1",
      status: "open",
      reviewState: "draft",
      isPrimary: true,
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(lockFor).toHaveBeenCalledWith("update");
    expect(txUpdate).toHaveBeenCalledTimes(1);
    expect(txInsert).toHaveBeenCalledTimes(1);
    expect(result?.id).toBe("work-product-1");
  });

  it("keeps the new work product when the telemetry owner read fails", async () => {
    const insertedRow = createWorkProductRow();
    const txInsert = vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn(async () => [insertedRow]) })) }));
    let transactionOpen = false;
    const tx = {
      execute: retentionReads(() => transactionOpen),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => undefined) })) })),
      insert: txInsert,
      transaction: vi.fn(async () => { throw new Error("owner read failed"); }),
    };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => {
      transactionOpen = true;
      try { return await callback(tx); } finally { transactionOpen = false; }
    });

    const result = await workProductService({ transaction } as any).createForIssue("issue-1", "company-1", {
      type: "pull_request", provider: "github", title: "PR 1", status: "open", reviewState: "draft", isPrimary: false,
    });

    expect(tx.transaction).toHaveBeenCalledTimes(1);
    expect(result?.id).toBe("work-product-1");
  });

  it("RA: import strips server provenance from imported work-product metadata", async () => {
    const insertValues = vi.fn(async (_values: unknown) => undefined);
    const tx = { insert: vi.fn(() => ({ values: insertValues })) };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => await callback(Object.assign(tx, { execute: retentionReads(() => true) })));
    const svc = workProductService({ transaction } as any);
    await svc.createManyForImport([
      {
        companyId: "company-1", issueId: "issue-1", projectId: null, type: "pull_request", provider: "github",
        externalId: null, title: "PR 1", url: null, status: "merged", reviewState: "none", isPrimary: true,
        healthStatus: "unknown", summary: null,
        metadata: { repository: "TEA-Core/paperclip", serverProvenance: { actor: "pr-delivery" } },
        executionWorkspaceId: null, runtimeServiceId: null, createdByRunId: null, sourceTrust: null,
      } as any,
    ]);
    const inserted = insertValues.mock.calls[0]![0] as Array<Record<string, unknown>>;
    expect(inserted[0]!.metadata).toEqual({ repository: "TEA-Core/paperclip" });
  });

  it("RA: update without a metadata patch leaves the stored metadata untouched", async () => {
    const existing = createWorkProductRow({ metadata: { repository: "TEA-Core/paperclip" } });
    const updateSet = vi.fn((_set: unknown) => ({
      where: vi.fn(() => ({ returning: vi.fn(async () => [existing]) })),
    }));
    const tx = {
      update: vi.fn(() => ({ set: updateSet })),
      select: workProductReads(existing),
    };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => await callback(Object.assign(tx, { execute: retentionReads(() => true) })));
    const svc = workProductService({ transaction } as any);
    await svc.update("work-product-1", { status: "merged" });
    expect(updateSet.mock.calls[0]![0]).not.toHaveProperty("metadata");
  });

  it("strips reserved provenance on create and metadata update without discarding ordinary metadata", async () => {
    const existing = createWorkProductRow();
    const insertValues = vi.fn((_values: unknown) => ({ returning: vi.fn(async () => [existing]) }));
    const updateSet = vi.fn((_set: unknown) => ({ where: vi.fn(() => ({ returning: vi.fn(async () => [existing]) })) }));
    const tx = {
      execute: retentionReads(() => true),
      insert: vi.fn(() => ({ values: insertValues })),
      update: vi.fn(() => ({ set: updateSet })),
      select: workProductReads(existing),
    };
    const svc = workProductService({ transaction: async (run: (value: typeof tx) => Promise<unknown>) =>
      run(Object.assign(tx, { transaction: async (read: (value: typeof tx) => Promise<unknown>) => read(tx) }))
    } as unknown as Parameters<typeof workProductService>[0]);
    const metadata = { repository: "TEA-Core/paperclip", serverProvenance: { actor: "pr-delivery" } };
    await svc.createForIssue("issue-1", "company-1", { type: "pull_request", provider: "github", title: "PR 1", status: "merged", reviewState: "none", isPrimary: false, metadata });
    expect((insertValues.mock.calls[0]![0] as { metadata: unknown }).metadata).toEqual({ repository: "TEA-Core/paperclip" });
    await svc.update("work-product-1", { metadata });
    expect((updateSet.mock.calls[0]![0] as { metadata: unknown }).metadata).toEqual({ repository: "TEA-Core/paperclip" });
  });

  it("moving a stamped work product to another issue invalidates its provenance", async () => {
    const existing = createWorkProductRow({ metadata: { repository: "TEA-Core/paperclip", serverProvenance: { issueId: "issue-1" } } });
    const updateSet = vi.fn((_set: unknown) => ({ where: vi.fn(() => ({ returning: vi.fn(async () => [existing]) })) }));
    const tx = { execute: retentionReads(() => true, ["issue-1", "another-issue"]), update: vi.fn(() => ({ set: updateSet })),
      select: workProductReads(existing, ["issue-1", "another-issue"]) };
    const svc = workProductService({ transaction: async (run: (value: typeof tx) => Promise<unknown>) => run(tx) } as unknown as Parameters<typeof workProductService>[0]);
    await svc.update("work-product-1", { issueId: "another-issue" });
    expect((updateSet.mock.calls[0]![0] as { metadata: unknown }).metadata).toEqual({ repository: "TEA-Core/paperclip" });
  });
  it("uses a transaction when promoting an existing work product to primary", async () => {
    const existingRow = createWorkProductRow({ isPrimary: false });

    // Lock the owning issue before the deterministic product-row locks.
    // SUP-25804 F1: promotion still locks all product rows in id order
    // before re-reading and locking its target.
    // Every select resolves the same existing row, which carries the
    // companyId and issueId the domain read needs.
    const selectThen = (resolve: (rows: unknown[]) => unknown) => Promise.resolve([existingRow]).then(resolve);
    const lockFor = vi.fn(async () => [existingRow]);
    const taskLockFor = vi.fn(async () => [{ id: existingRow.issueId }]);
    const selectWhere = vi.fn(() => ({
      orderBy: vi.fn(() => ({ for: lockFor })),
      for: vi.fn(async () => [existingRow]),
      then: selectThen,
    }));
    const selectFrom = vi.fn(() => ({ where: selectWhere }));
    const txSelect = vi.fn(() => ({
      from: (table: unknown) => table === issues
        ? { where: () => ({ orderBy: () => ({ for: taskLockFor }) }) }
        : selectFrom(),
    }));

    const updateReturning = vi
      .fn()
      .mockResolvedValue([createWorkProductRow({ reviewState: "ready_for_review" })]);
    const updateWhere = vi.fn(() => ({ returning: updateReturning }));
    const updateSet = vi.fn(() => ({ where: updateWhere }));
    const txUpdate = vi.fn(() => ({ set: updateSet }));

    let transactionOpen = false;
    const tx = {
      execute: retentionReads(() => transactionOpen),
      select: txSelect,
      update: txUpdate,
    };
    const transaction = vi.fn(async (callback: (input: typeof tx) => Promise<unknown>) => {
      transactionOpen = true;
      try { return await callback(tx); } finally { transactionOpen = false; }
    });

    const svc = workProductService({ transaction } as any);
    const result = await svc.update("work-product-1", {
      isPrimary: true,
      reviewState: "ready_for_review",
    }, SYSTEM_WORK_PRODUCT_WRITER);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(taskLockFor).toHaveBeenCalledWith("update");
    expect(lockFor).toHaveBeenCalledWith("update");
    expect(taskLockFor.mock.invocationCallOrder[0]).toBeLessThan(lockFor.mock.invocationCallOrder[0]);
    expect(txUpdate).toHaveBeenCalledTimes(2);
    expect(result?.reviewState).toBe("ready_for_review");
  });
});
