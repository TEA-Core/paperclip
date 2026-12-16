import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { logStartupHostRestartSweepFailure } from "../index.js";
import { logger } from "../middleware/logger.js";

const SECRETS = [
  "SECRET_CARD_TITLE_XYZ",
  "SECRET_CARD_DESCRIPTION_XYZ",
  "SECRET_COMMENT_BODY_XYZ",
  "SECRET_SQL_PARAM_XYZ",
];

class PostgresError extends Error {
  code = "CONNECTION_CLOSED";
  constructor() {
    super(`connection closed with param ${SECRETS[3]}`);
    this.name = "PostgresError";
  }
}

class DrizzleQueryError extends Error {
  params = [SECRETS[0], SECRETS[1], SECRETS[2]];
  constructor() {
    super(
      `Failed query: insert into issues (title, description) values ($1, $2) params: ${SECRETS[0]}, ${SECRETS[1]}`,
      { cause: new PostgresError() },
    );
    this.name = "DrizzleQueryError";
  }
}

describe("startup host-restart sweep failure log site", () => {
  let errorSpy: MockInstance<typeof logger.error>;
  beforeEach(() => {
    errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("logs only the sanitized summary when a transient query error reaches the real catch handler", () => {
    logStartupHostRestartSweepFailure(new DrizzleQueryError());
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

  it("stops reading the cause at a cycle in the startup failure log", () => {
    const driverCause = new PostgresError();
    const message = expect.stringContaining("startup host-restart strand sweep failed");
    logStartupHostRestartSweepFailure(new Error("acyclic", { cause: driverCause }));
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      { errorClass: "Error", errorCode: "CONNECTION_CLOSED" },
      message,
    );

    errorSpy.mockClear();
    const cyclic = new Error("cyclic");
    let nextCause: Error = cyclic;
    Object.defineProperty(cyclic, "cause", {
      get() {
        const cause = nextCause;
        nextCause = driverCause;
        return cause;
      },
    });
    logStartupHostRestartSweepFailure(cyclic);
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      { errorClass: "Error", errorCode: "other" },
      message,
    );
  });

  // Every read of `cause` yields an Error the walk has never seen, so only the depth bound can end the
  // walk. A transient-looking driver code sits far down the chain: a walk that runs past the bound reaches it.
  function expandingCauseFailure(driverCodeAtRead: number): { failure: Error; causeReads: () => number } {
    let reads = 0;
    const readCause = (): Error => {
      reads += 1;
      if (reads === driverCodeAtRead) return new PostgresError();
      const next = new Error("startup sweep failed");
      Object.defineProperty(next, "cause", { get: readCause });
      return next;
    };
    const failure = new Error("startup sweep failed");
    Object.defineProperty(failure, "cause", { get: readCause });
    return { failure, causeReads: () => reads };
  }

  it("stops the cause walk at the depth bound in the startup failure log", () => {
    const { failure, causeReads } = expandingCauseFailure(10_000);
    logStartupHostRestartSweepFailure(failure);
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      { errorClass: "Error", errorCode: "other" },
      expect.stringContaining("startup host-restart strand sweep failed"),
    );
    expect(causeReads()).toBeLessThan(10_000);
  });

  it("still reports a driver code that the cause walk reaches within the depth bound in the startup failure log", () => {
    const { failure, causeReads } = expandingCauseFailure(1);
    logStartupHostRestartSweepFailure(failure);
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      { errorClass: "Error", errorCode: "CONNECTION_CLOSED" },
      expect.stringContaining("startup host-restart strand sweep failed"),
    );
    expect(causeReads()).toBe(1);
  });
});
