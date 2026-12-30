import { describe, expect, it } from "vitest";
import { BASE_MAX_REVIEW_ROUNDS, DEFAULT_MAX_REVIEW_ROUNDS, applyIssueExecutionPolicyTransition, assertExecutionDecisionSnapshotCurrent, assertExpectedExecutionStageMatch, assertPatchableExecutionPolicyWrite, buildIssueMonitorClearedPatch, buildIssueMonitorTriggeredPatch, durableApprovalHeadMismatches, executionStateWithSameRequestSkips, foldExecutionPolicyAgentIds, foldExecutionStateAgentIds, reliedApprovalStageIds, isReviewChangesRequestedTransition, listCurrentPolicyApprovedStageIds, normalizeIssueExecutionPolicy, parseIssueExecutionState, resolvePatchExecutionPolicy, retainCompletedProjectionAgainstStaleClear, skippedStageIdsFromExecutionState, stallHoldControlsDiffer, stripMonitorFromExecutionPolicy, type DurableApprovalDecisionRow } from "../services/issue-execution-policy.ts";
import { HttpError } from "../errors.js";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { buildExecutionPolicy } from "../../../ui/src/lib/issue-execution-policy.ts";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const ctoAgentId = "33333333-3333-4333-8333-333333333333";
const ctoUserId = "cto-user";
const boardUserId = "board-user";

describe("stripMonitorFromExecutionPolicy", () => {
  it.each([
    { stages: [] },
    { stages: [{ type: "review", participants: [{ type: "user", userId: boardUserId }] }] },
  ])("retains review limits and protected authorization after monitor cleanup with $stages.length stages", ({ stages }) => {
    const policy = normalizeIssueExecutionPolicy({
      maxReviewRounds: 4,
      authorizationPolicy: { protectedAgent: { blockAssignment: true, blockReason: "Protected executor" } },
      stages,
      monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" },
    })!;
    const { monitor: _monitor, ...retainedPolicy } = policy;
    expect(stripMonitorFromExecutionPolicy(policy)).toEqual(retainedPolicy);
  });

  // SUP-11371 (monitor silent-loss fix): this fork never collapses a stripped
  // monitor-only policy to null; upstream does.
  it("keeps an otherwise empty monitor-only policy as an empty-stage policy", () => {
    const policy = normalizeIssueExecutionPolicy({ monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" } });
    expect(stripMonitorFromExecutionPolicy(policy)).toEqual({ mode: "normal", commentRequired: true, stages: [] });
    expect(stripMonitorFromExecutionPolicy(null)).toBeNull();
  });
});

function makePolicy(
  stages: Array<{ type: "review" | "approval"; participants: Array<{ type: "agent" | "user"; agentId?: string; userId?: string }> }>,
) {
  return normalizeIssueExecutionPolicy({ stages })!;
}

function twoStagePolicy() {
  return makePolicy([
    { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
  ]);
}

function reviewOnlyPolicy() {
  return makePolicy([
    { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
  ]);
}

function approvalOnlyPolicy() {
  return makePolicy([
    { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
  ]);
}

describe("normalizeIssueExecutionPolicy", () => {
  it("returns null for null/undefined input", () => {
    expect(normalizeIssueExecutionPolicy(null)).toBeNull();
    expect(normalizeIssueExecutionPolicy(undefined)).toBeNull();
  });

  it("returns null when stages are empty", () => {
    expect(normalizeIssueExecutionPolicy({ stages: [] })).toBeNull();
  });

  it("preserves an explicit empty policy when preserveEmptyPolicy is set (SUP-17459)", () => {
    const preserved = normalizeIssueExecutionPolicy({ stages: [] }, { preserveEmptyPolicy: true });
    expect(preserved).not.toBeNull();
    expect(preserved!.stages).toHaveLength(0);
    expect(preserved!.mode).toBe("normal");
    expect(preserved!.commentRequired).toBe(true);
    expect(
      normalizeIssueExecutionPolicy({ mode: "auto", stages: [] }, { preserveEmptyPolicy: true })!
        .mode,
    ).toBe("auto");
    // The flag must not resurrect a null policy.
    expect(
      normalizeIssueExecutionPolicy(null, { preserveEmptyPolicy: true }),
    ).toBeNull();
    // Without the flag the collapse is unchanged.
    expect(
      normalizeIssueExecutionPolicy({ stages: [] }, { preserveEmptyPolicy: false }),
    ).toBeNull();
  });

  it("retains an independent review limit through removing and restoring the last reviewer", () => {
    const original = normalizeIssueExecutionPolicy({
      maxReviewRounds: 4,
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
    });
    const edited = buildExecutionPolicy({ existingPolicy: original, reviewerValues: [], approverValues: [] });
    const saved = normalizeIssueExecutionPolicy(edited);
    expect(saved).toEqual({ mode: "normal", commentRequired: true, stages: [], maxReviewRounds: 4 });
    expect(applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId },
      policy: saved, requestedStatus: "done", requestedAssigneePatch: {}, actor: { agentId: coderAgentId },
    })).toEqual({ patch: {} });
    expect(normalizeIssueExecutionPolicy(buildExecutionPolicy({
      existingPolicy: saved, reviewerValues: [`agent:${qaAgentId}`], approverValues: [],
    }))).toMatchObject({ maxReviewRounds: 4, stages: [{ type: "review" }] });
  });

  it("throws when all participants are invalid (missing agentId)", () => {
    expect(() =>
      normalizeIssueExecutionPolicy({
        stages: [{ type: "review", participants: [{ type: "agent" }] }],
      }),
    ).toThrow("Invalid execution policy");
  });

  it("deduplicates participants within a stage", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: qaAgentId },
          ],
        },
      ],
    });
    expect(result!.stages[0].participants).toHaveLength(1);
  });

  it("assigns UUIDs to stages and participants", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.stages[0].id).toBeDefined();
    expect(result!.stages[0].participants[0].id).toBeDefined();
  });

  it("always sets commentRequired to true", () => {
    const result = normalizeIssueExecutionPolicy({
      commentRequired: false,
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.commentRequired).toBe(true);
  });

  it("defaults mode to normal", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.mode).toBe("normal");
  });

  it("rejects approvalsNeeded values above 1", () => {
    expect(() =>
      normalizeIssueExecutionPolicy({
        stages: [
          {
            type: "review",
            approvalsNeeded: 2,
            participants: [{ type: "agent", agentId: qaAgentId }],
          },
        ],
      }),
    ).toThrow("Invalid execution policy");
  });

  it("throws for invalid input", () => {
    expect(() => normalizeIssueExecutionPolicy({ stages: [{ type: "invalid_type" }] })).toThrow();
  });

  it("keeps monitor-only policies", () => {
    const result = normalizeIssueExecutionPolicy({
      monitor: {
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        notes: "Check deployment",
        externalRef: "https://example.test/deploy?token=secret",
      },
      stages: [],
    });
    expect(result).toMatchObject({
      stages: [],
      monitor: {
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        notes: "Check deployment",
        scheduledBy: "assignee",
        externalRef: "[redacted]",
      },
    });
  });
});

describe("assertPatchableExecutionPolicyWrite (SUP-13634)", () => {
  const monitor = {
    nextCheckAt: "2026-04-11T12:30:00.000Z",
    notes: "Check deployment",
  };

  function assertWrite(
    input: Omit<
      Parameters<typeof assertPatchableExecutionPolicyWrite>[0],
      "stagesExplicitlyEmpty" | "stagesKeyAbsent"
    > & {
      stagesExplicitlyEmpty?: boolean;
      stagesKeyAbsent?: boolean;
    },
  ) {
    return assertPatchableExecutionPolicyWrite({
      stagesExplicitlyEmpty: false,
      stagesKeyAbsent: false,
      ...input,
    });
  }

  it("rejects an explicit empty stages array", () => {
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { stages: [] },
        currentPolicy: twoStagePolicy(),
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      }),
    ).toThrowError(HttpError);
    try {
      assertPatchableExecutionPolicyWrite({
        raw: { stages: [] },
        currentPolicy: twoStagePolicy(),
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      });
      throw new Error("expected assert to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).status).toBe(422);
      expect((error as Error).message).toBe("executionPolicy.stages must not be empty");
    }
  });

  it("rejects an explicit empty stages array even when no policy is stored yet", () => {
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { stages: [] },
        currentPolicy: null,
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      }),
    ).toThrowError("executionPolicy.stages must not be empty");
  });

  it("rejects an explicit empty stages array even when other policy fields are present", () => {
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { stages: [], monitor },
        currentPolicy: twoStagePolicy(),
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      }),
    ).toThrowError("executionPolicy.stages must not be empty");
  });

  it("flags explicit-emptiness via the captured pre-default flag, not the parsed body", () => {
    const raw = { mode: "normal", commentRequired: true, stages: [], monitor };
    expect(() =>
      assertWrite({ raw, currentPolicy: twoStagePolicy() }),
    ).not.toThrow();
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw,
        currentPolicy: twoStagePolicy(),
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      }),
    ).toThrowError("executionPolicy.stages must not be empty");
  });

  // SUP-13925: a monitor-only watcher's stored policy is `{mode, stages: [],
  // monitor}` by design. The re-arm idiom reads that policy, edits
  // `monitor.nextCheckAt`, and writes the whole object back — which carries an
  // explicit `stages: []` and used to 422, leaving a partial `{monitor}` body
  // as the only working path.
  function monitorOnlyPolicy() {
    return normalizeIssueExecutionPolicy({ stages: [], monitor })!;
  }

  it("allows an explicit empty stages array over an already stage-less stored policy", () => {
    expect(monitorOnlyPolicy().stages).toEqual([]);
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { mode: "normal", commentRequired: true, stages: [], monitor },
        currentPolicy: monitorOnlyPolicy(),
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      }),
    ).not.toThrow();
  });

  it("allows the monitor re-arm round-trip that regressed (whole-object write with a new nextCheckAt)", () => {
    const stored = monitorOnlyPolicy();
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: {
          ...stored,
          monitor: { ...stored.monitor, nextCheckAt: "2026-08-26T08:00:00.000Z", maxAttempts: 100 },
        },
        currentPolicy: stored,
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      }),
    ).not.toThrow();
  });

  // SUP-15377 re-argues the SUP-13925 relaxation. SUP-13925 justified
  // permitting an explicit `stages: []` over a stage-less policy by arguing the
  // same stored result was already reachable by omitting `stages` entirely.
  // That argument is now invalid: omitting `stages` no longer reaches an
  // empty-stages result — it PRESERVES the stored ladder (see
  // `resolvePatchExecutionPolicy`). The relaxation remains safe, but for a
  // stricter reason: an explicit `stages: []` is only ever written when the
  // stored policy has no ladder to strip.
  it("re-argues the SUP-13925 relaxation under SUP-15377 preserve-on-omit", () => {
    // (a) Monitor-only round-trip preserved: an explicit `stages: []` over an
    // already stage-less policy still round-trips to `stages: []`.
    const stored = monitorOnlyPolicy();
    expect(stored.stages).toEqual([]);
    const roundTrip = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, stages: [], monitor },
      currentPolicy: stored,
      stagesKeyAbsent: false,
    });
    expect(roundTrip!.stages).toEqual([]);
    expect(roundTrip!.monitor?.nextCheckAt).toBe(monitor.nextCheckAt);

    // (b) Omitting `stages` over a stored ladder now PRESERVES it — the
    // baseline that made SUP-13925 look safe was itself the bug. A monitor
    // re-arm no longer reaches an empty-stages result.
    const ladder = reviewOnlyPolicy();
    const monitorRearm = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, monitor },
      currentPolicy: ladder,
      stagesKeyAbsent: true,
    });
    expect(monitorRearm!.stages).toEqual(ladder.stages);
    expect(monitorRearm!.monitor?.nextCheckAt).toBe(monitor.nextCheckAt);
    expect(monitorRearm!.stages.length).toBeGreaterThan(0);
  });

  it("does not reject a body that omits `stages` over a stored ladder (preserve, not clear)", () => {
    // SUP-15377: the guard now scopes its null-clear backstop to bodies where
    // the key was not omitted. An omitted key is handled by the resolver, so
    // the guard must not 422 here.
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { mode: "normal", commentRequired: true, monitor },
        currentPolicy: twoStagePolicy(),
        stagesExplicitlyEmpty: false,
        stagesKeyAbsent: true,
      }),
    ).not.toThrow();
  });

  it("still rejects an explicit empty stages array over a policy that HAS stages", () => {
    // The ADR-029/ADR-072 case. Unchanged by SUP-13925.
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { mode: "normal", commentRequired: true, stages: [], monitor },
        currentPolicy: reviewOnlyPolicy(),
        stagesExplicitlyEmpty: true,
        stagesKeyAbsent: false,
      }),
    ).toThrowError("executionPolicy.stages must not be empty");
  });

  it("rejects an explicit null over a non-null stored policy", () => {
    expect(() =>
      assertWrite({ raw: null, currentPolicy: twoStagePolicy() }),
    ).toThrowError(
      "executionPolicy must not be set to null on an issue that currently has a policy; send the full replacement policy instead",
    );
  });

  it("allows an explicit null over a null stored policy (no-op)", () => {
    expect(() => assertWrite({ raw: null, currentPolicy: null })).not.toThrow();
  });

  it("rejects a body that normalizes to null over an issue with a close ladder", () => {
    expect(() => assertWrite({ raw: { mode: "normal" }, currentPolicy: twoStagePolicy() })).toThrowError(
      "executionPolicy must not clear the issue's existing close stages",
    );
    expect(() => assertWrite({ raw: { commentRequired: true }, currentPolicy: twoStagePolicy() })).toThrowError(
      "executionPolicy must not clear the issue's existing close stages",
    );
  });

  // SUP-22890: the null-clear allowance is scoped to stored policies with
  // nothing to destroy. A monitor-only watcher previously fell through the
  // stages-only gate: `{mode, commentRequired, stages: []}` — the SUP-13925
  // round-trip with `monitor` dropped — normalized to null and silently wiped
  // the card's only wake path. The backstop now protects a stored monitor.
  it("rejects a body that normalizes to null over a stored monitor-only policy, naming the monitor", () => {
    const monitorOnly = normalizeIssueExecutionPolicy({ monitor, stages: [] });
    expect(monitorOnly).not.toBeNull();
    expect(() => assertWrite({ raw: { mode: "normal" }, currentPolicy: monitorOnly })).toThrowError(
      "executionPolicy must not clear the issue's monitor",
    );
    // The field repro: explicit `stages: []` with the `monitor` key omitted.
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { mode: "normal", commentRequired: true, stages: [] },
        currentPolicy: monitorOnly,
        stagesKeyAbsent: false,
        stagesExplicitlyEmpty: true,
      }),
    ).toThrowError("executionPolicy must not clear the issue's monitor");
  });

  it("still allows a body that normalizes to null over a stored policy with nothing to destroy", () => {
    const noLadder = normalizeIssueExecutionPolicy({ stages: [] }, { preserveEmptyPolicy: true });
    expect(noLadder).not.toBeNull();
    expect(noLadder!.stages).toEqual([]);
    expect(noLadder!.monitor).toBeUndefined();
    expect(() => assertWrite({ raw: { mode: "normal" }, currentPolicy: noLadder })).not.toThrow();
  });

  it("rejects an explicit empty stages write that drops a monitor even when another field preserves normalization", () => {
    const monitorOnly = normalizeIssueExecutionPolicy({ monitor, stages: [] });
    expect(monitorOnly).not.toBeNull();
    expect(() =>
      assertPatchableExecutionPolicyWrite({
        raw: { stages: [], baseRef: "main" },
        currentPolicy: monitorOnly,
        stagesKeyAbsent: false,
        stagesExplicitlyEmpty: true,
      }),
    ).toThrowError("executionPolicy must not clear the issue's monitor");
  });

  // SUP-22890 AC2: a stage-less body that carries a monitor must never
  // normalize to null — neither with `stages` omitted (SUP-15377 preserve
  // shape) nor with an explicit `stages: []` (SUP-13925 round-trip shape).
  it("never collapses a stage-less monitor-bearing body to null, with or without explicit stages", () => {
    const stored = normalizeIssueExecutionPolicy({ stages: [], monitor })!;
    expect(normalizeIssueExecutionPolicy({ mode: "normal", commentRequired: true, monitor })).not.toBeNull();
    expect(normalizeIssueExecutionPolicy({ mode: "normal", commentRequired: true, stages: [], monitor })).not.toBeNull();
    const partial = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, monitor },
      currentPolicy: stored,
      stagesKeyAbsent: true,
    });
    expect(partial).not.toBeNull();
    expect(partial!.monitor?.nextCheckAt).toBe(monitor.nextCheckAt);
    const roundTrip = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, stages: [], monitor },
      currentPolicy: stored,
      stagesKeyAbsent: false,
    });
    expect(roundTrip).not.toBeNull();
    expect(roundTrip!.monitor?.nextCheckAt).toBe(monitor.nextCheckAt);
  });

  it("allows a full replacement policy over a non-null stored policy", () => {
    expect(() =>
      assertWrite({
        raw: {
          stages: [
            {
              type: "review",
              participants: [{ type: "agent", agentId: qaAgentId }],
            },
          ],
        },
        currentPolicy: twoStagePolicy(),
      }),
    ).not.toThrow();
  });

  it("allows a monitor-only policy that omits the stages field", () => {
    expect(() => assertWrite({ raw: { monitor }, currentPolicy: null })).not.toThrow();
    expect(() => assertWrite({ raw: { monitor }, currentPolicy: twoStagePolicy() })).not.toThrow();
  });

  it("leaves malformed non-object shapes to the schema", () => {
    expect(() => assertWrite({ raw: "nope", currentPolicy: twoStagePolicy() })).not.toThrow();
  });
});

describe("resolvePatchExecutionPolicy (SUP-15377)", () => {
  const monitor = { nextCheckAt: "2026-04-11T12:30:00.000Z", notes: "Check deployment" } as const;
  const reviewOnlyPolicy = () =>
    normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
    })!;

  it("preserves the stored ladder when the client omits `stages` (monitor re-arm)", () => {
    const stored = reviewOnlyPolicy();
    const originalStageId = stored.stages[0]!.id;
    const originalParticipantId = stored.stages[0]!.participants[0]!.id;

    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, monitor },
      currentPolicy: stored,
      stagesKeyAbsent: true,
      storedStagesExplicitlyEmpty: false,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.stages.length).toBe(1);
    // ids are carried forward verbatim — the ladder is the same one, not a
    // reconstructed copy.
    expect(resolved!.stages[0]!.id).toBe(originalStageId);
    expect(resolved!.stages[0]!.participants[0]!.id).toBe(originalParticipantId);
    expect(resolved!.monitor?.nextCheckAt).toBe(monitor.nextCheckAt);
  });

  it("does not invent stages when the stored policy is already stage-less", () => {
    const stored = normalizeIssueExecutionPolicy({ monitor, stages: [] })!;
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, monitor },
      currentPolicy: stored,
      stagesKeyAbsent: true,
      storedStagesExplicitlyEmpty: false,
    });
    expect(resolved!.stages).toEqual([]);
    expect(resolved!.monitor?.nextCheckAt).toBe(monitor.nextCheckAt);
  });

  it("preserves nothing over a null stored policy", () => {
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, monitor },
      currentPolicy: null,
      stagesKeyAbsent: true,
    });
    // A monitor-only policy still normalizes to a non-null monitor-only shape.
    expect(resolved!.stages).toEqual([]);
    expect(resolved!.monitor?.nextCheckAt).toBe(monitor.nextCheckAt);
  });

  it("respects an explicit `stages` array when the key is present", () => {
    const stored = reviewOnlyPolicy();
    const replacement = [
      { type: "review" as const, participants: [{ type: "agent" as const, agentId: ctoAgentId }] },
    ];
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", stages: replacement },
      currentPolicy: stored,
      stagesKeyAbsent: false,
    });
    expect(resolved!.stages.length).toBe(1);
    // The replacement participant is respected, not the stored qa agent.
    expect(resolved!.stages[0]!.participants[0]!.agentId).toBe(ctoAgentId);
    // A fresh id is minted for the new stage — the stored ladder is not reused.
    expect(resolved!.stages[0]!.id).not.toBe(stored.stages[0]!.id);
  });

  it("returns null for a malformed non-object body (defense-in-depth)", () => {
    expect(resolvePatchExecutionPolicy({ raw: "nope", currentPolicy: reviewOnlyPolicy(), stagesKeyAbsent: true })).toBeNull();
    expect(resolvePatchExecutionPolicy({ raw: null, currentPolicy: reviewOnlyPolicy(), stagesKeyAbsent: true })).toBeNull();
    expect(resolvePatchExecutionPolicy({ raw: [1, 2], currentPolicy: reviewOnlyPolicy(), stagesKeyAbsent: true })).toBeNull();
  });
});

describe("resolvePatchExecutionPolicy explicit-empty preservation (SUP-22135)", () => {
  const stageLessPolicy = () =>
    normalizeIssueExecutionPolicy({ mode: "normal", commentRequired: true, stages: [] }, { preserveEmptyPolicy: true })!;

  it("keeps an explicit `stages: []` round-trip over a stored stage-less policy non-null", () => {
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, stages: [] },
      currentPolicy: stageLessPolicy(),
      stagesKeyAbsent: false,
      storedStagesExplicitlyEmpty: true,
    });
    // Before SUP-22135 the normalizer collapsed the bare-empty body to null,
    // silently wiping the stored SUP-22098 shape.
    expect(resolved).not.toBeNull();
    expect(resolved!.stages).toEqual([]);
    expect(resolved!.mode).toBe("normal");
  });

  it("keeps a stage-less partial write (stages key absent) non-null", () => {
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "auto", commentRequired: true },
      currentPolicy: stageLessPolicy(),
      stagesKeyAbsent: true,
      storedStagesExplicitlyEmpty: true,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.stages).toEqual([]);
    expect(resolved!.mode).toBe("auto");
  });

  it("still collapses a bare-empty body over a null stored policy (default inheritance unchanged)", () => {
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, stages: [] },
      currentPolicy: null,
      stagesKeyAbsent: false,
      storedStagesExplicitlyEmpty: false,
    });
    expect(resolved).toBeNull();
  });

  it("still carries the stored ladder forward on stages omission (SUP-15377 unchanged)", () => {
    const stored = normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
    })!;
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true },
      currentPolicy: stored,
      stagesKeyAbsent: true,
      storedStagesExplicitlyEmpty: false,
    });
    expect(resolved!.stages.length).toBe(1);
    expect(resolved!.stages[0]!.id).toBe(stored.stages[0]!.id);
  });

  it("does not preserve a legacy monitor-only policy without a raw stages key", () => {
    const stored = normalizeIssueExecutionPolicy({ monitor: { nextCheckAt: "2026-04-11T12:30:00.000Z" } })!;
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "auto", commentRequired: true, stages: [] },
      currentPolicy: stored,
      stagesKeyAbsent: false,
      storedStagesExplicitlyEmpty: false,
    });
    expect(resolved).toBeNull();
  });

  it("preserves a stored policy only when the raw stages key was explicitly empty", () => {
    const stored = normalizeIssueExecutionPolicy(
      { mode: "normal", monitor: { nextCheckAt: "2026-04-11T12:30:00.000Z" }, stages: [] },
      { preserveEmptyPolicy: true },
    )!;
    const resolved = resolvePatchExecutionPolicy({
      raw: { mode: "normal", commentRequired: true, stages: [] },
      currentPolicy: stored,
      stagesKeyAbsent: false,
      storedStagesExplicitlyEmpty: true,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.stages).toEqual([]);
  });
});

describe("parseIssueExecutionState", () => {
  it("returns null for null/undefined", () => {
    expect(parseIssueExecutionState(null)).toBeNull();
    expect(parseIssueExecutionState(undefined)).toBeNull();
  });

  it("returns null for invalid shape", () => {
    expect(parseIssueExecutionState({ status: "bogus" })).toBeNull();
  });

  it("parses a valid state", () => {
    const state = parseIssueExecutionState({
      status: "pending",
      currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(state).not.toBeNull();
    expect(state!.status).toBe("pending");
  });

  it("round-trips skippedStageIds", () => {
    // The skip marker is only useful if it survives the read back. zod strips
    // unknown keys, so a state written with skippedStageIds but parsed by a
    // schema that does not declare it would lose the one field that tells a
    // skipped stage apart from an approved one.
    const skippedStageId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const state = parseIssueExecutionState({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: [skippedStageId],
      skippedStageIds: [skippedStageId],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(state!.skippedStageIds).toEqual([skippedStageId]);
  });

  it("defaults skippedStageIds to empty for a state written before the field existed", () => {
    const state = parseIssueExecutionState({
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(state!.skippedStageIds).toEqual([]);
  });

  it("round-trips deliveryAuthor", () => {
    // The delivery author is only useful if it survives the read back. zod
    // strips unknown keys, so a state written with deliveryAuthor but parsed
    // by a schema that does not declare it would lose the one field that
    // tells a hand-PATCH delivery apart from a self-review (SUP-13899).
    const state = parseIssueExecutionState({
      status: "pending",
      currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(state!.deliveryAuthor).toEqual({ type: "agent", agentId: coderAgentId });
  });

  it("defaults deliveryAuthor to null for a state written before the field existed", () => {
    const state = parseIssueExecutionState({
      status: "pending",
      currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(state!.deliveryAuthor).toBeNull();
  });

  it("preserves the delivery block across parse (SUP-18038)", () => {
    const deliveryBlock = {
      repo: { owner: "TEA-Core", repo: "Trading-Signal-Platform" },
      branch: "SUP-17982-example-layer-2",
      headSha: "7a033211c7abb84af43f688aa1d6219bfdb1deda",
      recordedAt: "2026-09-30T07:29:30.409Z",
      recordedByRunId: "bbac9cbd-0000-0000-0000-000000000000",
    };
    const state = parseIssueExecutionState({
      status: "pending",
      currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      delivery: deliveryBlock,
    });
    expect(state).not.toBeNull();
    expect(state!.delivery).toStrictEqual(deliveryBlock);
  });
});

describe("issue execution policy transitions", () => {
  it("preserves the delivery block when a transition rebuilds the state (SUP-18038)", () => {
    const deliveryBlock = {
      repo: { owner: "TEA-Core", repo: "Trading-Signal-Platform" },
      branch: "SUP-17982-example-layer-2",
      headSha: "7a033211c7abb84af43f688aa1d6219bfdb1deda",
      recordedAt: "2026-09-30T07:29:30.409Z",
      recordedByRunId: "bbac9cbd-0000-0000-0000-000000000000",
    };
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          deliveryAuthor: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          delivery: deliveryBlock,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "recovery resolve restored",
    });
    const nextExecutionState = result.patch.executionState as Record<string, unknown> | null;
    expect(nextExecutionState).not.toBeNull();
    expect(nextExecutionState!.delivery).toStrictEqual(deliveryBlock);
    expect(nextExecutionState!.deliveryAuthor).toStrictEqual({
      type: "agent",
      agentId: coderAgentId,
    });
  });

  it("arms a sole-participant review from a stale idle state with no return-to instead of auto-skipping it", () => {
    // The card's assignee is the review stage's only participant, and a
    // leftover idle state carries returnAssignee null. The return-to fallback
    // must not exclude that participant or auto-skip the stage, so the card
    // still goes through review instead of completing with no reviewer.
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
    ]);
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "idle",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: null,
          deliveryAuthor: null,
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          monitor: null,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Implemented the feature",
    });

    expect(result.patch.status).toBe("in_review");
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentStageId: policy.stages[0].id,
      currentParticipant: { type: "agent", agentId: coderAgentId },
    });
    expect(result.decision).toBeUndefined();
  });

  describe("happy path: executor → review → approval → done", () => {
    const policy = twoStagePolicy();

    it("routes executor completion into review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Implemented the feature",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
      expect(result.decision).toBeUndefined();
    });

    it("carries loose review instructions on the pending handoff", () => {
      const reviewInstructions = [
        "Please focus on whether the migration path is reversible.",
        "",
        "- Check failure handling",
        "- Call out any unclear operator instructions",
      ].join("\n");

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Implemented the migration",
        reviewRequest: { instructions: reviewInstructions },
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        reviewRequest: { instructions: reviewInstructions },
      });
    });

    it("clears loose review instructions with explicit null during a stage transition", () => {
      const reviewStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            reviewRequest: { instructions: "Old review request" },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
        reviewRequest: null,
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        reviewRequest: null,
      });
    });

    it("reviewer approves → advances to approval stage", () => {
      const reviewStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA signoff complete",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
        completedStageIds: [reviewStageId],
        currentParticipant: { type: "user", userId: ctoUserId },
      });
      expect(result.decision).toMatchObject({
        stageId: reviewStageId,
        stageType: "review",
        outcome: "approved",
      });
    });

    it("lets a reviewer provide loose instructions for the next approval stage", () => {
      const reviewStageId = policy.stages[0].id;
      const approvalInstructions = "Please decide whether this is ready to ship, with any launch caveats.";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            reviewRequest: { instructions: "Review the implementation details." },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA signoff complete",
        reviewRequest: { instructions: approvalInstructions },
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: ctoUserId },
        reviewRequest: { instructions: approvalInstructions },
      });
    });

    it("approver approves → marks completed (allows done)", () => {
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 1,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [reviewStageId],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved, ship it",
      });

      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: expect.arrayContaining([reviewStageId, approvalStageId]),
        lastDecisionOutcome: "approved",
      });
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "approved",
      });
      // status should NOT be overridden — caller can set done
      expect(result.patch.status).toBeUndefined();
    });
  });

  describe("changes requested flow", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("reviewer requests changes → returns to return assignee", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs another pass on edge cases",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageType: "review",
        returnAssignee: { type: "agent", agentId: coderAgentId },
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toMatchObject({
        stageId: reviewStageId,
        stageType: "review",
        outcome: "changes_requested",
      });
    });

    it("executor re-submits after changes → returns to same review stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "changes_requested",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Fixed edge cases",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
      });
    });
  });

  describe("participant blocked park (ADR-072 / SUP-16587)", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    // An agent review-stage participant that cannot record an honest decision
    // (its `done` approve was refused by an independent downstream guard) parks
    // the card `blocked` WITHOUT fabricating a changes_requested decision.
    const parkedReviewState = (): Record<string, unknown> => ({
      status: "pending",
      currentStageId: reviewStageId,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      changesRequestedCount: 0,
    });

    it("preserves an untrusted child carrier claim through final-stage approval", () => {
      const stage = policy.stages.at(-1)!;
      const participant = stage.participants[0]!;
      const claim = { prNumber: 653, headSha: "a".repeat(40), claimedAt: "2026-11-22T00:00:00Z" };
      const actor = participant.type === "agent" ? { agentId: participant.agentId } : { userId: participant.userId };
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: participant.type === "agent" ? participant.agentId : null,
          assigneeUserId: participant.type === "user" ? participant.userId : null,
          executionPolicy: policy,
          executionState: {
            ...parkedReviewState(), currentStageId: stage.id, currentStageIndex: policy.stages.length - 1,
            currentStageType: stage.type, currentParticipant: participant,
            completedStageIds: policy.stages.slice(0, -1).map((entry) => entry.id),
            childCarrierClaim: claim,
          },
        },
        policy, requestedStatus: "done", requestedAssigneePatch: {}, actor, commentBody: "Approved the exact child contribution.",
      });
      expect(result.decision?.outcome).toBe("approved");
      expect(result.patch.executionState).toMatchObject({ status: "completed", childCarrierClaim: claim });
    });

    it("parks blocked without recording any execution decision and leaves the stage armed", () => {
      const before = parkedReviewState();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: before,
        },
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Approve refused by done-transition guard; waiting on SUP-15878 route gap",
      });

      // No decision is written to the review ledger.
      expect(result.decision).toBeUndefined();
      // The armed stage is left byte-identical: the patch carries no
      // executionState so the stored state (every field) is untouched.
      expect(result.patch.executionState).toBeUndefined();
      expect(JSON.stringify(before)).toBe(
        JSON.stringify({
          status: "pending",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          changesRequestedCount: 0,
        }),
      );
    });

    it("requires a comment to park blocked", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: parkedReviewState(),
          },
          policy,
          requestedStatus: "blocked",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
        }),
      ).toThrow(/requires a comment/);
    });

    it("keeps the changes_requested coercion for every other non-in_review status", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: parkedReviewState(),
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs another pass",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageId: reviewStageId,
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toMatchObject({
        stageId: reviewStageId,
        outcome: "changes_requested",
      });
    });

    it("leaves the allowBoardOverride escape untouched for a board actor", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: parkedReviewState(),
        },
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "board override",
      });

      // The board path still dissolves the execution state (its documented
      // escape hatch), so a board actor does NOT get the participant park.
      expect(result.patch.executionState).toBeNull();
      expect(result.decision).toBeUndefined();
    });

    it("re-arms via in_review and the subsequent approval lands on the same stage id", () => {
      // 1. Park: the card goes blocked with the review stage still armed.
      const park = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: parkedReviewState(),
        },
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "waiting on dependency",
      });
      expect(park.patch.executionState).toBeUndefined();

      // The stored state after parking is exactly the pending review state.
      const parkedState = parkedReviewState() as Record<string, unknown>;

      // 2. Re-arm: PATCH in_review re-pends the same pending stage.
      const rearm = applyIssueExecutionPolicyTransition({
        issue: {
          status: "blocked",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: parkedState,
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });
      const rearmState = rearm.patch.executionState as Record<string, unknown>;
      expect(rearm.patch.status).toBe("in_review");
      expect(rearmState.status).toBe("pending");
      // A rebuilt stage would mint a new id; the round history is dropped.
      expect(rearmState.currentStageId).toBe(reviewStageId);
      expect(rearmState.currentParticipant).toEqual({ type: "agent", agentId: qaAgentId });
      expect(rearmState.completedStageIds).toEqual([]);
      expect(rearmState.lastDecisionOutcome).toBe(null);
      expect(rearmState.changesRequestedCount).toBe(0);

      // 3. Approve: the decision lands on the same review stage id.
      const approve = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: rearm.patch.executionState as IssueExecutionState,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "LGTM",
      });
      expect(approve.decision).toMatchObject({
        stageId: reviewStageId,
        outcome: "approved",
      });
    });
  });

  describe("review-only policy (no approval stage)", () => {
    const policy = reviewOnlyPolicy();
    const reviewStageId = policy.stages[0].id;

    it("reviewer approval completes the policy", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "LGTM",
      });

      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [reviewStageId],
        lastDecisionOutcome: "approved",
      });
      expect(result.decision).toMatchObject({
        stageType: "review",
        outcome: "approved",
      });
    });
  });

  describe("approval-only policy (no review stage)", () => {
    const policy = approvalOnlyPolicy();

    it("executor completion routes directly to approval", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
      });
    });
  });

  describe("access control", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("non-participant cannot advance the active stage", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: { assigneeUserId: boardUserId },
          actor: { agentId: coderAgentId },
          commentBody: "Trying to bypass review",
        }),
      ).toThrow("Only the active reviewer or approver can advance");
    });

    // Board ruling 2026-10-02 (F1 server half): the refusal is caller-aware. The
    // prefix stays byte-identical (agent doctrine quotes it); details carry the
    // caller's seat, the stage and its participant, and a next action (the seat
    // label plus a pointer to control-plane-403.md §7) that also follows the prefix.
    function refusalFor(actor: { agentId: string }, opts: { viaAncestorHatch?: boolean } = {}) {
      try {
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor,
          actorViaAncestorHatch: opts.viaAncestorHatch,
          commentBody: "Trying to bypass review",
        });
      } catch (err) {
        return err as HttpError;
      }
      throw new Error("expected the transition to be refused");
    }

    it("the return assignee gets its seat label and the pointer; the participant travels in details", () => {
      const err = refusalFor({ agentId: coderAgentId });
      expect(err).toBeInstanceOf(HttpError);
      expect(err.status).toBe(422);
      expect(
        err.message.startsWith("Only the active reviewer or approver can advance the current execution stage. "),
      ).toBe(true);
      const details = err.details as { callerSeat: string; nextAction: string; currentParticipant: unknown };
      expect(details.callerSeat).toBe("returnAssignee");
      expect(details.nextAction).toBe(
        "Your seat: returnAssignee. This is a seat-authority refusal: see control-plane-403.md §7 for the next step.",
      );
      expect(err.message).toBe(
        `Only the active reviewer or approver can advance the current execution stage. ${details.nextAction}`,
      );
      expect(details.currentParticipant).toEqual({ type: "agent", agentId: qaAgentId, userId: null });
    });

    it("the stage holder's assignee-only write keeps the prefix and names its seat currentParticipant", () => {
      let err: HttpError | null = null;
      try {
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: undefined,
          requestedAssigneePatch: { assigneeAgentId: coderAgentId },
          actor: { agentId: qaAgentId },
          commentBody: "Handing back",
        });
      } catch (e) {
        err = e as HttpError;
      }
      expect(err).toBeInstanceOf(HttpError);
      expect(err!.status).toBe(422);
      expect(
        err!.message.startsWith("Only the active reviewer or approver can advance the current execution stage. "),
      ).toBe(true);
      const details = err!.details as { callerSeat: string; nextAction: string };
      expect(details.callerSeat).toBe("currentParticipant");
      expect(details.nextAction).toBe(
        "Your seat: currentParticipant. This is a seat-authority refusal: see control-plane-403.md §7 for the next step.",
      );
    });

    it("an unrelated agent is seat other; an ancestor writing through the hatch is seat ancestor-hatch", () => {
      expect((refusalFor({ agentId: ctoAgentId }).details as { callerSeat: string }).callerSeat).toBe("other");
      const hatch = refusalFor({ agentId: ctoAgentId }, { viaAncestorHatch: true });
      expect((hatch.details as { callerSeat: string }).callerSeat).toBe("ancestor-hatch");
      expect(hatch.message).toContain("Your seat: ancestor-hatch.");
    });

    it("board override can cancel an active review without recording an approval decision", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Cancelling this task",
      });

      expect(result.patch).toEqual({ executionState: null });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override can cancel a drifted pending review without rebuilding the pending stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "blocked",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Cancelling this drifted task",
      });

      expect(result.patch).toEqual({ executionState: null });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override reassignment to an eligible participant re-pends the stage", () => {
      const multiReviewerPolicy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);
      const multiReviewerStageId = multiReviewerPolicy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: multiReviewerPolicy,
          executionState: {
            status: "pending",
            currentStageId: multiReviewerStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: multiReviewerPolicy,
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Swapping the reviewer",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: multiReviewerStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: ctoAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
      expect(result.decision).toBeUndefined();
    });

    it("board override reassignment to a non-participant dissolves the review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Handing the task back",
      });

      expect(result.patch).toEqual({ executionState: null, status: "in_progress" });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override unassignment dissolves the review instead of stranding in_review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: null },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Unassigning the reviewer",
      });

      expect(result.patch).toEqual({ executionState: null, status: "in_progress" });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    describe("board override on a completed workflow (SUP-15305)", () => {
      const approvalStageId = policy.stages[1].id;
      const completedState: Record<string, unknown> = {
        status: "completed",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [reviewStageId, approvalStageId],
        lastDecisionId: null,
        lastDecisionOutcome: "approved",
      };

      it("keeps the completed projection on a board block so a later in_review cannot drift from a durable approval", () => {
        const durableDecisionId = "9c085e9b-9c08-49c0-89c0-9c085e9b9c08";
        const kept: Record<string, unknown> = {
          ...completedState,
          lastDecisionId: durableDecisionId,
          completedStageRounds: { [reviewStageId]: "2026-11-27T09:06:57.644Z" },
          approvalStatus: { finalDelivery: { headSha: "a".repeat(40) } },
        };
        const blocked = applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: kept,
          },
          policy,
          requestedStatus: "blocked",
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          commentBody: "Parking the approved card",
        });
        // The completed ladder must survive the block. Nulling it lets a later
        // in_review re-arm from nothing while the durable approved row remains.
        expect(blocked.patch).not.toHaveProperty("executionState");
        expect(blocked.decision).toBeUndefined();

        expect(() =>
          applyIssueExecutionPolicyTransition({
            issue: {
              status: "blocked",
              assigneeAgentId: coderAgentId,
              assigneeUserId: null,
              executionPolicy: policy,
              executionState: kept,
            },
            policy,
            requestedStatus: "in_review",
            requestedAssigneePatch: {},
            actor: { userId: boardUserId },
            allowBoardOverride: true,
            commentBody: "Re-open for review",
          }),
        ).toThrow("cannot move this issue to in_review");
      });

      it("keeps completed projections when done or cancelled cards are blocked", () => {
        for (const terminalStatus of ["done", "cancelled"] as const) {
          const blocked = applyIssueExecutionPolicyTransition({
            issue: {
              status: terminalStatus,
              assigneeAgentId: coderAgentId,
              assigneeUserId: null,
              executionPolicy: policy,
              executionState: completedState,
            },
            policy,
            requestedStatus: "blocked",
            requestedAssigneePatch: {},
            actor: { userId: boardUserId },
            allowBoardOverride: true,
            commentBody: "Parking the approved card",
          });
          expect(blocked.patch).not.toHaveProperty("executionState");

          expect(() =>
            applyIssueExecutionPolicyTransition({
              issue: {
                status: "blocked",
                assigneeAgentId: coderAgentId,
                assigneeUserId: null,
                executionPolicy: policy,
                executionState: completedState,
              },
              policy,
              requestedStatus: "in_review",
              requestedAssigneePatch: {},
              actor: { userId: boardUserId },
              allowBoardOverride: true,
              commentBody: "Re-open for review",
            }),
          ).toThrow("cannot move this issue to in_review");
        }
      });

      it("keeps the completed projection for a non-terminal status (blocked/in_progress/todo)", () => {
        for (const status of ["blocked", "in_progress", "todo"] as const) {
          const result = applyIssueExecutionPolicyTransition({
            issue: {
              status: "blocked",
              assigneeAgentId: coderAgentId,
              assigneeUserId: null,
              executionPolicy: policy,
              executionState: completedState,
            },
            policy,
            requestedStatus: status,
            requestedAssigneePatch: {},
            actor: { userId: boardUserId },
            allowBoardOverride: true,
            commentBody: "Overriding the stuck review",
          });
          expect(result.patch).not.toHaveProperty("executionState");
          expect(result.decision).toBeUndefined();
        }
      });

      it("keeps the completed state on a board done/cancelled close (SUP-24054)", () => {
        // A successful close leaves nothing stuck to dissolve. The done guard
        // already read the pre-patch row, so a null here only destroyed the
        // completed ladder record (completedStageIds, approvalStatus).
        const approvalStatus = {
          finalDelivery: { owner: "TEA-Core", repo: "paperclip", number: 404, headSha: "a".repeat(40) },
        };
        for (const status of ["done", "cancelled"] as const) {
          const result = applyIssueExecutionPolicyTransition({
            issue: {
              status: "in_progress",
              assigneeAgentId: coderAgentId,
              assigneeUserId: null,
              executionPolicy: policy,
              executionState: { ...completedState, approvalStatus },
            },
            policy,
            requestedStatus: status,
            requestedAssigneePatch: {},
            actor: { userId: boardUserId },
            allowBoardOverride: true,
            commentBody: "Closing the approved card",
          });
          expect(result.patch).not.toHaveProperty("executionState");
          expect(result.decision).toBeUndefined();
        }
      });

      it("keeps the completed projection when a board moves the card to backlog", () => {
        const result = applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: completedState,
          },
          policy,
          requestedStatus: "backlog",
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          commentBody: "Send the approved card back to the pool",
        });
        expect(result.patch).not.toHaveProperty("executionState");
        expect(result.decision).toBeUndefined();
      });

      it("keeps the completed projection on a human reassignment", () => {
        const humanUserId = "55555555-5555-4555-8555-555555555555";
        const result = applyIssueExecutionPolicyTransition({
          issue: {
            status: "blocked",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: completedState,
          },
          policy,
          requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: humanUserId },
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          commentBody: "Hand the approved card to a person",
        });
        expect(result.patch).not.toHaveProperty("executionState");
        expect(result.decision).toBeUndefined();
      });

      it("keeps the completed projection on a board unassign", () => {
        const result = applyIssueExecutionPolicyTransition({
          issue: {
            status: "blocked",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: completedState,
          },
          policy,
          requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: null },
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          commentBody: "Unassigning the reviewer",
        });
        expect(result.patch).not.toHaveProperty("executionState");
        expect(result.decision).toBeUndefined();
      });

      it("fails loud (422) instead of returning an empty patch when board overrides to in_review", () => {
        expect(() =>
          applyIssueExecutionPolicyTransition({
            issue: {
              status: "blocked",
              assigneeAgentId: coderAgentId,
              assigneeUserId: null,
              executionPolicy: policy,
              executionState: completedState,
            },
            policy,
            requestedStatus: "in_review",
            requestedAssigneePatch: {},
            actor: { userId: boardUserId },
            allowBoardOverride: true,
            commentBody: "Trying to re-arm review",
          }),
        ).toThrow("cannot move this issue to in_review");
      });

      it("still re-arms a null projection instead of restoring a completed one", () => {
        const result = applyIssueExecutionPolicyTransition({
          issue: {
            status: "blocked",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: null,
          },
          policy,
          requestedStatus: "in_review",
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          commentBody: "Fresh review",
        });
        expect(result.patch.status).toBe("in_review");
        expect(result.patch.executionState).toMatchObject({
          status: "pending",
          currentStageId: reviewStageId,
          completedStageIds: [],
          lastDecisionId: null,
        });
        expect(result.decision).toBeUndefined();
      });

      it("still clears executionState when a board blocks an active pending stage", () => {
        const result = applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "blocked",
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          commentBody: "Parking an open review",
        });
        expect(result.patch.executionState).toBeNull();
        expect(result.decision).toBeUndefined();
      });

      it("re-arms a replacement stage and refuses done until that stage is decided again", () => {
        const replacementStageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const replacement = normalizeIssueExecutionPolicy({
          stages: [{ id: replacementStageId, type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
        })!;
        const issue = {
          status: "blocked" as const,
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: completedState,
        };

        const sameStages = applyIssueExecutionPolicyTransition({
          issue,
          policy,
          previousPolicy: policy,
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          rearmPointer: true,
        });
        expect(sameStages.patch).toEqual({});
        expect(sameStages.decision).toBeUndefined();

        const rearmed = applyIssueExecutionPolicyTransition({
          issue,
          policy: replacement,
          previousPolicy: policy,
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          rearmPointer: true,
        });
        expect(rearmed.patch.status).toBe("in_review");
        expect(rearmed.decision).toBeUndefined();
        const rearmedState = rearmed.patch.executionState as {
          status: string;
          currentStageId: string;
          completedStageIds: string[];
        };
        expect(rearmedState).toMatchObject({
          status: "pending",
          currentStageId: replacementStageId,
        });
        expect(rearmedState.completedStageIds).not.toContain(replacementStageId);

        // The old approval names a stage the replacement policy no longer has,
        // so it cannot authorize a close of the re-armed card.
        expect(listCurrentPolicyApprovedStageIds({
          issue: {
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionState: completedState,
          },
          policy: replacement,
          decisions: [{
            id: "9c085e9b-9c08-49c0-89c0-9c085e9b9c08",
            stageId: reviewStageId,
            stageType: "review",
            outcome: "approved",
            actorAgentId: qaAgentId,
            actorUserId: null,
            createdAt: new Date("2026-11-27T09:06:57.644Z"),
          }],
          boardDecisionParticipants: new Map(),
          closer: { type: "agent", agentId: coderAgentId, userId: null },
        })).toEqual([]);

        const reopened = {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: replacement,
          executionState: rearmed.patch.executionState as Record<string, unknown>,
        };
        expect(() =>
          applyIssueExecutionPolicyTransition({
            issue: reopened,
            policy: replacement,
            requestedStatus: "done",
            requestedAssigneePatch: {},
            actor: { agentId: coderAgentId },
            commentBody: "Closing without another review",
          }),
        ).toThrow("Only the active reviewer or approver can advance");

        const boardDone = applyIssueExecutionPolicyTransition({
          issue: reopened,
          policy: replacement,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          allowBoardOverride: true,
          commentBody: "Board close without another review",
        });
        expect(boardDone.decision).toBeUndefined();
        expect(boardDone.patch.executionState).not.toMatchObject({ status: "completed" });

        const decided = applyIssueExecutionPolicyTransition({
          issue: reopened,
          policy: replacement,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "Reviewed again",
        });
        expect(decided.decision).toMatchObject({
          stageId: replacementStageId,
          outcome: "approved",
        });
        expect(decided.patch.executionState).toMatchObject({
          status: "completed",
          completedStageIds: [replacementStageId],
        });
      });

      it("leaves a non-board done on a completed workflow a no-op (#7893)", () => {
        const result = applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: completedState,
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          allowBoardOverride: false,
          commentBody: "Done",
        });
        expect(result.patch).toEqual({});
      });
    });

    it("non-participant can still post non-advancing updates", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Just a note",
      });

      // No error — just no patch modifications
      expect(result.patch).toEqual({});
    });
  });

  describe("comment requirements", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("approval without comment throws", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "",
        }),
      ).toThrow(/Approving a review or approval stage requires a comment.*same PATCH request.*prior comments are not considered/);
    });

    it("changes requested without comment throws", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "in_progress",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: null,
        }),
      ).toThrow(/Requesting changes requires a comment.*same PATCH request.*prior comments are not considered/);
    });

    it("whitespace-only comment is treated as empty", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "   ",
        }),
      ).toThrow("requires a comment");
    });
  });

  describe("policy removal mid-flow", () => {
    it("clears execution state when policy removed and returns to executor", () => {
      // Use a real UUID for currentStageId so parseIssueExecutionState succeeds
      const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: null,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch.executionState).toBeNull();
      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    });

    it("clears execution state without assignee change when not in_review", () => {
      const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: {
            status: "changes_requested",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy: null,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.executionState).toBeNull();
      // Not in_review, so no status/assignee change
      expect(result.patch.status).toBeUndefined();
    });
  });

  describe("a stale board clear cannot wipe a completed projection", () => {
    it("drops a clearing patch computed before the reviewer commits the completed projection", () => {
      const policy = twoStagePolicy();
      const pendingIssue = {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: policy.stages[0].type,
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      };
      const computedBeforeApproval = applyIssueExecutionPolicyTransition({
        issue: pendingIssue,
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Park the open review",
      });
      expect(computedBeforeApproval.patch.executionState).toBeNull();

      const completedAfterApproval = {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "completed",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
          lastDecisionId: "9c085e9b-9c08-49c0-89c0-9c085e9b9c08",
          lastDecisionOutcome: "approved",
        },
      };
      const freshOnLockedRow = applyIssueExecutionPolicyTransition({
        issue: completedAfterApproval,
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Park the open review",
      });
      const lockedPatch: Record<string, unknown> = {
        status: "blocked",
        executionState: computedBeforeApproval.patch.executionState,
      };
      retainCompletedProjectionAgainstStaleClear({ patch: lockedPatch, fresh: freshOnLockedRow });
      expect(lockedPatch).not.toHaveProperty("executionState");
      expect(lockedPatch.status).toBe("blocked");
    });
  });

  describe("reopening from done/cancelled clears active state", () => {
    it("reopening a done issue clears an active execution state", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "done",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: policy.stages[0].type,
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "todo",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch.executionState).toBeNull();
    });

    it("reopening a cancelled card with an active workflow still clears execution state", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "cancelled",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: policy.stages[0].type,
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "todo",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch.executionState).toBeNull();
      expect(result.decision).toBeUndefined();
    });
  });

  describe("durable approvals survive a reopen (SUP-24054)", () => {
    // The SUP-24036 shape: the policy returns to the delivering agent, the
    // review stage has another participant, a reopen nulled the projection,
    // and the stage's latest decision row is `approved`. The route resolves
    // `decidedStageIds` from those rows with listCurrentPolicyApprovedStageIds.
    function reviewPolicyReturningToCoder() {
      return normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: coderAgentId,
        stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      })!;
    }

    const approvedHead = "b".repeat(40);

    function coderDoneOnNullState(policy: IssueExecutionPolicy, decidedStageIds?: string[], decidedStagesHeadSha: string | null = approvedHead) {
      return applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Closing after the approved delivery",
        ...(decidedStageIds ? { decidedStageIds, decidedStagesHeadSha } : {}),
      });
    }

    it("closes on a completed projection of the policy's stages when every stage holds a current approval (SUP-24233)", () => {
      const policy = reviewPolicyReturningToCoder();
      const result = coderDoneOnNullState(policy, [policy.stages[0].id]);

      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        currentStageId: null,
        currentParticipant: null,
        completedStageIds: [policy.stages[0].id],
        lastDecisionOutcome: "approved",
      });
      expect(result.workflowControlledAssignment).toBeUndefined();
      expect(result.decision).toBeUndefined();
    });

    it("builds the completed projection from the policy's stages only, never an earlier projection id (SUP-24233)", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "changes_requested",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
            reviewRequest: null,
            completedStageIds: ["99999999-9999-4999-8999-999999999999"],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Closing after the approved delivery",
        decidedStageIds: [policy.stages[1].id, policy.stages[0].id],
        decidedStagesHeadSha: approvedHead,
      });

      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: policy.stages.map((stage) => stage.id),
        lastDecisionOutcome: "approved",
        returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
      });
    });

    it("closes without a completed projection when the approvals are bound to no single head (SUP-24233)", () => {
      const policy = reviewPolicyReturningToCoder();
      const result = coderDoneOnNullState(policy, [policy.stages[0].id], null);

      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
      expect(result.patch.executionState).toBeUndefined();
      expect(result.decision).toBeUndefined();
    });

    it("binds a stage's approval to a head only when its latest row names exactly that full 40-hex head (SUP-24233)", () => {
      const row = (id: string, stageId: string, createdAt: string, deliveredHeadSha: string | null) =>
        ({ id, stageId, createdAt: new Date(createdAt), deliveredHeadSha });
      const headA = "a".repeat(40);
      const headB = "b".repeat(40);

      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headA), row("d-2", "s2", "2026-11-12T19:01:00Z", headA.toUpperCase())], ["s1", "s2"], headA)).toEqual([]);
      // The latest row of a stage decides its head, not an older approval.
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headA), row("d-2", "s1", "2026-11-12T19:30:00Z", headB)], ["s1"], headB)).toEqual([]);
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headB), row("d-2", "s1", "2026-11-12T19:30:00Z", headA)], ["s1"], headB))
        .toEqual([{ stageId: "s1", deliveredHeadSha: headA }]);
      // Another head, no head (a legacy row), no row, and an abbreviated head are all unbound.
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headA), row("d-2", "s2", "2026-11-12T19:01:00Z", headB)], ["s1", "s2"], headA))
        .toEqual([{ stageId: "s2", deliveredHeadSha: headB }]);
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", null)], ["s1"], headA))
        .toEqual([{ stageId: "s1", deliveredHeadSha: null }]);
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headA)], ["s1", "s2"], headA))
        .toEqual([{ stageId: "s2", deliveredHeadSha: null }]);
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headA.slice(0, 12))], ["s1"], headA))
        .toEqual([{ stageId: "s1", deliveredHeadSha: headA.slice(0, 12) }]);
      // An abbreviated or missing head being closed matches no row, not even an equal abbreviation.
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headA.slice(0, 12))], ["s1"], headA.slice(0, 12)))
        .toEqual([{ stageId: "s1", deliveredHeadSha: headA.slice(0, 12) }]);
      expect(durableApprovalHeadMismatches([row("d-1", "s1", "2026-11-12T19:00:00Z", headA)], ["s1"], null))
        .toEqual([{ stageId: "s1", deliveredHeadSha: headA }]);
    });

    it("lists every stage a decision-less close rests on, including one whose latest row records no head (SUP-24233)", () => {
      const head = "a".repeat(40);
      const [s1, s2, s3, s4] = [1, 2, 3, 4].map((n) => `0000000${n}-0000-4000-8000-000000000000`);
      const row = (id: string, stageId: string, createdAt: string, outcome: string, deliveredHeadSha: string | null) =>
        ({ id, stageId, createdAt: new Date(createdAt), outcome, deliveredHeadSha });
      const policy = { stages: [{ id: s1 }, { id: s2 }, { id: s3 }, { id: s4 }] };
      const decisions = [
        // s1: approved with a head -> counted.
        row("d-1", s1, "2026-11-12T19:00:00Z", "approved", head),
        // s2: completed in the state, latest row names a head -> counted even when not approved.
        row("d-2", s2, "2026-11-12T19:00:00Z", "changes_requested", head),
        // s3: approved but its latest row records no head -> counted (the head check refuses it).
        row("d-3", s3, "2026-11-12T19:00:00Z", "approved", head),
        row("d-4", s3, "2026-11-12T19:30:00Z", "approved", null),
        // s4: approved with a head, but skipped -> not counted.
        row("d-5", s4, "2026-11-12T19:00:00Z", "approved", head),
        // a row for a stage outside the policy is ignored.
        row("d-6", "99999999-9999-4999-8999-999999999999", "2026-11-12T19:00:00Z", "approved", head),
      ];
      const pendingState = {
        status: "pending",
        currentStageId: s3,
        currentStageIndex: 2,
        currentStageType: "review",
        currentParticipant: null,
        returnAssignee: null,
        reviewRequest: null,
        completedStageIds: [s2],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      };

      expect(reliedApprovalStageIds({ policy, states: [pendingState, null], decisions, skippedStageIds: [s4] }))
        .toEqual([s1, s2, s3]);
      expect(reliedApprovalStageIds({ policy: null, states: [], decisions })).toEqual([]);
    });

    it("still arms the stage when no durable approval exists", () => {
      const policy = reviewPolicyReturningToCoder();
      const result = coderDoneOnNullState(policy);

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[0].id,
        completedStageIds: [],
      });
      expect(result.workflowControlledAssignment).toBe(true);
    });

    it("re-arms from the first stage when only some stages are approved", () => {
      const policy = twoStagePolicy();
      const [reviewStage] = policy.stages;
      const result = coderDoneOnNullState(policy, [policy.stages[1].id]);

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStage.id,
        completedStageIds: [],
      });
    });

    it("arms a stage whose latest decision is changes_requested (fail closed)", () => {
      const policy = reviewPolicyReturningToCoder();
      const stageId = policy.stages[0].id;
      const decidedStageIds = listCurrentPolicyApprovedStageIds({
        issue: { assigneeAgentId: coderAgentId, assigneeUserId: null, executionState: null },
        policy,
        decisions: [
          { id: "d-1", stageId, stageType: "review", outcome: "approved", actorAgentId: qaAgentId, actorUserId: null, createdAt: new Date("2026-11-12T19:09:34Z") },
          { id: "d-2", stageId, stageType: "review", outcome: "changes_requested", actorAgentId: qaAgentId, actorUserId: null, createdAt: new Date("2026-11-12T19:30:00Z") },
        ],
        boardDecisionParticipants: new Map(),
        closer: { type: "agent", agentId: coderAgentId, userId: null },
      });
      expect(decidedStageIds).toEqual([]);

      const result = coderDoneOnNullState(policy, decidedStageIds);
      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({ status: "pending", currentStageId: stageId });
    });
  });

  describe("durable approvals must hold under the current policy (SUP-24054 release-assurance B1/B2)", () => {
    const otherAgentId = "44444444-4444-4444-8444-444444444444";
    const boardDeciderUserId = "board-decider";
    const approvedAt = new Date("2026-11-12T19:09:34Z");

    function ladder(reviewParticipants: Array<{ type: "agent"; agentId: string }> = [{ type: "agent", agentId: qaAgentId }]) {
      return normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: coderAgentId,
        stages: [
          { type: "review", participants: reviewParticipants },
          { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
        ],
      })!;
    }

    function row(overrides: Partial<DurableApprovalDecisionRow> & { stageId: string }): DurableApprovalDecisionRow {
      return {
        id: `d-${overrides.stageId}-${overrides.actorAgentId ?? overrides.actorUserId ?? "none"}`,
        stageType: "review",
        outcome: "approved",
        actorAgentId: null,
        actorUserId: null,
        createdAt: approvedAt,
        ...overrides,
      };
    }

    function approvedIds(input: {
      policy: IssueExecutionPolicy;
      decisions: DurableApprovalDecisionRow[];
      board?: Array<[string, { type: "agent"; agentId: string } | { type: "user"; userId: string } | null]>;
      issue?: { assigneeAgentId?: string | null; assigneeUserId?: string | null; createdByAgentId?: string | null };
      closer?: { type: "agent"; agentId: string } | { type: "user"; userId: string };
    }) {
      return listCurrentPolicyApprovedStageIds({
        issue: { assigneeAgentId: coderAgentId, assigneeUserId: null, executionState: null, ...input.issue },
        policy: input.policy,
        decisions: input.decisions,
        boardDecisionParticipants: new Map(
          (input.board ?? []).map(([id, principal]) => [
            id,
            principal === null ? null : { agentId: null, userId: null, ...principal },
          ]),
        ),
        closer: input.closer ? { agentId: null, userId: null, ...input.closer } : null,
      });
    }

    it("counts approvals by current agent and user participants", () => {
      const policy = ladder();
      const [review, approval] = policy.stages;
      expect(
        approvedIds({
          policy,
          decisions: [
            row({ stageId: review.id, actorAgentId: qaAgentId }),
            row({ stageId: approval.id, stageType: "approval", actorUserId: ctoUserId }),
          ],
        }),
      ).toEqual([review.id, approval.id]);
    });

    it("counts a board stage decision recorded for a current participant", () => {
      const policy = ladder();
      const [review, approval] = policy.stages;
      const boardReview = row({ id: "board-review", stageId: review.id, actorUserId: boardDeciderUserId });
      const boardApproval = row({ id: "board-approval", stageId: approval.id, stageType: "approval", actorUserId: boardDeciderUserId });
      expect(
        approvedIds({
          policy,
          decisions: [boardReview, boardApproval],
          board: [
            ["board-review", { type: "agent", agentId: qaAgentId }],
            ["board-approval", { type: "user", userId: ctoUserId }],
          ],
        }),
      ).toEqual([review.id, approval.id]);
    });

    it("drops an approval whose agent is no longer a participant of the stage", () => {
      const policy = ladder([{ type: "agent", agentId: otherAgentId }]);
      const [review] = policy.stages;
      expect(approvedIds({ policy, decisions: [row({ stageId: review.id, actorAgentId: qaAgentId })] })).toEqual([]);
    });

    it("drops a board stage decision whose participant was replaced, or that names none", () => {
      const policy = ladder([{ type: "agent", agentId: otherAgentId }]);
      const [review] = policy.stages;
      const boardReview = row({ id: "board-review", stageId: review.id, actorUserId: boardDeciderUserId });
      expect(approvedIds({ policy, decisions: [boardReview], board: [["board-review", { type: "agent", agentId: qaAgentId }]] })).toEqual([]);
      expect(approvedIds({ policy, decisions: [boardReview], board: [["board-review", null]] })).toEqual([]);
    });

    it("drops a user approval that is neither a participant's nor a board stage decision", () => {
      const policy = ladder();
      const [, approval] = policy.stages;
      expect(
        approvedIds({ policy, decisions: [row({ stageId: approval.id, stageType: "approval", actorUserId: boardDeciderUserId })] }),
      ).toEqual([]);
    });

    it("drops an approval after the stage type was flipped", () => {
      const policy = ladder();
      const [review] = policy.stages;
      expect(
        approvedIds({ policy, decisions: [row({ stageId: review.id, stageType: "approval", actorAgentId: qaAgentId })] }),
      ).toEqual([]);
    });

    it("drops every approval once any decision row names a stage the policy no longer carries", () => {
      const policy = ladder();
      const [review, approval] = policy.stages;
      const removedStageId = "99999999-9999-4999-8999-999999999999";
      expect(
        approvedIds({
          policy,
          decisions: [
            row({ stageId: review.id, actorAgentId: qaAgentId }),
            row({ stageId: approval.id, stageType: "approval", actorUserId: ctoUserId }),
            row({ stageId: removedStageId, outcome: "changes_requested", actorAgentId: otherAgentId }),
          ],
        }),
      ).toEqual([]);
    });

    it("drops a self-approval by the return assignee, matched case-insensitively", () => {
      // The decider is listed on the stage with exactly its recorded letter
      // case, so stage membership holds; only the case-folded self-approval
      // exclusion (the stricter direction) can drop it.
      const returnAgentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const policy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: returnAgentId,
        stages: [
          {
            type: "review",
            participants: [
              { type: "agent", agentId: qaAgentId },
              { type: "agent", agentId: returnAgentId.toUpperCase() },
            ],
          },
        ],
      })!;
      const [review] = policy.stages;
      expect(
        approvedIds({
          policy,
          decisions: [row({ stageId: review.id, actorAgentId: returnAgentId.toUpperCase() })],
          issue: { assigneeAgentId: otherAgentId },
        }),
      ).toEqual([]);
    });

    it("compares stage membership exactly: a decider that matches a participant only by letter case does not count", () => {
      const participantId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const policy = ladder([{ type: "agent", agentId: participantId }]);
      const [review] = policy.stages;
      expect(approvedIds({ policy, decisions: [row({ stageId: review.id, actorAgentId: participantId })] })).toEqual([review.id]);
      expect(
        approvedIds({ policy, decisions: [row({ stageId: review.id, actorAgentId: participantId.toUpperCase() })] }),
      ).toEqual([]);
    });

    it("compares a board stage decision's participant exactly", () => {
      const participantId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const policy = ladder([{ type: "agent", agentId: participantId }]);
      const [review] = policy.stages;
      const boardReview = row({ id: "board-review", stageId: review.id, actorUserId: boardDeciderUserId });
      expect(
        approvedIds({ policy, decisions: [boardReview], board: [["board-review", { type: "agent", agentId: participantId }]] }),
      ).toEqual([review.id]);
      expect(
        approvedIds({
          policy,
          decisions: [boardReview],
          board: [["board-review", { type: "agent", agentId: participantId.toUpperCase() }]],
        }),
      ).toEqual([]);
    });

    it("drops a self-approval by the current assignee, the delivery author of the done", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
          { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
        ],
      })!;
      const [review, approval] = policy.stages;
      expect(
        approvedIds({ policy, decisions: [row({ stageId: review.id, actorAgentId: qaAgentId })], issue: { assigneeAgentId: qaAgentId } }),
      ).toEqual([]);
      expect(
        approvedIds({
          policy,
          decisions: [row({ stageId: approval.id, stageType: "approval", actorUserId: ctoUserId })],
          issue: { assigneeAgentId: null, assigneeUserId: ctoUserId },
        }),
      ).toEqual([]);
    });

    it("drops a row with no recorded actor", () => {
      const policy = ladder();
      const [review] = policy.stages;
      expect(approvedIds({ policy, decisions: [row({ stageId: review.id })] })).toEqual([]);
    });

    it("drops an approval by the closer of the done", () => {
      const policy = ladder();
      const [review, approval] = policy.stages;
      expect(
        approvedIds({
          policy,
          decisions: [row({ stageId: review.id, actorAgentId: qaAgentId.toUpperCase() })],
          closer: { type: "agent", agentId: qaAgentId },
        }),
      ).toEqual([]);
      expect(
        approvedIds({
          policy,
          decisions: [row({ stageId: approval.id, stageType: "approval", actorUserId: ctoUserId })],
          closer: { type: "user", userId: ctoUserId },
        }),
      ).toEqual([]);
    });

    it("drops a board user's own board stage decision when that user closes", () => {
      const policy = ladder();
      const [review] = policy.stages;
      const boardReview = row({ id: "board-review", stageId: review.id, actorUserId: boardDeciderUserId });
      const board: Array<[string, { type: "agent"; agentId: string }]> = [["board-review", { type: "agent", agentId: qaAgentId }]];
      expect(approvedIds({ policy, decisions: [boardReview], board })).toEqual([review.id]);
      expect(
        approvedIds({ policy, decisions: [boardReview], board, closer: { type: "user", userId: boardDeciderUserId } }),
      ).toEqual([]);
    });

    it("drops a board stage decision recorded for a self-approval principal's seat", () => {
      const policy = ladder([
        { type: "agent", agentId: qaAgentId },
        { type: "agent", agentId: coderAgentId },
      ]);
      const [review] = policy.stages;
      const boardReview = row({ id: "board-review", stageId: review.id, actorUserId: boardDeciderUserId });
      expect(
        approvedIds({
          policy,
          decisions: [boardReview],
          board: [["board-review", { type: "agent", agentId: coderAgentId }]],
          issue: { assigneeAgentId: otherAgentId },
        }),
      ).toEqual([]);
    });

    it("keeps re-arm-review behaviour when an approval no longer holds", () => {
      const policy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: coderAgentId,
        stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      })!;
      const [review] = policy.stages;
      const decidedStageIds = approvedIds({
        policy,
        decisions: [row({ stageId: review.id, stageType: "approval", actorAgentId: qaAgentId })],
      });
      const result = applyIssueExecutionPolicyTransition({
        issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, executionPolicy: policy, executionState: null },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Closing after the approved delivery",
        decidedStageIds,
      });
      expect(result.patch.status).toBe("in_review");
      expect(result.patch.executionState).toMatchObject({ status: "pending", currentStageId: review.id });
    });
  });

  describe("no-op transitions", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("non-done status change without review context is a no-op", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toEqual({});
    });

    it("coerces a malformed executor in_review patch into the first policy stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: { assigneeUserId: boardUserId },
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
        },
      });
    });

    it("reasserts the active stage when issue status drifted out of in_review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageId: reviewStageId,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
        },
      });
    });

    it("no policy and no state is a no-op", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
        },
        policy: null,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toEqual({});
    });

    it("does not auto-start workflow when policy is added to an already in_review issue", () => {
      const reviewOnly = reviewOnlyPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: boardUserId,
          executionPolicy: null,
          executionState: null,
        },
        policy: reviewOnly,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toEqual({});
    });

    it("null policy + in_review degrades gracefully instead of throwing", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
        },
        policy: null,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toEqual({});
    });

    it("null policy + in_review with existing state clears execution state", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: boardUserId,
          executionPolicy: null,
          executionState: {
            status: "pending",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: null,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        executionState: null,
      });
    });
  });

  describe("multi-participant stages", () => {
    it("selects the preferred participant when explicitly requested", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId },
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
      });

      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
    });

    it("falls back to first participant when no preference given", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
      });

      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    });

    it("excludes the return assignee from participant selection", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: coderAgentId },
            { type: "agent", agentId: qaAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      // coderAgentId is the returnAssignee, so QA should be selected
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    });

    it("skips a self-review-only stage and completes the workflow", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: coderAgentId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch).toMatchObject({
        executionState: {
          status: "completed",
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
          // The skip is now recorded. Without this the stage id sits in
          // completedStageIds looking exactly like an approved stage, and the
          // skip writes no decision row, so nothing afterwards can tell the
          // two apart.
          skippedStageIds: [policy.stages[0].id],
        },
      });
      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
    });

    it("refuses to route an approval stage to its own return assignee", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "agent", agentId: coderAgentId }] },
      ]);
      const reviewStageId = policy.stages[0].id;

      // Advancing out of the review stage has to select a participant for the
      // approval stage. Its only participant IS the return assignee, so there
      // is no one eligible and the transition fails loud. Before this fix the
      // runtime fell back to the excluded principal and the coder approved its
      // own work, recorded as an ordinary `approved` decision.
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "QA signoff complete",
        }),
      ).toThrow(/No eligible approval participant is configured/);
    });

    it("skips a self-review-only review stage and advances to approval", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: coderAgentId }],
        },
        {
          type: "approval",
          participants: [{ type: "user", userId: ctoUserId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: ctoUserId,
        executionState: {
          status: "pending",
          currentStageType: "approval",
          currentParticipant: { type: "user", userId: ctoUserId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
        },
      });
    });
  });

  describe("final stage completion terminates the policy (#7893)", () => {
    function threeStagePolicy() {
      return makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: ctoAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ]);
    }

    it("final-stage approval completes even when earlier completedStageIds are stale", () => {
      const policy = threeStagePolicy();
      const approvalStageId = policy.stages[2].id;
      // completedStageIds reference stage ids from a previous version of the
      // embedded policy (stage ids regenerate when the policy is re-sent or
      // edited mid-flow); only the active final stage id still matches.
      const staleStageIds = [
        "99999999-9999-4999-8999-999999999991",
        "99999999-9999-4999-8999-999999999992",
      ];
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 2,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: staleStageIds,
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved, ship it",
      });

      // Must terminate the policy, not wrap around to the first stage.
      // SUP-14590: the stale ids from a prior policy revision are pruned out of the
      // carried-forward completedStageIds (they are not part of this revision's
      // stages); only the current revision's final stage id survives. Termination
      // is unchanged — the final-stage approval still completes the policy.
      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [approvalStageId],
        lastDecisionOutcome: "approved",
      });
      expect(result.droppedStageIds).toEqual(staleStageIds);
      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "approved",
      });
    });

    it("non-final stage approval still advances forward to the next stage", () => {
      const policy = threeStagePolicy();
      const firstStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: firstStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA pass",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[1].id,
        currentStageIndex: 1,
        completedStageIds: [firstStageId],
      });
    });

    it("final-stage changes requested still returns to the executor", () => {
      const policy = threeStagePolicy();
      const approvalStageId = policy.stages[2].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 2,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [policy.stages[0].id, policy.stages[1].id],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Needs rework before release",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageId: approvalStageId,
        lastDecisionOutcome: "changes_requested",
      });
    });

    it("a completed execution state does not restart the workflow on done", () => {
      const policy = threeStagePolicy();
      // Completed state whose stage ids no longer match the current policy
      // (e.g. policy re-sent with regenerated ids after the chain finished).
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [
              "99999999-9999-4999-8999-999999999991",
              "99999999-9999-4999-8999-999999999992",
              "99999999-9999-4999-8999-999999999993",
            ],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Closing out",
      });

      // No rewind to the first stage — the caller's done is allowed through.
      // SUP-14590: the stale ids from a prior policy revision are pruned even on
      // this no-op transition, so the persisted state stays scoped to the
      // current policy and the drop is surfaced for the audit log.
      expect(result.droppedStageIds).toEqual([
        "99999999-9999-4999-8999-999999999991",
        "99999999-9999-4999-8999-999999999992",
        "99999999-9999-4999-8999-999999999993",
      ]);
      expect(result.patch).toEqual({
        executionState: {
          status: "completed",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          skippedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: "approved",
        },
      });
    });
  });

  describe("changes requested with no return assignee", () => {
    it("throws when requesting changes with no return assignee", () => {
      const policy = twoStagePolicy();
      const reviewStageId = policy.stages[0].id;
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "in_progress",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "Changes needed",
        }),
      ).toThrow("no return assignee");
    });
  });

  describe("approval stage changes requested → bounces back to executor", () => {
    it("approver requests changes during approval stage", () => {
      const policy = twoStagePolicy();
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 1,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [reviewStageId],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Not happy with the approach, needs rework",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageType: "approval",
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "changes_requested",
      });
    });
  });

  describe("user participants", () => {
    it("handles user-type reviewer participant correctly", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "user", userId: boardUserId }] },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(boardUserId);
    });
  });

  describe("policy edits while a stage is active", () => {
    it("clears the active execution state when its stage is removed from the policy", () => {
      const reviewAndApproval = twoStagePolicy();
      const approvalOnly = approvalOnlyPolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: reviewAndApproval,
          executionState: {
            status: "pending",
            currentStageId: reviewAndApproval.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: approvalOnly,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionState: null,
      });
    });

    it("reassigns the active stage when the current participant is removed", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);
      const updatedPolicy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: ctoAgentId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: {
          ...updatedPolicy,
          stages: [{ ...updatedPolicy.stages[0], id: policy.stages[0].id }],
        },
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: ctoAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: ctoAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
        },
      });
    });
  });

  describe("replacing executionPolicy mid-cycle must not let done skip a live review", () => {
    it("rejects done when a new executionPolicy regenerates the stage id during changes_requested", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: originalPolicy,
            executionState: {
              status: "changes_requested",
              currentStageId: originalPolicy.stages[0].id,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: "changes_requested",
            },
          },
          // A brand-new policy object has freshly generated stage ids, so the
          // stored currentStageId from the live review no longer resolves.
          policy: replacementPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
        }),
      ).toThrow(expect.objectContaining({ status: 422, details: { code: "unexecuted_review_stage" } }));
    });

    it("rejects done when a new executionPolicy regenerates the stage id during a pending review", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: originalPolicy,
            executionState: {
              status: "pending",
              currentStageId: originalPolicy.stages[0].id,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy: replacementPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
        }),
      ).toThrow(expect.objectContaining({ status: 422, details: { code: "unexecuted_review_stage" } }));
    });

    it("lets a board cancellation through: the live cycle is abandoned, not claimed complete", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      // The orphaned cycle is cleared; the requested `cancelled` itself is
      // applied by the caller, so the transition emits no status override.
      expect(result.patch).toEqual({ executionState: null });
    });

    it("lets a routine non-done status change through on the same abandon-and-clear path", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch).toEqual({ executionState: null });
    });

    it("still allows a bare status: done to route to the stored reviewer when the policy is unchanged", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "changes_requested",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
      });
    });

    it("still allows a policy edit with no requested status to clear the orphaned stage and return to the executor", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        executionState: null,
      });
    });
  });

  describe("monitor policy", () => {
    it("schedules a one-shot monitor on an active agent-owned issue", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
          monitorAttemptCount: 0,
          monitorNextCheckAt: null,
          monitorLastTriggeredAt: null,
          monitorNotes: null,
          monitorScheduledBy: null,
        },
        policy,
        previousPolicy: null,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        monitorExplicitlyUpdated: true,
      });

      expect(result.patch.monitorNextCheckAt).toEqual(new Date("2026-04-11T12:30:00.000Z"));
      expect(result.patch.monitorScheduledBy).toBe("board");
      expect(result.patch.executionState).toMatchObject({
        status: "idle",
        monitor: {
          status: "scheduled",
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      });
    });

    it("auto-clears a scheduled monitor when the issue moves to done", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "assignee",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "idle",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: {
              status: "scheduled",
              nextCheckAt: "2026-04-11T12:30:00.000Z",
              lastTriggeredAt: null,
              attemptCount: 0,
              notes: "Check deployment",
              scheduledBy: "assignee",
              clearedAt: null,
              clearReason: null,
            },
          },
          monitorAttemptCount: 0,
          monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
          monitorLastTriggeredAt: null,
          monitorNotes: "Check deployment",
          monitorScheduledBy: "assignee",
        },
        policy,
        previousPolicy: policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.executionPolicy).toEqual({
        mode: "normal",
        commentRequired: true,
        stages: [],
      });
      expect(result.patch.monitorNextCheckAt).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        monitor: {
          status: "cleared",
          clearReason: "done",
        },
      });
    });

    it("auto-clears a scheduled monitor when the issue moves to cancelled", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "assignee",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "idle",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: {
              status: "scheduled",
              nextCheckAt: "2026-04-11T12:30:00.000Z",
              lastTriggeredAt: null,
              attemptCount: 0,
              notes: "Check deployment",
              scheduledBy: "assignee",
              clearedAt: null,
              clearReason: null,
            },
          },
          monitorAttemptCount: 0,
          monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
          monitorLastTriggeredAt: null,
          monitorNotes: "Check deployment",
          monitorScheduledBy: "assignee",
        },
        policy,
        previousPolicy: policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.executionPolicy).toEqual({
        mode: "normal",
        commentRequired: true,
        stages: [],
      });
      expect(result.patch.monitorNextCheckAt).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        monitor: {
          status: "cleared",
          clearReason: "cancelled",
        },
      });
    });

    it("schedules a monitor on a blocked agent-owned issue", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "blocked",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
        },
        policy,
        previousPolicy: null,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        monitorExplicitlyUpdated: true,
      });

      expect(result.patch.monitorNextCheckAt).toEqual(new Date("2026-04-11T12:30:00.000Z"));
      expect(result.patch.monitorScheduledBy).toBe("board");
      expect(result.patch.executionState).toMatchObject({
        status: "idle",
        monitor: {
          status: "scheduled",
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      });
    });

    it("rejects explicitly scheduling a monitor on an invalid issue state", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "todo",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: true,
        }),
      ).toThrow("Monitor can only be scheduled");
    });

    it("rejects scheduling a monitor on a backlog status regardless of monitorExplicitlyUpdated", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "backlog",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: false,
        }),
      ).toThrow("Monitor can only be scheduled");
    });

    it("rejects scheduling a monitor on a todo status regardless of monitorExplicitlyUpdated", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "todo",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: false,
        }),
      ).toThrow("Monitor can only be scheduled");
    });

    it("rejects a status transition that would silently clear an active monitor", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "assignee",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "idle",
              currentStageId: null,
              currentStageIndex: null,
              currentStageType: null,
              currentParticipant: null,
              returnAssignee: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
              monitor: {
                status: "scheduled",
                nextCheckAt: "2026-04-11T12:30:00.000Z",
                lastTriggeredAt: null,
                attemptCount: 0,
                notes: "Check deployment",
                scheduledBy: "assignee",
                clearedAt: null,
                clearReason: null,
              },
            },
            monitorAttemptCount: 0,
            monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
            monitorLastTriggeredAt: null,
            monitorNotes: "Check deployment",
            monitorScheduledBy: "assignee",
          },
          policy,
          previousPolicy: policy,
          requestedStatus: "todo",
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
        }),
      ).toThrow("Monitor can only be scheduled");
    });

    it("preserves a scheduled monitor when the issue moves to blocked", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "assignee",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "idle",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: {
              status: "scheduled",
              nextCheckAt: "2026-04-11T12:30:00.000Z",
              lastTriggeredAt: null,
              attemptCount: 0,
              notes: "Check deployment",
              scheduledBy: "assignee",
              clearedAt: null,
              clearReason: null,
            },
          },
          monitorAttemptCount: 0,
          monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
          monitorLastTriggeredAt: null,
          monitorNotes: "Check deployment",
          monitorScheduledBy: "assignee",
        },
        policy,
        previousPolicy: policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.monitorNextCheckAt).toEqual(new Date("2026-04-11T12:30:00.000Z"));
      expect(result.patch.monitorWakeRequestedAt).toBeNull();
      expect(result.patch.executionPolicy).toBeUndefined();
      expect(result.patch.executionState).toBeUndefined();
    });

    it("does not collapse executionPolicy to null when stripping a monitor-only policy", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2099-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "assignee",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "idle",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: {
              status: "scheduled",
              nextCheckAt: "2099-04-11T12:30:00.000Z",
              lastTriggeredAt: null,
              attemptCount: 0,
              notes: "Check deployment",
              scheduledBy: "assignee",
              clearedAt: null,
              clearReason: null,
            },
          },
          monitorAttemptCount: 0,
          monitorNextCheckAt: new Date("2099-04-11T12:30:00.000Z"),
          monitorLastTriggeredAt: null,
          monitorNotes: "Check deployment",
          monitorScheduledBy: "assignee",
        },
        policy: null,
        previousPolicy: policy,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        monitorExplicitlyUpdated: true,
      });

      expect(result.patch.executionPolicy).toEqual({
        mode: "normal",
        commentRequired: true,
        stages: [],
      });
    });

    it("rejects explicitly re-arming a monitor after max attempts are exhausted", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2099-04-11T12:30:00.000Z",
          maxAttempts: 1,
          scheduledBy: "assignee",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
            monitorAttemptCount: 1,
            monitorNextCheckAt: null,
            monitorLastTriggeredAt: null,
            monitorNotes: null,
            monitorScheduledBy: "assignee",
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: true,
        }),
      ).toThrow("Monitor bounds are already exhausted");
    });

    describe("stripMonitorFromExecutionPolicy (SUP-14374)", () => {
      const fullPolicy = () =>
        normalizeIssueExecutionPolicy({
          stages: [],
          monitor: {
            nextCheckAt: "2026-04-11T12:30:00.000Z",
            scheduledBy: "assignee",
          },
          returnAssigneeAgentId: ctoAgentId,
          reviewPreset: {
            id: "low_trust_review",
            version: 1,
            rawOutputDisposition: "quarantine",
          },
          authorizationPolicy: {
            trustBoundary: {
              mode: "low_trust_review",
              allowedAgentIds: [qaAgentId],
            },
          },
          maxReviewRounds: 3,
        })!;

      it("removes only the monitor key, preserving every other policy field", () => {
        const policy = fullPolicy();
        const stripped = stripMonitorFromExecutionPolicy(policy)!;
        expect(stripped.monitor).toBeUndefined();
        expect(stripped.returnAssigneeAgentId).toBe(ctoAgentId);
        expect(stripped.reviewPreset).toEqual({
          id: "low_trust_review",
          version: 1,
          rawOutputDisposition: "quarantine",
        });
        expect(stripped.authorizationPolicy).toEqual({
          trustBoundary: {
            mode: "low_trust_review",
            allowedAgentIds: [qaAgentId],
          },
        });
        expect(stripped.maxReviewRounds).toBe(3);
        expect(stripped.mode).toBe("normal");
        expect(stripped.commentRequired).toBe(true);
        expect(stripped.stages).toEqual([]);
      });

      it("passes null through as null and returns policies without a monitor unchanged", () => {
        expect(stripMonitorFromExecutionPolicy(null)).toBeNull();
        const noMonitor = normalizeIssueExecutionPolicy({
          stages: [],
          returnAssigneeAgentId: ctoAgentId,
        })!;
        expect(stripMonitorFromExecutionPolicy(noMonitor)).toBe(noMonitor);
      });
    });

    it("monitor fire preserves executionPolicy fields (buildIssueMonitorTriggeredPatch, SUP-14374)", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          scheduledBy: "assignee",
        },
        returnAssigneeAgentId: ctoAgentId,
        reviewPreset: {
          id: "low_trust_review",
          version: 1,
          rawOutputDisposition: "quarantine",
        },
        authorizationPolicy: {
          trustBoundary: {
            mode: "low_trust_review",
            allowedAgentIds: [qaAgentId],
          },
        },
        maxReviewRounds: 2,
      })!;

      const patch = buildIssueMonitorTriggeredPatch({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
          monitorAttemptCount: 0,
          monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
          monitorLastTriggeredAt: null,
          monitorNotes: null,
          monitorScheduledBy: "assignee",
        },
        policy,
        triggeredAt: new Date("2026-04-11T12:35:00.000Z"),
      });

      expect(patch.monitorLastTriggeredAt).toEqual(new Date("2026-04-11T12:35:00.000Z"));
      expect(patch.monitorAttemptCount).toBe(1);
      const firedPolicy = patch.executionPolicy as Record<string, unknown>;
      expect(firedPolicy.monitor).toBeUndefined();
      expect(firedPolicy.returnAssigneeAgentId).toBe(ctoAgentId);
      expect(firedPolicy.reviewPreset).toEqual({
        id: "low_trust_review",
        version: 1,
        rawOutputDisposition: "quarantine",
      });
      expect(firedPolicy.authorizationPolicy).toEqual({
        trustBoundary: {
          mode: "low_trust_review",
          allowedAgentIds: [qaAgentId],
        },
      });
      expect(firedPolicy.maxReviewRounds).toBe(2);
    });
  });

  describe("returnAssigneeAgentId routing", () => {
    const returnAgentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    function policyWithReturnAssignee(returnAssigneeAgentId: string) {
      return normalizeIssueExecutionPolicy({
        returnAssigneeAgentId,
        stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      })!;
    }

    it("bounces to configured returnAssigneeAgentId on changes_requested", () => {
      const policy = policyWithReturnAssignee(returnAgentId);
      const reviewStageId = policy.stages[0].id;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs fixes",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(returnAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        returnAssignee: { type: "agent", agentId: returnAgentId },
        lastDecisionOutcome: "changes_requested",
      });
    });

    it("falls back to legacy returnAssignee when returnAssigneeAgentId is not set", () => {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs fixes",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        returnAssignee: { type: "agent", agentId: coderAgentId },
        lastDecisionOutcome: "changes_requested",
      });
    });

    it("routes changes_requested to a forced return assignee even when returnAssigneeAgentId is set", () => {
      const policy = policyWithReturnAssignee(returnAgentId);
      const reviewStageId = policy.stages[0].id;
      const summarizerAgentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs fixes",
        forcedReturnAssignee: { type: "agent", agentId: summarizerAgentId, userId: null },
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(summarizerAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        returnAssignee: { type: "agent", agentId: summarizerAgentId },
        lastDecisionOutcome: "changes_requested",
      });
    });

    it("keeps legacy routing when forcedReturnAssignee is null", () => {
      const policy = policyWithReturnAssignee(returnAgentId);
      const reviewStageId = policy.stages[0].id;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs fixes",
        forcedReturnAssignee: null,
      });

      expect(result.patch.assigneeAgentId).toBe(returnAgentId);
    });
  });

  describe("isReviewChangesRequestedTransition (SUP-15768 gate)", () => {
    function pendingReviewState(currentStageId: string): IssueExecutionState {
      return {
        status: "pending",
        currentStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        reviewRequest: null,
      };
    }

    it("true for the SUP-15750 shape: pending review stage + a request-changes status", () => {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;
      for (const status of ["in_progress", "todo", "blocked"] as const) {
        expect(
          isReviewChangesRequestedTransition({
            policy,
            executionState: pendingReviewState(reviewStageId),
            requestedStatus: status,
          }),
        ).toBe(true);
      }
    });

    it("false when there is no execution state (the comment-reopen regression shape)", () => {
      const policy = reviewOnlyPolicy();
      expect(
        isReviewChangesRequestedTransition({
          policy,
          executionState: null,
          requestedStatus: "todo",
        }),
      ).toBe(false);
    });

    it("false when there is no execution policy", () => {
      expect(
        isReviewChangesRequestedTransition({
          policy: null,
          executionState: pendingReviewState("stale-stage-id"),
          requestedStatus: "in_progress",
        }),
      ).toBe(false);
    });

    it("false when the active stage is not pending", () => {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;
      const state = pendingReviewState(reviewStageId);
      expect(
        isReviewChangesRequestedTransition({
          policy,
          executionState: { ...state, status: "completed" },
          requestedStatus: "in_progress",
        }),
      ).toBe(false);
    });

    it("false for a re-arm to in_review", () => {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;
      expect(
        isReviewChangesRequestedTransition({
          policy,
          executionState: pendingReviewState(reviewStageId),
          requestedStatus: "in_review",
        }),
      ).toBe(false);
    });

    it("false for an approval to done", () => {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;
      expect(
        isReviewChangesRequestedTransition({
          policy,
          executionState: pendingReviewState(reviewStageId),
          requestedStatus: "done",
        }),
      ).toBe(false);
    });

    it("false when no status is requested", () => {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;
      expect(
        isReviewChangesRequestedTransition({
          policy,
          executionState: pendingReviewState(reviewStageId),
          requestedStatus: undefined,
        }),
      ).toBe(false);
    });

    it("false when the active stage is an approval stage, not a review stage", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ]);
      const approvalStageId = policy.stages[1].id;
      expect(
        isReviewChangesRequestedTransition({
          policy,
          executionState: pendingReviewState(approvalStageId),
          requestedStatus: "in_progress",
        }),
      ).toBe(false);
    });

    it("false when the current stage id is not present in the policy (stale)", () => {
      const policy = reviewOnlyPolicy();
      expect(
        isReviewChangesRequestedTransition({
          policy,
          executionState: pendingReviewState("00000000-0000-4000-8000-000000000000"),
          requestedStatus: "in_progress",
        }),
      ).toBe(false);
    });
  });

  describe("a stage gated solely by its own return assignee fails loud", () => {
    it("refuses to make the approval stage pending when its sole participant is the return assignee", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "agent", agentId: coderAgentId }] },
      ]);
      const reviewStageId = policy.stages[0].id;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "QA signoff complete",
        }),
      ).toThrow(/No eligible approval participant is configured/);
    });
  });
});

describe("return-assignee exclusion is absolute (reverses SUP-10602 allowSelfAsFallback)", () => {
    it("workflow-start path: the workflow starts, then refuses the self-gated approval stage", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "agent", agentId: coderAgentId }] },
      ]);
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
      });

      // QA's approval clears the review stage, and the runtime then has to pick
      // a participant for the approval stage. Its only participant is the
      // return assignee, so there is nobody eligible. SUP-10602 made this fall
      // back to the coder and let it approve its own issue; it must fail loud.
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: result.patch.executionState as IssueExecutionState,
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "QA signoff complete",
        }),
      ).toThrow(/No eligible approval participant is configured/);
      expect(approvalStageId).toBeTruthy();
    });

    // NOTE: a pending state that already names the return assignee as the stage
    // participant is now unreachable — selectStageParticipant can never emit
    // one. The decision path still honours a hand-built state, so the guard
    // lives at the point the state is CREATED, plus
    // assertIssueExecutionPolicyGatesAreEnforceable() at the write path so the
    // policy cannot be stored in the first place.
    it("active-stage path: the self-gated approval stage is never made pending", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "agent", agentId: coderAgentId }] },
      ]);
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: null,
            assigneeUserId: ctoUserId,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "QA signoff complete",
        }),
      ).toThrow(/No eligible approval participant is configured/);
      expect(approvalStageId).toBeTruthy();
    });

    it("self-review protection is preserved when an alternative participant exists", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: coderAgentId },
            { type: "agent", agentId: qaAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    });

    it("auto-skip of self-review-only stage is preserved", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: coderAgentId }],
        },
        {
          type: "approval",
          participants: [{ type: "user", userId: ctoUserId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: ctoUserId,
        executionState: {
          status: "pending",
          currentStageType: "approval",
          currentParticipant: { type: "user", userId: ctoUserId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
        },
      });
    });

    it("throw message names the stage type and id and mentions return-assignee exclusion", () => {
      // A genuinely zero-participant stage throws for the same reason a
      // self-gated one does: nobody eligible. normalizeIssueExecutionPolicy
      // strips such a stage, so the policy object is hand-built here to
      // exercise the active-stage throw site directly.
      const zeroParticipantStage = {
        id: "00000000-0000-4000-8000-000000000001",
        type: "review" as const,
        approvalsNeeded: 1 as const,
        participants: [],
      };
      const policy = {
        mode: "normal" as const,
        commentRequired: true,
        stages: [zeroParticipantStage],
      };

      const executionState = {
        status: "pending" as const,
        currentStageId: zeroParticipantStage.id,
        currentStageIndex: 0,
        currentStageType: "review" as const,
        currentParticipant: null,
        returnAssignee: { type: "agent" as const, agentId: coderAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null as null,
      };

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState,
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          commentBody: "Done",
        }),
      ).toThrow(expect.objectContaining({
        status: 422,
        message: expect.stringMatching(new RegExp(`review.*${zeroParticipantStage.id}.*return assignee`)),
      }));
    });
  });

describe("review round circuit breaker", () => {
  const policy = reviewOnlyPolicy();
  const reviewStageId = policy.stages[0].id;

  function reviewPendingIssue(overrides: Record<string, unknown> = {}, stateOverrides: Record<string, unknown> = {}) {
    return {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      responsibleUserId: boardUserId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        ...stateOverrides,
      },
      ...overrides,
    };
  }

  it("counts agent-initiated changes-requested rounds on the hand-back", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round one feedback",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 1,
    });
    // Below the cap: no escalation signal is emitted.
    expect(result.reviewEscalation).toBeUndefined();
  });

  it("carries the round count through the executor's resubmission", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: policy,
        executionState: {
          status: "changes_requested",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: "changes_requested",
          changesRequestedCount: 2,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Addressed round two",
    });

    expect(result.patch.status).toBe("in_review");
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      changesRequestedCount: 2,
    });
  });

  it("escalates the pending stage to the responsible human at the round cap", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({}, { changesRequestedCount: 2 }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round three feedback — still not converging",
    });

    // The decision is still recorded, but the stage stays pending with the
    // responsible human as participant instead of bouncing to the executor.
    expect(result.decision).toMatchObject({ outcome: "changes_requested" });
    expect(result.patch.status).toBe("in_review");
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentStageId: reviewStageId,
      currentParticipant: { type: "user", userId: boardUserId },
      changesRequestedCount: 3,
    });
  });

  it("emits the reviewEscalation signal only on the round-cap escalation (SUP-14805)", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({}, { changesRequestedCount: 2 }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round three feedback — still not converging",
    });

    expect(result.reviewEscalation).toMatchObject({
      escalatedToUserId: boardUserId,
      stageId: reviewStageId,
      stageType: "review",
      maxRounds: BASE_MAX_REVIEW_ROUNDS,
      changesRequestedCount: 3,
      returnAssignee: { type: "agent", agentId: coderAgentId },
    });
  });

  it("honours a custom maxReviewRounds override in the escalation signal", () => {
    const strictPolicy = { ...policy, maxReviewRounds: 1 } as typeof policy;
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({ executionPolicy: strictPolicy }, { changesRequestedCount: 0 }),
      policy: strictPolicy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Still not converging",
    });

    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.reviewEscalation).toMatchObject({
      escalatedToUserId: boardUserId,
      maxRounds: 1,
      changesRequestedCount: 1,
    });
  });

  it("keeps the escalated hold sticky across unrelated transitions", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.executionState).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBeUndefined();
  });

  it("rejects a non-escalated actor advancing the stage during the hold", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: reviewPendingIssue(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          {
            currentParticipant: { type: "user", userId: boardUserId },
            changesRequestedCount: 3,
          },
        ),
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Agent trying to close it anyway",
      }),
    ).toThrow("Only the escalated reviewer can advance the current execution stage");
  });

  it("rejects a non-escalated actor reassigning the issue during the hold", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: reviewPendingIssue(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          {
            currentParticipant: { type: "user", userId: boardUserId },
            changesRequestedCount: 3,
          },
        ),
        policy,
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { agentId: coderAgentId },
      }),
    ).toThrow("Only the escalated reviewer can advance the current execution stage");
  });

  it("re-asserts the hold when the assignee has drifted away from the escalated human", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        // Assignee drifted back to the agent reviewer while the state still
        // records the escalated human as participant.
        { assigneeAgentId: qaAgentId, assigneeUserId: null },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.status).toBe("in_review");
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "user", userId: boardUserId },
      changesRequestedCount: 3,
    });
    // Drift re-assertion of an existing hold is idempotent: it must NOT emit a
    // fresh escalation signal, otherwise every drift PATCH would mint a card.
    expect(result.reviewEscalation).toBeUndefined();
  });

  it("resets the counter when the escalated human requests changes", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Human direction: do X instead",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      changesRequestedCount: 0,
    });
    // A human resetting the round is not an escalation: no signal.
    expect(result.reviewEscalation).toBeUndefined();
  });

  it("lets the escalated human approve the stage", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Good enough — shipping",
    });

    expect(result.decision).toMatchObject({ outcome: "approved" });
    expect(result.patch.executionState).toMatchObject({
      status: "completed",
      changesRequestedCount: 0,
    });
  });

  it("keeps handing back to the executor when no responsible human exists", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({ responsibleUserId: null }, { changesRequestedCount: 9 }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round ten feedback",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 10,
    });
  });

  it("honors a policy maxReviewRounds override", () => {
    const strictPolicy = normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      maxReviewRounds: 1,
    })!;
    const stageId = strictPolicy.stages[0].id;

    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: strictPolicy,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      },
      policy: strictPolicy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "First and only agent round",
    });

    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "user", userId: boardUserId },
      changesRequestedCount: 1,
    });
  });

  describe("effective round ceiling (R20)", () => {
    const arbiterId = "44444444-4444-4444-8444-444444444444";
    const stallEscalation = { afterRounds: 2, toAgentId: arbiterId };

    function agentRound(withPolicy: typeof policy, changesRequestedCount: number) {
      return applyIssueExecutionPolicyTransition({
        issue: reviewPendingIssue({ executionPolicy: withPolicy }, { changesRequestedCount }),
        policy: withPolicy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: `Round ${changesRequestedCount + 1} feedback`,
      });
    }

    it("keeps the ceiling of 3 without stallEscalation", () => {
      const second = agentRound(policy, 1);
      expect(second.patch.status).toBe("in_progress");
      expect(second.reviewEscalation).toBeUndefined();

      const third = agentRound(policy, 2);
      expect(third.patch.status).toBe("in_review");
      expect(third.patch.assigneeUserId).toBe(boardUserId);
      expect(third.reviewEscalation).toMatchObject({ maxRounds: 3, changesRequestedCount: 3 });
    });

    it("lets a policy with stallEscalation run to 10 rounds before escalating", () => {
      const stalled = { ...policy, stallEscalation } as typeof policy;
      const third = agentRound(stalled, 2);
      expect(third.patch.status).toBe("in_progress");
      expect(third.patch.assigneeAgentId).toBe(coderAgentId);
      expect(third.reviewEscalation).toBeUndefined();

      const ninth = agentRound(stalled, 8);
      expect(ninth.patch.status).toBe("in_progress");
      expect(ninth.reviewEscalation).toBeUndefined();

      const tenth = agentRound(stalled, 9);
      expect(tenth.patch.status).toBe("in_review");
      expect(tenth.patch.assigneeUserId).toBe(boardUserId);
      expect(tenth.reviewEscalation).toMatchObject({ maxRounds: DEFAULT_MAX_REVIEW_ROUNDS, changesRequestedCount: 10 });
    });

    it("honours an explicit maxReviewRounds with and without stallEscalation", () => {
      const plain = { ...policy, maxReviewRounds: 5 } as typeof policy;
      expect(agentRound(plain, 3).reviewEscalation).toBeUndefined();
      expect(agentRound(plain, 4).reviewEscalation).toMatchObject({ maxRounds: 5, changesRequestedCount: 5 });

      const stalled = { ...policy, maxReviewRounds: 4, stallEscalation } as typeof policy;
      expect(agentRound(stalled, 2).reviewEscalation).toBeUndefined();
      expect(agentRound(stalled, 3).reviewEscalation).toMatchObject({ maxRounds: 4, changesRequestedCount: 4 });
    });

    it("keeps a hold escalated at round 3 sticky under a stall-arbiter policy whose ceiling is 10", () => {
      const stalled = { ...policy, stallEscalation } as typeof policy;
      const held = reviewPendingIssue(
        { executionPolicy: stalled, assigneeAgentId: null, assigneeUserId: boardUserId },
        { currentParticipant: { type: "user", userId: boardUserId }, changesRequestedCount: 3 },
      );
      const unrelated = applyIssueExecutionPolicyTransition({
        issue: held,
        policy: stalled,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });
      expect(unrelated.patch.executionState).toBeUndefined();
      expect(unrelated.patch.assigneeAgentId).toBeUndefined();

      const humanApproves = applyIssueExecutionPolicyTransition({
        issue: held,
        policy: stalled,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        commentBody: "Approved from the escalation",
      });
      expect(humanApproves.decision).toMatchObject({ outcome: "approved" });
    });
  });
});

describe("review stall escalation (R20)", () => {
  const arbiterAgentId = "44444444-4444-4444-8444-444444444444";
  const headA = "a".repeat(40);
  const headB = "b".repeat(40);

  type ReviewIssueFixture = {
    status: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    responsibleUserId: string | null;
    executionPolicy: IssueExecutionPolicy;
    executionState: Record<string, unknown>;
  };

  function stallPolicy(): IssueExecutionPolicy {
    return normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      stallEscalation: { afterRounds: 2, toAgentId: arbiterAgentId },
    })!;
  }

  function pendingReview(
    policy: IssueExecutionPolicy,
    stateOverrides: Record<string, unknown> = {},
    issueOverrides: Record<string, unknown> = {},
  ): ReviewIssueFixture {
    return {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      responsibleUserId: boardUserId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        deliveryAuthor: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        ...stateOverrides,
      },
      ...issueOverrides,
    } as ReviewIssueFixture;
  }

  function decide(
    policy: IssueExecutionPolicy,
    issue: ReviewIssueFixture,
    actor: { agentId?: string; userId?: string },
    requestedStatus: string | undefined,
    commentBody?: string,
  ) {
    return applyIssueExecutionPolicyTransition({
      issue,
      policy,
      requestedStatus,
      requestedAssigneePatch: {},
      actor,
      commentBody,
      stallArbiterAvailable: true,
    });
  }

  function arbiterHold(policy: IssueExecutionPolicy, stateOverrides: Record<string, unknown> = {}): ReviewIssueFixture {
    return pendingReview(
      policy,
      {
        currentParticipant: { type: "agent", agentId: arbiterAgentId },
        changesRequestedCount: 2,
        deliveredHeadSha: headA,
        bouncedHeadSha: headA,
        stallHandoff: {
          stageId: policy.stages[0].id,
          arbiterAgentId,
          fromParticipant: { type: "agent", agentId: qaAgentId, userId: null },
          changesRequestedCount: 2,
          signals: ["same_head_rebounced"],
          handedOffAt: "2026-11-05T00:00:00.000Z",
        },
        ...stateOverrides,
      },
      { assigneeAgentId: arbiterAgentId },
    );
  }

  it("keeps today's bounce when the policy has no stallEscalation, even on a re-bounced head", () => {
    const policy = reviewOnlyPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1, deliveredHeadSha: headA, bouncedHeadSha: headA }),
      { agentId: qaAgentId },
      "in_progress",
      "Same finding again\nCode acceptable: yes",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 2 });
  });

  it("hands the stalled stage to the arbiter when the same delivered head is bounced again", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1, deliveredHeadSha: headA, bouncedHeadSha: headA }),
      { agentId: qaAgentId },
      "in_progress",
      "Same finding as last round",
    );

    // The reviewer's decision is still recorded; the stage stays pending on the
    // same stage with the arbiter as its participant, never the implementer.
    expect(result.decision).toMatchObject({ outcome: "changes_requested", stageId: policy.stages[0].id });
    expect(result.patch.status).toBe("in_review");
    expect(result.patch.assigneeAgentId).toBe(arbiterAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentStageId: policy.stages[0].id,
      currentParticipant: { type: "agent", agentId: arbiterAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      changesRequestedCount: 2,
      deliveredHeadSha: headA,
      bouncedHeadSha: headA,
      stallHandoff: {
        stageId: policy.stages[0].id,
        arbiterAgentId,
        fromParticipant: { type: "agent", agentId: qaAgentId },
        changesRequestedCount: 2,
        signals: ["same_head_rebounced"],
      },
    });
    expect(result.stallEscalation).toMatchObject({
      arbiterAgentId,
      afterRounds: 2,
      maxRounds: DEFAULT_MAX_REVIEW_ROUNDS,
      changesRequestedCount: 2,
      signals: ["same_head_rebounced"],
      deliveredHeadSha: headA,
    });
    expect(result.reviewEscalation).toBeUndefined();
    expect(parseIssueExecutionState(result.patch.executionState)?.stallHandoff?.arbiterAgentId).toBe(arbiterAgentId);
  });

  it("hands the stage to the arbiter when the reviewer reports the code acceptable", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1 }),
      { agentId: qaAgentId },
      "in_progress",
      "Remaining finding is the preflight refusal, not the diff.\n- **Code acceptable:** yes",
    );

    expect(result.patch.assigneeAgentId).toBe(arbiterAgentId);
    expect(result.stallEscalation?.signals).toEqual(["code_acceptable"]);
  });

  it("does not escalate a progressing loop: a new head with findings about the code goes back to the implementer", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 3, deliveredHeadSha: headB, bouncedHeadSha: headA }),
      { agentId: qaAgentId },
      "in_progress",
      "New head fixes the retry path; the timeout branch is still wrong. Code acceptable: no",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    // The bounced head becomes the comparison point; the next round starts with
    // no head until its delivery records one.
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 4,
      deliveredHeadSha: null,
      bouncedHeadSha: headB,
    });
  });

  it("does not read a re-delivery that recorded no head as the same head", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1, deliveredHeadSha: null, bouncedHeadSha: headA }),
      { agentId: qaAgentId },
      "in_progress",
      "Still failing",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  it("waits for afterRounds before a stall signal hands the stage off", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 0, deliveredHeadSha: headA, bouncedHeadSha: headA }),
      { agentId: qaAgentId },
      "in_progress",
      "Code acceptable: yes",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  it("never hands the same stage-run to the arbiter twice", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, {
        changesRequestedCount: 4,
        deliveredHeadSha: headA,
        bouncedHeadSha: headA,
        stallHandoff: {
          stageId: policy.stages[0].id,
          arbiterAgentId,
          fromParticipant: { type: "agent", agentId: qaAgentId, userId: null },
          changesRequestedCount: 2,
          signals: ["same_head_rebounced"],
          handedOffAt: "2026-11-05T00:00:00.000Z",
        },
      }),
      { agentId: qaAgentId },
      "in_progress",
      "Same head again. Code acceptable: yes",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({ stallHandoff: { changesRequestedCount: 2 } });
  });

  it("lets the round ceiling escalate to the human after the arbiter", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      arbiterHold(policy, {
        currentParticipant: { type: "agent", agentId: qaAgentId },
        changesRequestedCount: DEFAULT_MAX_REVIEW_ROUNDS - 1,
      }),
      { agentId: qaAgentId },
      "in_progress",
      "Still the same head",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.reviewEscalation).toMatchObject({ escalatedToUserId: boardUserId });
    expect(result.patch.assigneeUserId).toBe(boardUserId);
  });

  it("never hands the stage to the arbiter when it is the return assignee", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, {
        changesRequestedCount: 1,
        deliveredHeadSha: headA,
        bouncedHeadSha: headA,
        returnAssignee: { type: "agent", agentId: arbiterAgentId },
      }),
      { agentId: qaAgentId },
      "in_progress",
      "Same finding as last round",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(arbiterAgentId);
    expect(result.patch.executionState).toMatchObject({ status: "changes_requested" });
  });

  it("never hands the stage to the arbiter when it authored the delivery", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, {
        changesRequestedCount: 1,
        deliveredHeadSha: headA,
        bouncedHeadSha: headA,
        deliveryAuthor: { type: "agent", agentId: arbiterAgentId },
      }),
      { agentId: qaAgentId },
      "in_progress",
      "Same finding as last round",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  it.each([
    ["the caller found the arbiter unavailable (paused or terminated)", false],
    ["the caller never confirmed the arbiter", undefined],
  ])("falls through to the ordinary bounce when %s", (_label, arbiterAvailable) => {
    const policy = stallPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingReview(policy, { changesRequestedCount: 1, deliveredHeadSha: headA, bouncedHeadSha: headA }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Same finding as last round\nCode acceptable: yes",
      ...(arbiterAvailable === undefined ? {} : { stallArbiterAvailable: arbiterAvailable }),
    });

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 2 });
  });

  it.each([
    ["a non-sha string", "not-a-sha"],
    ["a short sha", "abc1234"],
    ["39 hex digits", "a".repeat(39)],
    ["41 hex digits", "a".repeat(41)],
    ["non-hex characters", "g".repeat(40)],
    ["an empty string", ""],
  ])("never reads %s as the same delivered head", (_label, head) => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1, deliveredHeadSha: head, bouncedHeadSha: head }),
      { agentId: qaAgentId },
      "in_progress",
      "Same finding as last round",
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  it("reads a 64-digit sha and differently cased hex as the same head", () => {
    const policy = stallPolicy();
    const sha256Head = "c".repeat(64);
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1, deliveredHeadSha: sha256Head.toUpperCase(), bouncedHeadSha: sha256Head }),
      { agentId: qaAgentId },
      "in_progress",
      "Same finding as last round",
    );

    expect(result.stallEscalation?.signals).toEqual(["same_head_rebounced"]);
  });

  it.each([
    "Code acceptable: yes",
    "code acceptable: YES",
    "- **Code acceptable:** yes",
    "**Code acceptable**: yes",
    "> Code acceptable: **yes**",
    "  * Code acceptable:   yes  ",
  ])("reads the exact marker line %j as code acceptable", (line) => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1 }),
      { agentId: qaAgentId },
      "in_progress",
      `The only open item is the preflight wall.\n${line}\nNothing else.`,
    );

    expect(result.stallEscalation?.signals).toEqual(["code_acceptable"]);
  });

  it.each([
    "Code acceptable: no",
    "Code acceptable: yesterday",
    "Code acceptable: yes, but the timeout branch is wrong",
    "Code acceptable: maybe yes",
    "The Code acceptable: yes line does not apply here",
    "Code acceptable yes",
    "Code is acceptable: yes",
    "Code acceptable: yes.",
  ])("does not read %j as the code-acceptable marker", (line) => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1 }),
      { agentId: qaAgentId },
      "in_progress",
      `Findings below.\n${line}`,
    );

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  it.each([
    ["a backtick fence", "Template for the arbiter:\n```\nCode acceptable: yes\n```"],
    ["a tilde fence with an info string", "~~~md\nCode acceptable: yes\n~~~"],
    ["an unclosed fence", "Example:\n```text\nCode acceptable: yes"],
    ["a longer outer fence holding a shorter one", "````\n```\n```\nCode acceptable: yes\n````"],
  ])("does not read a marker line inside %s as code acceptable", (_fence, body) => {
    const policy = stallPolicy();
    const result = decide(policy, pendingReview(policy, { changesRequestedCount: 1 }), { agentId: qaAgentId }, "in_progress", body);

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  it.each([
    ["backticks plus js", ["```", "```js", "Code acceptable: yes", "```"].join("\n")],
    ["trailing text after the backticks", ["```", "``` trailing text", "Code acceptable: yes", "```"].join("\n")],
    [
      "a nested markdown example",
      ["```", "Nested markdown example:", "```markdown", "# Review template", "Code acceptable: yes", "```"].join("\n"),
    ],
    ["the tilde variant", ["~~~", "~~~ trailing text", "Code acceptable: yes", "~~~"].join("\n")],
    ["a mixed backtick and tilde line", ["```", "```~~~", "Code acceptable: yes", "```"].join("\n")],
    ["a shorter closer", ["````", "```", "Code acceptable: yes", "````"].join("\n")],
    ["a backtick line inside a tilde fence", ["~~~", "```", "Code acceptable: yes", "~~~"].join("\n")],
    ["a tilde line inside a backtick fence", ["```", "~~~", "Code acceptable: yes", "```"].join("\n")],
  ])("does not close a fence on %s", (_shape, body) => {
    const policy = stallPolicy();
    const result = decide(policy, pendingReview(policy, { changesRequestedCount: 1 }), { agentId: qaAgentId }, "in_progress", body);

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  it("closes a CRLF fence on the opener and not on a pseudo-closer", () => {
    const policy = stallPolicy();
    const pseudo = ["```", "```js", "Code acceptable: yes", "```"].join("\r\n");
    const premature = decide(policy, pendingReview(policy, { changesRequestedCount: 1 }), { agentId: qaAgentId }, "in_progress", pseudo);
    expect(premature.stallEscalation).toBeUndefined();
    expect(premature.patch.assigneeAgentId).toBe(coderAgentId);

    const closed = ["```", "exit 2: preflight", "```", "Code acceptable: yes"].join("\r\n");
    const visible = decide(policy, pendingReview(policy, { changesRequestedCount: 1 }), { agentId: qaAgentId }, "in_progress", closed);
    expect(visible.stallEscalation?.signals).toEqual(["code_acceptable"]);
  });

  it.each([
    ["a longer backtick closer", ["```", "exit 2: preflight", "````", "Code acceptable: yes"].join("\n")],
    ["a longer tilde closer", ["~~~", "exit 2: preflight", "~~~~", "Code acceptable: yes"].join("\n")],
    ["a closer with trailing spaces and tabs", ["```", "exit 2: preflight", "``` \t ", "Code acceptable: yes"].join("\n")],
    ["an indented CRLF closer", ["~~~", "exit 2: preflight", "  ~~~~\t", "Code acceptable: yes"].join("\r\n")],
  ])("closes a fence on %s", (_shape, body) => {
    const policy = stallPolicy();
    const result = decide(policy, pendingReview(policy, { changesRequestedCount: 1 }), { agentId: qaAgentId }, "in_progress", body);

    expect(result.stallEscalation?.signals).toEqual(["code_acceptable"]);
  });

  it("reads a marker line after a closed code fence as code acceptable", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      pendingReview(policy, { changesRequestedCount: 1 }),
      { agentId: qaAgentId },
      "in_progress",
      "The wall is upstream:\n```\nexit 2: preflight\n```\nCode acceptable: yes",
    );

    expect(result.stallEscalation?.signals).toEqual(["code_acceptable"]);
  });

  it("compares arbiter ids case-insensitively", () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      stallEscalation: { afterRounds: 2, toAgentId: "ABCDEF00-0000-4000-8000-0000000000AA" },
    })!;
    expect(policy.stallEscalation?.toAgentId).toBe("abcdef00-0000-4000-8000-0000000000aa");

    // The arbiter differs only in case from the return assignee: no hand-off.
    const authored = decide(
      policy,
      pendingReview(policy, {
        changesRequestedCount: 1,
        deliveredHeadSha: headA,
        bouncedHeadSha: headA,
        returnAssignee: { type: "agent", agentId: "ABCDEF00-0000-4000-8000-0000000000AA" },
      }),
      { agentId: qaAgentId },
      "in_progress",
      "Same finding",
    );
    expect(authored.stallEscalation).toBeUndefined();

    // A hold recorded with an upper-case arbiter id stays sticky.
    const held = decide(
      policy,
      pendingReview(
        policy,
        {
          currentParticipant: { type: "agent", agentId: "ABCDEF00-0000-4000-8000-0000000000AA" },
          changesRequestedCount: 2,
          stallHandoff: {
            stageId: policy.stages[0].id,
            arbiterAgentId: "ABCDEF00-0000-4000-8000-0000000000AA",
            fromParticipant: { type: "agent", agentId: qaAgentId, userId: null },
            changesRequestedCount: 2,
            signals: ["same_head_rebounced"],
            handedOffAt: "2026-11-05T00:00:00.000Z",
          },
        },
        { assigneeAgentId: "ABCDEF00-0000-4000-8000-0000000000AA" },
      ),
      { agentId: coderAgentId },
      undefined,
    );
    expect(held.patch.executionState).toBeUndefined();
    expect(held.patch.assigneeAgentId).toBeUndefined();
  });

  it("keeps a policy without stallEscalation free of head bookkeeping through 12 rounds", () => {
    const policy = reviewOnlyPolicy();
    const bookkeepingKeys = ["deliveredHeadSha", "bouncedHeadSha", "stallHandoff"];
    let state: Record<string, unknown> = pendingReview(policy).executionState;
    for (let round = 1; round <= 12; round += 1) {
      const bounce = applyIssueExecutionPolicyTransition({
        issue: { status: "in_review", assigneeAgentId: qaAgentId, assigneeUserId: null, responsibleUserId: null, executionPolicy: policy, executionState: state },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: `Round ${round}: same finding.\nCode acceptable: yes`,
        stallArbiterAvailable: true,
      });
      state = bounce.patch.executionState as Record<string, unknown>;
      expect(state).toMatchObject({ status: "changes_requested", changesRequestedCount: round });
      if (round === 1 || round === 12) {
        for (const key of bookkeepingKeys) expect(state).not.toHaveProperty(key);
      }
      const redelivery = applyIssueExecutionPolicyTransition({
        issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, responsibleUserId: null, executionPolicy: policy, executionState: state },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });
      state = redelivery.patch.executionState as Record<string, unknown>;
      if (round === 1 || round === 12) {
        for (const key of bookkeepingKeys) expect(state).not.toHaveProperty(key);
      }
    }
  });

  it("keeps the arbiter hold sticky across unrelated transitions", () => {
    const policy = stallPolicy();
    const result = decide(policy, arbiterHold(policy), { agentId: coderAgentId }, undefined);

    expect(result.patch.executionState).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBeUndefined();
  });

  it("dissolves the hold back to the configured reviewer once the policy drops stallEscalation", () => {
    const policy = stallPolicy();
    const withoutStall = { ...policy, stallEscalation: undefined };
    const result = applyIssueExecutionPolicyTransition({
      issue: { ...arbiterHold(policy), executionPolicy: withoutStall },
      policy: withoutStall,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "agent", agentId: qaAgentId },
    });
  });

  it("refuses an approval by the arbiter: it advises only and cannot skip the reviewer", () => {
    const policy = stallPolicy();
    expect(() =>
      decide(policy, arbiterHold(policy), { agentId: arbiterAgentId }, "done", "Looks fine to me"),
    ).toThrow("The stall arbiter advises only and cannot approve this review stage");
  });

  const otherAgentId = "55555555-5555-4555-8555-555555555555";
  it.each([
    ["listed beside the reviewer, stallEscalation repointed", [qaAgentId, arbiterAgentId], { afterRounds: 2, toAgentId: otherAgentId }],
    ["listed beside the reviewer, stallEscalation dropped", [qaAgentId, arbiterAgentId], undefined],
    ["replacing the reviewer, stallEscalation dropped", [arbiterAgentId], undefined],
  ] as const)(
    "refuses an approval by the handed-off arbiter %s after the hand-off",
    (_shape, participants, stallEscalation) => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [
          { type: "review", participants: participants.map((agentId) => ({ type: "agent", agentId })) },
          { type: "approval", participants: [{ type: "user", userId: boardUserId }] },
        ],
        ...(stallEscalation ? { stallEscalation } : {}),
      })!;
      expect(() =>
        decide(policy, arbiterHold(policy), { agentId: arbiterAgentId }, "done", "Approved on the arbiter's reading"),
      ).toThrow("The stall arbiter advises only and cannot approve this review stage");
    },
  );

  it("routes the arbiter's directive to the implementer and the next delivery back to the reviewer", () => {
    const policy = stallPolicy();
    const directive = decide(
      policy,
      arbiterHold(policy),
      { agentId: arbiterAgentId },
      "in_progress",
      "Root cause is the stale fixture; regenerate it and redeliver.",
    );

    expect(directive.decision).toMatchObject({ outcome: "changes_requested" });
    expect(directive.stallEscalation).toBeUndefined();
    expect(directive.patch.status).toBe("in_progress");
    expect(directive.patch.assigneeAgentId).toBe(coderAgentId);
    expect(directive.patch.executionState).toMatchObject({
      status: "changes_requested",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      changesRequestedCount: 3,
      stallHandoff: { arbiterAgentId },
    });

    const redelivery = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: policy,
        executionState: directive.patch.executionState as Record<string, unknown>,
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(redelivery.patch.assigneeAgentId).toBe(qaAgentId);
    expect(redelivery.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      stallHandoff: { arbiterAgentId },
    });
  });

  it("lets the arbiter park the card blocked without moving the stage", () => {
    const policy = stallPolicy();
    const result = decide(
      policy,
      arbiterHold(policy),
      { agentId: arbiterAgentId },
      "blocked",
      "Blocked on the preflight owner; unblock by fixing the repo grant.",
    );

    expect(result.decision).toBeUndefined();
    expect(result.patch.executionState).toBeUndefined();
  });

  it("does not trigger on approval stages", () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [{ type: "approval", participants: [{ type: "agent", agentId: qaAgentId }] }],
      stallEscalation: { afterRounds: 2, toAgentId: arbiterAgentId },
    })!;
    const issue = pendingReview(policy, {
      currentStageType: "approval",
      changesRequestedCount: 1,
      deliveredHeadSha: headA,
      bouncedHeadSha: headA,
    });
    const result = decide(policy, issue, { agentId: qaAgentId }, "in_progress", "Code acceptable: yes");

    expect(result.stallEscalation).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
  });

  describe("policy validation", () => {
    const reviewStage = { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] };

    it("carries a valid stallEscalation and leaves it absent when unset", () => {
      expect(stallPolicy().stallEscalation).toEqual({ afterRounds: 2, toAgentId: arbiterAgentId });
      expect(reviewOnlyPolicy()).not.toHaveProperty("stallEscalation");
    });

    it("refuses afterRounds above the resolved round ceiling", () => {
      expect(() =>
        normalizeIssueExecutionPolicy({
          stages: [reviewStage],
          maxReviewRounds: 3,
          stallEscalation: { afterRounds: 4, toAgentId: arbiterAgentId },
        }),
      ).toThrow("must not exceed the review-round ceiling (3)");
      expect(() =>
        normalizeIssueExecutionPolicy({
          stages: [reviewStage],
          stallEscalation: { afterRounds: DEFAULT_MAX_REVIEW_ROUNDS + 1, toAgentId: arbiterAgentId },
        }),
      ).toThrow(`must not exceed the review-round ceiling (${DEFAULT_MAX_REVIEW_ROUNDS})`);
      expect(
        normalizeIssueExecutionPolicy({
          stages: [reviewStage],
          stallEscalation: { afterRounds: DEFAULT_MAX_REVIEW_ROUNDS, toAgentId: arbiterAgentId },
        })?.stallEscalation?.afterRounds,
      ).toBe(DEFAULT_MAX_REVIEW_ROUNDS);
    });

    it.each([
      ["zero afterRounds", { afterRounds: 0, toAgentId: arbiterAgentId }],
      ["fractional afterRounds", { afterRounds: 1.5, toAgentId: arbiterAgentId }],
      ["a non-uuid arbiter", { afterRounds: 2, toAgentId: "coder-le" }],
      ["an unknown key", { afterRounds: 2, toAgentId: arbiterAgentId, overrideReviewer: true }],
    ])("refuses %s", (_label, stallEscalation) => {
      expect(() => normalizeIssueExecutionPolicy({ stages: [reviewStage], stallEscalation })).toThrow(
        "Invalid execution policy",
      );
    });

    it("refuses an arbiter that is the return assignee or a review participant", () => {
      expect(() =>
        normalizeIssueExecutionPolicy({
          stages: [reviewStage],
          returnAssigneeAgentId: arbiterAgentId,
          stallEscalation: { afterRounds: 2, toAgentId: arbiterAgentId },
        }),
      ).toThrow("must not be the policy's returnAssigneeAgentId");
      expect(() =>
        normalizeIssueExecutionPolicy({
          stages: [reviewStage],
          stallEscalation: { afterRounds: 2, toAgentId: qaAgentId },
        }),
      ).toThrow("must not be a review-stage participant");
    });
  });
});

describe("delivery author record (SUP-13899)", () => {
  it("records the delivering author distinctly from the review participant on a hand-PATCH delivery", () => {
    const policy = reviewOnlyPolicy();
    // External-lane shape: the delivery author (coder) is still the issue
    // assignee when the hand PATCH moves the issue to in_review; no explicit
    // assignee write accompanies it.
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: null,
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: null,
    });

    // The recorded shape a gate reads back: the issue assignee is the review
    // participant, but the delivery author is recorded separately, so
    // participant == assignee no longer reads as a self-approved stage.
    expect(result.patch.status).toBe("in_review");
    expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
    });
  });

  it("still fails loud when the only review participant is the delivering author", () => {
    const selfGatedPolicy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
    ]);
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: selfGatedPolicy,
          executionState: null,
        },
        policy: selfGatedPolicy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: null,
      }),
    ).toThrow(/No eligible review participant/);
  });

  it("carries deliveryAuthor forward through the review decision into the completed state", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    const delivered = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: null,
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: null,
    });

    const reviewed = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: delivered.patch.executionState as IssueExecutionState,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "QA signoff complete",
    });
    expect(reviewed.patch.executionState).toMatchObject({
      status: "pending",
      currentStageType: "approval",
      completedStageIds: [reviewStageId],
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
    });

    const completed = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: ctoUserId,
        executionPolicy: policy,
        executionState: reviewed.patch.executionState as IssueExecutionState,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { userId: ctoUserId },
      commentBody: "Ship it",
    });

    expect(completed.patch.executionState).toMatchObject({
      status: "completed",
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
    });
  });

  it("updates deliveryAuthor on re-delivery after changes_requested", () => {
    const policy = reviewOnlyPolicy();
    const reviewStageId = policy.stages[0].id;

    const bounced = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          deliveryAuthor: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round one feedback",
    });
    expect(bounced.patch.executionState).toMatchObject({
      status: "changes_requested",
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
    });

    const reDelivered = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: bounced.patch.executionState as IssueExecutionState,
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: null,
    });
    expect(reDelivered.patch.executionState).toMatchObject({
      status: "pending",
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
    });
  });

  it("records the assignee of record at re-delivery when the issue was handed off mid-bounce", () => {
    const policy = reviewOnlyPolicy();
    const reviewStageId = policy.stages[0].id;

    const bounced = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          deliveryAuthor: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round one feedback",
    });

    // A plain handoff (no stage transition) leaves the recorded state — and
    // its delivery author — untouched.
    const handoff = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: bounced.patch.executionState as IssueExecutionState,
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: { assigneeAgentId: ctoAgentId },
      actor: { userId: boardUserId },
      commentBody: null,
    });
    expect(handoff.patch.executionState).toBeUndefined();

    const reDelivered = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: ctoAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: bounced.patch.executionState as IssueExecutionState,
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: ctoAgentId },
      commentBody: null,
    });
    // The handoff agent is now the delivery author while the return assignee
    // still points at the original author — the two are recorded distinctly.
    expect(reDelivered.patch.executionState).toMatchObject({
      status: "pending",
      deliveryAuthor: { type: "agent", agentId: ctoAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
    });
  });
});

describe("approvalStatus preservation across monitor transitions (SUP-16977)", () => {
  // Measured shape from the SUP-16825 instance: the out-of-band publish record
  // merge-arming writes via jsonb_set into executionState.approvalStatus.
  const approvalStatus = {
    approvedAt: "2026-09-19T01:07:28.641Z",
    publishedAt: "2026-09-19T01:07:28.641Z",
    approvedHeadSha: "a82663a4bb0cfd8927c9cbe58ff6665a3bdeba74",
    publishedHeadSha: "a82663a4bb0cfd8927c9cbe58ff6665a3bdeba74",
    armOutcome: {
      kind: "armed",
      at: "2026-09-19T01:07:30.835Z",
      message: "armed: Auto-merge enabled for tea-core/trading-signal-platform#3651",
    },
  };

  function monitorPolicy() {
    return normalizeIssueExecutionPolicy({
      stages: [],
      monitor: {
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        notes: "Check deployment",
        scheduledBy: "assignee",
      },
    })!;
  }

  // A fully-formed ladder state carrying the out-of-band approvalStatus key.
  function ladderStateWithApproval(monitor: Record<string, unknown> | null = null) {
    return {
      status: "pending",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      deliveryAuthor: null,
      reviewRequest: null,
      completedStageIds: [],
      skippedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      monitor,
      changesRequestedCount: 0,
      pendingSince: "2026-04-11T12:00:00.000Z",
      approvalStatus,
    };
  }

  function scheduledMonitorState() {
    return {
      status: "scheduled",
      nextCheckAt: "2026-04-11T12:30:00.000Z",
      lastTriggeredAt: null,
      attemptCount: 0,
      notes: "Check deployment",
      scheduledBy: "assignee",
      clearedAt: null,
      clearReason: null,
    };
  }

  it("arming a monitor via executionPolicy.monitor leaves approvalStatus byte-identical", () => {
    const policy = monitorPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: null,
        executionState: ladderStateWithApproval(null),
        monitorAttemptCount: 0,
        monitorNextCheckAt: null,
        monitorLastTriggeredAt: null,
        monitorNotes: null,
        monitorScheduledBy: null,
      },
      policy,
      previousPolicy: null,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      monitorExplicitlyUpdated: true,
    });

    const state = result.patch.executionState as Record<string, unknown>;
    expect(JSON.stringify(state.approvalStatus)).toBe(JSON.stringify(approvalStatus));
    expect(state.monitor).toMatchObject({
      status: "scheduled",
      nextCheckAt: "2026-04-11T12:30:00.000Z",
    });
  });

  it("buildIssueMonitorClearedPatch leaves approvalStatus byte-identical", () => {
    const policy = monitorPolicy();
    const patch = buildIssueMonitorClearedPatch({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: ladderStateWithApproval(scheduledMonitorState()),
        monitorAttemptCount: 0,
        monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
        monitorLastTriggeredAt: null,
        monitorNotes: "Check deployment",
        monitorScheduledBy: "assignee",
      },
      policy,
      clearReason: "manual",
      clearedAt: new Date("2026-04-11T13:00:00.000Z"),
    });

    const state = patch.executionState as Record<string, unknown>;
    expect(JSON.stringify(state.approvalStatus)).toBe(JSON.stringify(approvalStatus));
    expect(state.monitor).toMatchObject({ status: "cleared", clearReason: "manual" });
  });

  it("buildIssueMonitorTriggeredPatch leaves approvalStatus byte-identical", () => {
    const policy = monitorPolicy();
    const patch = buildIssueMonitorTriggeredPatch({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: ladderStateWithApproval(scheduledMonitorState()),
        monitorAttemptCount: 0,
        monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
        monitorLastTriggeredAt: null,
        monitorNotes: "Check deployment",
        monitorScheduledBy: "assignee",
      },
      policy,
      triggeredAt: new Date("2026-04-11T12:35:00.000Z"),
    });

    const state = patch.executionState as Record<string, unknown>;
    expect(JSON.stringify(state.approvalStatus)).toBe(JSON.stringify(approvalStatus));
    expect(state.monitor).toMatchObject({ status: "triggered" });
  });

  it("P3 shape: a column holding only approvalStatus (no valid ladder) survives a monitor arm", () => {
    // This shape fails the schema parse (no ladder fields), so it exercises the
    // parse-failure residue path that only P3 covers. MUST fail with P1+P2 alone.
    const policy = monitorPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: null,
        // Raw column: out-of-band key only, no ladder — parse returns null.
        executionState: { approvalStatus },
        monitorAttemptCount: 0,
        monitorNextCheckAt: null,
        monitorLastTriggeredAt: null,
        monitorNotes: null,
        monitorScheduledBy: null,
      },
      policy,
      previousPolicy: null,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      monitorExplicitlyUpdated: true,
    });

    const state = result.patch.executionState as Record<string, unknown>;
    expect(JSON.stringify(state.approvalStatus)).toBe(JSON.stringify(approvalStatus));
    expect(state.monitor).toMatchObject({
      status: "scheduled",
      nextCheckAt: "2026-04-11T12:30:00.000Z",
    });
  });

  it("blank path: a card with no executionState still gets a well-formed monitor state", () => {
    const policy = monitorPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: null,
        executionState: null,
        monitorAttemptCount: 0,
        monitorNextCheckAt: null,
        monitorLastTriggeredAt: null,
        monitorNotes: null,
        monitorScheduledBy: null,
      },
      policy,
      previousPolicy: null,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      monitorExplicitlyUpdated: true,
    });

    const state = result.patch.executionState as Record<string, unknown>;
    expect(state).toMatchObject({
      status: "idle",
      monitor: {
        status: "scheduled",
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        scheduledBy: "assignee",
      },
    });
    // No approvalStatus key is invented on a blank card.
    expect(state.approvalStatus).toBeUndefined();
  });
});

describe("raw execution-row agent-id fold agrees with the decision snapshot compare", () => {
  const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  // Agent ids with hex letters: `toUpperCase()` changes them. The suite-wide
  // agent ids are digit-only, so a case row built from them compares a value
  // with itself and passes whether or not the fold runs.
  const seatAgentId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
  const arbiterAgentId = "f0e1d2c3-b4a5-4968-8776-655443322aab";
  const otherAgentId = "44444444-4444-4444-8444-444444444444";
  type Principal = { type: "agent" | "user"; agentId?: string; userId?: string };

  const stateWithSeat = (currentParticipant: Principal) => ({
    status: "pending",
    currentStageId: stageId,
    currentStageIndex: 0,
    currentStageType: "review",
    currentParticipant,
    returnAssignee: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
  });
  const policyWith = (participants: Principal[], toAgentId: string) => ({
    mode: "normal",
    commentRequired: true,
    stages: [{ id: stageId, type: "review", phase: "pre_merge", approvalsNeeded: 1, participants }],
    stallEscalation: { afterRounds: 2, toAgentId },
  });
  const seatedAgent = (agentId: string): Principal => ({ type: "agent", agentId });
  const seatedUser = (userId: string): Principal => ({ type: "user", userId });

  function decisionCompareAccepts(read: { state: unknown; policy: unknown }, locked: { state: unknown; policy: unknown }) {
    try {
      assertExecutionDecisionSnapshotCurrent(
        parseIssueExecutionState(read.state),
        normalizeIssueExecutionPolicy(read.policy),
        { executionState: locked.state, executionPolicy: locked.policy },
        "issue-1",
      );
      return true;
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      return false;
    }
  }

  const cases: Array<{ name: string; read: Principal | string; locked: Principal | string; part: "seat" | "participant" | "arbiter"; same: boolean }> = [
    { name: "seated agent id differs only in case", part: "seat", read: seatedAgent(seatAgentId), locked: seatedAgent(seatAgentId.toUpperCase()), same: true },
    { name: "seated agent id differs only in mixed case", part: "seat", read: seatedAgent(seatAgentId), locked: seatedAgent("A1b2C3d4-E5f6-4A7b-8C9d-0E1f2A3b4C5d"), same: true },
    { name: "seated agent is a different agent", part: "seat", read: seatedAgent(seatAgentId), locked: seatedAgent(otherAgentId), same: false },
    { name: "seated user id differs only in case", part: "seat", read: seatedUser(boardUserId), locked: seatedUser(boardUserId.toUpperCase()), same: false },
    { name: "policy participant agent id differs only in case", part: "participant", read: seatedAgent(seatAgentId), locked: seatedAgent(seatAgentId.toUpperCase()), same: true },
    { name: "policy participant agent id differs only in mixed case", part: "participant", read: seatedAgent(seatAgentId), locked: seatedAgent("a1B2c3D4-e5F6-4a7B-8c9D-0e1F2a3B4c5D"), same: true },
    { name: "policy participant is a different agent", part: "participant", read: seatedAgent(seatAgentId), locked: seatedAgent(otherAgentId), same: false },
    { name: "policy participant user id differs only in case", part: "participant", read: seatedUser(boardUserId), locked: seatedUser(boardUserId.toUpperCase()), same: false },
    { name: "stall arbiter id differs only in case", part: "arbiter", read: arbiterAgentId, locked: arbiterAgentId.toUpperCase(), same: true },
    { name: "stall arbiter id differs only in mixed case", part: "arbiter", read: arbiterAgentId, locked: "F0e1D2c3-B4a5-4968-8776-655443322AaB", same: true },
    { name: "stall arbiter is a different agent", part: "arbiter", read: arbiterAgentId, locked: otherAgentId, same: false },
  ];

  it.each(cases)("$name", ({ part, read, locked, same }) => {
    const build = (value: Principal | string) => {
      if (part === "seat") return { state: stateWithSeat(value as Principal), policy: policyWith([seatedAgent(seatAgentId)], arbiterAgentId) };
      if (part === "participant") return { state: stateWithSeat(seatedAgent(seatAgentId)), policy: policyWith([value as Principal], arbiterAgentId) };
      return { state: stateWithSeat(seatedAgent(seatAgentId)), policy: policyWith([seatedAgent(seatAgentId)], value as string) };
    };
    const readRow = build(read);
    const lockedRow = build(locked);

    // Plain jsonb shapes built by one builder: JSON text equality is deep equality here.
    const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    // Every row compares two different raw rows, so no row can pass without the fold.
    expect(sameJson(readRow, lockedRow)).toBe(false);
    const foldEqual =
      sameJson(foldExecutionStateAgentIds(readRow.state), foldExecutionStateAgentIds(lockedRow.state)) &&
      sameJson(foldExecutionPolicyAgentIds(readRow.policy), foldExecutionPolicyAgentIds(lockedRow.policy));

    expect(foldEqual).toBe(same);
    expect(decisionCompareAccepts(readRow, lockedRow)).toBe(foldEqual);
  });

  it("folds the seat with trim + lowercase and a policy id with lowercase only", () => {
    expect(foldExecutionStateAgentIds(stateWithSeat(seatedAgent(` ${seatAgentId.toUpperCase()} `)))).toMatchObject({
      currentParticipant: { type: "agent", agentId: seatAgentId },
    });
    const policy = foldExecutionPolicyAgentIds(policyWith([seatedAgent(` ${seatAgentId.toUpperCase()} `)], arbiterAgentId.toUpperCase())) as ReturnType<typeof policyWith>;
    expect(policy.stages[0].participants[0]).toMatchObject({ agentId: ` ${seatAgentId} ` });
    expect(policy.stallEscalation.toAgentId).toBe(arbiterAgentId);
  });

  it("folds stallEscalation.toAgentId case in the raw policy row and in the stall-hold controls", () => {
    const upper = arbiterAgentId.toUpperCase();
    expect(upper).not.toBe(arbiterAgentId);
    expect((foldExecutionPolicyAgentIds(policyWith([seatedAgent(seatAgentId)], upper)) as ReturnType<typeof policyWith>).stallEscalation.toAgentId).toBe(arbiterAgentId);
    // Built without normalization, as a raw stored policy reaches the compare.
    const raw = (toAgentId: string) => policyWith([seatedAgent(seatAgentId)], toAgentId) as unknown as IssueExecutionPolicy;
    expect(stallHoldControlsDiffer(raw(arbiterAgentId), raw(upper))).toBe(false);
    expect(stallHoldControlsDiffer(raw(arbiterAgentId), raw(otherAgentId))).toBe(true);
  });

  it("stores a normalized stallEscalation.toAgentId in lowercase", () => {
    const normalized = normalizeIssueExecutionPolicy(policyWith([seatedAgent(seatAgentId)], arbiterAgentId.toUpperCase()));
    expect(normalized?.stallEscalation?.toAgentId).toBe(arbiterAgentId);
  });

  it("leaves user ids and non-execution shapes untouched", () => {
    const userState = stateWithSeat(seatedUser("Board-User"));
    expect(foldExecutionStateAgentIds(userState)).toBe(userState);
    expect(foldExecutionStateAgentIds(null)).toBeNull();
    expect(foldExecutionPolicyAgentIds(undefined)).toBeNull();
    expect(foldExecutionPolicyAgentIds(policyWith([seatedUser("Board-User")], arbiterAgentId))).toMatchObject({
      stages: [{ participants: [{ type: "user", userId: "Board-User" }] }],
    });
  });
});

// The stale-snapshot compares above fold agent-id case. Authorization compares
// do not: the actor must be the seat exactly, and the seat must be a configured
// stage participant exactly. Each test fails if that compare starts to fold.
describe("actor-versus-seat and stage membership compare principal ids exactly", () => {
  const memberAgentId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
  const caseVariant = memberAgentId.toUpperCase();
  const policy = makePolicy([{ type: "review", participants: [{ type: "agent", agentId: memberAgentId }] }]);
  const stageId = policy.stages[0].id;
  const approve = (seatAgentId: string, actorAgentId: string) =>
    applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: seatAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: seatAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: actorAgentId },
      commentBody: "Approved.",
    });

  it("approves when the actor is the seated agent exactly", () => {
    expect(approve(memberAgentId, memberAgentId).decision).toMatchObject({ outcome: "approved", stageId });
  });

  it("refuses an actor whose agent id matches the seat only by letter case", () => {
    expect(caseVariant).not.toBe(memberAgentId);
    expect(() => approve(memberAgentId, caseVariant)).toThrow("Only the active reviewer or approver can advance");
  });

  it("does not treat a seat that matches a stage participant only by letter case as a member", () => {
    // The case-variant agent is seated and is the actor, so only exact stage
    // membership stands between it and an approval: the stage re-seats the
    // configured participant and records no decision.
    const result = approve(caseVariant, caseVariant);
    expect(result.decision).toBeUndefined();
    expect(result.workflowControlledAssignment).toBe(true);
    expect(result.patch.executionState).toMatchObject({ currentParticipant: { type: "agent", agentId: memberAgentId } });
  });

  it("refuses an actor whose user id matches the seated user only by letter case", () => {
    const userPolicy = approvalOnlyPolicy();
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: userPolicy,
          executionState: {
            status: "pending",
            currentStageId: userPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: userPolicy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId.toUpperCase() },
        commentBody: "Approved.",
      }),
    ).toThrow("Only the active reviewer or approver can advance");
  });
});

// SUP-24563: the review stage a run is seated in is a server fact the
// live-run cap reads, so the engine records who seated each participant.
describe("delivery seating records the seat", () => {
  it("records the participant and the actor that seated it on each seat", () => {
    const policy = twoStagePolicy();
    const delivered = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: null,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Implemented.",
    });
    const reviewState = delivered.patch.executionState as IssueExecutionState;
    expect(reviewState.participantSeat).toEqual({
      participant: { type: "agent", agentId: qaAgentId, userId: null },
      seatedBy: { type: "agent", agentId: coderAgentId, userId: null },
    });
    expect(parseIssueExecutionState(reviewState)!.participantSeat).toEqual(reviewState.participantSeat);

    const approved = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: reviewState,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Reviewed.",
    });
    expect((approved.patch.executionState as IssueExecutionState).participantSeat).toEqual({
      participant: { type: "user", userId: ctoUserId, agentId: null },
      seatedBy: { type: "agent", agentId: qaAgentId, userId: null },
    });
  });

  it("records a participant that re-seats itself as its own seater, whoever seated it before (no held seat survives)", () => {
    const policy = reviewOnlyPolicy();
    const qa = { type: "agent" as const, agentId: qaAgentId, userId: null };
    const coder = { type: "agent" as const, agentId: coderAgentId, userId: null };
    const pendingState = (participantSeat: IssueExecutionState["participantSeat"]) => ({
      status: "pending",
      currentStageId: policy.stages[0].id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      deliveryAuthor: { type: "agent", agentId: coderAgentId },
      ...(participantSeat === undefined ? {} : { participantSeat }),
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    // The issue drifted out of in_review (here: unassigned and rewritten); the
    // seated reviewer moves it back, which re-seats the same participant. The
    // seat it held from another agent's delivery must not carry over to work
    // the participant itself moved back into review (SUP-24563 round 4, F2).
    const reseatByParticipant = (executionState: Record<string, unknown>) =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: null,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState,
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      }).patch.executionState as IssueExecutionState;

    expect(reseatByParticipant(pendingState({ participant: qa, seatedBy: coder })).participantSeat)
      .toEqual({ participant: qa, seatedBy: qa });
    expect(reseatByParticipant(pendingState(undefined)).participantSeat)
      .toEqual({ participant: qa, seatedBy: qa });
  });
});

// SUP-23786: the re-arm that follows the last permitted fire used to be refused
// (MONITOR_BOUNDS_EXHAUSTED) even when the owner configured a recoveryPolicy, and
// the due dispatch that runs recovery could then never occur. An agent re-arm
// that carries an explicit recoveryPolicy is now persisted as a normal schedule,
// so the existing due dispatch performs the exhaustion + recovery.
describe("monitor re-arm after the bounds are exhausted (SUP-23786)", () => {
  const firedAt = "2026-04-11T12:31:00.000Z";
  const rearmAt = "2026-04-11T13:00:00.000Z";

  function firedMonitorIssue(attemptCount: number) {
    return {
      status: "in_progress",
      assigneeAgentId: coderAgentId,
      assigneeUserId: null,
      // The triggered patch strips the monitor from the policy and nulls the schedule.
      executionPolicy: { mode: "normal", commentRequired: true, stages: [] },
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "triggered",
          nextCheckAt: null,
          lastTriggeredAt: firedAt,
          attemptCount,
          notes: null,
          scheduledBy: "assignee",
          serviceName: null,
          externalRef: null,
          timeoutAt: null,
          maxAttempts: 1,
          recoveryPolicy: "wake_owner",
          clearedAt: null as string | null,
          clearReason: null as string | null,
        },
      },
      monitorNextCheckAt: null,
      monitorLastTriggeredAt: new Date(firedAt),
      monitorAttemptCount: attemptCount,
      monitorScheduledBy: "assignee",
    };
  }

  function rearm(
    monitor: Record<string, unknown>,
    attemptCount = 1,
  ) {
    const policy = normalizeIssueExecutionPolicy({ stages: [], monitor: { nextCheckAt: rearmAt, ...monitor } })!;
    return applyIssueExecutionPolicyTransition({
      issue: firedMonitorIssue(attemptCount),
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      monitorExplicitlyUpdated: true,
    });
  }

  it.each(["wake_owner", "create_recovery_issue", "escalate_to_board"] as const)(
    "persists an agent re-arm at maxAttempts with recoveryPolicy %s so the due dispatch can recover",
    (recoveryPolicy) => {
      const { patch } = rearm({ scheduledBy: "assignee", maxAttempts: 1, recoveryPolicy });
      expect(patch.monitorNextCheckAt).toEqual(new Date(rearmAt));
      expect(patch.monitorScheduledBy).toBe("assignee");
      expect(parseIssueExecutionState(patch.executionState as Record<string, unknown>)?.monitor).toMatchObject({
        status: "scheduled",
        nextCheckAt: rearmAt,
        attemptCount: 1,
        maxAttempts: 1,
        recoveryPolicy,
        clearReason: null,
      });
    },
  );

  it("persists an agent re-arm after the timeout with an explicit recoveryPolicy", () => {
    const { patch } = rearm({
      scheduledBy: "assignee",
      timeoutAt: "2026-04-11T12:45:00.000Z",
      recoveryPolicy: "escalate_to_board",
    });
    expect(patch.monitorNextCheckAt).toEqual(new Date(rearmAt));
  });

  it.each([
    ["board-armed", { scheduledBy: "board", maxAttempts: 1, recoveryPolicy: "wake_owner" }, 1],
    ["no recoveryPolicy", { scheduledBy: "assignee", maxAttempts: 1 }, 1],
    ["initial arm of an already timed-out monitor", { scheduledBy: "assignee", timeoutAt: "2026-04-11T12:00:00.000Z", recoveryPolicy: "wake_owner" }, 0],
  ] as const)("still refuses an exhausted re-arm: %s", (_label, monitor, attemptCount) => {
    let thrown: unknown;
    try {
      rearm({ ...monitor }, attemptCount);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect(thrown).toMatchObject({
      status: 422,
      message: "Monitor bounds are already exhausted",
      details: { clearReason: expect.stringMatching(/^(max_attempts_exhausted|timeout_exceeded)$/) },
    });
  });

  // The "a recovery already ran" fact is sticky: `exhaustionRecoveredAt` survives every
  // clear reason and every bound change, and only a board-armed write ends it.
  function rearmAfterRecovery(
    clearReason: string,
    monitor: Record<string, unknown>,
    scheduledBy: "assignee" | "board" = "assignee",
  ) {
    const issue = firedMonitorIssue(1);
    issue.executionState.monitor = {
      ...issue.executionState.monitor,
      status: "cleared",
      clearedAt: firedAt,
      clearReason,
      exhaustionRecoveredAt: firedAt,
    } as typeof issue.executionState.monitor;
    const policy = normalizeIssueExecutionPolicy({
      stages: [],
      monitor: { nextCheckAt: rearmAt, scheduledBy, recoveryPolicy: "wake_owner", ...monitor },
    })!;
    return applyIssueExecutionPolicyTransition({
      issue,
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      monitorExplicitlyUpdated: true,
    });
  }

  describe.each([
    "max_attempts_exhausted",
    "timeout_exceeded",
    "manual",
    "invalid_status",
    "invalid_assignee",
    "dispatch_skipped",
    "done",
    "cancelled",
  ] as const)("after a recovery ran and the monitor was cleared as %s", (clearReason) => {
    it.each([
      ["the same bounds", { maxAttempts: 1 }],
      ["a higher maxAttempts", { maxAttempts: 5 }],
      ["a lower maxAttempts", { maxAttempts: 1, timeoutAt: "2026-04-11T12:45:00.000Z" }],
      ["no bounds", {}],
    ] as const)("refuses an agent re-arm with %s", (_label, monitor) => {
      expect(() => rearmAfterRecovery(clearReason, { ...monitor })).toThrowError("Monitor bounds are already exhausted");
    });

    it("lets a board-armed write end the epoch and drops the sticky fact", () => {
      const { patch } = rearmAfterRecovery(clearReason, { maxAttempts: 5 }, "board");
      expect(patch.monitorNextCheckAt).toEqual(new Date(rearmAt));
      const state = parseIssueExecutionState(patch.executionState as Record<string, unknown>);
      expect(state?.monitor).toMatchObject({ status: "scheduled", attemptCount: 1 });
      expect(state?.monitor).not.toHaveProperty("exhaustionRecoveredAt");
    });
  });

  it("does not exhaust while attempts remain (control)", () => {
    const { patch } = rearm({ scheduledBy: "assignee", maxAttempts: 2, recoveryPolicy: "wake_owner" });
    expect(patch.monitorNextCheckAt).toEqual(new Date(rearmAt));
  });
});

describe("same-request skip merge", () => {
  const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const reviewer = { type: "agent" as const, agentId: qaAgentId };

  it("merges only skipped ids and keeps the stored live seat (M2)", () => {
    const stored = {
      status: "pending",
      currentParticipant: reviewer,
      skippedStageIds: [] as string[],
    };
    const patch = {
      status: "completed",
      currentParticipant: null,
      skippedStageIds: [stageId],
    };
    const merged = executionStateWithSameRequestSkips(stored, patch);
    expect(merged).toMatchObject({
      status: "pending",
      currentParticipant: reviewer,
      skippedStageIds: [stageId],
    });
  });

  it("falls back to the patch state when the stored row is a reset holding only the delivery history", () => {
    const stored = { deliveredByAgentIds: [qaAgentId] };
    const patch = {
      status: "pending",
      currentParticipant: null,
      skippedStageIds: [stageId],
    };
    expect(executionStateWithSameRequestSkips(stored, patch)).toBe(patch);
  });

  it("falls back to the patch state when the stored row has no status", () => {
    const stored = { monitor: { status: "scheduled" }, skippedStageIds: [] as string[] };
    const patch = {
      status: "pending",
      currentParticipant: null,
      skippedStageIds: [stageId],
    };
    expect(executionStateWithSameRequestSkips(stored, patch)).toBe(patch);
  });

  it("does not borrow skipped ids from the stored row when the patch has none (M3)", () => {
    const stored = {
      status: "pending",
      currentParticipant: reviewer,
      skippedStageIds: [stageId],
    };
    expect(executionStateWithSameRequestSkips(stored, { skippedStageIds: [] })).toBe(stored);
    expect(executionStateWithSameRequestSkips(stored, undefined)).toBe(stored);
    expect(skippedStageIdsFromExecutionState({ skippedStageIds: [stageId, 1, null] })).toEqual([stageId]);
  });

  it("validates expectedExecutionStageId and expectedExecutionStageAttemptId against the pending stage, round, and active participant", () => {
    const stage1Id = "11111111-1111-4111-8111-111111111111";
    const stage2Id = "22222222-2222-4222-8222-222222222222";
    const attempt1Id = "33333333-3333-4333-8333-333333333333";
    const attempt2Id = "44444444-4444-4444-8444-444444444444";
    const pendingState = {
      status: "pending",
      currentStageId: stage1Id,
      currentStageAttemptId: attempt1Id,
      currentStageIndex: 0,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: boardUserId },
      returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: attempt1Id,
        actor: { userId: boardUserId },
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: { ...pendingState, currentStageAttemptId: undefined },
        expectedStageId: stage1Id,
        expectedStageAttemptId: null,
        actor: { userId: boardUserId },
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: attempt2Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: null,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage2Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: { ...pendingState, status: "completed" },
        expectedStageId: stage1Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        actor: { userId: ctoUserId },
      }),
    ).toThrow(/no longer the active reviewer or approver/i);
  });

  it("rotates currentStageAttemptId when a stage is resubmitted after requesting changes", () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "approval",
          participants: [{ type: "user", userId: boardUserId }],
        },
      ],
    })!;

    const round1 = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const round1State = round1.patch.executionState as IssueExecutionState;
    expect(round1State.currentStageAttemptId).toMatch(/^[0-9a-f-]{36}$/i);

    const requestedChanges = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionState: round1State,
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Please update copy.",
    });
    const changesState = requestedChanges.patch.executionState as IssueExecutionState;
    expect(changesState.status).toBe("changes_requested");
    expect(changesState.currentStageAttemptId).toBeNull();

    const round2 = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionState: changesState,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const round2State = round2.patch.executionState as IssueExecutionState;
    expect(round2State.status).toBe("pending");
    expect(round2State.currentStageId).toBe(round1State.currentStageId);
    expect(round2State.currentStageAttemptId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(round2State.currentStageAttemptId).not.toBe(round1State.currentStageAttemptId);

    // A stale tab holding Round 1's attempt token must be rejected on Round 2.
    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: round2State,
        expectedStageId: round1State.currentStageId!,
        expectedStageAttemptId: round1State.currentStageAttemptId,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    // Drift repair on the same pending round preserves the active attempt token.
    const driftRepair = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionState: round2State,
      },
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    expect((driftRepair.patch.executionState as IssueExecutionState).currentStageAttemptId).toBe(
      round2State.currentStageAttemptId,
    );
  });
});

describe("self-approval guard on the participant verdict path (SUP-28683)", () => {
  const headSha = "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19";
  function incidentIssue(policy: IssueExecutionPolicy, authorAgentId: string) {
    const stageId = policy.stages[0]!.id;
    return {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      createdByAgentId: coderAgentId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review" as const,
        currentParticipant: { type: "agent" as const, agentId: qaAgentId, userId: null },
        returnAssignee: { type: "agent" as const, agentId: coderAgentId, userId: null },
        deliveryAuthor: { type: "agent" as const, agentId: authorAgentId, userId: null },
        delivery: { branch: "SUP-1-fix", headSha, recordedByRunId: "bbac9cbd-0000-0000-0000-000000000000", recordedAt: "2026-12-30T16:25:31.000Z" },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    };
  }

  it("reproduces SUP-25242: the only reviewer delivered the change and cannot approve its own delivery", () => {
    const policy = reviewOnlyPolicy();
    // The policy seats qa as the only reviewer; the state already seats qa, so
    // re-seat it as the delivery author (the reviewer built and delivered).
    const policyWithQaAuthor = makePolicy([{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }]);
    void policy;
    let error: unknown = null;
    try {
      applyIssueExecutionPolicyTransition({
        issue: incidentIssue(policyWithQaAuthor, qaAgentId),
        policy: policyWithQaAuthor,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "kind: review\ndecision: approved\nLooks good.",
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 422 });
    expect((error as HttpError).message).toMatch(/own delivery/);
    expect((error as HttpError).message).toMatch(/another reviewer/);
    expect((error as HttpError).details).toMatchObject({ code: "self_approval" });
  });

  it("does not treat the creator as a delivery principal when a user delivery author is recorded (mutant M9)", () => {
    const policy = makePolicy([{ type: "review", participants: [{ type: "agent", agentId: coderAgentId }] }]);
    const stageId = policy.stages[0]!.id;
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        createdByAgentId: coderAgentId,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review" as const,
          currentParticipant: { type: "agent" as const, agentId: coderAgentId, userId: null },
          returnAssignee: { type: "user" as const, agentId: null, userId: ctoUserId },
          deliveryAuthor: { type: "user" as const, agentId: null, userId: ctoUserId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "kind: review\ndecision: approved\nLooks good.",
    });
    expect(result.decision?.outcome).toBe("approved");
  });

  it("refuses the creator when neither return assignee nor delivery author is recorded (mutant M11)", () => {
    const policy = makePolicy([{ type: "review", participants: [{ type: "agent", agentId: coderAgentId }] }]);
    const stageId = policy.stages[0]!.id;
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          createdByAgentId: coderAgentId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review" as const,
            currentParticipant: { type: "agent" as const, agentId: coderAgentId, userId: null },
            returnAssignee: null,
            deliveryAuthor: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "kind: review\ndecision: approved\nLooks good.",
      }),
    ).toThrow(/own delivery|another reviewer/i);
  });

  it("still allows the same reviewer to approve another agent's delivery", () => {
    const policy = reviewOnlyPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: incidentIssue(policy, coderAgentId),
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "kind: review\ndecision: approved\nLooks good.",
    });
    expect(result.decision?.outcome).toBe("approved");
  });

  it("refuses a user participant who is the delivery author", () => {
    const policy = makePolicy([{ type: "approval", participants: [{ type: "user", userId: ctoUserId }] }]);
    const stageId = policy.stages[0]!.id;
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          createdByAgentId: coderAgentId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "approval" as const,
            currentParticipant: { type: "user" as const, agentId: null, userId: ctoUserId },
            returnAssignee: { type: "agent" as const, agentId: coderAgentId, userId: null },
            deliveryAuthor: { type: "user" as const, agentId: null, userId: ctoUserId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved.",
      }),
    ).toThrow(/own delivery|self-approval|another reviewer/i);
  });

  it("refuses the delivery author approving a non-final stage (advance, not just final close)", () => {
    const policy = twoStagePolicy();
    const stageId = policy.stages[0]!.id;
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          createdByAgentId: coderAgentId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review" as const,
            currentParticipant: { type: "agent" as const, agentId: qaAgentId, userId: null },
            returnAssignee: { type: "agent" as const, agentId: coderAgentId, userId: null },
            deliveryAuthor: { type: "agent" as const, agentId: qaAgentId, userId: null },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Approved, advance.",
      }),
    ).toThrow(/own delivery|self-approval|another reviewer/i);
  });
});
