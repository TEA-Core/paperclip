import { describe, expect, it } from "vitest";
import { isWatchdogReviewDisposition } from "./task-watchdogs.js";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";

function issue(executionState: unknown) {
  return {
    status: "in_review",
    assigneeUserId: null,
    executionState,
    monitorNextCheckAt: null,
  } as never;
}

describe("isWatchdogReviewDisposition", () => {
  it("does not treat a reset row holding only the delivery history as a review disposition", () => {
    expect(isWatchdogReviewDisposition(issue({ deliveredByAgentIds: [AGENT_ID] }), false)).toBe(false);
  });

  it("still treats a live execution state as a review disposition", () => {
    expect(isWatchdogReviewDisposition(issue({ status: "pending" }), false)).toBe(true);
    expect(isWatchdogReviewDisposition(issue(null), false)).toBe(false);
  });
});
