import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  RECOVERY_SWEEP_NAMES,
  resetRecoverySweepLogDedupeForTests,
  runRecoverySweepIssue,
} from "../lib/recovery-sweep-isolation.js";
import { logger } from "../middleware/logger.js";

const SECRETS = [
  "SECRET_CARD_TITLE_XYZ",
  "SECRET_CARD_DESCRIPTION_XYZ",
  "SECRET_COMMENT_BODY_XYZ",
  "SECRET_SQL_PARAM_XYZ",
];

class PostgresError extends Error {
  code = "23505";
  constructor() {
    super(`duplicate key value violates unique constraint with param ${SECRETS[3]}`);
    this.name = "PostgresError";
  }
}

class DrizzleQueryError extends Error {
  query = `insert into issue_comments (body) values ('${SECRETS[2]}')`;
  params = [SECRETS[0], SECRETS[1], SECRETS[2]];
  constructor() {
    super(
      `Failed query: insert into issues (title, description) values ($1, $2) params: ${SECRETS[0]}, ${SECRETS[1]}`,
      { cause: new PostgresError() },
    );
    this.name = "DrizzleQueryError";
  }
}

describe("recovery sweep log hygiene", () => {
  let errorSpy: MockInstance<typeof logger.error>;
  beforeEach(() => {
    resetRecoverySweepLogDedupeForTests();
    errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
  });
  afterEach(() => {
    errorSpy.mockRestore();
    resetRecoverySweepLogDedupeForTests();
  });

  it.each(RECOVERY_SWEEP_NAMES)(
    "logs only identifier and error class/code for %s, never card content or SQL parameters",
    async (sweep) => {
      resetRecoverySweepLogDedupeForTests();
      errorSpy.mockClear();
      const card = { id: `card-${sweep}`, identifier: "TEST-9" };
      await expect(
        runRecoverySweepIssue(card, sweep, async () => {
          throw new DrizzleQueryError();
        }),
      ).resolves.toBe(false);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const serialized = JSON.stringify(errorSpy.mock.calls);
      for (const secret of SECRETS) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).not.toContain("Failed query");
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          issueId: card.id,
          identifier: "TEST-9",
          sweep,
          errorClass: "DrizzleQueryError",
          errorCode: "23505",
        }),
        expect.stringContaining("skipped a card"),
      );
      const logged = errorSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(logged).not.toHaveProperty("err");
      expect(logged).not.toHaveProperty("errorMessage");
    },
  );

  it("does not leak a plain error message that carries card content", async () => {
    const card = { id: "card-plain", identifier: "TEST-10" };
    await expect(
      runRecoverySweepIssue(card, "recovery.reconcile_stranded_assigned_issues", async () => {
        throw new Error(`write failed for ${SECRETS[0]} ${SECRETS[2]}`);
      }),
    ).resolves.toBe(false);
    const serialized = JSON.stringify(errorSpy.mock.calls);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ errorClass: "Error" }),
      expect.anything(),
    );
  });

  it("logs once per card per process for a permanently failing card", async () => {
    const card = { id: "card-permanent", identifier: "TEST-11" };
    const sweep = "recovery.reconcile_stranded_assigned_issues" as const;
    for (let tick = 0; tick < 5; tick += 1) {
      await expect(
        runRecoverySweepIssue(card, sweep, async () => {
          throw new DrizzleQueryError();
        }),
      ).resolves.toBe(false);
    }
    expect(errorSpy).toHaveBeenCalledTimes(1);
    // A different card still logs.
    await expect(
      runRecoverySweepIssue({ id: "card-other", identifier: "TEST-12" }, sweep, async () => {
        throw new DrizzleQueryError();
      }),
    ).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });
});
