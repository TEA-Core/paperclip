import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { HttpError } from "../errors.js";
import { resetRecoverySweepLogDedupeForTests, runRecoverySweepIssue } from "../lib/recovery-sweep-isolation.js";
import { logger } from "../middleware/logger.js";

const REAL = {
  guard: "assignee_review_gate", subGuard: "wiki_handoff", reason: "wiki_handoff_non_canonical_assignee",
  pluginKey: "paperclipai.plugin-llm-wiki", resourceKey: "wiki-maintainer",
  canonicalMaintainerAgentId: "00000000-0000-4000-8000-000000000001",
  assigneeAgentId: "00000000-0000-4000-8000-000000000002",
};
const SWEEP = "recovery.reconcile_stranded_assigned_issues";
const CARD = { id: "card-1", identifier: "TEST-1" };

describe("recovery card isolation and exact Wiki refusal classification", () => {
  let errorSpy: MockInstance<typeof logger.error>;
  beforeEach(() => { resetRecoverySweepLogDedupeForTests(); errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never); });
  afterEach(() => { errorSpy.mockRestore(); resetRecoverySweepLogDedupeForTests(); });

  it.each([{ ...REAL }, { subGuard: REAL.subGuard, reason: REAL.reason }])("logs the canonical refusal reason for %j", async details => {
    await expect(runRecoverySweepIssue(CARD, SWEEP, async () => { throw new HttpError(422, "refused", details); })).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: CARD.id, identifier: CARD.identifier, sweep: SWEEP, refusalReason: REAL.reason }),
      expect.stringContaining("skipped a card"),
    );
  });

  const lookalikes: Array<[string, () => unknown]> = [
    ["status 409", () => new HttpError(409, "m", { ...REAL })],
    ["status 400", () => new HttpError(400, "m", { ...REAL })],
    ["status 500", () => new HttpError(500, "m", { ...REAL })],
    ["plain Error", () => Object.assign(new Error("m"), { status: 422, details: { ...REAL } })],
    ["plain object", () => ({ status: 422, details: { ...REAL } })],
    ["wrapped refusal", () => new Error("wrapped", { cause: new HttpError(422, "m", { ...REAL }) })],
    ["another subGuard", () => new HttpError(422, "m", { ...REAL, subGuard: "wiki_handoff_x" })],
    ["subGuard case variant", () => new HttpError(422, "m", { ...REAL, subGuard: "Wiki_Handoff" })],
    ["subGuard missing", () => new HttpError(422, "m", { reason: REAL.reason })],
    ["reason missing", () => new HttpError(422, "m", { subGuard: REAL.subGuard })],
    ["unassigned", () => new HttpError(422, "m", { ...REAL, reason: "wiki_handoff_unassigned" })],
    ["self satisfy", () => new HttpError(422, "m", { ...REAL, reason: "wiki_handoff_self_satisfy" })],
    ["reason trailing space", () => new HttpError(422, "m", { ...REAL, reason: `${REAL.reason} ` })],
    ["reason case variant", () => new HttpError(422, "m", { ...REAL, reason: REAL.reason.toUpperCase() })],
    ["null details", () => new HttpError(422, "m", null)],
    ["undefined details", () => new HttpError(422, "m")],
    ["string details", () => new HttpError(422, "m", JSON.stringify(REAL))],
    ["array details", () => new HttpError(422, "m", [{ ...REAL }])],
    ["nested details", () => new HttpError(422, "m", { details: { ...REAL } })],
    ["spoofed message", () => new HttpError(422, "Wiki handoff non-canonical assignee", { guard: "assignee_review_gate" })],
    ["thrown string", () => "failed"],
    ["thrown undefined", () => undefined],
  ];
  it.each(lookalikes)("isolates %s without canonical classification", async (_name, make) => {
    const err = make();
    const processed: string[] = [];
    for (const card of [CARD, { id: "ordinary" }]) {
      if (await runRecoverySweepIssue(card, SWEEP, async () => { if (card.id === CARD.id) throw err; })) processed.push(card.id);
    }
    expect(processed).toEqual(["ordinary"]);
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ issueId: CARD.id, sweep: SWEEP }), expect.stringContaining("skipped a card"),
    );
    expect(errorSpy.mock.calls[0][0]).not.toHaveProperty("err");
    expect(errorSpy.mock.calls[0][0]).not.toHaveProperty("errorMessage");
    expect(errorSpy.mock.calls[0][0]).not.toHaveProperty("refusalReason");
  });

  it.each(["CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED"])("rethrows %s even through a cause chain", async code => {
    const err = new Error("query failed", { cause: Object.assign(new Error(code), { code }) });
    await expect(runRecoverySweepIssue(CARD, SWEEP, async () => { throw err; })).rejects.toBe(err);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("returns true with no error log for completed work", async () => {
    await expect(runRecoverySweepIssue(CARD, SWEEP, async () => {})).resolves.toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
