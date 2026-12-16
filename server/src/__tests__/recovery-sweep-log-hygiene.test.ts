import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  RECOVERY_SWEEP_NAMES,
  recoverySweepErrorLogSummary,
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
    errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it.each(RECOVERY_SWEEP_NAMES)(
    "logs only identifier and error class/code for %s, never card content or SQL parameters",
    async (sweep) => {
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

  it("sanitizes a transient database error after the sweep rethrows it", async () => {
    const driverError = Object.assign(
      new Error(`connection closed for ${SECRETS[0]}`),
      { code: "CONNECTION_CLOSED", params: [SECRETS[1], SECRETS[2]] },
    );
    const transientError = new DrizzleQueryError();
    Object.defineProperty(transientError, "cause", { value: driverError });

    let caught: unknown;
    try {
      await runRecoverySweepIssue(
        { id: "card-transient", identifier: "TEST-19" },
        "recovery.host_restart_strand_sweep",
        async () => { throw transientError; },
      );
    } catch (err) {
      caught = err;
      logger.error(
        recoverySweepErrorLogSummary(err),
        "startup host-restart strand sweep failed - it runs again on the next startup",
      );
    }

    expect(caught).toBe(transientError);
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      { errorClass: "DrizzleQueryError", errorCode: "CONNECTION_CLOSED" },
      expect.stringContaining("startup host-restart strand sweep failed"),
    );
    const serialized = JSON.stringify(errorSpy.mock.calls);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("Failed query");
    expect(serialized).not.toContain("params");
  });

  it.each([
    ["code", { get code() { throw new Error(SECRETS[0]); } }],
    ["constructor", Object.assign(new Error("x"), {})],
    ["message", Object.assign(new Error("x"), {})],
  ])("isolates a thrown value whose %s getter throws", async (kind, thrown) => {
    if (kind === "constructor") {
      Object.defineProperty(thrown, "constructor", { get() { throw new Error(SECRETS[0]); } });
    }
    if (kind === "message") {
      Object.defineProperty(thrown, "message", { get() { throw new Error(SECRETS[0]); } });
    }
    const sweep = "recovery.reconcile_stranded_assigned_issues" as const;
    await expect(runRecoverySweepIssue({ id: `card-throwing-${kind}`, identifier: "TEST-20" }, sweep, async () => { throw thrown; })).resolves.toBe(false);
    await expect(runRecoverySweepIssue({ id: "card-after-throwing", identifier: "TEST-21" }, sweep, async () => {})).resolves.toBe(true);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRETS[0]);
  });

  it("never logs content-bearing code or constructor-name canaries", async () => {
    const sweep = "recovery.reconcile_stranded_assigned_issues" as const;
    const codeCanary = Object.assign(new Error("x"), { code: "ABCDE" });
    await expect(runRecoverySweepIssue({ id: "card-code-canary", identifier: "TEST-22" }, sweep, async () => { throw codeCanary; })).resolves.toBe(false);
    class CardTitleCanaryError extends Error {}
    await expect(runRecoverySweepIssue({ id: "card-class-canary", identifier: "TEST-23" }, sweep, async () => { throw new CardTitleCanaryError("x"); })).resolves.toBe(false);
    const serialized = JSON.stringify(errorSpy.mock.calls);
    expect(serialized).not.toContain("ABCDE");
    expect(serialized).not.toContain("CardTitleCanaryError");
    expect(errorSpy.mock.calls.map((call) => (call[0] as Record<string, unknown>).errorClass)).toContain("other");
    expect(errorSpy.mock.calls.map((call) => (call[0] as Record<string, unknown>).errorCode)).toContain("other");
  });

  it("isolates an Error whose code getter throws at the transient classifier boundary", async () => {
    const err = new Error("x");
    Object.defineProperty(err, "code", { get() { throw new Error(SECRETS[0]); } });
    const sweep = "recovery.reconcile_stranded_assigned_issues" as const;
    await expect(runRecoverySweepIssue({ id: "card-code-getter", identifier: "TEST-25" }, sweep, async () => { throw err; })).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRETS[0]);
  });

  it("isolates an all-trap proxy without throwing from the canonical-refusal check", async () => {
    const trap = () => { throw new Error(SECRETS[0]); };
    const proxy = new Proxy({}, { get: trap, getPrototypeOf: trap, has: trap });
    const sweep = "recovery.reconcile_stranded_assigned_issues" as const;
    await expect(runRecoverySweepIssue({ id: "card-proxy-canonical", identifier: "TEST-27" }, sweep, async () => { throw proxy; })).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ errorClass: "other", issueId: "card-proxy-canonical" }),
      expect.stringContaining("skipped a card"),
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRETS[0]);
  });

  it("isolates a proxy whose prototype check throws without throwing from the error-class read", async () => {
    const proxy = new Proxy({}, {
      get() { return undefined; },
      getPrototypeOf() { throw new Error(SECRETS[0]); },
    });
    const sweep = "recovery.reconcile_stranded_assigned_issues" as const;
    await expect(runRecoverySweepIssue({ id: "card-proxy-class", identifier: "TEST-28" }, sweep, async () => { throw proxy; })).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ errorClass: "other", issueId: "card-proxy-class" }),
      expect.stringContaining("skipped a card"),
    );
  });

  it("terminates on a cyclic cause chain passed directly to the summary helper", () => {
    const err = new Error("cycle");
    (err as { cause?: unknown }).cause = err;
    expect(recoverySweepErrorLogSummary(err)).toEqual({ errorClass: "Error", errorCode: "other" });
  });

  it("labels a non-Error thrown value as other in the log a consumer sees", async () => {
    const sweep = "recovery.reconcile_stranded_assigned_issues" as const;
    await expect(runRecoverySweepIssue({ id: "card-non-error", identifier: "TEST-26" }, sweep, async () => { throw "plain string failure"; })).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ errorClass: "other", issueId: "card-non-error", identifier: "TEST-26", sweep }),
      expect.stringContaining("skipped a card"),
    );
  });
});
