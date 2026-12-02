import { describe, expect, it } from "vitest";
import {
  decideExternalPullRecoveryExemption,
  EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS,
  EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS,
  type ExternalPullRecoveryExemptionFacts,
} from "./external-pull-exemption.js";

const now = new Date("2026-11-27T00:00:00.000Z");

function facts(overrides: Partial<ExternalPullRecoveryExemptionFacts> = {}): ExternalPullRecoveryExemptionFacts {
  return {
    ownerIsExternalPull: true,
    ownerStatusInvokable: true,
    ownerLastCheckInAt: null,
    issueStatus: "blocked",
    lastActivityAt: new Date(now.getTime() - 60 * 60_000),
    boardCleared: false,
    now,
    ...overrides,
  };
}

describe("decideExternalPullRecoveryExemption", () => {
  it.each(["backlog", "blocked", "in_review"])("exempts a fresh parked %s card of a live pull owner", (issueStatus) => {
    expect(decideExternalPullRecoveryExemption(facts({ issueStatus }))).toEqual({ kind: "exempt", reason: "parked_card" });
  });

  it.each(["todo", "in_progress"])("sends a live pull owner's %s card to the board", (issueStatus) => {
    expect(decideExternalPullRecoveryExemption(facts({ issueStatus }))).toEqual({
      kind: "board_only",
      reason: "active_card",
    });
  });

  it("keeps normal recovery for an owner that is not a pull agent", () => {
    expect(decideExternalPullRecoveryExemption(facts({ ownerIsExternalPull: false }))).toEqual({ kind: "none" });
  });

  it("sends a dead pull owner's parked card to the board", () => {
    expect(decideExternalPullRecoveryExemption(facts({ ownerStatusInvokable: false }))).toEqual({
      kind: "board_only",
      reason: "owner_not_invokable",
    });
  });

  it("sends a board-cleared card to the board", () => {
    expect(decideExternalPullRecoveryExemption(facts({ boardCleared: true }))).toEqual({
      kind: "board_only",
      reason: "board_cleared",
    });
  });

  it("expires the exemption exactly at the age bound", () => {
    const justInside = new Date(now.getTime() - EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS + 1);
    const atBound = new Date(now.getTime() - EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS);
    expect(decideExternalPullRecoveryExemption(facts({ lastActivityAt: justInside }))).toEqual({ kind: "exempt", reason: "parked_card" });
    expect(decideExternalPullRecoveryExemption(facts({ lastActivityAt: atBound }))).toEqual({
      kind: "board_only",
      reason: "exemption_expired",
    });
  });

  it("uses a 72 hour bound", () => {
    expect(EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS).toBe(72 * 60 * 60 * 1000);
  });

  describe("owner check-in", () => {
    const checkedInAgo = (ms: number) => new Date(now.getTime() - ms);

    it.each(["backlog", "todo", "in_progress", "blocked", "in_review"])(
      "treats a recently checked-in owner as a live path for a %s card",
      (issueStatus) => {
        expect(
          decideExternalPullRecoveryExemption(facts({ issueStatus, ownerLastCheckInAt: checkedInAgo(60_000) })),
        ).toEqual({ kind: "exempt", reason: "owner_live" });
      },
    );

    it("keeps an active card of a live owner exempt past the parked-card age bound", () => {
      expect(
        decideExternalPullRecoveryExemption(
          facts({
            issueStatus: "in_progress",
            ownerLastCheckInAt: checkedInAgo(60_000),
            lastActivityAt: new Date(now.getTime() - 2 * EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS),
          }),
        ),
      ).toEqual({ kind: "exempt", reason: "owner_live" });
    });

    it("expires the check-in exactly at the liveness window", () => {
      const justInside = checkedInAgo(EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS - 1);
      const atBound = checkedInAgo(EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS);
      expect(decideExternalPullRecoveryExemption(facts({ issueStatus: "todo", ownerLastCheckInAt: justInside }))).toEqual({
        kind: "exempt",
        reason: "owner_live",
      });
      expect(decideExternalPullRecoveryExemption(facts({ issueStatus: "todo", ownerLastCheckInAt: atBound }))).toEqual({
        kind: "board_only",
        reason: "active_card",
      });
    });

    it("keeps today's rule for a stale owner: parked cards expire at 72 hours", () => {
      const stale = checkedInAgo(EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS + 1);
      expect(decideExternalPullRecoveryExemption(facts({ ownerLastCheckInAt: stale }))).toEqual({
        kind: "exempt",
        reason: "parked_card",
      });
      expect(
        decideExternalPullRecoveryExemption(
          facts({
            ownerLastCheckInAt: stale,
            lastActivityAt: new Date(now.getTime() - EXTERNAL_PULL_RECOVERY_EXEMPTION_MAX_AGE_MS),
          }),
        ),
      ).toEqual({ kind: "board_only", reason: "exemption_expired" });
    });

    it("ignores a check-in from an owner that cannot work", () => {
      expect(
        decideExternalPullRecoveryExemption(
          facts({ ownerStatusInvokable: false, issueStatus: "todo", ownerLastCheckInAt: checkedInAgo(1_000) }),
        ),
      ).toEqual({ kind: "board_only", reason: "owner_not_invokable" });
    });

    it("lets the board override a live owner's card", () => {
      expect(
        decideExternalPullRecoveryExemption(
          facts({ issueStatus: "todo", ownerLastCheckInAt: checkedInAgo(1_000), boardCleared: true }),
        ),
      ).toEqual({ kind: "board_only", reason: "board_cleared" });
    });

    it("uses a 30 minute window", () => {
      expect(EXTERNAL_PULL_OWNER_LIVE_WINDOW_MS).toBe(30 * 60 * 1000);
    });
  });
});
