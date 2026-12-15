import { describe, expect, it } from "vitest";
import { collapsePendingConfirmationsToNewest, parkedUnblockHasLiveWait } from "../services/attention-source-eligibility.js";

function confirmation(id: string, at: number, fields: {
  addresseeUserId?: string | null;
  addresseeAgentId?: string | null;
  payload?: unknown;
} = {}) {
  return { id, issueId: "task", kind: "request_confirmation", createdAt: new Date(at),
    payload: { version: 1, prompt: "Approve?" }, ...fields };
}

describe("pending confirmation selection", () => {
  it("replaces only an ordinary confirmation for the same recipient", () => {
    const rows = [
      confirmation("old", 0), confirmation("new", 1),
      confirmation("scott", 2, { addresseeUserId: "scott" }),
      confirmation("dotta", 3, { addresseeUserId: "dotta" }),
      confirmation("agent", 4, { addresseeAgentId: "agent" }),
    ];
    expect(collapsePendingConfirmationsToNewest(rows).map(row => row.id))
      .toEqual(["new", "scott", "dotta", "agent"]);
  });

  it.each(["toolAction", "secretProposal", "connectionAuthorization", "qualityReview"])(
    "keeps each pending %s gate independent of other requests", (key) => {
      const rows = [confirmation("ordinary", 0),
        confirmation("gate-a", 1, { payload: { [key]: { id: "a" } } }),
        confirmation("gate-b", 2, { payload: { [key]: { id: "b" } } })];
      expect(collapsePendingConfirmationsToNewest(rows).map(row => row.id))
        .toEqual(["ordinary", "gate-a", "gate-b"]);
    },
  );
});

describe("seat-parked unblock live wait", () => {
  const now = Date.parse("2026-07-23T18:30:00.000Z");
  const monitorIssue = (patch: Record<string, unknown> = {}) => ({
    assigneeAgentId: "agent-1", assigneeUserId: null, status: "blocked",
    monitorNextCheckAt: new Date(now + 60_000), monitorAttemptCount: 0,
    executionPolicy: { monitor: { nextCheckAt: new Date(now + 60_000).toISOString() } },
    ...patch,
  });

  it("treats a covered blocker tree as a live wait", () => {
    expect(parkedUnblockHasLiveWait({ blockerAttention: { state: "covered" }, now })).toBe(true);
  });

  it("treats a live blocker tree as a live wait even when another blocker needs attention", () => {
    expect(parkedUnblockHasLiveWait({
      blockerAttention: { state: "needs_attention", blockingTreeLive: true },
      now,
    })).toBe(true);
    expect(parkedUnblockHasLiveWait({
      blockerAttention: { state: "needs_attention", blockingTreeLive: false },
      now,
    })).toBe(false);
  });

  it("treats a still-due monitor as a live wait", () => {
    expect(parkedUnblockHasLiveWait({
      blockerAttention: { state: "needs_attention" },
      issue: monitorIssue(),
      now,
    })).toBe(true);
  });

  it.each(["needs_attention", "stalled", "none"])(
    "keeps a %s card visible when no monitor is due",
    (state) => {
      expect(parkedUnblockHasLiveWait({ blockerAttention: { state }, now })).toBe(false);
      expect(parkedUnblockHasLiveWait({
        blockerAttention: { state },
        issue: monitorIssue({
          monitorNextCheckAt: new Date(now - 60_000),
          executionPolicy: { monitor: { nextCheckAt: new Date(now - 60_000).toISOString() } },
        }),
        now,
      })).toBe(false);
    },
  );

  it("keeps the card visible when the wait cannot be proven", () => {
    expect(parkedUnblockHasLiveWait({ blockerAttention: null, issue: monitorIssue({ executionPolicy: null }), now })).toBe(false);
    expect(parkedUnblockHasLiveWait({ now })).toBe(false);
  });

  it.each([
    { name: "human owner", patch: { assigneeAgentId: null, assigneeUserId: "user-1" } },
    { name: "mismatched schedule", patch: { executionPolicy: { monitor: { nextCheckAt: new Date(now + 120_000).toISOString() } } } },
    { name: "exhausted attempts", patch: { monitorAttemptCount: 1, executionPolicy: { monitor: { nextCheckAt: new Date(now + 60_000).toISOString(), maxAttempts: 1 } } } },
    { name: "expired timeout", patch: { executionPolicy: { monitor: { nextCheckAt: new Date(now + 60_000).toISOString(), timeoutAt: new Date(now).toISOString() } } } },
  ])("keeps the card visible for a $name monitor", ({ patch }) => {
    expect(parkedUnblockHasLiveWait({ issue: monitorIssue(patch), now })).toBe(false);
  });
});
