import { describe, expect, it, vi } from "vitest";
import { statusCards, statusCardUpdates } from "@paperclipai/db";
import {
  evaluateDoneTierDeclaration,
  TIER2_FORM,
  TIER2_RECORD_ONLY_FORM,
} from "./done-transition-guard.js";
import { statusCardGenerationDeliverableWritten } from "./status-card-generation-close.js";

const ISSUE_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_COMPANY_ID = "33333333-3333-4333-8333-333333333333";
const CARD_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_CARD_ID = "66666666-6666-4666-8666-666666666666";
const RUN_ID = "55555555-5555-4555-8555-555555555555";

const issue = {
  id: ISSUE_ID,
  companyId: COMPANY_ID,
  identifier: "SUP-28878",
  deliveryRequirement: "repository_delivery" as const,
};

type UpdateRow = {
  cardId: string;
  kind: "compile" | "full" | "incremental";
  status: "running" | "ok" | "failed";
  finishedAt: Date | null;
};

type CardRow = {
  id: string;
  companyId: string;
  generatingIssueId: string | null;
};

function dbFor(updates: UpdateRow[], cards: CardRow[]) {
  return {
    select: (columns?: Record<string, { name?: string }>) => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          const params = boundParams(condition);
          const sql = sqlText(condition);
          if (table === statusCardUpdates) {
            if (!sql.includes("generation_issue_id") || !params.has(ISSUE_ID)) return Promise.resolve([]);
            if (projectionMismatch(columns, statusCardUpdates)) return Promise.resolve(updates.map((row) => ({ ...row, status: "projected-wrong" as const })));
            return Promise.resolve(updates);
          }
          if (table === statusCards) {
            if (!sql.includes("company_id") || !params.has(COMPANY_ID) || !/(^|\s)id(\s|$)/.test(sql)) return Promise.resolve([]);
            return Promise.resolve(cards.filter((card) => card.companyId === COMPANY_ID && params.has(card.id)));
          }
          return Promise.resolve([]);
        },
      }),
    }),
  };
}

function projectionMismatch(
  columns: Record<string, { name?: string }> | undefined,
  table: typeof statusCardUpdates,
): boolean {
  if (!columns) return false;
  return (columns.kind !== undefined && columns.kind !== table.kind)
    || (columns.status !== undefined && columns.status !== table.status)
    || (columns.finishedAt !== undefined && columns.finishedAt !== table.finishedAt)
    || (columns.cardId !== undefined && columns.cardId !== table.cardId);
}

function boundParams(condition: unknown): Set<string> {
  const values = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const record = node as { queryChunks?: unknown[]; value?: unknown };
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) visit(chunk);
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
    }
    if (record.constructor?.name === "Param" && typeof record.value === "string") {
      values.add(record.value);
    }
  };
  visit(condition);
  return values;
}

function sqlText(condition: unknown): string {
  const parts: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const record = node as { queryChunks?: unknown[]; value?: unknown; name?: unknown };
    if (typeof record.name === "string") parts.push(record.name);
    if (Array.isArray(record.value)) {
      for (const part of record.value) if (typeof part === "string") parts.push(part);
    }
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) visit(chunk);
    }
  };
  visit(condition);
  return parts.join(" ");
}

const writtenAt = new Date("2027-01-01T00:00:00.000Z");

function okUpdate(kind: UpdateRow["kind"] = "full"): UpdateRow {
  return { cardId: CARD_ID, kind, status: "ok", finishedAt: writtenAt };
}

function runningUpdate(kind: UpdateRow["kind"] = "full"): UpdateRow {
  return { cardId: CARD_ID, kind, status: "running", finishedAt: null };
}

function card(generatingIssueId: string | null, companyId = COMPANY_ID): CardRow {
  return { id: CARD_ID, companyId, generatingIssueId };
}

describe("status-card generation close", () => {
  it("allows the generation task to close after its summary write, without a tier declaration", async () => {
    const listComments = vi.fn(async () => {
      throw new Error("comments must not be consulted after the deliverable is recorded");
    });
    const result = await evaluateDoneTierDeclaration(
      dbFor([okUpdate()], [card(null)]) as never,
      issue,
      null,
      RUN_ID,
      listComments,
    );
    expect(result).toMatchObject({
      allowed: true,
      skipped: true,
      skipReason: "status_card_generation_deliverable_written",
      tier: null,
    });
    expect(listComments).not.toHaveBeenCalled();
  });

  it("refuses a rebuild task before the summary write", async () => {
    const result = await evaluateDoneTierDeclaration(
      dbFor([runningUpdate()], [card(ISSUE_ID)]) as never,
      issue,
      null,
      RUN_ID,
      async () => [],
    );
    expect(result.allowed).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toContain(TIER2_FORM);
  });

  it("refuses a compile task after the query write and before the summary write", async () => {
    const result = await evaluateDoneTierDeclaration(
      dbFor([okUpdate("compile"), runningUpdate()], [card(ISSUE_ID)]) as never,
      issue,
      null,
      null,
      async () => [],
    );
    expect(result.allowed).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toContain("no done-tier declaration found");
  });

  it("refuses a reopened generation task that still holds the card claim", async () => {
    const result = await evaluateDoneTierDeclaration(
      dbFor([okUpdate()], [card(ISSUE_ID)]) as never,
      issue,
      null,
      RUN_ID,
      async () => [],
    );
    expect(result.allowed).toBe(false);
    expect(result.skipped).toBe(false);
  });

  it("refuses a look-alike title and a forged request field when no server row records the write", async () => {
    const result = await evaluateDoneTierDeclaration(
      dbFor([], []) as never,
      {
        ...issue,
        title: "Compile status card: secrets",
        originKind: "status_card_generation",
      } as never,
      "originKind: status_card_generation\ndoneTransitionOverride: control-plane-operation-no-deliverable",
      RUN_ID,
      async () => [],
    );
    expect(result.allowed).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.skipReason).toBeNull();
    expect(result.reason).toContain(TIER2_FORM);
    expect(result.reason).not.toContain(TIER2_RECORD_ONLY_FORM);
  });

  it("keeps an ordinary record_only card on the existing missing-declaration refusal", async () => {
    const result = await evaluateDoneTierDeclaration(
      dbFor([], []) as never,
      { ...issue, deliveryRequirement: "record_only" },
      null,
      null,
      async () => [],
    );
    expect(result.allowed).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toContain(TIER2_RECORD_ONLY_FORM);
  });

  it("does not treat another company's update row as this task's deliverable", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor([okUpdate()], [card(null, OTHER_COMPANY_ID)]) as never,
      issue,
    );
    expect(written).toBe(false);
  });

  it("accepts an incremental summary write once the card has released the task", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor([okUpdate("incremental")], [card(null)]) as never,
      issue,
    );
    expect(written).toBe(true);
  });

  it("names the recorded deliverable in the skip reason", async () => {
    const result = await evaluateDoneTierDeclaration(
      dbFor([okUpdate()], [card(null)]) as never,
      issue,
      null,
      RUN_ID,
      async () => {
        throw new Error("comments must not be consulted after the deliverable is recorded");
      },
    );
    expect(result.reason).toBe(
      "Status-card generation deliverable is already recorded; a repository tier declaration is not required",
    );
  });

  it("does not treat an unfinished ok row as a summary write", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor([{ ...okUpdate(), finishedAt: null }], [card(null)]) as never,
      issue,
    );
    expect(written).toBe(false);
  });

  it("does not treat a failed summary row as a summary write", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor([{ cardId: CARD_ID, kind: "full", status: "failed", finishedAt: writtenAt }], [card(null)]) as never,
      issue,
    );
    expect(written).toBe(false);
  });

  it("does not treat a compile-only write as the summary deliverable after the claim is released", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor([okUpdate("compile")], [card(null)]) as never,
      issue,
    );
    expect(written).toBe(false);
  });

  it("allows the close when this company recorded the summary even if another company has a row for the same task id", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor(
        [{ ...okUpdate(), cardId: OTHER_CARD_ID }, okUpdate()],
        [card(null), card(null, OTHER_COMPANY_ID)],
      ) as never,
      issue,
    );
    expect(written).toBe(true);
  });

  it("refuses while a later card in the company still claims the task", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor(
        [okUpdate(), { ...okUpdate(), cardId: OTHER_CARD_ID }],
        [card(null), { id: OTHER_CARD_ID, companyId: COMPANY_ID, generatingIssueId: ISSUE_ID }],
      ) as never,
      issue,
    );
    expect(written).toBe(false);
  });

  it("refuses while the first card in the company still claims the task", async () => {
    const written = await statusCardGenerationDeliverableWritten(
      dbFor(
        [{ ...okUpdate(), cardId: OTHER_CARD_ID }, okUpdate()],
        [{ id: OTHER_CARD_ID, companyId: COMPANY_ID, generatingIssueId: ISSUE_ID }, card(null)],
      ) as never,
      issue,
    );
    expect(written).toBe(false);
  });
});
