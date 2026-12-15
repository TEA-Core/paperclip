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
});
