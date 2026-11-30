import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createOpenCodeServeEventState,
  mapOpenCodeServeEvent,
  parseOpenCodeJsonl,
  type OpenCodeServeTurnOutcome,
} from "./parse.js";

// Streams recorded from `opencode serve` 2.2.4 (GET /api/event) against a local
// OpenAI-compatible fixture model; only session.* events are kept.
const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function replay(name: string) {
  const state = createOpenCodeServeEventState();
  const lines: string[] = [];
  let outcome: OpenCodeServeTurnOutcome | null = null;
  for (const raw of fs.readFileSync(path.join(fixtureDir, `opencode-2.2.4-serve-${name}.jsonl`), "utf8").trim().split("\n")) {
    const mapped = mapOpenCodeServeEvent(JSON.parse(raw), state);
    lines.push(...mapped.lines);
    if (mapped.outcome) outcome = mapped.outcome;
  }
  return { lines, outcome, parsed: parseOpenCodeJsonl(lines.join("\n")) };
}

describe("mapOpenCodeServeEvent (recorded 2.2.4 streams)", () => {
  it("maps a text turn to the run-format result", () => {
    const { parsed, outcome } = replay("text");
    expect(outcome).toBe("succeeded");
    expect(parsed.summary).toBe("fixture response");
    expect(parsed.finalStepReason).toBe("stop");
    expect(parsed.usage).toEqual({ inputTokens: 100, cachedInputTokens: 20, outputTokens: 7 });
    expect(parsed.sessionId).toMatch(/^ses_/);
    expect(parsed.errorMessage).toBeNull();
  });

  it("sums every step of a tool turn and names the tool", () => {
    const { lines, parsed, outcome } = replay("shell");
    expect(outcome).toBe("succeeded");
    const tools = lines.map((line) => JSON.parse(line)).filter((event) => event.type === "tool_use");
    expect(tools).toHaveLength(1);
    expect(tools[0].part).toMatchObject({ tool: "shell", callID: "call_1", state: { status: "completed", input: { command: "echo hi" }, output: "hi\n" } });
    expect(parsed.usage.inputTokens).toBe(200);
    expect(parsed.finalStepReason).toBe("stop");
    expect(parsed.summary).toBe("fixture response");
  });

  it("reports an exhausted output cap as a failed turn that names output-limit", () => {
    const { lines, parsed, outcome } = replay("length");
    expect(outcome).toBe("failed");
    expect(parsed.finalStepReason).toBe("length");
    expect(parsed.errorMessage).toContain("Response still truncated after two output token limit continuations");
    const error = lines.map((line) => JSON.parse(line)).find((event) => event.type === "error");
    expect(error.error.type).toBe("output-limit");
  });

  it("reports an unroutable model as a failed turn with its message", () => {
    const { parsed, outcome } = replay("badmodel");
    expect(outcome).toBe("failed");
    expect(parsed.errorMessage).toBe("Model unavailable: fx/nope");
  });

  it("reports an interrupted turn without inventing an error", () => {
    const { parsed, outcome } = replay("cancel");
    expect(outcome).toBe("interrupted");
    expect(parsed.errorMessage).toBeNull();
  });

  it("counts a Paperclip MCP tool call once", () => {
    const state = createOpenCodeServeEventState();
    const base = { sessionID: "ses_1", assistantMessageID: "msg_1" };
    const lines = [
      { type: "session.tool.input.started", data: { ...base, id: "call_9", name: "paperclip_paperclipUpdateIssue" } },
      { type: "session.tool.called", data: { ...base, id: "call_9", input: { status: "done" } } },
      { type: "session.tool.success", data: { ...base, id: "call_9", content: [{ type: "text", text: "ok" }] } },
    ].flatMap((envelope) => mapOpenCodeServeEvent(envelope, state).lines);
    expect(parseOpenCodeJsonl(lines.join("\n")).paperclipToolCallCount).toBe(1);
  });

  it("ignores events that are not session results", () => {
    const state = createOpenCodeServeEventState();
    expect(mapOpenCodeServeEvent({ type: "mcp.status.changed", data: { server: "x" } }, state)).toEqual({ lines: [], outcome: null });
    expect(mapOpenCodeServeEvent({ type: "session.inbox.enqueued", data: { sessionID: "ses_1" } }, state)).toEqual({ lines: [], outcome: null });
  });

  it("captures the session's cumulative usage, last event winning", () => {
    // The recorded streams emit one cumulative session.usage.updated per step:
    // text=100/7/20, shell=100->200, length=100->200->300.
    expect(replay("text").parsed.sessionUsage).toEqual({
      usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 7 },
      costUsd: 0,
    });
    expect(replay("shell").parsed.sessionUsage).toEqual({
      usage: { inputTokens: 200, cachedInputTokens: 40, outputTokens: 14 },
      costUsd: 0,
    });
    expect(replay("length").parsed.sessionUsage).toEqual({
      usage: { inputTokens: 300, cachedInputTokens: 60, outputTokens: 21 },
      costUsd: 0,
    });
  });

  it("maps a session.usage.updated event onto a session_usage line", () => {
    const state = createOpenCodeServeEventState();
    const mapped = mapOpenCodeServeEvent(
      {
        type: "session.usage.updated",
        data: { sessionID: "ses_1", cost: 0.25, tokens: { input: 120, output: 9, reasoning: 2, cache: { read: 30, write: 5 } } },
      },
      state,
    );
    expect(mapped.outcome).toBeNull();
    expect(JSON.parse(mapped.lines[0])).toEqual({
      type: "session_usage",
      sessionID: "ses_1",
      part: { type: "session-usage", usage: { inputTokens: 125, cachedInputTokens: 30, outputTokens: 11 }, costUsd: 0.25, complete: true },
    });
  });

  it("marks a session.usage.updated event with unusable counters incomplete", () => {
    const state = createOpenCodeServeEventState();
    const unusable = mapOpenCodeServeEvent({ type: "session.usage.updated", data: { sessionID: "ses_1", tokens: { input: "lots" } } }, state);
    expect(unusable.outcome).toBeNull();
    expect(JSON.parse(unusable.lines[0])).toEqual({ type: "session_usage", sessionID: "ses_1", part: { type: "session-usage", complete: false } });
    const empty = mapOpenCodeServeEvent({ type: "session.usage.updated", data: { sessionID: "ses_1" } }, state);
    expect(JSON.parse(empty.lines[0]).part).toEqual({ type: "session-usage", complete: false });
    // An unreadable update means usage moved on unrecorded: never complete.
    expect(parseOpenCodeJsonl([...unusable.lines, ...empty.lines].join("\n"))).toMatchObject({ sessionUsage: null, sessionUsageComplete: false });
  });

  it("does not mark usage complete when an update's tokens.cache is malformed", () => {
    const state = createOpenCodeServeEventState();
    const lines = mapOpenCodeServeEvent(
      { type: "session.usage.updated", data: { sessionID: "ses_1", cost: 0.01, tokens: { input: 5, output: 2, cache: "40" } } },
      state,
    ).lines;
    // The cache counters are unreadable, so the 0 cache this update implies
    // is not a complete record of the session's usage.
    expect(parseOpenCodeJsonl(lines.join("\n")).sessionUsageComplete).toBe(false);
  });

  it("merges a partial later update field by field and does not mark it complete", () => {
    const state = createOpenCodeServeEventState();
    const lines = [
      ...mapOpenCodeServeEvent(
        { type: "session.usage.updated", data: { sessionID: "ses_1", cost: 0.01, tokens: { input: 5, output: 2, cache: { read: 1, write: 0 } } } },
        state,
      ).lines,
      // More model work, reported by a partial update that carries only output.
      ...mapOpenCodeServeEvent({ type: "session.usage.updated", data: { sessionID: "ses_1", tokens: { output: 7 } } }, state).lines,
    ];
    expect(JSON.parse(lines[1]).part).toEqual({
      type: "session-usage",
      usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 7 },
      costUsd: 0.01,
      complete: false,
    });
    const parsed = parseOpenCodeJsonl(lines.join("\n"));
    expect(parsed.sessionUsage).toEqual({ usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 7 }, costUsd: 0.01 });
    expect(parsed.sessionUsageComplete).toBe(false);
    // A later complete update restores completeness.
    const next = mapOpenCodeServeEvent(
      { type: "session.usage.updated", data: { sessionID: "ses_1", cost: 0.02, tokens: { input: 9, output: 7, cache: { read: 1 } } } },
      state,
    ).lines;
    expect(parseOpenCodeJsonl([...lines, ...next].join("\n"))).toMatchObject({
      sessionUsage: { usage: { inputTokens: 9, cachedInputTokens: 1, outputTokens: 7 }, costUsd: 0.02 },
      sessionUsageComplete: true,
    });
  });

  it("reads the transport's final session record", () => {
    const parsed = parseOpenCodeJsonl(
      JSON.stringify({ type: "session_usage_final", sessionID: "ses_1", part: { type: "session-usage", usage: { inputTokens: 9, cachedInputTokens: 1, outputTokens: 7 }, costUsd: 0.02 } }),
    );
    expect(parsed.sessionUsageFinal).toEqual({ usage: { inputTokens: 9, cachedInputTokens: 1, outputTokens: 7 }, costUsd: 0.02 });
    expect(parsed.sessionUsage).toBeNull();
  });

  it("validates each step's usage record per counter and counts cache writes, while the run sums drop a whole invalid step", () => {
    const stream = [
      JSON.stringify({ type: "step_finish", part: { messageID: "msg_1", reason: "tool-calls", tokens: { input: 10, output: 3, cache: { read: 2, write: 4 } }, cost: 0.01 } }),
      JSON.stringify({ type: "step_finish", part: { messageID: "msg_2", reason: "stop", tokens: { input: -5, output: 1.5, cache: { read: 1, write: 0 } }, cost: 0.02 } }),
      JSON.stringify({ type: "usage_records_closed" }),
    ].join("\n");
    const parsed = parseOpenCodeJsonl(stream);
    // The run's records refuse the negative and fractional counters and add
    // the cache write to input.
    expect(parsed.runUsage.usage).toEqual({ inputTokens: 14, cachedInputTokens: 3, outputTokens: 3 });
    expect(parsed.runUsage.costUsd).toBeCloseTo(0.03, 10);
    expect(parsed.runUsage.complete).toBe(false);
    expect(parsed.runUsage.issues).toEqual([
      "step_finish #2: tokens.input refused (-5)",
      "step_finish #2: tokens.output refused (1.5)",
    ]);
    // The run sums keep only whole valid steps and report the run incomplete.
    expect(parsed.usage).toEqual({ inputTokens: 14, cachedInputTokens: 2, outputTokens: 3 });
    expect(parsed.usageComplete).toBe(false);
  });

  it("records a recorded tool turn's steps per message and completes once the transport closes the records", () => {
    const { lines } = replay("shell");
    const open = parseOpenCodeJsonl(lines.join("\n")).runUsage;
    expect(open.usage).toEqual({ inputTokens: 200, cachedInputTokens: 40, outputTokens: 14 });
    expect(open.issues).toEqual(["turn did not finish; usage after the last record may be missing"]);
    const closed = parseOpenCodeJsonl([...lines, JSON.stringify({ type: "usage_records_closed" })].join("\n")).runUsage;
    expect(closed.usage).toEqual({ inputTokens: 200, cachedInputTokens: 40, outputTokens: 14 });
    expect(closed.complete).toBe(true);
  });

  it("records a compaction's and a failed step's usage, and leaves a step without counters unrecorded", () => {
    const state = createOpenCodeServeEventState();
    const sessionID = "ses_1";
    const events = [
      { type: "session.step.started", data: { sessionID, assistantMessageID: "msg_1" } },
      { type: "session.step.failed", data: { sessionID, assistantMessageID: "msg_1", error: { type: "aborted" }, tokens: { input: 7, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.001 } },
      { type: "session.step.started", data: { sessionID, assistantMessageID: "msg_2" } },
      { type: "session.step.failed", data: { sessionID, assistantMessageID: "msg_2", error: { type: "aborted", message: "Step interrupted" } } },
      // The shape a real 2.2.4 server emits for a failed manual compaction.
      { type: "session.compaction.started", data: { sessionID, reason: "manual", inputID: "msg_c" } },
      { type: "session.compaction.failed", data: { sessionID, reason: "manual", inputID: "msg_c", error: { type: "compaction.failed" }, cost: 0, tokens: { input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } } },
      { type: "session.compaction.started", data: { sessionID, reason: "auto" } },
      { type: "session.compaction.ended", data: { sessionID, reason: "auto", text: "summary", cost: 0.002, tokens: { input: 3, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } },
    ];
    const lines = events.flatMap((event) => mapOpenCodeServeEvent(event, state).lines);
    expect([...state.unrecordedSteps]).toEqual(["msg_2"]);
    const parsed = parseOpenCodeJsonl([...lines, JSON.stringify({ type: "usage_records_closed" })].join("\n"));
    expect(parsed.runUsage.usage).toEqual({ inputTokens: 210, cachedInputTokens: 0, outputTokens: 22 });
    expect(parsed.runUsage.costUsd).toBeCloseTo(0.003, 10);
    expect(parsed.runUsage.issues).toEqual(["msg_2: no usage record"]);
    // The transport's read-back of the step's message records it.
    const readBack = JSON.stringify({ type: "usage_record", sessionID, part: { type: "usage-record", source: "message_record", messageID: "msg_2", tokens: { input: 4, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } });
    const complete = parseOpenCodeJsonl([...lines, readBack, JSON.stringify({ type: "usage_records_closed" })].join("\n")).runUsage;
    expect(complete.usage.inputTokens).toBe(214);
    expect(complete.complete).toBe(true);
  });

  it("keeps a step whose record refused a counter unrecorded, so its message record completes it", () => {
    const state = createOpenCodeServeEventState();
    const sessionID = "ses_1";
    const events = [
      { type: "session.step.started", data: { sessionID, assistantMessageID: "msg_1" } },
      { type: "session.step.ended", data: { sessionID, assistantMessageID: "msg_1", finish: "stop", tokens: { input: -5, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 } },
      { type: "session.step.started", data: { sessionID, assistantMessageID: "msg_2" } },
      { type: "session.step.failed", data: { sessionID, assistantMessageID: "msg_2", error: { type: "aborted" }, tokens: { input: 4, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: "free" } },
    ];
    const lines = events.flatMap((event) => mapOpenCodeServeEvent(event, state).lines);
    // Both steps stay unrecorded, so the transport reads their messages back.
    expect([...state.unrecordedSteps]).toEqual(["msg_1", "msg_2"]);
    const readBack = (messageID: string, input: number) =>
      JSON.stringify({ type: "usage_record", sessionID, part: { type: "usage-record", source: "message_record", messageID, tokens: { input, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 } });
    const runUsage = parseOpenCodeJsonl([...lines, readBack("msg_1", 5), readBack("msg_2", 4), JSON.stringify({ type: "usage_records_closed" })].join("\n")).runUsage;
    expect(runUsage.usage).toEqual({ inputTokens: 9, cachedInputTokens: 0, outputTokens: 4 });
    expect(runUsage.costUsd).toBeCloseTo(0.02, 10);
    expect(runUsage.complete).toBe(true);
  });

  it("merges a message's records field by field, never replacing a valid counter or cost with a missing or refused one", () => {
    const sessionID = "ses_1";
    const valid = { input: 5, output: 2, reasoning: 1, cache: { read: 3, write: 4 } };
    const stepFinish = (tokens: unknown, cost: unknown) =>
      JSON.stringify({ type: "step_finish", sessionID, part: { type: "step-finish", messageID: "msg_1", reason: "stop", tokens, cost } });
    const record = (tokens: unknown, cost: unknown) =>
      JSON.stringify({ type: "usage_record", sessionID, part: { type: "usage-record", source: "message_record", messageID: "msg_1", tokens, cost } });
    const closed = JSON.stringify({ type: "usage_records_closed", sessionID });
    const started = JSON.stringify({ type: "step_start", sessionID, part: { type: "step-start", messageID: "msg_1" } });
    const expected = {
      usage: { inputTokens: 9, cachedInputTokens: 3, outputTokens: 3 },
      costUsd: 0.02,
      complete: true,
      issues: [],
    };
    const partial = record({ input: "x", reasoning: -1, cache: 7 }, "free");
    // A valid step_finish, then a partial record for the same message.
    expect(parseOpenCodeJsonl([started, stepFinish(valid, 0.02), partial, closed].join("\n")).runUsage).toEqual(expected);
    // The reverse: a partial record, then the valid step_finish.
    expect(parseOpenCodeJsonl([started, partial, stepFinish(valid, 0.02), closed].join("\n")).runUsage).toEqual(expected);
    // Two records that are each partial complete each other.
    const complementary = [
      started,
      stepFinish({ input: 5, output: -2, reasoning: 1, cache: { read: 3, write: 4 } }, "free"),
      record({ output: 2 }, 0.02),
      closed,
    ];
    expect(parseOpenCodeJsonl(complementary.join("\n")).runUsage).toEqual(expected);
  });

  it("keeps a message unrecorded until every billable field of its records is valid", () => {
    const sessionID = "ses_1";
    const closed = JSON.stringify({ type: "usage_records_closed", sessionID });
    const stream = [
      JSON.stringify({ type: "step_start", sessionID, part: { type: "step-start", messageID: "msg_1" } }),
      JSON.stringify({ type: "step_finish", sessionID, part: { type: "step-finish", messageID: "msg_1", reason: "stop", tokens: { input: 5, output: 2 }, cost: "free" } }),
      // A later record without a cost never clears the refused one.
      JSON.stringify({ type: "usage_record", sessionID, part: { type: "usage-record", source: "message_record", messageID: "msg_1", tokens: { input: 5, output: 2 } } }),
      closed,
    ];
    const runUsage = parseOpenCodeJsonl(stream.join("\n")).runUsage;
    expect(runUsage.usage).toEqual({ inputTokens: 5, cachedInputTokens: 0, outputTokens: 2 });
    expect(runUsage.complete).toBe(false);
    expect(runUsage.issues).toEqual(['step_finish #1: cost refused ("free")']);

    // On the transport side, a step's records close it only once merged they
    // carry every billable field valid.
    const state = createOpenCodeServeEventState();
    mapOpenCodeServeEvent({ type: "session.step.started", data: { sessionID, assistantMessageID: "msg_2" } }, state);
    mapOpenCodeServeEvent({ type: "session.step.failed", data: { sessionID, assistantMessageID: "msg_2", error: { type: "aborted" }, tokens: { input: 4, output: "x" }, cost: 0.01 } }, state);
    expect([...state.unrecordedSteps]).toEqual(["msg_2"]);
    mapOpenCodeServeEvent({ type: "session.step.ended", data: { sessionID, assistantMessageID: "msg_2", finish: "stop", tokens: { input: -1, output: 1 }, cost: "free" } }, state);
    expect([...state.unrecordedSteps]).toEqual([]);
  });

  it("keeps a compaction that reports a cost without token counters unrecorded, never a complete zero", () => {
    const state = createOpenCodeServeEventState();
    const sessionID = "ses_1";
    const events = [
      { type: "session.compaction.started", data: { sessionID, reason: "manual", inputID: "msg_c" } },
      { type: "session.compaction.failed", data: { sessionID, reason: "manual", inputID: "msg_c", error: { type: "compaction.failed" }, cost: 0.004 } },
      // Neither counters nor a cost: no model call was recorded.
      { type: "session.compaction.started", data: { sessionID, reason: "auto" } },
      { type: "session.compaction.failed", data: { sessionID, reason: "auto", error: { type: "compaction.failed" } } },
    ];
    const lines = events.flatMap((event) => mapOpenCodeServeEvent(event, state).lines);
    expect([...state.unrecordedSteps]).toEqual([]);
    const runUsage = parseOpenCodeJsonl([...lines, JSON.stringify({ type: "usage_records_closed" })].join("\n")).runUsage;
    expect(runUsage.usage).toEqual({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
    expect(runUsage.costUsd).toBeCloseTo(0.004, 10);
    expect(runUsage.complete).toBe(false);
    expect(runUsage.issues).toEqual(["compaction #1: no token counters"]);
  });

  it("charges two compactions of the same input message each their own call", () => {
    const state = createOpenCodeServeEventState();
    const sessionID = "ses_1";
    const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } });
    const events = [
      { type: "session.compaction.started", data: { sessionID, reason: "auto", inputID: "msg_1" } },
      { type: "session.compaction.failed", data: { sessionID, reason: "auto", inputID: "msg_1", error: { type: "compaction.failed" }, cost: 0.004, tokens: tokens(200, 20) } },
      { type: "session.compaction.started", data: { sessionID, reason: "auto", inputID: "msg_1" } },
      { type: "session.compaction.ended", data: { sessionID, reason: "auto", inputID: "msg_1", text: "summary", cost: 0.002, tokens: tokens(3, 1) } },
    ];
    const lines = events.flatMap((event) => mapOpenCodeServeEvent(event, state).lines);
    expect([...state.unrecordedSteps]).toEqual([]);
    const runUsage = parseOpenCodeJsonl([...lines, JSON.stringify({ type: "usage_records_closed" })].join("\n")).runUsage;
    expect(runUsage.usage).toEqual({ inputTokens: 203, cachedInputTokens: 0, outputTokens: 21 });
    expect(runUsage.costUsd).toBeCloseTo(0.006, 10);
    expect(runUsage.complete).toBe(true);
  });

  it("keeps the last session_usage line and ignores malformed ones", () => {
    const stream = [
      JSON.stringify({ type: "session_usage", sessionID: "ses_1", part: { type: "session-usage", usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 }, costUsd: 0.01 } }),
      JSON.stringify({ type: "session_usage", sessionID: "ses_1", part: { type: "session-usage", usage: { inputTokens: "no" }, costUsd: 0 } }),
      JSON.stringify({ type: "session_usage", sessionID: "ses_1", part: { type: "session-usage", usage: { inputTokens: 30, cachedInputTokens: 4, outputTokens: 6 }, costUsd: 0.02 } }),
    ].join("\n");
    const parsed = parseOpenCodeJsonl(stream);
    expect(parsed.sessionUsage).toEqual({ usage: { inputTokens: 30, cachedInputTokens: 4, outputTokens: 6 }, costUsd: 0.02 });
  });
});
