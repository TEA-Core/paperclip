import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { issueRecoveryActions, issues, summarySlots } from "@paperclipai/db";
import {
  SUMMARY_SLOT_REFRESH_ACTOR_ID,
  createSummarySlotRefreshSweepService,
} from "../services/summary-slot-refresh-sweep.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const SCOPES = [
  { companyId: COMPANY, scopeKind: "workspaces_overview", slotKey: "header", scopeId: null },
] as const;

const mockGenerate = vi.hoisted(() => vi.fn());
vi.mock("../services/summary-slots.js", () => ({
  summarySlotService: () => ({ generate: mockGenerate }),
}));

const mockGetExperimental = vi.hoisted(
  () => vi.fn().mockResolvedValue({ enableSummaries: true }),
);
vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getExperimental: mockGetExperimental }),
}));

const mockQueueWakeup = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: mockQueueWakeup,
}));

const mockLogActivity = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** A canned in-flight-or-minted `generate` response. */
function generateResponse(overrides: {
  alreadyGenerating?: boolean;
  generatingIssueId?: string;
  assigneeAgentId?: string | null;
  status?: string;
} = {}) {
  return {
    slot: { id: "slot-1", companyId: COMPANY, scopeKind: "workspaces_overview", scopeId: null, slotKey: "header", status: "generating" },
    generatingIssue: {
      id: overrides.generatingIssueId ?? "issue-1",
      identifier: "SUP-9999",
      title: "Summarize workspaces overview",
      status: overrides.status ?? "todo",
      assigneeAgentId: overrides.assigneeAgentId === undefined ? "summarizer-agent" : overrides.assigneeAgentId,
    },
    alreadyGenerating: overrides.alreadyGenerating ?? false,
  };
}

/** Builds a fake drizzle db whose discovery `select()` dispatches by table and whose `update()` records the WHERE and SET. */
function makeDb(
  slotRows: Array<Record<string, unknown>>,
  opts: {
    issueRows?: Array<Record<string, unknown>>;
    /**
     * When provided, the Nth read of the `issues` table returns the Nth entry,
     * letting a test simulate the linked issue progressing between the classifier's
     * read and the clear's re-validation read. Falls back to `issueRows` after the
     * sequence is exhausted.
     */
    issueReadSequence?: Array<Array<Record<string, unknown>> | null>;
    recoveryRows?: Array<Record<string, unknown>>;
  } = {},
) {
  const issueRows = opts.issueRows ?? [];
  const issueReadSequence = opts.issueReadSequence;
  const recoveryRows = opts.recoveryRows ?? [];
  const updateWhereArgs: unknown[] = [];
  const updateSetArgs: unknown[] = [];
  let issueReads = 0;
  const db = {
    select: vi.fn(() => ({
      from: (table: unknown) => ({
        where: async () => {
          if (table === summarySlots) return slotRows;
          if (table === issues) {
            if (issueReadSequence) {
              const rows = issueReads < issueReadSequence.length ? issueReadSequence[issueReads] : issueRows;
              issueReads += 1;
              return rows ?? [];
            }
            return issueRows;
          }
          if (table === issueRecoveryActions) return recoveryRows;
          return [];
        },
      }),
    })),
    update: vi.fn(() => ({
      set: (setArg: unknown) => ({
        where: (whereArg: unknown) => {
          updateWhereArgs.push(whereArg);
          updateSetArgs.push(setArg);
          // Awaitable directly (`update().set().where()`) and `.returning()`-able
          // (`releaseSummarySlotBinding` chains `.returning()`); both resolve to
          // zero affected rows.
          return Object.assign(Promise.resolve([]), { returning: async () => [] });
        },
      }),
    })),
    // Captured drizzle WHERE clauses from `clearStaleGenerationLink`, so a test
    // can prove the recovery write is compare-and-set guarded.
    updateWhereArgs,
    // Captured drizzle SET payloads, so a test can prove the candidacy-restore write
    // marks the slot back into a retried state.
    updateSetArgs,
  };
  return db;
}

/** Wires the sweep service over a fake db. */
function makeService(
  rows: Array<Record<string, unknown>>,
  opts: {
    sweepIntervalMs?: number;
    now?: () => Date;
    wakeup?: () => Promise<unknown>;
    issueRows?: Array<Record<string, unknown>>;
    issueReadSequence?: Array<Array<Record<string, unknown>> | null>;
    recoveryRows?: Array<Record<string, unknown>>;
    wedgedMs?: number;
  } = {},
) {
  const db = makeDb(rows, {
    issueRows: opts.issueRows,
    issueReadSequence: opts.issueReadSequence,
    recoveryRows: opts.recoveryRows,
  });
  const service = createSummarySlotRefreshSweepService(db as never, {
    now: opts.now ?? (() => new Date("2026-09-10T00:00:00Z")),
    sweepIntervalMs: opts.sweepIntervalMs ?? 0,
    wakeup: opts.wakeup,
    wedgedMs: opts.wedgedMs,
  });
  return { db, service };
}

beforeEach(() => {
  mockGenerate.mockReset();
  mockQueueWakeup.mockReset().mockResolvedValue(undefined);
  mockLogActivity.mockReset().mockResolvedValue({});
  mockGetExperimental.mockReset().mockResolvedValue({ enableSummaries: true });
});

describe("createSummarySlotRefreshSweepService", () => {
  it("uses the documented actor id", () => {
    expect(SUMMARY_SLOT_REFRESH_ACTOR_ID).toBe("system:summary-slot-refresh");
  });

  it("claims a fresh generation task for a stale/failed slot and wakes the Summarizer (AC-1, AC-4)", async () => {
    const rows = [
      { ...SCOPES[0], status: "idle", lastGeneratedAt: new Date("2026-08-01T00:00:00Z") },
      { ...SCOPES[0], status: "failed" },
    ];
    mockGenerate.mockResolvedValue(generateResponse());
    const { db, service } = makeService(rows, { wakeup: vi.fn().mockResolvedValue(undefined) });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 2,
      claimed: 2,
      inFlight: 0,
      released: 0,
      failed: 0,
    });

    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(mockGenerate.mock.calls[0]![0]).toEqual({
      companyId: COMPANY,
      scopeKind: "workspaces_overview",
      slotKey: "header",
      scopeId: null,
    });
    expect(mockGenerate.mock.calls[0]![1]).toEqual({ agentId: null, userId: null, runId: null });
    // Every fresh claim fires the same assignment wake the HTTP route fires.
    expect(mockQueueWakeup).toHaveBeenCalledTimes(2);
    expect(mockQueueWakeup).toHaveBeenCalledWith(expect.objectContaining({
      reason: "summary_slot_generation_requested",
      mutation: "summary_slot.generate",
      contextSource: "summary-slot-refresh-sweep",
      requestedByActorType: "system",
      rethrowOnError: true,
      issue: expect.objectContaining({ id: "issue-1" }),
    }));
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("is a settings no-op when summaries are disabled (AC-2)", async () => {
    mockGetExperimental.mockResolvedValue({ enableSummaries: false });
    const rows = [{ ...SCOPES[0], status: "idle", lastGeneratedAt: null }];
    const { db, service } = makeService(rows, { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: false,
      candidates: 0,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    // Discovery never runs when the feature flag is off.
    expect(db.select).not.toHaveBeenCalled();
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockQueueWakeup).not.toHaveBeenCalled();
  });

  it("does not re-fire generate for an in-flight slot, but re-delivers its assignee wake (AC-3)", async () => {
    const rows = [{ ...SCOPES[0], status: "generating", generatingIssueId: "issue-live" }];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: true }));
    const { service } = makeService(rows, { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 1,
      released: 0,
      failed: 0,
    });
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    // The slot already has a live generation issue, so `generate` is not
    // re-fired to mint a second one (AC-3). But the assignee wake IS re-delivered
    // so a wake that was rejected on the minting tick is retried instead of
    // stranding the slot unwoken. No fresh-claim audit entry is recorded for an
    // in-flight slot (the entry was written on the tick that minted the issue).
    expect(mockQueueWakeup).toHaveBeenCalledTimes(1);
    expect(mockQueueWakeup).toHaveBeenCalledWith(
      expect.objectContaining({
        rethrowOnError: true,
        issue: expect.objectContaining({ id: "issue-1" }),
      }),
    );
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("retries a stranded slot: a rejected mint-tick wake is re-delivered on the next sweep instead of stranding it", async () => {
    const rows = [{ ...SCOPES[0], status: "idle", lastGeneratedAt: null }];
    // Sweep 1 mints a fresh issue but its assignee wake is rejected (rethrows),
    // so the claim counts a failure. Sweep 2 sees the slot already generating
    // and re-delivers the wake successfully.
    mockGenerate
      .mockResolvedValueOnce(generateResponse({ alreadyGenerating: false }))
      .mockResolvedValueOnce(generateResponse({ alreadyGenerating: true }));
    mockQueueWakeup
      .mockRejectedValueOnce(new Error("dispatcher unavailable"))
      .mockResolvedValueOnce(undefined);
    const { service } = makeService(rows, { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 1,
    });
    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 1,
      released: 0,
      failed: 0,
    });
    // `generate` ran on both due sweeps but never minted a second issue; the
    // wake was delivered twice (once per due sweep), so the slot is not left
    // unwoken.
    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(mockQueueWakeup).toHaveBeenCalledTimes(2);
  });

  it("counts a rejected in-flight re-wake as failed, not in-flight, so the slot is retried", async () => {
    const rows = [{ ...SCOPES[0], status: "generating", generatingIssueId: "issue-live" }];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: true }));
    mockQueueWakeup.mockRejectedValueOnce(new Error("dispatcher unavailable"));
    const { service } = makeService(rows, { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 1,
    });
  });

  it("re-claims a `generating` slot pinned behind a `blocked` issue with an escalated recovery action (AC-4)", async () => {
    const rows = [
      { ...SCOPES[0], status: "generating", generatingIssueId: "issue-wedged", updatedAt: new Date("2026-09-09T23:00:00Z") },
    ];
    // The stale link is cleared first, so `generate` mints a fresh issue
    // instead of short-circuiting to `alreadyGenerating`.
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false, generatingIssueId: "issue-fresh" }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [{ status: "blocked" }],
      recoveryRows: [{ id: "ra-1", status: "escalated", sourceIssueId: "issue-wedged" }],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    // Counted in `claimed`, not `inFlight`.
    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    // The stale `generating` link was cleared so `generate` re-mints the slot.
    expect(db.update).toHaveBeenCalledTimes(1);
    // The re-claim is logged and flagged as a wedged recovery — no longer log-invisible.
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        action: "summary_slot.generate_requested",
        details: expect.objectContaining({
          alreadyGenerating: false,
          source: "summary-slot-refresh-sweep",
          wedgedRecovery: true,
          wedgedReason: "blocked_escalated_recovery",
          supersededGenerationIssueId: "issue-wedged",
        }),
      }),
    );
  });

  it("re-claims a `generating` slot pinned behind a plain `blocked` issue with no escalated recovery action (SUP-22977)", async () => {
    const rows = [
      { ...SCOPES[0], status: "generating", generatingIssueId: "issue-parked", updatedAt: new Date("2026-09-09T23:00:00Z") },
    ];
    // The parked issue holds the claim but nothing will progress it; the sweep
    // must release the link so `generate` mints the next hour's generation
    // instead of re-firing the parked one forever.
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false, generatingIssueId: "issue-fresh" }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [{ status: "blocked" }],
      recoveryRows: [],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        action: "summary_slot.generate_requested",
        details: expect.objectContaining({
          alreadyGenerating: false,
          source: "summary-slot-refresh-sweep",
          wedgedRecovery: true,
          wedgedReason: "blocked_generation_parked",
          supersededGenerationIssueId: "issue-parked",
        }),
      }),
    );
    // The fresh generation (not the parked one) is woken.
    expect(mockQueueWakeup).toHaveBeenCalledTimes(1);
    expect(mockQueueWakeup).toHaveBeenCalledWith(
      expect.objectContaining({ issue: expect.objectContaining({ id: "issue-fresh" }) }),
    );
  });

  it("does not re-wake an in-flight generation that already wrote the slot's surviving revision (SUP-22977)", async () => {
    const rows = [
      {
        ...SCOPES[0],
        status: "generating",
        generatingIssueId: "issue-live",
        updatedAt: new Date("2026-09-09T23:00:00Z"),
        // Discovery projected this identity check: the linked generation issue
        // already wrote the slot's surviving revision.
        wroteSurvivingRevision: true,
      },
    ];
    // The issue is live (a run is bound) and recent (not wedged), so the claim
    // stays in place and the SUP-23039 completion release does NOT fire — but
    // the re-wake is skipped: re-running a generation whose deliverable
    // already landed just burns summarizer runs (observed live: three wakes
    // for one written revision while the served header froze).
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: true }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [
        { status: "in_progress", executionRunId: "run-live", updatedAt: new Date("2026-09-09T23:30:00Z") },
      ],
      recoveryRows: [],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 1,
      released: 0,
      failed: 0,
    });
    // Not wedged: no clear, no audit entry.
    expect(db.update).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    // The re-fire wake is the defect: it must NOT be delivered once the
    // generation already wrote the surviving revision.
    expect(mockQueueWakeup).not.toHaveBeenCalled();
  });

  it("releases a completed generation's binding to idle without re-minting when its run is dead (SUP-23039)", async () => {
    const rows = [
      {
        ...SCOPES[0],
        status: "generating",
        generatingIssueId: "issue-written",
        updatedAt: new Date("2026-09-09T23:00:00Z"),
        // Discovery projected the identity check: this generation wrote the
        // slot's surviving revision.
        wroteSurvivingRevision: true,
      },
    ];
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      // The run terminated (a record_only generation card parks un-closable):
      // non-terminal issue, no live run, no recovery action. The generation is
      // complete — release, don't classify as wedged and re-mint.
      issueRows: [
        { status: "in_review", executionRunId: null, checkoutRunId: null, updatedAt: new Date("2026-09-09T23:30:00Z") },
      ],
      recoveryRows: [],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 0,
      released: 1,
      failed: 0,
    });
    // Exactly one write: the compare-and-set binding release. No wedged clear,
    // no fresh mint, no wake, no audit entry.
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockQueueWakeup).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    // The release is the shared identity-decided one: its WHERE pins the
    // still-armed slot to this exact generation issue (and its SET decides
    // idle/failed from the same identity predicate the finalizer uses).
    const { sql, params } = new PgDialect().sqlToQuery(db.updateWhereArgs[0] as never);
    expect(sql).toContain("generating_issue_id");
    expect(params).toContain("issue-written");
    expect(params).toContain("generating");
    expect(db.updateSetArgs[0]).toMatchObject({ generatingIssueId: null });
    // The status is the shared identity-decided CASE, not a blind `idle` write.
    const setSql = new PgDialect().sqlToQuery(
      (db.updateSetArgs[0] as { status: never }).status,
    );
    expect(setSql.sql.toUpperCase()).toContain("CASE WHEN");
    expect(setSql.sql).toContain("'idle'");
    expect(setSql.sql).toContain("'failed'");
  });

  it("does not release a written generation whose run is still live (it may still be finishing)", async () => {
    const rows = [
      {
        ...SCOPES[0],
        status: "generating",
        generatingIssueId: "issue-written",
        updatedAt: new Date("2026-09-09T23:00:00Z"),
        wroteSurvivingRevision: true,
      },
    ];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: true }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [
        { status: "in_progress", executionRunId: "run-live", updatedAt: new Date("2026-09-09T23:30:00Z") },
      ],
      recoveryRows: [],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 1,
      released: 0,
      failed: 0,
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockQueueWakeup).not.toHaveBeenCalled();
  });

  it("does not release a written generation while a recovery action owns it; wedged classification proceeds", async () => {
    const rows = [
      {
        ...SCOPES[0],
        status: "generating",
        generatingIssueId: "issue-written",
        updatedAt: new Date("2026-09-09T23:00:00Z"),
        wroteSurvivingRevision: true,
      },
    ];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false, generatingIssueId: "issue-fresh" }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [
        { status: "blocked", executionRunId: null, checkoutRunId: null, updatedAt: new Date("2026-09-09T23:00:00Z") },
      ],
      recoveryRows: [{ id: "ra-1", status: "active", sourceIssueId: "issue-written" }],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    // The recovery guard held the release, so the parked written generation is
    // classified wedged and re-claimed (pre-SUP-23039 behavior for held
    // claims): the wedged clear ran and a fresh generation was minted.
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockQueueWakeup).toHaveBeenCalledWith(
      expect.objectContaining({ issue: expect.objectContaining({ id: "issue-fresh" }) }),
    );
  });

  it("leaves a `generating` slot in-flight when its linked `in_review` issue was recently updated, even though the slot row is old (AC-5, no thrash)", async () => {
    const rows = [
      // Old slot row — would trip a naive slot-age backstop (CR finding 1) ...
      { ...SCOPES[0], status: "generating", generatingIssueId: "issue-live", updatedAt: new Date("2026-09-08T00:00:00Z") },
    ];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: true }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      // ... but the generation issue itself made progress 30 minutes ago, so the
      // age backstop must clock off the issue's timestamp, not the slot's.
      issueRows: [{ status: "in_review", updatedAt: new Date("2026-09-09T23:30:00Z") }],
      recoveryRows: [],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 1,
      released: 0,
      failed: 0,
    });
    // Not wedged: no stale-link clear and no re-claim audit entry.
    expect(db.update).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    // The assignee wake is still re-delivered for the live in-flight issue.
    expect(mockQueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("re-claims a `generating` slot whose linked issue has made no progress past the wedged window (age backstop clocked off the issue timestamp)", async () => {
    const rows = [
      // The slot row is recent, but the linked generation issue has not
      // progressed in > 6h, so the age backstop (clocked off the issue) fires.
      { ...SCOPES[0], status: "generating", generatingIssueId: "issue-stale", updatedAt: new Date("2026-09-09T23:55:00Z") },
    ];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false, generatingIssueId: "issue-fresh" }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [{ status: "in_progress", updatedAt: new Date("2026-09-08T00:00:00Z") }],
      recoveryRows: [],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        details: expect.objectContaining({
          wedgedRecovery: true,
          wedgedReason: "generating_age_exceeded",
          supersededGenerationIssueId: "issue-stale",
        }),
      }),
    );
  });

  it("falls back to the slot's own timestamp for the age backstop when the linked issue is missing", async () => {
    const rows = [
      { ...SCOPES[0], status: "generating", generatingIssueId: "issue-gone", updatedAt: new Date("2026-09-08T00:00:00Z") },
    ];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false, generatingIssueId: "issue-fresh" }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      // No linked issue row: the classifier must not crash and must fall back to
      // the slot's `updatedAt` (2 days old) to decide the recovery.
      issueRows: [],
      recoveryRows: [],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        details: expect.objectContaining({ wedgedRecovery: true, wedgedReason: "generating_age_exceeded" }),
      }),
    );
  });

  it("clears the stale link with a compare-and-set guarded by status and generatingIssueId (CR finding 2, no clobber)", async () => {
    const rows = [
      { ...SCOPES[0], status: "generating", generatingIssueId: "issue-wedged", updatedAt: new Date("2026-09-09T23:00:00Z") },
    ];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false, generatingIssueId: "issue-fresh" }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [{ status: "blocked", updatedAt: new Date("2026-09-09T23:00:00Z") }],
      recoveryRows: [{ id: "ra-1", status: "escalated", sourceIssueId: "issue-wedged" }],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await service.sweep();

    const observed = new Date("2026-09-09T23:00:00Z");
    // Exactly one recovery write, and its WHERE clause is the compare-and-set:
    // it must require `status = 'generating'` AND the same generatingIssueId, so
    // a concurrent write/claim between discovery and the clear matches 0 rows and
    // the newer state is never clobbered back to `idle`.
    expect(db.updateWhereArgs).toHaveLength(1);
    const { sql, params } = new PgDialect().sqlToQuery(db.updateWhereArgs[0] as never);
    expect(sql).toContain("status");
    expect(sql).toContain("generating_issue_id");
    expect(params).toContain("generating");
    expect(params).toContain("issue-wedged");
    // CR finding 1 (round 3): the "has the issue progressed since we classified it"
    // condition is folded into the SAME atomic compare-and-set — not just re-checked
    // in JS — so the re-read-to-write gap cannot clobber a just-progressed generation.
    expect(sql).toContain("NOT EXISTS");
    expect(sql).toContain("issues");
    expect(sql).toContain("updated_at");
    // The observed progress timestamp is bound as a parameter, serialized as
    // an ISO timestamptz string: the driver rejects a raw JS Date inside a
    // sql fragment (SUP-26393), so compare the instant, not the type.
    expect(params).toContain(observed.toISOString());
    expect(sql).toContain("timestamptz");
  });

  it("does NOT clobber a generation that progressed between classification and the clear (CR finding 1, round-3 regression)", async () => {
    const rows = [
      { ...SCOPES[0], status: "generating", generatingIssueId: "issue-wedged", updatedAt: new Date("2026-09-09T23:00:00Z") },
    ];
    // `generate` dedupes to in-flight because the slot is still `generating` behind
    // an active issue — the clear must have been aborted, so no fresh issue is minted.
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: true }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      recoveryRows: [{ id: "ra-1", status: "escalated", sourceIssueId: "issue-wedged" }],
      wedgedMs: 6 * 60 * 60 * 1000,
      // Read #0 (classifier) sees the issue parked/blocked; read #1 (the clear's
      // re-validation) sees it has since moved to in_progress with a newer
      // progress timestamp. The clear must therefore no-op.
      issueReadSequence: [
        [{ status: "blocked", updatedAt: new Date("2026-09-09T20:00:00Z") }],
        [{ status: "in_progress", updatedAt: new Date("2026-09-09T23:59:00Z") }],
      ],
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 1,
      released: 0,
      failed: 0,
    });
    // No recovery write at all: the progress-guarded clear aborted before writing,
    // so the slot stays `generating` and is never clobbered back to `idle`.
    expect(db.update).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
    // The in-flight live issue still gets its assignee wake re-delivered.
    expect(mockQueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("restores candidacy when generate() throws right after a wedged clear (CR finding 2, round-3 regression)", async () => {
    // A recently-generated slot (non-null, fresh lastGeneratedAt) pinned behind a
    // wedged issue: without a restore, the clear's `idle` commit plus a generate()
    // throw would leave it idle with a fresh lastGeneratedAt — excluded from the
    // idle-staleness arm of the candidate query (a silent strand).
    const rows = [
      {
        ...SCOPES[0],
        status: "generating",
        generatingIssueId: "issue-wedged",
        updatedAt: new Date("2026-09-09T23:00:00Z"),
        lastGeneratedAt: new Date("2026-09-09T20:00:00Z"),
      },
    ];
    mockGenerate.mockRejectedValue(new Error("generate blew up after the clear"));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [{ status: "blocked", updatedAt: new Date("2026-09-09T23:00:00Z") }],
      recoveryRows: [{ id: "ra-1", status: "escalated", sourceIssueId: "issue-wedged" }],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 1,
    });
    // Two recovery writes: (1) the wedged clear to `idle`, (2) the candidacy restore.
    expect(db.update).toHaveBeenCalledTimes(2);
    expect(db.updateSetArgs[0]).toMatchObject({ status: "idle" });
    // The restore marks the slot `failed` (always retried by the candidate query) so
    // it is re-claimed next sweep instead of stranded.
    expect(db.updateSetArgs[1]).toMatchObject({
      status: "failed",
      generatingIssueId: null,
      failureReason: expect.stringContaining("wedged re-claim"),
    });
    // The restore is compare-and-set guarded on the post-clear `idle` state, so it
    // can never clobber a slot that already re-claimed (now `generating`).
    const { sql, params } = new PgDialect().sqlToQuery(db.updateWhereArgs[1] as never);
    expect(sql).toContain("status");
    expect(sql).toContain("generating_issue_id");
    expect(params).toContain("idle");
  });

  it("does NOT restore candidacy when generate() succeeded (no clobber of a fresh claim)", async () => {
    // Wedged slot re-claims successfully: the clear commits, generate() mints a fresh
    // issue and the slot flips back to `generating`. The catch never runs, so no
    // restore write must be issued that could clobber the fresh claim back to
    // `failed`.
    const rows = [
      {
        ...SCOPES[0],
        status: "generating",
        generatingIssueId: "issue-wedged",
        updatedAt: new Date("2026-09-09T23:00:00Z"),
        lastGeneratedAt: new Date("2026-09-09T20:00:00Z"),
      },
    ];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false, generatingIssueId: "issue-fresh" }));
    const { db, service } = makeService(rows, {
      wakeup: vi.fn(),
      issueRows: [{ status: "blocked", updatedAt: new Date("2026-09-09T23:00:00Z") }],
      recoveryRows: [{ id: "ra-1", status: "escalated", sourceIssueId: "issue-wedged" }],
      wedgedMs: 6 * 60 * 60 * 1000,
    });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    // Only the wedged clear write; no candidacy restore.
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.updateSetArgs[0]).toMatchObject({ status: "idle" });
  });

  it("records a route-equivalent summary_slot.generate_requested activity entry on a fresh claim", async () => {
    const rows = [{ ...SCOPES[0], status: "idle", lastGeneratedAt: null }];
    mockGenerate.mockResolvedValue(generateResponse({ alreadyGenerating: false }));
    const { service, db } = makeService(rows, { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    expect(mockLogActivity).toHaveBeenCalledWith(db, {
      companyId: COMPANY,
      actorType: "system",
      actorId: SUMMARY_SLOT_REFRESH_ACTOR_ID,
      action: "summary_slot.generate_requested",
      entityType: "summary_slot",
      entityId: "slot-1",
      issueId: "issue-1",
      details: {
        scopeKind: "workspaces_overview",
        scopeId: null,
        slotKey: "header",
        generatingIssueId: "issue-1",
        alreadyGenerating: false,
        source: "summary-slot-refresh-sweep",
      },
    });
  });

  it("counts a failed generate and does not wake (retry next sweep)", async () => {
    const rows = [{ ...SCOPES[0], status: "failed" }];
    mockGenerate.mockRejectedValue(new Error("Summarizer built-in agent is not configured"));
    const { service } = makeService(rows, { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 1,
    });
    expect(mockQueueWakeup).not.toHaveBeenCalled();
  });

  it("counts a rejected wakeup as failed rather than claimed (regression: swallowed-wakeup)", async () => {
    const rows = [{ ...SCOPES[0], status: "idle", lastGeneratedAt: null }];
    mockGenerate.mockResolvedValue(generateResponse());
    // Simulates a heartbeat.wakeup rejection that rethrowOnError: true surfaces
    // out of queueIssueAssignmentWakeup (it would otherwise log-and-resolve).
    mockQueueWakeup.mockRejectedValue(new Error("heartbeat wakeup rejected"));
    const { service } = makeService(rows, { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 1,
    });
    // The wake must be asked to rethrow so a reject is surfaced, mirroring the
    // HTTP route — and the slot is not miscounted as a successful claim.
    expect(mockQueueWakeup).toHaveBeenCalledWith(
      expect.objectContaining({ rethrowOnError: true }),
    );
    expect(mockQueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("skips the wake when no wakeup dispatcher is injected but still claims", async () => {
    const rows = [{ ...SCOPES[0], status: "idle", lastGeneratedAt: null }];
    mockGenerate.mockResolvedValue(generateResponse());
    const { service } = makeService(rows);

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 1,
      claimed: 1,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    expect(mockQueueWakeup).not.toHaveBeenCalled();
  });

  it("performs no work when no candidate slot is selected", async () => {
    const { db, service } = makeService([], { wakeup: vi.fn() });

    await expect(service.sweep()).resolves.toEqual({
      due: true,
      summariesEnabled: true,
      candidates: 0,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockQueueWakeup).not.toHaveBeenCalled();
  });

  it("keeps every non-due tick a no-op behind the min-interval gate (AC-5)", async () => {
    let clock = new Date("2026-09-10T00:00:00Z").getTime();
    const rows = [{ ...SCOPES[0], status: "failed" }];
    mockGenerate.mockResolvedValue(generateResponse());
    const { db, service } = makeService(rows, {
      sweepIntervalMs: 60 * 60 * 1000,
      now: () => new Date(clock),
      wakeup: vi.fn(),
    });

    await expect(service.sweep()).resolves.toMatchObject({ due: true, claimed: 1 });
    const selectsAfterFirst = db.select.mock.calls.length;

    clock += 30 * 1000;
    await expect(service.sweep()).resolves.toEqual({
      due: false,
      summariesEnabled: false,
      candidates: 0,
      claimed: 0,
      inFlight: 0,
      released: 0,
      failed: 0,
    });
    expect(db.select.mock.calls.length).toBe(selectsAfterFirst);
    expect(mockGenerate).toHaveBeenCalledTimes(1);

    clock += 61 * 60 * 1000;
    await expect(service.sweep()).resolves.toMatchObject({ due: true, claimed: 1 });
    expect(mockGenerate).toHaveBeenCalledTimes(2);
  });
});
