import { describe, expect, it } from "vitest";
import { isReattachmentLoss } from "./restart-interrupted-turn.js";

describe("isReattachmentLoss", () => {
  it("accepts a closed reattachment code with bounded diagnostic detail", () => {
    expect(isReattachmentLoss("runner_continuity_break_archive_failed: exit=1 signal=none timedOut=false durationMs=1200 logBytes=64")).toBe(true);
    expect(isReattachmentLoss("runner_continuity_break_archive_failed")).toBe(true);
  });

  it("rejects other failures and detail without the separator", () => {
    expect(isReattachmentLoss("provider_quota")).toBe(false);
    expect(isReattachmentLoss("runner_continuity_break_archive_failed-again")).toBe(false);
    expect(isReattachmentLoss(null)).toBe(false);
  });
});
