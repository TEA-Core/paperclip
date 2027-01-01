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
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          if (table === statusCardUpdates) return Promise.resolve(updates);
          if (table === statusCards) {
            const params = boundParams(condition);
            const companyScoped = params.has(COMPANY_ID)
              ? cards.filter((card) => card.companyId === COMPANY_ID)
              : cards;
            return Promise.resolve(companyScoped);
          }
          return Promise.resolve([]);
        },
      }),
    }),
  };
}

function boundParams(condition: unknown): Set<string> {
  const values = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const record = node as { queryChunks?: unknown[]; value?: unknown };
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) visit(chunk);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (record.constructor?.name === "Param" && typeof record.value === "string") {
      values.add(record.value);
    }
  };
  visit(condition);
  return values;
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
});
