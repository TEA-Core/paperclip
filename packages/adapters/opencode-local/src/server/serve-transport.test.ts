import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_CAPTURE_BYTES, isSpawnEnvelopeTooLargeError } from "@paperclipai/adapter-utils/server-utils";
import { parseOpenCodeJsonl } from "./parse.js";
import {
  buildOpenCodeServeArgs,
  parseOpenCodeServeModel,
  redactOpenCodeServeSecrets,
  runOpenCodeServeProcess,
  type OpenCodeServeInput,
} from "./serve-transport.js";
import { reconcileOpenCodeRunUsage } from "./session-usage.js";

const fakeServer = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-opencode-serve.mjs");
const TOKEN = "paperclip-mcp-bearer-token-value";
const REJECT_MESSAGE = "This non-interactive run cannot ask the user for permission, so the request was rejected. Continue without this action.";

describe("OpenCode serve transport (fake server)", { timeout: 20_000 }, () => {
  let root: string;
  let command: string;
  let logFile: string;
  const logs: string[] = [];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-serve-"));
    logFile = path.join(root, "requests.jsonl");
    command = path.join(root, "opencode");
    await fs.writeFile(command, `#!/bin/sh\nexec "${process.execPath}" "${fakeServer}" "$@"\n`, "utf8");
    await fs.chmod(command, 0o755);
    logs.length = 0;
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function requests() {
    const raw = await fs.readFile(logFile, "utf8").catch(() => "");
    return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { at: number; method: string; path: string; body: string });
  }

  function serverEnv(extra: Record<string, string> = {}) {
    return { PATH: process.env.PATH ?? "", FAKE_LOG: logFile, FAKE_MCP_NAME: "Paperclip projects", ...extra };
  }

  async function expectServerStopped() {
    const port = await fs.readFile(`${logFile}.port`, "utf8");
    await expect(fetch(`http://127.0.0.1:${port}/api/info`)).rejects.toThrow();
  }

  function input(overrides: Partial<OpenCodeServeInput> & { env?: Record<string, string> } = {}): OpenCodeServeInput {
    return {
      runId: `serve-${Math.random().toString(36).slice(2)}`,
      command,
      cwd: root,
      env: serverEnv(),
      timeoutSec: 30,
      graceSec: 2,
      prompt: "do the thing",
      model: "fx/m1",
      variant: "",
      resumeSessionId: null,
      mcpServers: [{ name: "Paperclip projects", token: TOKEN }],
      mcpSettleMs: 300,
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
      ...overrides,
    };
  }

  it("starts the session only after MCP is connected and quiet, and returns run-format stdout", async () => {
    const result = await runOpenCodeServeProcess(input());
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    const seen = await requests();
    const mcpTouch = seen.find((entry) => entry.path === "/api/mcp")!;
    const create = seen.find((entry) => entry.path === "/api/session" && entry.method === "POST")!;
    const prompt = seen.find((entry) => entry.path === "/api/session/ses_fake/prompt")!;
    // fake server answers /api/mcp with the event ~100 ms later; the settle adds 300 ms
    expect(create.at - mcpTouch.at).toBeGreaterThanOrEqual(380);
    expect(prompt.at).toBeGreaterThanOrEqual(create.at);
    expect(JSON.parse(prompt.body)).toEqual({ text: "do the thing" });
    expect(JSON.parse(create.body).model).toEqual({ providerID: "fx", id: "m1" });
    const parsed = parseOpenCodeJsonl(result.stdout);
    expect(parsed.sessionId).toBe("ses_fake");
    expect(parsed.summary).toBe("fake reply");
    expect(parsed.usage).toEqual({ inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 });
  });

  it("fails closed without creating a session when an MCP server never reports", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_NO_MCP_EVENT: "1" }), mcpReadyTimeoutMs: 600 }));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("did not reach connected and quiet within 0.6s");
    expect(result.stderr).toContain("without its Paperclip tools");
    expect(result.stderr).not.toContain("listening on");
    // The clear text is a stdout `error` event so it becomes the run's errorMessage.
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toContain("OpenCode MCP server(s) did not reach connected and quiet");
    expect((await requests()).some((entry) => entry.path.startsWith("/api/session"))).toBe(false);
    await expectServerStopped();
  });

  it("fails closed without creating a session when the MCP event stream closes", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_CLOSE_EVENT: "1" }), mcpReadyTimeoutMs: 2_000 }));

    expect(result.exitCode).toBe(1);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toContain("event stream closed before MCP readiness");
    expect((await requests()).some((entry) => entry.path.startsWith("/api/session"))).toBe(false);
    await expectServerStopped();
  });

  it("names each MCP server's reported status when the gate times out", async () => {
    const status = JSON.stringify([{ name: "Paperclip projects", status: { status: "needs_auth", error: "requires a login" }, integrationID: "mcp_1" }]);
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_NO_MCP_EVENT: "1", FAKE_MCP_STATUS: status }), mcpReadyTimeoutMs: 600 }));

    expect(result.exitCode).toBe(1);
    const message = parseOpenCodeJsonl(result.stdout).errorMessage;
    expect(message).toContain("within 0.6s (last status: Paperclip projects: needs_auth)");
    expect(result.stderr).toContain("Paperclip projects: needs_auth");
  });

  it("says a server is not reported when the status read lists nothing for it", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_NO_MCP_EVENT: "1" }), mcpReadyTimeoutMs: 600 }));

    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toContain("(last status: Paperclip projects: not reported)");
  });

  it("bounds the MCP touch request by the same readiness deadline", async () => {
    const startedAt = Date.now();
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_HANG_MCP: "1" }), mcpReadyTimeoutMs: 500 }));
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(result.exitCode).toBe(1);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toContain("did not reach connected and quiet within 0.5s");
    expect((await requests()).some((entry) => entry.path.startsWith("/api/session"))).toBe(false);
    await expectServerStopped();
  });

  it("does not touch or wait on the gate when no MCP server was injected", async () => {
    const result = await runOpenCodeServeProcess(input({ mcpServers: [] }));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("fake reply");
    expect((await requests()).some((entry) => entry.path === "/api/mcp")).toBe(false);
  });

  it("maps a failed turn to exit 1 with the error in the stream", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_FAIL: "1" }) }));
    expect(result.exitCode).toBe(1);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toBe("capped");
    expect(result.stderr).toContain("capped");
  });

  it("reports an unknown resume session without prompting", async () => {
    const result = await runOpenCodeServeProcess(input({ resumeSessionId: "ses_missing" }));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/session ses_missing not found/i);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toMatch(/session ses_missing not found/i);
    expect((await requests()).some((entry) => entry.path.endsWith("/prompt"))).toBe(false);
  });

  it("preserves state and resumes a known session across two invocations", async () => {
    const xdg = {
      XDG_CONFIG_HOME: path.join(root, "xdg", "config"),
      XDG_DATA_HOME: path.join(root, "xdg", "data"),
      XDG_CACHE_HOME: path.join(root, "xdg", "cache"),
      XDG_STATE_HOME: path.join(root, "xdg", "state"),
    };
    await Promise.all(Object.values(xdg).map((directory) => fs.mkdir(directory, { recursive: true })));
    const env = serverEnv(xdg);
    const first = await runOpenCodeServeProcess(input({ env, resumeSessionId: "ses_known", variant: "high" }));
    expect(first.exitCode).toBe(0);
    await Promise.all(Object.values(xdg).map((directory) => fs.access(directory)));

    const second = await runOpenCodeServeProcess(input({ env, resumeSessionId: "ses_known", variant: "high" }));
    expect(second.exitCode).toBe(0);
    await Promise.all(Object.values(xdg).map((directory) => fs.access(directory)));

    const seen = await requests();
    const switched = seen.find((entry) => entry.path === "/api/session/ses_known/model")!;
    expect(JSON.parse(switched.body)).toEqual({ model: { providerID: "fx", id: "m1", variant: "high" } });
    // Each run reads the session before the prompt (to confirm it exists) and
    // after the turn (final usage record).
    expect(seen.filter((entry) => entry.method === "GET" && entry.path === "/api/session/ses_known")).toHaveLength(4);
    expect(seen.filter((entry) => entry.method === "POST" && entry.path === "/api/session/ses_known/prompt")).toHaveLength(2);
    expect(seen.some((entry) => entry.method === "POST" && entry.path === "/api/session")).toBe(false);
  });

  it("reads the session after the turn and emits it as the final usage record", async () => {
    const result = await runOpenCodeServeProcess(input({ resumeSessionId: "ses_known" }));
    expect(result.exitCode).toBe(0);
    const parsed = parseOpenCodeJsonl(result.stdout);
    expect(parsed.sessionUsageFinal).toEqual({ usage: { inputTokens: 505, cachedInputTokens: 41, outputTokens: 62 }, costUsd: 0.05 });
    const seen = await requests();
    const prompt = seen.findIndex((entry) => entry.path === "/api/session/ses_known/prompt");
    expect(seen.slice(prompt + 1).some((entry) => entry.method === "GET" && entry.path === "/api/session/ses_known")).toBe(true);
  });

  it("keeps a partial later usage update instead of the earlier total", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_USAGE_PARTIAL_LAST: "1" }) }));
    expect(result.exitCode).toBe(0);
    const parsed = parseOpenCodeJsonl(result.stdout);
    // The partial update moved output to 7; input stays at the last known 5.
    expect(parsed.sessionUsage).toEqual({ usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 7 }, costUsd: 0 });
    expect(parsed.sessionUsageComplete).toBe(false);
    // The post-turn session read carries the real final total.
    expect(parsed.sessionUsageFinal).toEqual({ usage: { inputTokens: 9, cachedInputTokens: 1, outputTokens: 7 }, costUsd: 0 });
  });

  it("reports a fresh session's cumulative usage from its usage events", async () => {
    const result = await runOpenCodeServeProcess(input());
    expect(result.exitCode).toBe(0);
    const parsed = parseOpenCodeJsonl(result.stdout);
    expect(parsed.sessionUsage).toEqual({ usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 }, costUsd: 0 });
  });

  it("reads back a started step whose usage record never reached the stream, then closes the run's records", async () => {
    const result = await runOpenCodeServeProcess(input({ resumeSessionId: "ses_known", env: serverEnv({ FAKE_DROP_STEP_ENDED: "1" }) }));
    expect(result.exitCode).toBe(0);
    const parsed = parseOpenCodeJsonl(result.stdout);
    expect(parsed.runUsage).toEqual({
      usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 },
      costUsd: 0,
      complete: true,
      issues: [],
    });
    const seen = await requests();
    expect(seen.filter((entry) => entry.method === "GET" && entry.path === "/api/session/ses_known/message/msg_a")).toHaveLength(1);
  });

  it("reads back a step whose usage record refused a counter and charges its message record", async () => {
    const result = await runOpenCodeServeProcess(input({
      resumeSessionId: "ses_known",
      env: serverEnv({ FAKE_STEP_ENDED_TOKENS: JSON.stringify({ input: -5, output: 2, reasoning: 0, cache: { read: 1, write: 0 } }) }),
    }));
    expect(result.exitCode).toBe(0);
    expect(parseOpenCodeJsonl(result.stdout).runUsage).toEqual({
      usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 },
      costUsd: 0,
      complete: true,
      issues: [],
    });
    const seen = await requests();
    expect(seen.filter((entry) => entry.method === "GET" && entry.path === "/api/session/ses_known/message/msg_a")).toHaveLength(1);
  });

  it("backfills only a message's valid fields, merged into the step's record", async () => {
    // The step's event refuses its input; the message refuses its output.
    const result = await runOpenCodeServeProcess(input({
      resumeSessionId: "ses_known",
      env: serverEnv({
        FAKE_STEP_ENDED_TOKENS: JSON.stringify({ input: -5, output: 2, reasoning: 0, cache: { read: 1, write: 0 } }),
        FAKE_MESSAGE_RECORD: JSON.stringify({ tokens: { input: 5, output: "2", reasoning: 0, cache: { read: 1, write: 0 } }, cost: 0 }),
      }),
    }));
    expect(result.exitCode).toBe(0);
    const backfill = result.stdout.split("\n").filter((line) => line.includes('"message_record"')).map((line) => JSON.parse(line).part);
    expect(backfill).toEqual([{
      type: "usage-record",
      source: "message_record",
      messageID: "msg_a",
      tokens: { input: 5, reasoning: 0, cache: { read: 1, write: 0 } },
      cost: 0,
      refused: ["tokens.output"],
    }]);
    expect(parseOpenCodeJsonl(result.stdout).runUsage).toEqual({
      usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 },
      costUsd: 0,
      complete: true,
      issues: [],
    });
  });

  it("keeps a dropped step unrecorded when its message refuses a field, and backfills nothing without a valid field", async () => {
    const partial = await runOpenCodeServeProcess(input({
      resumeSessionId: "ses_known",
      env: serverEnv({
        FAKE_DROP_STEP_ENDED: "1",
        FAKE_MESSAGE_RECORD: JSON.stringify({ tokens: { input: 5, output: 2, cache: 7 }, cost: 0.01 }),
      }),
    }));
    const runUsage = parseOpenCodeJsonl(partial.stdout).runUsage;
    expect(runUsage.usage).toEqual({ inputTokens: 5, cachedInputTokens: 0, outputTokens: 2 });
    expect(runUsage.costUsd).toBeCloseTo(0.01, 10);
    expect(runUsage.complete).toBe(false);
    expect(runUsage.issues).toEqual(["message_record msg_a: tokens.cache refused"]);

    const invalid = await runOpenCodeServeProcess(input({
      resumeSessionId: "ses_known",
      env: serverEnv({ FAKE_DROP_STEP_ENDED: "1", FAKE_MESSAGE_RECORD: JSON.stringify({ tokens: { input: "5", output: -2 }, cost: "free" }) }),
    }));
    expect(invalid.stdout).not.toContain('"message_record"');
    expect(parseOpenCodeJsonl(invalid.stdout).runUsage).toMatchObject({ complete: false, issues: ["msg_a: no usage record"] });
  });

  it("keeps a token-bearing message without a cost incomplete and unpriced, never a complete zero", async () => {
    const result = await runOpenCodeServeProcess(input({
      resumeSessionId: "ses_known",
      env: serverEnv({
        FAKE_DROP_STEP_ENDED: "1",
        FAKE_MESSAGE_RECORD: JSON.stringify({ tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 1, write: 0 } } }),
      }),
    }));
    expect(result.exitCode).toBe(0);
    const parsed = parseOpenCodeJsonl(result.stdout);
    expect(parsed.runUsage).toMatchObject({
      usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 },
      complete: false,
      issues: ["message_record msg_a: cost missing"],
    });
    const reconciled = reconcileOpenCodeRunUsage({
      sessionUsage: parsed.sessionUsage,
      sessionUsageComplete: parsed.sessionUsageComplete,
      sessionUsageFinal: parsed.sessionUsageFinal,
      resumedSession: true,
      runUsage: parsed.runUsage,
    });
    expect(reconciled.costUsd).toBeNull();
    expect(reconciled.complete).toBe(false);
  });

  it("keeps a failed compaction's cost and flags it without reading back its input message", async () => {
    const result = await runOpenCodeServeProcess(input({
      resumeSessionId: "ses_known",
      env: serverEnv({ FAKE_USAGE_COST: "0.001", FAKE_COMPACTION_FAILED_COST: "0.004" }),
    }));
    expect(result.exitCode).toBe(0);
    const runUsage = parseOpenCodeJsonl(result.stdout).runUsage;
    expect(runUsage.usage).toEqual({ inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 });
    expect(runUsage.costUsd).toBeCloseTo(0.005, 10);
    expect(runUsage.complete).toBe(false);
    expect(runUsage.issues).toEqual(["compaction #1: no token counters"]);
    expect((await requests()).some((entry) => entry.path.includes("/message/"))).toBe(false);
  });

  it("reads back no message when every started step was recorded", async () => {
    const result = await runOpenCodeServeProcess(input({ resumeSessionId: "ses_known" }));
    expect(result.exitCode).toBe(0);
    expect(parseOpenCodeJsonl(result.stdout).runUsage.complete).toBe(true);
    expect((await requests()).some((entry) => entry.path.includes("/message/"))).toBe(false);
  });

  it("never leaks the server password, its Authorization header or the MCP bearer token", async () => {
    // The fake echoes all three into its output, its stderr and an event text.
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_SECRET: TOKEN }) }));
    expect(result.exitCode).toBe(0);
    const password = await fs.readFile(`${logFile}.password`, "utf8");
    const credential = Buffer.from(`opencode:${password}`).toString("base64");
    const everything = `${result.stdout}${result.stderr}${logs.join("")}`;
    expect(everything).toContain("[redacted]");
    expect(result.stderr).toContain("authorization=Basic [redacted]");
    for (const secret of [TOKEN, password, credential]) expect(everything).not.toContain(secret);
    expect(redactOpenCodeServeSecrets(`Authorization: Bearer ${TOKEN} x`, [TOKEN])).toBe("Authorization: Bearer [redacted] x");
  });

  it("caps captured output like the one-shot path", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_BIG_TEXT_BYTES: String(MAX_CAPTURE_BYTES + 1_000_000) }) }));
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBeLessThanOrEqual(MAX_CAPTURE_BYTES);
  });

  it("keeps the wall-clock timeout and frees the server", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_HANG_TURN: "1" }), timeoutSec: 1 }));
    expect(result.timedOut).toBe(true);
    // The turn's usage records were already emitted; a timed-out run keeps
    // them so the result can still report what was spent.
    const parsed = parseOpenCodeJsonl(result.stdout);
    expect(parsed.sessionUsage).toEqual({ usage: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 }, costUsd: 0 });
    await expectServerStopped();
  });

  it("escalates to SIGKILL when the server ignores SIGTERM", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_IGNORE_SIGTERM: "1" }), graceSec: 1 }));
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    await expectServerStopped();
  });

  it("still stops the server when the log sink rejects", async () => {
    const result = await runOpenCodeServeProcess(
      input({
        env: serverEnv({ FAKE_NO_MCP_EVENT: "1" }),
        mcpReadyTimeoutMs: 400,
        onLog: async () => {
          throw new Error("log store unavailable");
        },
      }),
    );
    expect(result.exitCode).toBe(1);
    await expectServerStopped();
  });

  it("auto-rejects a permission request for its session and finishes the turn, like opencode run", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_PERMISSION: "1" }), timeoutSec: 0 }));

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("! permission requested: shell (echo hi); auto-rejecting\n");
    const reply = (await requests()).find((entry) => entry.path === "/api/session/ses_fake/permission/per_1/reply")!;
    expect(JSON.parse(reply.body)).toEqual({ decision: "reject", message: REJECT_MESSAGE });
    const toolUse = result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; part?: { tool?: string; state?: Record<string, unknown> } })
      .find((event) => event.type === "tool_use");
    expect(toolUse?.part?.tool).toBe("shell");
    expect(toolUse?.part?.state).toMatchObject({ status: "error", error: REJECT_MESSAGE });
    await expectServerStopped();
  });

  it("rejects a child session's permission request too, to the child's own session id", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_PERMISSION: "1" }), timeoutSec: 0 }));

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("! permission requested: shell (rm -rf /); auto-rejecting\n");
    const replies = (await requests()).filter((entry) => entry.path.includes("/permission/"));
    expect(replies.map((entry) => entry.path).sort()).toEqual([
      "/api/session/ses_fake/permission/per_1/reply",
      "/api/session/ses_other/permission/per_other/reply",
    ]);
    for (const reply of replies) expect(JSON.parse(reply.body)).toEqual({ decision: "reject", message: REJECT_MESSAGE });
  });

  it("fails the run instead of hanging when a permission reply is refused", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_PERMISSION: "1", FAKE_PERMISSION_REPLY_STATUS: "500" }), timeoutSec: 0 }));

    expect(result.exitCode).toBe(1);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toMatch(/permission request per_(1|other) could not be rejected: HTTP 500/);
    expect(result.stderr).toContain("! permission requested: shell (echo hi); auto-rejecting");
    await expectServerStopped();
  });

  it("cancels a question form from any session and ends the run as a failure that names the question", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_QUESTION: "1" }), timeoutSec: 0 }));

    expect(result.exitCode).toBe(1);
    expect(result.timedOut).toBe(false);
    const deletes = (await requests()).filter((entry) => entry.method === "DELETE");
    expect(deletes.map((entry) => entry.path).sort()).toEqual([
      "/api/session/ses_fake/form/frm_1",
      "/api/session/ses_other/form/frm_other",
    ]);
    expect(result.stderr.match(/! question requested: Pick one \(Which option\?\); cancelling\n/g)).toHaveLength(2);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toBe(
      "OpenCode asked a question (Pick one) that a non-interactive run cannot answer; it was cancelled and the run stopped",
    );
    expect(result.stdout).toContain("The user dismissed this question");
    await expectServerStopped();
  });

  it("fails the run instead of hanging when a question cannot be cancelled", async () => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_QUESTION: "1", FAKE_FORM_DELETE_STATUS: "500" }), timeoutSec: 0 }));

    expect(result.exitCode).toBe(1);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toContain("could not be cancelled: HTTP 500");
    expect(result.stderr).toContain("! question requested: Pick one (Which option?); cancelling");
    await expectServerStopped();
  });

  it.each(["close-stream", "exit"])("reports a failure when the turn ends early (%s) instead of an exit-0 success", async (mode) => {
    const result = await runOpenCodeServeProcess(input({ env: serverEnv({ FAKE_ENDS_MID_TURN: mode }) }));

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(parseOpenCodeJsonl(result.stdout).errorMessage).toContain("ended before the turn finished");
    await expectServerStopped();
  });

  it("lets a spawn refusal escape like the one-shot path instead of turning it into an exit-1 result", async () => {
    const refusal = await runOpenCodeServeProcess(input({ env: serverEnv({ OVERSIZE_ENV: "x".repeat(140_000) }) })).catch((error: unknown) => error);

    expect(isSpawnEnvelopeTooLargeError(refusal)).toBe(true);
    expect((await requests()).length).toBe(0);
  });

  it("lets a failed command launch escape instead of turning it into an exit-1 result", async () => {
    await expect(runOpenCodeServeProcess(input({ command: path.join(root, "no-such-opencode") }))).rejects.toThrow(/Failed to start command/);
  });

  it("stops the server it started and frees its port", async () => {
    await runOpenCodeServeProcess(input());
    await expectServerStopped();
  });
});

describe("OpenCode serve helpers", () => {
  it("serves on a kernel-assigned loopback port", () => {
    expect(buildOpenCodeServeArgs()).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
  });

  it("splits provider/model at the first slash and carries the variant", () => {
    expect(parseOpenCodeServeModel("openrouter/vendor/model", "high")).toEqual({ providerID: "openrouter", id: "vendor/model", variant: "high" });
    expect(parseOpenCodeServeModel("fx/m1", "")).toEqual({ providerID: "fx", id: "m1" });
    expect(parseOpenCodeServeModel("nomodel", "")).toBeNull();
  });
});
