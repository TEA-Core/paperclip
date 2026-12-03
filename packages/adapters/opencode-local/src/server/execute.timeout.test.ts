import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

const mocks = vi.hoisted(() => ({
  process: vi.fn(), restore: vi.fn(), stop: vi.fn(),
}));
vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => ({
  ...await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>(),
  ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(),
  ensureAdapterExecutionTargetCommandResolvable: vi.fn(),
  prepareAdapterExecutionTargetRuntime: vi.fn(async () => ({
    runtimeRootDir: "/workspace/runtime", workspaceRemoteDir: "/workspace",
    assetDirs: {}, restoreWorkspace: mocks.restore,
  })),
  readAdapterExecutionTargetHomeDir: vi.fn(async () => "/home/fixture"),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => ({ env: {}, stop: mocks.stop })),
  runAdapterExecutionTargetProcess: mocks.process,
}));
import { execute } from "./execute.js";
import { prepareAdapterExecutionTargetRuntime } from "@paperclipai/adapter-utils/execution-target";

const rawOutput = "private-output-canary";
const rawError = "<html>504 Gateway Time-out private-provider-token-canary</html>";
const failed: RunProcessResult = {
  timedOut: true, exitCode: null, signal: null, stdout: rawOutput, stderr: rawError,
  pid: null, startedAt: "2020-01-01T00:00:00.000Z", durationMs: 100,
};
const versionResult: RunProcessResult = {
  ...failed, timedOut: false, exitCode: 0, signal: null, stdout: "1.17.9\n", stderr: "",
};

function answerVersion(result: RunProcessResult) {
  return async (_runId: string, _target: unknown, _command: string, args: string[]) =>
    args.includes("--version") ? versionResult : result;
}

function runCall() {
  return mocks.process.mock.calls.find((call) => Array.isArray(call[3]) && (call[3] as string[]).includes("run"));
}

describe("OpenCode timeout reporting", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-timeout-"));
    await fs.writeFile(path.join(dir, "opencode-cli"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '1.17.9\\n'; exit 0; fi\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("XDG_CONFIG_HOME", dir);
    mocks.process.mockReset().mockImplementation(answerVersion(failed));
    mocks.restore.mockReset().mockResolvedValue(undefined);
    mocks.stop.mockReset().mockResolvedValue(undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const context = (timeoutSec: number, remote = true): AdapterExecutionContext => ({
    runId: "run-fixture",
    agent: { id: "agent-fixture", companyId: "company-fixture", name: "Fixture", adapterType: "opencode_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: path.join(dir, "opencode-cli"), model: "openai/fixture", cwd: dir, timeoutSec,
      env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
    context: {}, onLog: async () => {},
    ...(remote ? { executionTarget: { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd: "/workspace" } } : {}),
  });

  it.each([
    [0, true, 14400, "sandbox_default"], [12, true, 12, "configured"],
    [-1, true, 0, "configured"], [0, false, 0, "unlimited"], [12, false, 12, "configured"],
  ] as const)("keeps policy separate from an opaque timeout (%s, remote=%s)", async (configured, remote, resolved, source) => {
    const result = await execute(context(configured, remote));
    expect(result).toMatchObject({ timedOut: true, exitCode: null, signal: null,
      errorMessage: "OpenCode execution timed out",
      resultJson: { adapterExecutionTimeout: { timeoutSec: resolved, source } } });
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(result.errorMessage).not.toContain(String(resolved));
    expect(mocks.process).toHaveBeenCalledTimes(remote ? 2 : 1);
    expect(runCall()?.[4]).toMatchObject({ timeoutSec: resolved, graceSec: 20 });
    expect(mocks.restore).toHaveBeenCalledTimes(remote ? 1 : 0);
    expect(mocks.stop).toHaveBeenCalledTimes(remote ? 1 : 0);
  });

  it.each([0, 7])("retains output and completion semantics for a non-timeout exit %s", async (exitCode) => {
    mocks.process.mockImplementation(answerVersion({ ...failed, timedOut: false, exitCode, stderr: "fixture failure" }));
    const result = await execute(context(0));
    expect(result).toMatchObject({ timedOut: false, exitCode, signal: null,
      errorMessage: exitCode === 0 ? null : "OpenCode exited with code 7: fixture failure",
      resultJson: { stdout: rawOutput, stderr: "fixture failure",
        adapterExecutionTimeout: { timeoutSec: 14400, source: "sandbox_default" } } });
    expect(mocks.process).toHaveBeenCalledTimes(2);
    expect(mocks.restore).toHaveBeenCalledTimes(1);
    expect(mocks.stop).toHaveBeenCalledTimes(1);
  });

  it("uploads the sandbox shell plugin and launches with its remote config home", async () => {
    vi.mocked(prepareAdapterExecutionTargetRuntime).mockImplementationOnce(async (input) => {
      const asset = input.assets?.find(asset => asset.key === "xdgConfig");
      expect(asset).toBeDefined();
      const plugins = await fs.readdir(path.join(asset!.localDir, "opencode", "plugins"));
      expect(plugins).toHaveLength(1);
      return { target: input.target!, additionalSourceDirs: {}, additionalSourceFailures: [], workspaceSyncSnapshot: null,
        runtimeRootDir: "/workspace/runtime", workspaceRemoteDir: "/workspace",
        assetDirs: { xdgConfig: "/workspace/runtime/config" }, restoreWorkspace: mocks.restore };
    });
    await execute(context(0));
    expect(runCall()?.[4].env.XDG_CONFIG_HOME).toBe("/workspace/runtime/config");
    expect(runCall()?.[4].env).not.toHaveProperty("BASH_ENV");
  });

  it("runs the sandbox CLI through the actual process seam with session dispatch and incremental output", async () => {
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>("@paperclipai/adapter-utils/execution-target");
    mocks.process.mockImplementation(async (...args: unknown[]) => {
      const argv = args[3] as string[] | undefined;
      if (argv?.includes("--version")) return versionResult;
      return actual.runAdapterExecutionTargetProcess(...(args as Parameters<typeof actual.runAdapterExecutionTargetProcess>));
    });
    const logs = vi.fn(async () => {});
    const runner = {
      execute: vi.fn(async (input: { useSession?: boolean; onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) => {
        // A synchronous command can lose its HTTP response before the run's
        // configured deadline. Session dispatch must keep that request off the
        // main CLI path; it must not replay the agent to recover the response.
        if (!input.useSession) return failed;
        await input.onLog?.("stdout", "streamed fixture output");
        return { ...failed, timedOut: false, exitCode: 0, stdout: "streamed fixture output", stderr: "" };
      }),
    };
    const ctx = context(0);
    ctx.onLog = logs;
    ctx.executionTarget = { kind: "remote", transport: "sandbox", providerKey: "daytona", remoteCwd: "/workspace", runner };
    const result = await execute(ctx);
    expect(result).toMatchObject({ timedOut: false, exitCode: 0, errorMessage: null,
      resultJson: { stdout: "streamed fixture output", adapterExecutionTimeout: { timeoutSec: 14400, source: "sandbox_default" } } });
    expect(runner.execute).toHaveBeenCalledTimes(1);
    expect(runner.execute.mock.calls[0]![0]).toMatchObject({ command: path.join(dir, "opencode-cli"), useSession: true, timeoutMs: 14400000, commandTimeoutMs: 14400000 });
    expect(logs).toHaveBeenCalledWith("stdout", "streamed fixture output");
    expect(mocks.restore).toHaveBeenCalledTimes(1);
    expect(mocks.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps other sandbox providers on their existing command path", async () => {
    const ctx = context(12);
    ctx.executionTarget = { kind: "remote", transport: "sandbox", providerKey: "fixture-provider", remoteCwd: "/workspace" };
    await execute(ctx);
    expect(runCall()?.[4]).not.toHaveProperty("useSession");
  });

  it("retains real local deadline and termination behavior without claiming provider origin", async () => {
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>("@paperclipai/adapter-utils/execution-target");
    mocks.process.mockImplementation(async (...args: unknown[]) => {
      const argv = args[3] as string[] | undefined;
      if (argv?.includes("--version")) return versionResult;
      return actual.runAdapterExecutionTargetProcess(...(args as Parameters<typeof actual.runAdapterExecutionTargetProcess>));
    });
    const command = path.join(dir, "fixture-opencode");
    await fs.writeFile(command, "#!/usr/bin/env node\nif (process.argv.includes('--version')) { process.stdout.write('1.17.9\\n'); process.exit(0); }\nsetInterval(() => {}, 1000);\n", { mode: 0o755 });
    const ctx = context(0.1, false);
    ctx.config.command = command;
    ctx.config.graceSec = 0.1;
    const result = await execute(ctx);
    expect(result).toMatchObject({ timedOut: true, exitCode: null, signal: "SIGTERM",
      errorMessage: "OpenCode execution timed out",
      resultJson: { adapterExecutionTimeout: { timeoutSec: 0.1, source: "configured" } } });
    expect(mocks.process).toHaveBeenCalledTimes(1);
  });

  it("keeps the parsed session and spent usage when a turn is killed mid-flight", async () => {
    const stdout = [
      JSON.stringify({ type: "step_start", sessionID: "session_mid_turn" }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "session_mid_turn",
        part: { cost: 0.25, tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 50, write: 0 } } },
      }),
    ].join("\n");
    mocks.process.mockImplementation(answerVersion({ ...failed, stdout, stderr: "" }));
    const result = await execute(context(12, false));
    expect(result.sessionId).toBe("session_mid_turn");
    expect(result.sessionDisplayId).toBe("session_mid_turn");
    expect(result.clearSession).toBe(false);
    expect(result.usage).toEqual({ inputTokens: 900, outputTokens: 100, cachedInputTokens: 50 });
    expect(result.costUsd).toBeCloseTo(0.25, 5);
    expect(result.errorMessage).toBe("OpenCode execution timed out");
  });

  it("threads a bounded local deadline into the child env and prompt", async () => {
    await execute(context(12, false));
    const call = runCall()?.[4] as { env: Record<string, string>; stdin?: string };
    expect(call.env.PAPERCLIP_RUN_TIMEOUT_SEC).toBe("12");
    expect(Number(call.env.PAPERCLIP_RUN_DEADLINE_EPOCH)).toBeGreaterThan(Date.now() / 1000);
    expect(call.stdin).toContain("Run time budget");
  });

  it("omits the deadline notice when the local run is unbounded", async () => {
    await execute(context(0, false));
    const call = runCall()?.[4] as { env: Record<string, string>; stdin?: string };
    expect(call.env.PAPERCLIP_RUN_DEADLINE_EPOCH).toBeUndefined();
    expect(call.stdin ?? "").not.toContain("Run time budget");
  });
});
