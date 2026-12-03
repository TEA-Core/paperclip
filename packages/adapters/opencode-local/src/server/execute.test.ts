import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcessMock, ensureCommandResolvableMock, ensureRuntimeCommandInstalledMock } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcessMock: vi.fn(),
  // Typed to match `ensureAdapterExecutionTargetCommandResolvable`. With a
  // bare `async () => {}` the recorded call tuple is `[]`, so `calls.at(-1)?.[3]`
  // — the sanitized env this suite exists to assert on — does not typecheck.
  ensureCommandResolvableMock: vi.fn(async (
    _command: string,
    _target: unknown,
    _cwd: string,
    _env: NodeJS.ProcessEnv,
    _options?: { installCommand?: string | null; timeoutSec?: number | null },
  ) => {}),
  ensureRuntimeCommandInstalledMock: vi.fn(async () => {}),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", () => ({
  adapterExecutionTargetIsRemote: (target: unknown) => Boolean(target && typeof target === "object" && (target as { kind?: string }).kind === "remote"),
  adapterExecutionTargetRemoteCwd: (target: unknown, cwd: string) =>
    target && typeof target === "object" && typeof (target as { remoteCwd?: unknown }).remoteCwd === "string"
      ? (target as { remoteCwd: string }).remoteCwd
      : cwd,
  overrideAdapterExecutionTargetRemoteCwd: (target: unknown) => target,
  adapterExecutionTargetSessionIdentity: () => ({ kind: "local" }),
  adapterExecutionTargetSessionMatches: () => true,
  adapterExecutionTargetUsesManagedHome: () => false,
  adapterExecutionTargetUsesPaperclipBridge: () => false,
  describeAdapterExecutionTarget: () => "local",
  ensureAdapterExecutionTargetCommandResolvable: ensureCommandResolvableMock,
  ensureAdapterExecutionTargetRuntimeCommandInstalled: ensureRuntimeCommandInstalledMock,
  prepareAdapterExecutionTargetRuntime: vi.fn(async () => ({
    workspaceRemoteDir: null,
    restoreWorkspace: async () => {},
    runtimeRootDir: null,
    assetDirs: {},
  })),
  readAdapterExecutionTarget: ({ executionTarget }: { executionTarget?: unknown }) =>
    executionTarget ?? { kind: "local" },
  readAdapterExecutionTargetHomeDir: vi.fn(async () => null),
  resolveAdapterExecutionTargetTimeout: (_target: unknown, timeoutSec: number) =>
    ({ timeoutSec, source: timeoutSec > 0 ? "configured" : "unlimited" }),
  resolveAdapterExecutionTargetCommandForLogs: async (command: string) => command,
  runAdapterExecutionTargetProcess: runAdapterExecutionTargetProcessMock,
  runAdapterExecutionTargetShellCommand: vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    pid: null,
    startedAt: new Date().toISOString(),
  })),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => null),
}));

// These suites mock the process runner. A bare `opencode` command would still be
// probed for `--version` with a real child process and resolve to whatever the
// host has on PATH (a V2 build changes argv and config), so report a fixed V1.
vi.mock("./version.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./version.js")>();
  return {
    ...actual,
    probeOpenCodeCliVersion: (input: Parameters<typeof actual.probeOpenCodeCliVersion>[0]) =>
      input.target?.kind !== "remote" && input.command === "opencode"
        ? Promise.resolve({ ok: true as const, version: { version: "1.17.9", major: 1, supported: true } })
        : actual.probeOpenCodeCliVersion(input),
  };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    readPaperclipRuntimeSkillEntries: async () => [],
    resolvePaperclipDesiredSkillNames: () => [],
    removeMaintainerOnlySkillSymlinks: async () => [],
    ensurePaperclipSkillSymlink: async () => "skipped" as const,
  };
});

// Only the network-touching availability check is stubbed. The pure helpers
// (`parseOpenCodeModelsOutput`, `requireOpenCodeModelId`, `isTruthyEnvFlag`) stay
// real: re-declaring them here as empty stubs made the remote probe's
// model-absent guard unreachable, so its regression test could never fail.
vi.mock("./models.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    ensureOpenCodeModelConfiguredAndAvailable: vi.fn(async () => []),
    verifyOpenCodeCliVersion: vi.fn(async () => {}),
  };
});

import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { isSpawnEnvelopeTooLargeError, runningProcesses, sanitizeInheritedPaperclipEnv } from "@paperclipai/adapter-utils/server-utils";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";

import {
  buildOpenCodeFailureLogLine,
  buildOpenCodeRunArgs,
  classifyOpenCodeFailure,
  ensureRemoteOpenCodeModelConfiguredAndAvailable,
  execute,
  resolveOpenCodeDatabaseFile,
  resolveOpenCodeSessionResume,
  resolveOpenCodeSessionResumeMaxBytes,
} from "./execute.js";

describe("buildOpenCodeRunArgs", () => {
  // SUP-9238: OpenCode 1.18+ re-roots its session on PWD rather than the real
  // process cwd, so relying on the spawn cwd alone let a stale inherited PWD
  // move the whole session (and its write permissions) off the provisioned
  // execution workspace. Pin the run directory on the command line too.
  it("pins the execution directory with --dir", () => {
    expect(
      buildOpenCodeRunArgs({
        dir: "/workspaces/SUP-9238",
        model: "router/coder",
        variant: "",
        extraArgs: [],
        printLogs: false,
        resumeSessionId: null,
      }),
    ).toEqual(["run", "--format", "json", "--dir", "/workspaces/SUP-9238", "--model", "router/coder"]);
  });

  it("omits --dir when no execution directory is known", () => {
    expect(
      buildOpenCodeRunArgs({
        dir: "",
        model: "",
        variant: "",
        extraArgs: [],
        printLogs: false,
        resumeSessionId: null,
      }),
    ).toEqual(["run", "--format", "json"]);
  });

  it("folds the V2 variant into the model and uses standalone syntax", () => {
    expect(
      buildOpenCodeRunArgs({
        dir: "/workspaces/SUP-19259",
        model: "router/coder",
        variant: "high",
        extraArgs: [],
        printLogs: false,
        resumeSessionId: null,
        cliVersion: "2.2.4",
        autoApprovePermissions: true,
      }),
    ).toEqual([
      "run",
      "--standalone",
      "--format",
      "json",
      "--model",
      "router/coder#high",
    ]);
  });


  it("keeps resume, variant and caller-supplied args alongside --dir", () => {
    expect(
      buildOpenCodeRunArgs({
        dir: "/workspaces/SUP-9238",
        model: "router/coder",
        variant: "high",
        extraArgs: ["--auto"],
        printLogs: true,
        resumeSessionId: "ses_123",
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "--print-logs",
      "--dir",
      "/workspaces/SUP-9238",
      "--session",
      "ses_123",
      "--model",
      "router/coder",
      "--variant",
      "high",
      "--auto",
    ]);
  });

  it("restores V1 config-driven unattended permission approval", () => {
    expect(
      buildOpenCodeRunArgs({
        dir: "/workspaces/SUP-9238",
        model: "router/coder",
        variant: "",
        extraArgs: [],
        printLogs: false,
        resumeSessionId: null,
        autoApprovePermissions: true,
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "--dir",
      "/workspaces/SUP-9238",
      "--model",
      "router/coder",
      "--auto",
    ]);

    expect(
      buildOpenCodeRunArgs({
        dir: "/workspaces/SUP-9238",
        model: "router/coder",
        variant: "",
        extraArgs: [],
        printLogs: false,
        resumeSessionId: null,
        autoApprovePermissions: false,
      }),
    ).not.toContain("--auto");
  });

  it("uses standalone V2 syntax without changing the V1 vector", () => {
    expect(
      buildOpenCodeRunArgs({
        dir: "/workspaces/SUP-9238",
        model: "router/coder",
        variant: "high",
        extraArgs: ["--auto"],
        printLogs: true,
        resumeSessionId: "ses_123",
      }),
    ).toEqual([
      "run",
      "--format",
      "json",
      "--print-logs",
      "--dir",
      "/workspaces/SUP-9238",
      "--session",
      "ses_123",
      "--model",
      "router/coder",
      "--variant",
      "high",
      "--auto",
    ]);

    expect(
      buildOpenCodeRunArgs({
        cliVersion: "2.2.4",
        dir: "/workspaces/SUP-9238",
        model: "router/coder",
        variant: "high",
        extraArgs: ["--auto"],
        printLogs: true,
        resumeSessionId: "ses_123",
      }),
    ).toEqual([
      "run",
      "--standalone",
      "--format",
      "json",
      "--print-logs",
      "--session",
      "ses_123",
      "--model",
      "router/coder#high",
      "--auto",
    ]);
  });
});

// `opencode run --session <s> --dir <d>` where <d> is not the directory <s> was
// created in never terminates: opencode bootstraps <d>, then bootstraps the
// session's own recorded directory, exits its prompt loop, and then hangs with
// zero bytes on stdout. The process adapter waits on child exit, so the run row
// stays `running` forever. Never pair a resume with a directory we cannot prove
// the session belongs to.
describe("resolveOpenCodeSessionResume", () => {
  const base = {
    executionCwd: "/workspaces/wt-a",
    executionTargetMatches: true,
  };

  it("resumes when the session was saved for the same directory", () => {
    expect(
      resolveOpenCodeSessionResume({ ...base, sessionId: "ses_123", sessionCwd: "/workspaces/wt-a" }),
    ).toEqual({ resume: true, sessionId: "ses_123" });
  });

  it("normalises the compared paths", () => {
    expect(
      resolveOpenCodeSessionResume({ ...base, sessionId: "ses_123", sessionCwd: "/workspaces/wt-a/" }),
    ).toEqual({ resume: true, sessionId: "ses_123" });
  });

  it("refuses to resume into a different directory", () => {
    expect(
      resolveOpenCodeSessionResume({ ...base, sessionId: "ses_123", sessionCwd: "/workspaces/wt-b" }),
    ).toEqual({ resume: false, sessionId: "ses_123", reason: "cwd_mismatch" });
  });

  // The regression: `agent_runtime_state.session_id` carries a session id with
  // no recorded cwd (state_json was `{}`), so an unknown cwd used to count as
  // "compatible" and resumed straight into the agent-home fallback workspace.
  it("refuses to resume a session whose directory is unknown", () => {
    expect(
      resolveOpenCodeSessionResume({ ...base, sessionId: "ses_123", sessionCwd: "" }),
    ).toEqual({ resume: false, sessionId: "ses_123", reason: "unknown_cwd" });
  });

  it("refuses to resume across a changed remote execution identity", () => {
    expect(
      resolveOpenCodeSessionResume({
        ...base,
        sessionId: "ses_123",
        sessionCwd: "/workspaces/wt-a",
        executionTargetMatches: false,
      }),
    ).toEqual({ resume: false, sessionId: "ses_123", reason: "execution_target_mismatch" });
  });

  it("reports no session when there is nothing to resume", () => {
    expect(
      resolveOpenCodeSessionResume({ ...base, sessionId: "", sessionCwd: "/workspaces/wt-a" }),
    ).toEqual({ resume: false, sessionId: null, reason: "no_session" });
  });

  // SUP-19141: a V2 database that was read and lacks the session is proof the
  // session cannot be resumed; "not checked" (undefined) must not decline.
  it("declines a session the V2 database does not hold, but not one that was never checked", () => {
    const input = { ...base, sessionId: "ses_123", sessionCwd: "/workspaces/wt-a" };
    expect(resolveOpenCodeSessionResume({ ...input, sessionExists: false })).toEqual({
      resume: false,
      sessionId: "ses_123",
      reason: "session_missing",
    });
    expect(resolveOpenCodeSessionResume({ ...input, sessionExists: true })).toEqual({ resume: true, sessionId: "ses_123" });
    expect(resolveOpenCodeSessionResume(input)).toEqual({ resume: true, sessionId: "ses_123" });
  });

  // SUP-14964: the resume decision is bounded by the session's replayed
  // transcript size. The default cap is 4,000,000 bytes (~889K estimated tokens
  // against the 1,048,576-token route ceiling, ~15% headroom) -- see the
  // measurement comment above resolveOpenCodeSessionResumeMaxBytes.
  it("resumes a session whose transcript is just under the cap", () => {
    expect(
      resolveOpenCodeSessionResume({
        ...base,
        sessionId: "ses_123",
        sessionCwd: "/workspaces/wt-a",
        sessionTranscriptBytes: 3_999_999,
      }),
    ).toEqual({ resume: true, sessionId: "ses_123" });
  });

  it("declines a session whose transcript is just over the cap with session_too_large", () => {
    expect(
      resolveOpenCodeSessionResume({
        ...base,
        sessionId: "ses_123",
        sessionCwd: "/workspaces/wt-a",
        sessionTranscriptBytes: 4_000_001,
      }),
    ).toEqual({ resume: false, sessionId: "ses_123", reason: "session_too_large" });
  });

  it("leaves the size gate off when the transcript size was not measured", () => {
    expect(
      resolveOpenCodeSessionResume({
        ...base,
        sessionId: "ses_123",
        sessionCwd: "/workspaces/wt-a",
        sessionTranscriptBytes: null,
      }),
    ).toEqual({ resume: true, sessionId: "ses_123" });
  });

  it("honours an explicit, lowered resume cap", () => {
    expect(
      resolveOpenCodeSessionResume({
        ...base,
        sessionId: "ses_123",
        sessionCwd: "/workspaces/wt-a",
        sessionTranscriptBytes: 2_000_001,
        maxSessionTranscriptBytes: 2_000_000,
      }),
    ).toEqual({ resume: false, sessionId: "ses_123", reason: "session_too_large" });
  });

  it("treats a cap of 0 as the size gate being disabled", () => {
    expect(
      resolveOpenCodeSessionResume({
        ...base,
        sessionId: "ses_123",
        sessionCwd: "/workspaces/wt-a",
        sessionTranscriptBytes: 50_000_000,
        maxSessionTranscriptBytes: 0,
      }),
    ).toEqual({ resume: true, sessionId: "ses_123" });
  });

  it("drops --session from the argv when the session is too large to resume", () => {
    const decision = resolveOpenCodeSessionResume({
      ...base,
      sessionId: "ses_123",
      sessionCwd: "/workspaces/wt-a",
      sessionTranscriptBytes: 4_000_001,
    });
    expect(decision).toEqual({ resume: false, sessionId: "ses_123", reason: "session_too_large" });
    expect(
      buildOpenCodeRunArgs({
        dir: base.executionCwd,
        model: "router/coder",
        variant: "",
        extraArgs: [],
        printLogs: false,
        resumeSessionId: decision.resume ? decision.sessionId : null,
      }),
    ).not.toContain("--session");
  });
});

describe("resolveOpenCodeSessionResumeMaxBytes", () => {
  afterEach(() => {
    delete process.env.PAPERCLIP_OPENCODE_SESSION_MAX_BYTES;
  });

  it("defaults to 4,000,000 bytes when the knob is unset", () => {
    expect(resolveOpenCodeSessionResumeMaxBytes({ env: {} })).toBe(4_000_000);
  });

  it("honours an explicit override from the run env", () => {
    expect(
      resolveOpenCodeSessionResumeMaxBytes({ env: { PAPERCLIP_OPENCODE_SESSION_MAX_BYTES: "100000" } }),
    ).toBe(100_000);
  });

  it("reads the knob from the process env when the run env omits it", () => {
    process.env.PAPERCLIP_OPENCODE_SESSION_MAX_BYTES = "77777";
    expect(resolveOpenCodeSessionResumeMaxBytes({ env: {} })).toBe(77_777);
  });

  it("disables the gate on a non-positive value", () => {
    expect(
      resolveOpenCodeSessionResumeMaxBytes({ env: { PAPERCLIP_OPENCODE_SESSION_MAX_BYTES: "0" } }),
    ).toBe(0);
  });

  it("falls back to the default on a malformed value instead of disabling it", () => {
    expect(
      resolveOpenCodeSessionResumeMaxBytes({
        env: { PAPERCLIP_OPENCODE_SESSION_MAX_BYTES: "not-a-number" },
      }),
    ).toBe(4_000_000);
  });
});

describe("resolveOpenCodeSessionResume (legacy argv)", () => {
  const base = {
    executionCwd: "/workspaces/wt-a",
    executionTargetMatches: true,
  };
  it("drops --session from the argv when the session cannot be resumed", () => {
    const decision = resolveOpenCodeSessionResume({
      ...base,
      sessionId: "ses_123",
      sessionCwd: "",
    });
    expect(
      buildOpenCodeRunArgs({
        dir: base.executionCwd,
        model: "router/coder",
        variant: "",
        extraArgs: [],
        printLogs: false,
        resumeSessionId: decision.resume ? decision.sessionId : null,
      }),
    ).not.toContain("--session");
  });
});

function probeResult(overrides: Record<string, unknown>) {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
    ...overrides,
  } as never;
}

// FORK DIVERGENCE (upstream's "OpenCode local skill injection" suite is split across two files here, slice 2d): this
// file module-mocks the skill helpers away (readPaperclipRuntimeSkillEntries/ensurePaperclipSkillSymlink), so upstream's
// "injects runtime skills into the configured child HOME" test lives unchanged in execute.skills.test.ts, where those
// helpers stay real. Upstream's new conversation-mode test is kept here, re-pointed at the fork's
// runAdapterExecutionTargetProcessMock (the fork replaced the base's partial execution-target mock with a full one).
describe("OpenCode local chat policy", () => {
  let configHome: string;

  beforeEach(async () => {
    configHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-test-config-"));
    vi.stubEnv("XDG_CONFIG_HOME", configHome);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(configHome, { recursive: true, force: true });
  });

  it.each([false, true])("keeps chat policy with a legacy OpenCode prompt (custom=%s)", async (custom) => {
    const commandPath = path.join(configHome, "fake-opencode");
    await fs.writeFile(commandPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '1.17.9\\n'; fi\nexit 0\n", { mode: 0o755 });
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockResolvedValue(probeResult({ stdout: JSON.stringify({
      type: "text", sessionID: "chat-session", part: { text: "Reply" },
    }) }));
    const directive = "Chat directive: clarify goals and hand plans off to project tasks.";
    let prompt = "";
    const result = await execute({
      runId: "chat-run",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" },
        ...(custom ? { promptTemplate: "Custom agent instruction." } : {}),
      },
      context: {
        conversationMode: true,
        paperclipTaskMarkdown: directive,
        paperclipWake: {
          reason: "issue_commented", issue: { id: "chat-1", status: "in_progress", workMode: "planning" },
          interactionKind: "request_confirmation", interactionStatus: "accepted",
        },
      },
      onLog: async () => {},
      onMeta: async (meta) => { prompt = String(meta.prompt ?? ""); },
    });
    expect(result.exitCode).toBe(0);
    expect(prompt).toContain(directive);
    expect(prompt).toContain(custom ? "Custom agent instruction." : "You are agent agent-1");
    expect(prompt).not.toContain("Execution contract:");
    expect(prompt).not.toContain("Create child issues");
  });

  // Upstream's resume-fallback context test. The fork's resolveOpenCodeSessionResume
  // declines a saved session with no recorded cwd (unknown_cwd), so the runtime
  // carries the session's cwd to keep the first attempt a resume.
  it("delivers assignment context on an ordinary task turn and rebuilds it after resume fallback", async () => {
    const commandPath = path.join(configHome, "fake-opencode-context");
    await fs.writeFile(commandPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '1.17.9\\n'; fi\nexit 0\n", { mode: 0o755 });
    const prompts: string[] = [];
    runAdapterExecutionTargetProcessMock
      .mockReset()
      .mockResolvedValueOnce(probeResult({ stdout: JSON.stringify({ type: "error", error: "unknown session" }) }))
      .mockResolvedValueOnce(probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "fresh", part: { text: "done" } }) }));
    await execute({
      runId: "run-context-fallback",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: "previous", sessionParams: { sessionId: "previous", cwd: configHome }, sessionDisplayId: null, taskKey: null },
      config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
      context: createPromptContextFixture(),
      onLog: async () => {},
      onMeta: async (meta) => { prompts.push(String(meta.prompt ?? "")); },
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("## Compact assignment");
    expect(prompts[1]).toContain("## Owned assignment");
    for (const prompt of prompts) expect(prompt).not.toContain("Execution contract:");
    expect(prompts[1]).toContain("You are agent agent-1 (OpenCode).");
    expect(prompts[1]).toContain("Connection tools:");
  });
});

describe("execute — cliVersion validation", () => {
  it("rejects unsupported versions before probing or launching", async () => {
    runAdapterExecutionTargetProcessMock.mockReset();
    await expect(
      execute({
        runId: "run-unsupported-version",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "OpenCode",
          adapterType: "opencode_local",
          adapterConfig: {},
        },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { cliVersion: "2.0.25", model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
        context: {},
        onLog: async () => {},
      }),
    ).rejects.toThrow("Unsupported OpenCode CLI version: 2.0.25");
    expect(runAdapterExecutionTargetProcessMock).not.toHaveBeenCalled();
  });

  it("rejects an unsupported V2 binary detected on PATH when cliVersion is unset", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-detected-v2-"));
    const commandPath = path.join(root, "opencode");
    await fs.writeFile(commandPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '2.0.26\\n'; fi\n", "utf8");
    await fs.chmod(commandPath, 0o755);
    runAdapterExecutionTargetProcessMock.mockReset();
    try {
      await expect(
        execute({
          runId: "run-detected-unsupported-v2",
          agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
          runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
          config: { command: commandPath, cwd: root, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
          context: {},
          onLog: async () => {},
        }),
      ).rejects.toThrow(
        `Unsupported OpenCode CLI version: 2.0.26 reported by ${commandPath}. Install 2.2.4 or point command at a V1 binary.`,
      );
      expect(runAdapterExecutionTargetProcessMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  describe("desired-only per-run skill dirs", () => {
    async function runDesiredOnlyAndListLeakedDirs(input: {
      version: string;
      expectedMessage: string;
    }): Promise<string[]> {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-skill-cleanup-"));
      const scratchTmp = path.join(root, "tmp");
      const commandPath = path.join(root, "opencode");
      await fs.mkdir(scratchTmp);
      await fs.writeFile(commandPath, `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '${input.version}\\n'; fi\n`, "utf8");
      await fs.chmod(commandPath, 0o755);
      runAdapterExecutionTargetProcessMock.mockReset();
      ensureCommandResolvableMock.mockReset();
      const previousTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = scratchTmp;
      try {
        await expect(
          execute({
            runId: "run-skill-cleanup",
            agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
            runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
            config: {
              command: commandPath,
              cwd: root,
              model: "openai/gpt-5",
              skillIsolation: "desired-only",
              env: { OPENCODE_ALLOW_ALL_MODELS: "1" },
            },
            context: {},
            onLog: async () => {},
          }),
        ).rejects.toThrow(input.expectedMessage);
        return (await fs.readdir(scratchTmp)).filter((entry) => entry.startsWith("paperclip-opencode-skills-") || entry.startsWith("paperclip-opencode-home-"));
      } finally {
        if (previousTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpdir;
        await fs.rm(root, { recursive: true, force: true });
        ensureCommandResolvableMock.mockReset();
        ensureCommandResolvableMock.mockImplementation(async () => {});
      }
    }

    it("leaves none behind when an unsupported V2 binary is detected", async () => {
      await expect(
        runDesiredOnlyAndListLeakedDirs({ version: "2.3.0", expectedMessage: "Unsupported OpenCode CLI version: 2.3.0" }),
      ).resolves.toEqual([]);
    });
  });
});

describe("execute — OpenRouter credentials", () => {
  it.each([false, true])("preserves API billing in streamed usage and final results without leaking keys (timedOut=%s)", async (timedOut) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-openrouter-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "opencode");
    const apiKey = "openrouter-test-secret";
    const model = "openrouter/anthropic/claude-sonnet-4.5";
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(commandPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '1.17.9\\n'; fi\nexit 0\n", "utf8");
    await fs.chmod(commandPath, 0o755);
    runAdapterExecutionTargetProcessMock.mockReset();
    const usageLine = JSON.stringify({ type: "step_finish", sessionID: "session-openrouter",
      part: { cost: 0.0025, tokens: { input: 10, output: 2, cache: { read: 100, write: 0 } } } });
    runAdapterExecutionTargetProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[], options?: { onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) => {
      if (args[0] === "--version") return probeResult({ stdout: "1.17.9\n" });
      await options?.onLog?.("stdout", `${usageLine}\n`);
      return probeResult({ stdout: usageLine, timedOut, exitCode: timedOut ? 143 : 0, signal: timedOut ? "SIGTERM" : null });
    });
    const logs: string[] = [];
    const metadata: unknown[] = [];
    const onUsage = vi.fn();

    try {
      const result = await execute({
        runId: "run-openrouter",
        agent: {
          id: "agent-openrouter",
          companyId: "company-1",
          name: "OpenRouter Coder",
          adapterType: "opencode_local",
          adapterConfig: {},
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          command: commandPath,
          cwd: workspace,
          model,
          env: {
            OPENROUTER_API_KEY: apiKey,
            OPENCODE_ALLOW_ALL_MODELS: "1",
          },
          promptTemplate: "Run the task.",
        },
        context: {},
        authToken: "run-jwt-token",
        onUsage,
        onLog: async (_stream, chunk) => {
          logs.push(chunk);
        },
        onMeta: async (value) => {
          metadata.push(value);
        },
      });

      expect(result.exitCode).toBe(timedOut ? 143 : 0);
      expect(result.usageComplete).toBe(!timedOut);
      expect(result.model).toBe(model);
      expect(result.billingType).toBe("metered_api");
      expect(result.biller).toBe("openrouter");
      expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ billingType: "metered_api", biller: "openrouter", model, complete: false }));
      expect(onUsage).toHaveBeenLastCalledWith(expect.objectContaining({ billingType: "metered_api", biller: "openrouter", model, complete: !timedOut }));
      const executionCall = runAdapterExecutionTargetProcessMock.mock.calls.at(-1)!;
      expect(executionCall[3]).toContain("--model");
      expect(executionCall[3]).toContain(model);
      expect((executionCall[4] as { env: Record<string, string> }).env.OPENROUTER_API_KEY).toBe(apiKey);
      expect(JSON.stringify({ logs, metadata, result })).not.toContain(apiKey);
      expect(JSON.stringify(metadata)).toContain('"OPENROUTER_API_KEY":"***REDACTED***"');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("execute — OpenCode V2 output cap", () => {
  const lengthStream = (extra: unknown[] = []) => [
    { type: "step_start", sessionID: "session-cap" },
    { type: "text", sessionID: "session-cap", part: { text: "partial answer" } },
    { type: "step_finish", sessionID: "session-cap", part: { reason: "length", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } },
    ...extra,
  ].map((event) => JSON.stringify(event)).join("\n");

  async function runCapped(stdout: string, exitCode: number) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-v2-cap-"));
    const commandPath = path.join(root, "opencode");
    await fs.writeFile(commandPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '2.2.4\\n'; fi\n", "utf8");
    await fs.chmod(commandPath, 0o755);
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => probeResult({ stdout, exitCode }));
    try {
      return await execute({
        runId: "run-v2-cap",
        agent: { id: "agent-v2-cap", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        // Caller args select the one-shot `run` path, which this test stubs; the
        // `opencode serve` path is covered by serve-transport.test.ts and the real-binary suite.
        config: { command: commandPath, cliVersion: "2.2.4", cwd: root, model: "openai/gpt-5", extraArgs: ["--print-logs"], env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
        context: {},
        onLog: async () => {},
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  it("reports the OpenCode 2.2.3+ output-limit error as a failure", async () => {
    const error = { type: "error", sessionID: "session-cap", error: { name: "output-limit", message: "Response still truncated after two output token limit continuations" } };
    const result = await runCapped(lengthStream([error]), 1);

    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("Response still truncated after two output token limit continuations");
    expect(result.finishReason).toBe("length");
  });

  it("turns an exit-0 stream that stopped at the output cap into a failure", async () => {
    const result = await runCapped(lengthStream(), 0);

    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("output-token cap");
    expect(result.finishReason).toBe("length");
  });
});

// SUP-19141: an unreadable V2 database logs a warning and resumes uncapped by
// design for now; fail-closed versus a V1-table fallback is decided at the E8
// rehearsal (SUP-19145). This pins that behavior so it cannot become accidental.
describe("execute — OpenCode V2 session state unavailable", () => {
  // The serve fake reports this id as an existing session, so a resume reaches the prompt.
  const sessionId = "ses_known";
  const fakeServer = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-opencode-serve.mjs");
  const hostDatabaseEnv = ["OPENCODE_DB", "PAPERCLIP_OPENCODE_SHARED_DB"] as const;
  const inheritedDatabaseEnv: Partial<Record<(typeof hostDatabaseEnv)[number], string>> = {};

  beforeEach(() => {
    for (const name of hostDatabaseEnv) {
      inheritedDatabaseEnv[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of hostDatabaseEnv) {
      const inherited = inheritedDatabaseEnv[name];
      if (inherited === undefined) delete process.env[name];
      else process.env[name] = inherited;
    }
  });

  async function resumeWithDatabase(
    prepareDatabase?: (databasePath: string) => Promise<void>,
    extraEnv: Record<string, string> = {},
  ) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-v2-unavailable-"));
    const workspace = path.join(root, "workspace");
    const dataHome = path.join(root, "data");
    const databasePath = path.join(dataHome, "opencode", "opencode-agent-agent-v2-unavailable.db");
    const commandPath = path.join(root, "opencode");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await fs.writeFile(
      commandPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '2.2.4\\n'; exit 0; fi\nexec "${process.execPath}" "${fakeServer}" "$@"\n`,
      "utf8",
    );
    await fs.chmod(commandPath, 0o755);
    await prepareDatabase?.(databasePath);
    runAdapterExecutionTargetProcessMock.mockReset();
    const logs: Array<{ stream: string; chunk: string }> = [];
    const commandArgs: string[][] = [];
    try {
      const result = await execute({
        runId: "run-v2-unavailable",
        agent: { id: "agent-v2-unavailable", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId, sessionParams: { sessionId, cwd: workspace }, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cliVersion: "2.2.4",
          cwd: workspace,
          model: "openai/gpt-5",
          env: {
            OPENCODE_ALLOW_ALL_MODELS: "1",
            XDG_DATA_HOME: dataHome,
            // A 1-byte cap would decline any measurable session, so a resume proves the cap was skipped.
            PAPERCLIP_OPENCODE_SESSION_MAX_BYTES: "1",
            PAPERCLIP_OPENCODE_DB_GROWTH_LIMIT_MB: "0",
            FAKE_LOG: path.join(root, "requests.jsonl"),
            ...extraEnv,
          },
        },
        context: {},
        onLog: async (stream, chunk) => { logs.push({ stream, chunk }); },
        onMeta: async (meta) => { commandArgs.push((meta.commandArgs ?? []).filter((arg): arg is string => typeof arg === "string")); },
      });
      return { result, logs, runArgs: commandArgs[0] };
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  const unavailable = (logs: Array<{ stream: string; chunk: string }>) =>
    logs.filter((entry) => entry.chunk.includes("OpenCode V2 session state unavailable"));

  it("warns with the cause and resumes without the cap when the database file is missing", async () => {
    const { result, logs, runArgs } = await resumeWithDatabase();

    expect(result.exitCode).toBe(0);
    const warnings = unavailable(logs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].stream).toBe("stderr");
    expect(warnings[0].chunk).toContain("unable to open database file");
    expect(warnings[0].chunk).toContain("WITHOUT the resume size cap and WITHOUT the session-existence check");
    expect(runArgs).toContain(`<resume session ${sessionId}>`);
  });

  it("warns with the cause and resumes without the cap when the database has no V2 session tables", async () => {
    const { result, logs, runArgs } = await resumeWithDatabase(async (databasePath) => {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(databasePath);
      db.exec("CREATE TABLE part (id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL)");
      db.close();
    });

    expect(result.exitCode).toBe(0);
    const warnings = unavailable(logs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].stream).toBe("stderr");
    expect(warnings[0].chunk).toContain("no such table: session_v2");
    expect(warnings[0].chunk).toContain("WITHOUT the resume size cap and WITHOUT the session-existence check");
    expect(runArgs).toContain(`<resume session ${sessionId}>`);
  });

  it("warns once that an explicit OPENCODE_DB leaves the V2 session unguarded, and still resumes", async () => {
    const { result, logs, runArgs } = await resumeWithDatabase(undefined, { OPENCODE_DB: "shared.db" });

    expect(result.exitCode).toBe(0);
    const warnings = logs.filter((entry) => entry.chunk.includes("database file is not adapter-resolved"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0].stream).toBe("stderr");
    expect(warnings[0].chunk).toContain("explicit OPENCODE_DB");
    expect(warnings[0].chunk).toContain("WITHOUT the existence check");
    expect(warnings[0].chunk).toContain("WITHOUT the resume size cap");
    expect(warnings[0].chunk).toContain("WITHOUT the growth guard");
    expect(logs.some((entry) => entry.chunk.includes("session state unavailable"))).toBe(false);
    expect(runArgs).toContain(`<resume session ${sessionId}>`);
  });
});

describe("execute — OpenCode V2 native MCP", () => {
  it("projects runtime MCP servers into the staged native config before the first prompt", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-v2-mcp-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "opencode");
    const token = "runtime-mcp-secret";
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(commandPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '2.2.4\\n'; fi\n", "utf8");
    await fs.chmod(commandPath, 0o755);
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, _args: string[], options: { env?: Record<string, string> }) => {
      const configPath = path.join(options.env?.XDG_CONFIG_HOME ?? "", "opencode", "opencode.json");
      const runtimeConfig = JSON.parse(await fs.readFile(configPath, "utf8")) as { mcp?: { servers?: Record<string, unknown> } };
      expect(runtimeConfig.mcp?.servers?.["paperclip-assigned"]).toMatchObject({
         type: "remote",
         url: "https://paperclip.example/mcp",
         codemode: false,
         headers: { Authorization: `Bearer ${token}` },
      });
      return probeResult({
        stdout: JSON.stringify({ type: "text", sessionID: "session-v2-mcp", part: { text: "done" } }),
      });
    });
    const getServers = vi.fn(() => [{
      name: "paperclip-assigned",
      url: "https://paperclip.example/mcp",
      token,
      connectionId: "connection-1",
    }]);
    const logs: string[] = [];
    const metadata: unknown[] = [];

    try {
      const result = await execute({
        runId: "run-v2-mcp",
        agent: { id: "agent-v2-mcp", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: commandPath, cwd: workspace, model: "openai/gpt-5", extraArgs: ["--print-logs"], env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
        context: {},
        runtimeMcp: { getServers },
        onLog: async (_stream, chunk) => { logs.push(chunk); },
        onMeta: async (value) => { metadata.push(value); },
      });

      expect(result.exitCode).toBe(0);
      expect(getServers).toHaveBeenCalledTimes(1);
      expect(JSON.stringify({ logs, metadata, result })).not.toContain(token);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("prepares a remote runtime command before detecting V2 and projecting native MCP", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-remote-v2-mcp-"));
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    let runtimeInstalled = false;
    const events: string[] = [];
    ensureRuntimeCommandInstalledMock.mockImplementationOnce(async () => {
      events.push("install");
      runtimeInstalled = true;
    });
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => {
      if (args[0] === "--version") {
        events.push("version");
        return probeResult({
          exitCode: runtimeInstalled ? 0 : 127,
          stdout: runtimeInstalled ? "2.2.4\n" : "",
        });
      }
      return probeResult({
        stdout: JSON.stringify({ type: "text", sessionID: "remote-v2-mcp", part: { text: "done" } }),
      });
    });
    const getServers = vi.fn(() => [{
      name: "paperclip-assigned",
      url: "https://paperclip.example/mcp",
      token: "remote-runtime-mcp-secret",
      connectionId: "connection-remote-1",
    }]);

    try {
      await execute({
        runId: "run-remote-v2-mcp",
        agent: { id: "agent-remote-v2-mcp", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: "opencode", cwd: workspace, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
        context: {},
        executionTarget: { kind: "remote", transport: "sandbox", providerKey: "fixture", remoteCwd: "/remote/workspace" },
        runtimeCommandSpec: { command: "opencode", detectCommand: "opencode", installCommand: "install-opencode" },
        runtimeMcp: { getServers },
        onLog: async () => {},
      });
      expect(events).toEqual(["install", "version", "version"]);
      expect(getServers).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not fetch runtime MCP servers for OpenCode V1", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-v1-mcp-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "opencode");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(commandPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '1.17.9\\n'; fi\n", "utf8");
    await fs.chmod(commandPath, 0o755);
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockResolvedValue(probeResult({
      stdout: JSON.stringify({ type: "text", sessionID: "session-v1-mcp", part: { text: "done" } }),
    }));
    const getServers = vi.fn(() => []);

    try {
      await execute({
        runId: "run-v1-mcp",
        agent: { id: "agent-v1-mcp", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: commandPath, cwd: workspace, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
        context: {},
        runtimeMcp: { getServers },
        onLog: async () => {},
      });
      expect(getServers).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("execute — OpenCode V2 serve transport", () => {
  const fakeServer = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-opencode-serve.mjs");
  const token = "serve-runtime-mcp-secret";
  const mcpServer = { name: "Paperclip projects", url: "https://paperclip.example/mcp", token, connectionId: "connection-serve" };

  async function runServe(
    fake: Record<string, string> = {},
    { mcp = true, sessionId = null, timeoutSec }: { mcp?: boolean; sessionId?: string | null; timeoutSec?: number } = {},
  ) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-v2-serve-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "opencode");
    const logFile = path.join(root, "requests.jsonl");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(
      commandPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '2.2.4\\n'; exit 0; fi\nexec "${process.execPath}" "${fakeServer}" "$@"\n`,
      "utf8",
    );
    await fs.chmod(commandPath, 0o755);
    runAdapterExecutionTargetProcessMock.mockReset();
    const logs: string[] = [];
    const metadata: Array<{ commandNotes?: string[]; commandArgs?: string[] }> = [];
    try {
      const result = await execute({
        runId: `run-v2-serve-${Math.random().toString(36).slice(2)}`,
        agent: { id: "agent-v2-serve", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId, sessionParams: sessionId ? { sessionId, cwd: path.join(path.dirname(commandPath), "workspace") } : null, sessionDisplayId: null, taskKey: null },
        config: {
          command: commandPath,
          cliVersion: "2.2.4",
          cwd: workspace,
          model: "openai/gpt-5",
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          env: { OPENCODE_ALLOW_ALL_MODELS: "1", FAKE_LOG: logFile, FAKE_MCP_NAME: mcpServer.name, ...fake },
        },
        context: {},
        runtimeMcp: { getServers: () => (mcp ? [mcpServer] : []) },
        onLog: async (_stream, chunk) => { logs.push(chunk); },
        onMeta: async (value) => { metadata.push(value as (typeof metadata)[number]); },
      });
      const requests = (await fs.readFile(logFile, "utf8").catch(() => ""))
        .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; path: string });
      return { result, logs: logs.join(""), metadata, requests };
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  it("runs a local V2 agent through a private opencode serve", async () => {
    const { result, logs, metadata, requests } = await runServe();

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("fake reply");
    expect(result.sessionId).toBe("ses_fake");
    expect(runAdapterExecutionTargetProcessMock).not.toHaveBeenCalled();
    expect(requests.some((entry) => entry.path === "/api/session/ses_fake/prompt")).toBe(true);
    expect(metadata[0]?.commandArgs?.slice(0, 5)).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
    expect(metadata[0]?.commandNotes?.join("\n")).toContain("opencode serve");
    expect(metadata[0]?.commandNotes?.join("\n")).toContain("waits for 1 injected MCP server(s) to report connected and remain quiet");
    expect(logs).not.toContain("one-shot");
    expect(JSON.stringify({ logs, result })).not.toContain(token);
  });

  it("reports per-run usage from the session's usage records, not the step sums", async () => {
    const { result } = await runServe();

    // The turn's step also reports 5/2/1, but the session.usage.updated events
    // (partial 2/1/0, then cumulative 5/2/1, last one winning) are the record
    // the result must carry, marked per_run so the server does not delta it.
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 });
    expect(result.usageBasis).toBe("per_run");
    // The unpriced fixture model reports cost 0 with tokens spent: unpriced,
    // not free.
    expect(result.costUsd).toBeNull();
    expect((result.resultJson as Record<string, unknown>).usageSource).toBe("session_usage");
  });

  it("reports a priced turn's session cost as the run's cost", async () => {
    const { result } = await runServe({ FAKE_USAGE_COST: "0.001" });

    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 });
    expect(result.costUsd).toBe(0.001);
    expect(result.usageBasis).toBe("per_run");
  });

  it("charges a resumed session its own usage records", async () => {
    const { result, requests } = await runServe({}, { sessionId: "ses_known" });

    expect(requests.some((entry) => entry.method === "GET" && entry.path === "/api/session/ses_known")).toBe(true);
    // The run resumed a session (500/60/40 already spent), so a sibling run
    // could move its cumulative total; only this run's own step (5/2/1) is
    // charged, never the cumulative total or its delta. Every step it started
    // has a record and the turn ended, so the usage is complete.
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 });
    expect(result.usageBasis).toBe("per_run");
    expect(result.costUsd).toBeNull();
    const resultJson = result.resultJson as Record<string, unknown>;
    expect(resultJson.usageSource).toBe("run_records");
    expect(resultJson.usageComplete).toBe(true);
    expect(resultJson.usageIssues).toBeUndefined();
  });

  it("bills every transiently failed attempt's usage once, together with the attempt that reports the run", async () => {
    // Each attempt spends a 5/2/1 step and then fails with a transient
    // statement error before any agent output, so the adapter retries twice.
    const { result, requests } = await runServe(
      { FAKE_NO_TEXT: "1", FAKE_FAIL: "1", FAKE_FAIL_MESSAGE: "Failed to execute statement", FAKE_USAGE_COST: "0.001" },
      { sessionId: "ses_known", mcp: false },
    );

    expect(requests.filter((entry) => entry.method === "POST" && entry.path === "/api/session/ses_known/prompt")).toHaveLength(3);
    expect(result.errorCode).toBe("opencode_statement_failed");
    expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 6, cachedInputTokens: 3 });
    expect(result.costUsd).toBeCloseTo(0.003, 10);
    expect(result.usageBasis).toBe("per_run");
    const resultJson = result.resultJson as Record<string, unknown>;
    expect(resultJson.usageComplete).toBe(true);
    expect(resultJson.usageIssues).toBeUndefined();
  }, 20_000);

  describe("runs that share one resumed session", () => {
    const tokens = (input: number, output: number, cacheRead: number) =>
      JSON.stringify({ input, output, reasoning: 0, cache: { read: cacheRead, write: 0 } });
    let shared: string;

    beforeEach(async () => {
      shared = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-v2-shared-session-"));
    });

    afterEach(async () => {
      await fs.rm(shared, { recursive: true, force: true });
    });

    // Each run gets its own server, as in production; the servers share the
    // session's cumulative usage the way real servers share one database.
    const sharedSession = (name: string, peers: string[], fake: Record<string, string>) => ({
      FAKE_SESSION_LEDGER: path.join(shared, "ledger"),
      FAKE_TURN_BARRIER: path.join(shared, "barrier"),
      FAKE_TURN_NAME: name,
      FAKE_TURN_PEERS: peers.join(","),
      FAKE_ASSISTANT_MESSAGE_ID: `msg_${name}`,
      ...fake,
    });

    it("charges overlapping runs exactly their own usage", async () => {
      // Both runs resume ses_known (500/60/40, $0.05) and are in flight
      // together. A spends a 50/10/5 step and a 3/1/0 compaction; B spends a
      // 30/6/3 step whose step event is lost from B's stream. The session ends
      // at 583/77/48, and each run's stream also sees the other's spend in the
      // cumulative usage updates.
      const [a, b] = await Promise.all([
        runServe(
          sharedSession("a", ["a", "b"], {
            FAKE_STEP_TOKENS: tokens(50, 10, 5),
            FAKE_USAGE_COST: "0.05",
            FAKE_COMPACTION_TOKENS: tokens(3, 1, 0),
            FAKE_COMPACTION_COST: "0.002",
          }),
          { sessionId: "ses_known", mcp: false },
        ),
        runServe(
          sharedSession("b", ["a", "b"], {
            FAKE_STEP_TOKENS: tokens(30, 6, 3),
            FAKE_USAGE_COST: "0.03",
            FAKE_DROP_STEP_ENDED: "1",
          }),
          { sessionId: "ses_known", mcp: false },
        ),
      ]);

      expect(a.result.usage).toEqual({ inputTokens: 53, outputTokens: 11, cachedInputTokens: 5 });
      expect(a.result.costUsd).toBeCloseTo(0.052, 10);
      // B's lost step is read back from its own message record.
      expect(b.requests.some((entry) => entry.method === "GET" && entry.path === "/api/session/ses_known/message/msg_b")).toBe(true);
      expect(b.result.usage).toEqual({ inputTokens: 30, outputTokens: 6, cachedInputTokens: 3 });
      expect(b.result.costUsd).toBeCloseTo(0.03, 10);
      // Together the runs are charged exactly the session's growth: no double
      // charge, no undercount.
      expect(a.result.usage!.inputTokens + b.result.usage!.inputTokens).toBe(583 - 500);
      expect(a.result.usage!.outputTokens + b.result.usage!.outputTokens).toBe(77 - 60);
      expect((a.result.usage!.cachedInputTokens ?? 0) + (b.result.usage!.cachedInputTokens ?? 0)).toBe(48 - 40);
      for (const run of [a, b]) {
        expect(run.result.usageBasis).toBe("per_run");
        const resultJson = run.result.resultJson as Record<string, unknown>;
        expect(resultJson.usageSource).toBe("run_records");
        expect(resultJson.usageComplete).toBe(true);
        expect(resultJson.usageIssues).toBeUndefined();
      }
    });

    it("charges sequential runs exactly their own usage", async () => {
      const first = await runServe(
        sharedSession("first", [], { FAKE_STEP_TOKENS: tokens(40, 8, 4), FAKE_USAGE_COST: "0.04" }),
        { sessionId: "ses_known", mcp: false },
      );
      const second = await runServe(
        sharedSession("second", [], { FAKE_STEP_TOKENS: tokens(20, 4, 2), FAKE_USAGE_COST: "0.02", FAKE_DROP_STEP_ENDED: "1" }),
        { sessionId: "ses_known", mcp: false },
      );

      expect(first.result.usage).toEqual({ inputTokens: 40, outputTokens: 8, cachedInputTokens: 4 });
      expect(first.result.costUsd).toBeCloseTo(0.04, 10);
      expect(second.result.usage).toEqual({ inputTokens: 20, outputTokens: 4, cachedInputTokens: 2 });
      expect(second.result.costUsd).toBeCloseTo(0.02, 10);
      for (const run of [first, second]) {
        expect((run.result.resultJson as Record<string, unknown>).usageComplete).toBe(true);
      }
    });

    it("charges a run that ends without a final reading only its own records, and its sibling only its own", async () => {
      // A's event stream closes right after its step, before the turn ends,
      // so A takes no final reading; B overlaps it and finishes normally.
      const [a, b] = await Promise.all([
        runServe(
          sharedSession("a", ["a", "b"], { FAKE_STEP_TOKENS: tokens(50, 10, 5), FAKE_ENDS_MID_TURN: "close-stream" }),
          { sessionId: "ses_known", mcp: false },
        ),
        runServe(
          sharedSession("b", ["a", "b"], { FAKE_STEP_TOKENS: tokens(30, 6, 3) }),
          { sessionId: "ses_known", mcp: false },
        ),
      ]);

      expect(a.result.usage).toEqual({ inputTokens: 50, outputTokens: 10, cachedInputTokens: 5 });
      const aJson = a.result.resultJson as Record<string, unknown>;
      expect(aJson.usageComplete).toBe(false);
      expect(aJson.usageIssues).toEqual(["turn did not finish; usage after the last record may be missing"]);
      expect(b.result.usage).toEqual({ inputTokens: 30, outputTokens: 6, cachedInputTokens: 3 });
      expect((b.result.resultJson as Record<string, unknown>).usageComplete).toBe(true);
    });

    it("names a step whose usage was never recorded when the run had no final reading", async () => {
      // The step's event is lost and the stream closes before the turn ends,
      // so the run never reads the step's message back: it is charged nothing
      // for that step and says so, and nothing is moved onto another run.
      const { result } = await runServe(
        sharedSession("a", [], { FAKE_STEP_TOKENS: tokens(50, 10, 5), FAKE_DROP_STEP_ENDED: "1", FAKE_ENDS_MID_TURN: "close-stream" }),
        { sessionId: "ses_known", mcp: false },
      );

      expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
      const resultJson = result.resultJson as Record<string, unknown>;
      expect(resultJson.usageComplete).toBe(false);
      expect(resultJson.usageIssues).toEqual([
        "msg_a: no usage record",
        "turn did not finish; usage after the last record may be missing",
      ]);
    });
  });

  it("reports the final session record when the last usage update was partial", async () => {
    const { result } = await runServe({ FAKE_USAGE_PARTIAL_LAST: "1", FAKE_USAGE_COST: "0.001" });

    // Events: full 5/1/2, then a partial update with only output 7. The
    // post-turn session read carries the real final 9/1/7, so the later usage
    // is kept and the result counts as complete.
    expect(result.usage).toEqual({ inputTokens: 9, outputTokens: 7, cachedInputTokens: 1 });
    expect(result.costUsd).toBe(0.001);
    expect(result.usageBasis).toBe("per_run");
    const resultJson = result.resultJson as Record<string, unknown>;
    expect(resultJson.usageComplete).toBe(true);
    expect(resultJson.usageIssues).toBeUndefined();
  });

  it("flags usage incomplete when a partial last update has no final record", async () => {
    const { result } = await runServe({ FAKE_USAGE_PARTIAL_LAST: "1", FAKE_NO_FINAL_SESSION_USAGE: "1" });

    // The partial output 7 is kept (not the earlier 2), and the run says the
    // usage is not backed by a final record.
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 7, cachedInputTokens: 1 });
    expect(result.usageBasis).toBe("per_run");
    const resultJson = result.resultJson as Record<string, unknown>;
    expect(resultJson.usageComplete).toBe(false);
    expect(resultJson.usageIssues).toEqual(["last session usage update was partial and no final session record was read"]);
  });

  it("keeps the usage already spent when a serve run times out", async () => {
    // The turn hangs forever, so only the wall-clock timeout ends the run.
    // Skip the MCP readiness gate and leave a wide margin so, even on a loaded
    // host, startup and the turn's usage records land before the timeout fires
    // (a 1s timeout could cut the run off before the turn began).
    const { result } = await runServe({ FAKE_HANG_TURN: "1" }, { mcp: false, timeoutSec: 3 });

    expect(result.timedOut).toBe(true);
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 2, cachedInputTokens: 1 });
    expect(result.usageBasis).toBe("per_run");
  }, 20_000);

  it("says PAPERCLIP_OPENCODE_PRINT_LOGS is not applied on the serve path, once", async () => {
    const { result, logs, metadata } = await runServe({ PAPERCLIP_OPENCODE_PRINT_LOGS: "1" });

    expect(result.exitCode).toBe(0);
    expect(logs.match(/Warning: PAPERCLIP_OPENCODE_PRINT_LOGS is not applied on the serve path/g)).toHaveLength(1);
    expect(metadata[0]?.commandNotes?.filter((note) => note.includes("PAPERCLIP_OPENCODE_PRINT_LOGS is not applied on the serve path"))).toHaveLength(1);
  });

  it("stays quiet about PAPERCLIP_OPENCODE_PRINT_LOGS when it is not set", async () => {
    const { logs, metadata } = await runServe();

    expect(logs).not.toContain("PAPERCLIP_OPENCODE_PRINT_LOGS");
    expect(metadata[0]?.commandNotes?.join("\n")).not.toContain("PAPERCLIP_OPENCODE_PRINT_LOGS");
  });

  it("does not touch or wait on the readiness gate when no MCP server was injected", async () => {
    const { result, metadata, requests } = await runServe({}, { mcp: false });

    expect(result.exitCode).toBe(0);
    const notes = metadata[0]?.commandNotes?.join("\n") ?? "";
    expect(notes).toContain("opencode serve");
    expect(notes).toContain("no MCP server was injected");
    expect(notes).not.toContain("remain quiet");
    expect(requests.some((entry) => entry.path === "/api/mcp")).toBe(false);
    expect(requests.some((entry) => entry.method === "POST" && entry.path === "/api/session")).toBe(true);
  });

  it("reports a failed turn's provider message as the errorMessage", async () => {
    const { result } = await runServe({ FAKE_FAIL: "1" });

    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBe("capped");
  });

  it("classifies a terminal billing failure on the serve transport", async () => {
    const { result } = await runServe({ FAKE_FAIL: "1", FAKE_FAIL_MESSAGE: "insufficient quota for model gpt-5" });

    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("Terminal provider billing/usage error: insufficient quota for model gpt-5");
  });

  it("propagates a spawn refusal out of execute so heartbeat can classify it", async () => {
    const refusal = await runServe({ OVERSIZE_ENV: "x".repeat(140_000) }).catch((error: unknown) => error);

    expect(isSpawnEnvelopeTooLargeError(refusal)).toBe(true);
  });

  it("reports a transport failure instead of the server banner", async () => {
    const { result } = await runServe({ FAKE_PROMPT_STATUS: "500" });

    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("OpenCode rejected the prompt: HTTP 500");
    expect(result.errorMessage).not.toContain("listening on");
  });
});

describe("execute — OpenCode V2 one-shot fallback is visible", () => {
  const warningPattern = /Warning: OpenCode V2 is using the one-shot `opencode run` path because (.+?); Paperclip-named MCP tools may be missing from the first request \(upstream anomalyco\/opencode#60893\)\./;

  async function runOneShot(config: Record<string, unknown>, extra: Record<string, unknown> = {}, version = "2.2.4") {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-v2-oneshot-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "opencode");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(commandPath, `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '${version}\\n'; fi\n`, "utf8");
    await fs.chmod(commandPath, 0o755);
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
      args[0] === "--version"
        ? probeResult({ stdout: `${version}\n` })
        : probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "session-oneshot", part: { text: "done" } }) }));
    const logs: string[] = [];
    const metadata: Array<{ commandNotes?: string[] }> = [];
    try {
      const result = await execute({
        runId: "run-v2-oneshot",
        agent: { id: "agent-v2-oneshot", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: commandPath, cwd: workspace, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" }, ...config },
        context: {},
        onLog: async (_stream, chunk) => { logs.push(chunk); },
        onMeta: async (value) => { metadata.push(value as (typeof metadata)[number]); },
        ...extra,
      } as AdapterExecutionContext);
      return { result, logs, notes: metadata[0]?.commandNotes ?? [] };
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  it.each([
    ["extraArgs", { cliVersion: "2.2.4", extraArgs: ["--print-logs"] }, {}, "extraArgs are configured"],
    ["args", { cliVersion: "2.2.4", args: ["--print-logs"] }, {}, "args are configured"],
    [
      "a remote target",
      { cliVersion: "2.2.4", command: "opencode" },
      { executionTarget: { kind: "remote", transport: "sandbox", providerKey: "fixture", remoteCwd: "/remote/workspace" } },
      "the execution target is remote",
    ],
  ])("says so in a command note and one warning log line when %s keeps the run path", async (_label, config, extra, reason) => {
    const { result, logs, notes } = await runOneShot(config, extra);

    expect(result.exitCode).toBe(0);
    expect(runAdapterExecutionTargetProcessMock.mock.calls.some((call) => (call[3] as string[])[0] === "run")).toBe(true);
    const warnings = logs.filter((chunk) => warningPattern.test(chunk));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.match(warningPattern)![1]).toBe(reason);
    expect(notes.filter((note) => note.includes("one-shot `opencode run` path") && note.includes(reason) && note.includes("opencode#60893"))).toHaveLength(1);
  });

  it("does not warn for OpenCode V1", async () => {
    const { logs, notes } = await runOneShot({ extraArgs: ["--print-logs"] }, {}, "1.17.9");

    expect(logs.some((chunk) => chunk.includes("one-shot"))).toBe(false);
    expect(notes.some((note) => note.includes("one-shot"))).toBe(false);
  });
});

describe("ensureRemoteOpenCodeModelConfiguredAndAvailable", () => {
  afterEach(() => {
    delete process.env.OPENCODE_ALLOW_ALL_MODELS;
  });

  // The remote/sandbox execution path must honour OPENCODE_ALLOW_ALL_MODELS just
  // like the local path: gateway-routed models (e.g. anthropic/<gateway>/<model>
  // via Bifrost) never appear in `opencode models`, so the availability probe
  // must be skipped. The early return happens before the executionTarget is ever
  // touched, so a bogus target proves the probe was not run.
  const bogusTarget = {} as never;

  it("skips the remote availability probe when OPENCODE_ALLOW_ALL_MODELS is set in the run env", async () => {
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId: "run-1",
        executionTarget: bogusTarget,
        command: "opencode",
        model: "anthropic/tensorix/deepseek/deepseek-chat-v3.1",
        cwd: "/tmp",
        env: { OPENCODE_ALLOW_ALL_MODELS: "true" },
        timeoutSec: 30,
        graceSec: 5,
      }),
    ).resolves.toBeUndefined();
  });

  it("honours OPENCODE_ALLOW_ALL_MODELS from the process env", async () => {
    process.env.OPENCODE_ALLOW_ALL_MODELS = "1";
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId: "run-2",
        executionTarget: bogusTarget,
        command: "opencode",
        model: "anthropic/tensorix/deepseek/deepseek-chat-v3.1",
        cwd: "/tmp",
        env: {},
        timeoutSec: 30,
        graceSec: 5,
      }),
    ).resolves.toBeUndefined();
  });

  it("still enforces provider/model format even when the bypass flag is set", async () => {
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId: "run-3",
        executionTarget: bogusTarget,
        command: "opencode",
        model: "",
        cwd: "/tmp",
        env: { OPENCODE_ALLOW_ALL_MODELS: "true" },
        timeoutSec: 30,
        graceSec: 5,
      }),
    ).rejects.toThrow();
  });
});

// The remote availability probe is a pre-flight hint, not a gate: when
// `opencode models` itself cannot run on the target the run must proceed, or a
// transient CLI hiccup aborts a run mid-flight and loses the agent's work.
describe("ensureRemoteOpenCodeModelConfiguredAndAvailable — probe is non-fatal when it cannot run", () => {
  const target = { kind: "remote", transport: "ssh" } as never;
  const base = {
    runId: "run-probe",
    executionTarget: target,
    command: "opencode",
    cwd: "/tmp",
    env: {} as Record<string, string>,
    timeoutSec: 30,
    graceSec: 5,
  };

  beforeEach(() => {
    runAdapterExecutionTargetProcessMock.mockReset();
  });

  it("proceeds when the V1 remote probe exits non-zero (e.g. a transient `Unexpected error`)", async () => {
    runAdapterExecutionTargetProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 1, stderr: "Unexpected error" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).resolves.toBeUndefined();
  });

  it("rejects when the V2 remote probe exits non-zero", async () => {
    runAdapterExecutionTargetProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 1, stderr: "Unexpected error" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, cliVersion: "2.2.4", model: "openai/gpt-5" }),
    ).rejects.toThrow("OpenCode V2 model discovery failed");
  });

  it("proceeds when the V1 remote probe times out", async () => {
    runAdapterExecutionTargetProcessMock.mockResolvedValueOnce(probeResult({ timedOut: true, exitCode: null }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).resolves.toBeUndefined();
  });

  it("rejects when the V2 remote probe times out", async () => {
    runAdapterExecutionTargetProcessMock.mockResolvedValueOnce(probeResult({ timedOut: true, exitCode: null }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, cliVersion: "2.2.4", model: "openai/gpt-5" }),
    ).rejects.toThrow("OpenCode V2 model discovery failed");
  });

  it("proceeds when the V1 remote probe returns no models", async () => {
    runAdapterExecutionTargetProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 0, stdout: "" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).resolves.toBeUndefined();
  });

  it("rejects when the V2 remote probe returns no models", async () => {
    runAdapterExecutionTargetProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 0, stdout: "" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, cliVersion: "2.2.4", model: "openai/gpt-5" }),
    ).rejects.toThrow("OpenCode V2 model discovery returned no models");
  });

  it("still rejects when the probe succeeds but the configured model is absent (guard retained)", async () => {
    runAdapterExecutionTargetProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 0, stdout: "openai/gpt-4.1\n" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).rejects.toThrow("Configured OpenCode model is unavailable on the remote execution target");
  });
});

describe("classifyOpenCodeFailure", () => {
  const base = {
    parsedError: "",
    stderrLine: "",
    adapterSessionId: "ses_abc",
    stderr: "",
    toolErrors: [],
  };

  it("classifies a non-zero exit code as opencode_exit_<N>", () => {
    const { errorCode, errorMeta } = classifyOpenCodeFailure({ ...base, exitCode: 1, signal: null });
    expect(errorCode).toBe("opencode_exit_1");
    expect(errorMeta).toEqual({
      adapterSessionId: "ses_abc",
      stderrTail: "",
    });
  });

  it("classifies a signal termination as opencode_signal_<SIGNAL>", () => {
    const { errorCode } = classifyOpenCodeFailure({ ...base, exitCode: null, signal: "SIGTERM" });
    expect(errorCode).toBe("opencode_signal_SIGTERM");
  });

  it("classifies a parsed JSONL error as opencode_tool_error", () => {
    const { errorCode, errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 0,
      signal: null,
      parsedError: "model unavailable",
    });
    expect(errorCode).toBe("opencode_tool_error");
    expect(errorMeta.parsedError).toBe("model unavailable");
  });

  it("classifies stderr content as opencode_stderr_error", () => {
    const { errorCode, errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 0,
      signal: null,
      stderrLine: "some error line",
      stderr: "some error line\n",
    });
    expect(errorCode).toBe("opencode_stderr_error");
    expect(errorMeta.stderrTail).toBe("some error line");
  });

  it("returns null errorCode for a clean success", () => {
    const { errorCode, errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 0,
      signal: null,
    });
    expect(errorCode).toBeNull();
    expect(errorMeta).toEqual({
      adapterSessionId: "ses_abc",
      stderrTail: "",
    });
  });

  it("includes toolErrors in errorMeta when present", () => {
    const { errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 1,
      signal: null,
      toolErrors: ["tool call failed: timeout"],
    });
    expect(errorMeta.toolErrors).toEqual(["tool call failed: timeout"]);
  });

  it("strips ANSI from stderrTail", () => {
    const { errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 1,
      signal: null,
      stderr: "\x1b[31mError: something went wrong\x1b[0m\n",
    });
    expect(errorMeta.stderrTail).toBe("Error: something went wrong");
  });

  it("prioritises exit code over parsed error", () => {
    const { errorCode } = classifyOpenCodeFailure({
      ...base,
      exitCode: 2,
      signal: null,
      parsedError: "model unavailable",
    });
    expect(errorCode).toBe("opencode_exit_2");
  });

  it("prioritises signal over parsed error", () => {
    const { errorCode } = classifyOpenCodeFailure({
      ...base,
      exitCode: 0,
      signal: "SIGKILL",
      parsedError: "model unavailable",
    });
    expect(errorCode).toBe("opencode_signal_SIGKILL");
  });

  it("handles null adapterSessionId", () => {
    const { errorMeta } = classifyOpenCodeFailure({ ...base, exitCode: 1, signal: null, adapterSessionId: null });
    expect(errorMeta.adapterSessionId).toBeNull();
  });

  // SUP-14939: a router admission refusal (503 {"reason","type":"router_abort"})
  // makes opencode exit non-zero. The exit code used to win and flatten the cause
  // to opencode_exit_<N>. The router body reaches the adapter on the stdout JSONL
  // error event (parsedError) — verified on opencode 1.18.27 — so it must be
  // detected before the exit-code branch and classified distinctly.
  it("classifies a router admission refusal as a distinct router_abort code, not opencode_exit_<N>", () => {
    const parsedError = 'Service Unavailable: {"reason":"no_eligible_rung","type":"router_abort"}';
    const { errorCode, errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 1,
      signal: null,
      parsedError,
    });
    expect(errorCode).toBe("router_abort_no_eligible_rung");
    expect(errorMeta.routerAbort).toBe(true);
    expect(errorMeta.routerAbortReason).toBe("no_eligible_rung");
    // The 503 body stays queryable on the run record too.
    expect(errorMeta.parsedError).toBe(parsedError);
  });

  it("detects a router abort on stderr when the body is not on the JSONL stream", () => {
    const stderr = '503 {"reason":"no eligible target","type":"router_abort"}';
    const { errorCode, errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 1,
      signal: null,
      stderr,
      stderrLine: stderr,
    });
    expect(errorCode).toBe("router_abort_no_eligible_target");
    expect(errorMeta.routerAbort).toBe(true);
    expect(errorMeta.routerAbortReason).toBe("no eligible target");
  });

  it("prefers the parsedError channel for the router reason over stderr", () => {
    const { errorCode, errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 1,
      signal: null,
      parsedError: '{"reason":"no_eligible_rung","type":"router_abort"}',
      stderr: '{"reason":"no eligible target","type":"router_abort"}',
    });
    expect(errorCode).toBe("router_abort_no_eligible_rung");
    expect(errorMeta.routerAbortReason).toBe("no_eligible_rung");
  });

  it("falls back to a bare router_abort code when the reason is not extractable", () => {
    const { errorCode, errorMeta } = classifyOpenCodeFailure({
      ...base,
      exitCode: 1,
      signal: null,
      parsedError: "provider rejected the request: type=router_abort",
    });
    expect(errorCode).toBe("router_abort");
    expect(errorMeta.routerAbort).toBe(true);
    expect(errorMeta.routerAbortReason).toBeUndefined();
  });

  // Regression guard (AC#5): a non-router non-zero exit must keep classifying as
  // opencode_exit_<N>, including a 5xx-ish stderr that lacks the router body.
  it("keeps a non-router non-zero exit as opencode_exit_<N> even on a 5xx-ish stderr", () => {
    const { errorCode } = classifyOpenCodeFailure({
      ...base,
      exitCode: 1,
      signal: null,
      stderrLine: "Service Unavailable: provider overloaded",
      stderr: "Service Unavailable: provider overloaded\n",
    });
    expect(errorCode).toBe("opencode_exit_1");
  });
});

// SUP-13963: a failure that records a non-null errorCode used to leave no
// trace in the container log — stderrTail was captured into the run record but
// nothing was emitted, so the next occurrence was an elimination exercise. The
// line below is that trace: one structured line per failed run, scrubbed
// through the repo's secret-redaction helper, stable enough to grep.
describe("buildOpenCodeFailureLogLine", () => {
  it("builds a single-line payload carrying errorCode, adapterSessionId, and stderrTail", () => {
    const line = buildOpenCodeFailureLogLine({
      runId: "run-13963",
      errorCode: "opencode_exit_1",
      errorMeta: {
        adapterSessionId: "ses_abc",
        stderrTail: "Error: Unexpected error\nEACCES: permission denied",
      },
    });
    expect(typeof line).toBe("string");
    const text = line as string;
    // A multi-line tail must stay on one physical line (escaped in the JSON).
    expect(text.trimEnd().split("\n")).toHaveLength(1);
    const payload = JSON.parse(text.replace(/^\[paperclip\] /, "")) as Record<string, unknown>;
    expect(payload).toMatchObject({
      event: "opencode_adapter_failure",
      runId: "run-13963",
      errorCode: "opencode_exit_1",
      adapterSessionId: "ses_abc",
    });
    expect(payload.stderrTail).toBe("Error: Unexpected error\nEACCES: permission denied");
  });

  it("emits nothing for a clean run (null errorCode)", () => {
    expect(
      buildOpenCodeFailureLogLine({
        runId: "run-13963",
        errorCode: null,
        errorMeta: { adapterSessionId: "ses_abc", stderrTail: "" },
      }),
    ).toBeNull();
  });

  it("redacts secret-shaped values out of stderrTail before emission", () => {
    const secret = "sk-testsecret12345678901";
    const line = buildOpenCodeFailureLogLine({
      runId: "run-13963",
      errorCode: "opencode_exit_1",
      errorMeta: {
        adapterSessionId: "ses_abc",
        stderrTail: `Error: request failed Authorization: Bearer ${secret}`,
      },
    });
    expect(line).not.toBeNull();
    expect(line).not.toContain(secret);
    expect(line).toContain("***REDACTED***");
  });
});

describe("execute — transient statement error retry", () => {
  const TRANSIENT_STDERR = "Failed to execute statement / Unexpected server error";

  function makeCtx(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
    return {
      runId: "run-transient",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Agent",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        model: "router/coder",
        cwd: process.cwd(),
      },
      context: {},
      onLog: async () => {},
      ...overrides,
    };
  }

  function transientResult() {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: TRANSIENT_STDERR,
    };
  }

  function successResult() {
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", part: { text: "Done", messageID: "msg-1" } }),
        JSON.stringify({ type: "step_finish", part: { reason: "stop", tokens: { input: 10, output: 5, reasoning: 0 }, cost: 0 } }),
      ].join("\n"),
      stderr: "",
    };
  }

  beforeEach(() => {
    runAdapterExecutionTargetProcessMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries a transient statement failure before any agent output", async () => {
    const retryLogs: string[] = [];
    runAdapterExecutionTargetProcessMock
      .mockImplementationOnce(async () => transientResult())
      .mockImplementationOnce(async () => transientResult())
      .mockImplementationOnce(async () => successResult());

    const ctx = makeCtx({
      onLog: async (stream: "stdout" | "stderr", chunk: string) => {
        if (chunk.includes("transient opencode statement error")) retryLogs.push(chunk);
      },
    });

    const result = await execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.errorMessage).toBeNull();
    expect(runAdapterExecutionTargetProcessMock).toHaveBeenCalledTimes(3);
    expect(retryLogs).toHaveLength(2);
    expect(retryLogs[0]).toContain("retry 1/2 after 500ms");
    expect(retryLogs[1]).toContain("retry 2/2 after 1500ms");
  }, 15000);

  it("bills the usage a transiently failed attempt spent together with the retry's", async () => {
    runAdapterExecutionTargetProcessMock
      .mockImplementationOnce(async () => ({
        ...transientResult(),
        stdout: JSON.stringify({ type: "step_finish", part: { reason: "error", tokens: { input: 7, output: 3, reasoning: 0 }, cost: 0.002 } }),
      }))
      .mockImplementationOnce(async () => successResult());

    const result = await execute(makeCtx());

    expect(result.exitCode).toBe(0);
    expect(runAdapterExecutionTargetProcessMock).toHaveBeenCalledTimes(2);
    expect(result.usage).toEqual({ inputTokens: 17, cachedInputTokens: 0, outputTokens: 8 });
    expect(result.costUsd).toBeCloseTo(0.002, 10);
  }, 15000);

  it("terminates after exhausting retries on a persistent statement failure", async () => {
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => transientResult());

    const ctx = makeCtx();
    const result = await execute(ctx);

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("opencode_statement_failed");
    expect(result.errorMessage).toContain(TRANSIENT_STDERR);
    expect(runAdapterExecutionTargetProcessMock).toHaveBeenCalledTimes(3);
  }, 15000);
});

// SUP-13963: a non-zero-exit adapter failure must leave exactly one structured
// line in the container log carrying errorCode, adapterSessionId, and the
// redacted stderrTail — the trace that turns the next occurrence into a grep
// instead of an elimination exercise.
describe("execute — SUP-13963 failure log line", () => {
  const FAILURE_STDERR = "Error: Unexpected error";
  const SEED_SECRET = "sk-testsecret12345678901";

  function makeCtx(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
    return {
      runId: "run-faillog",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Agent",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "ses_faillog",
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { model: "router/coder", cwd: process.cwd() },
      context: {},
      onLog: async () => {},
      ...overrides,
    };
  }

  function failureResult() {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: `${FAILURE_STDERR}\nAuthorization: Bearer ${SEED_SECRET}`,
    };
  }

  function successResult() {
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: [
        JSON.stringify({ type: "text", part: { text: "Done", messageID: "msg-1" } }),
        JSON.stringify({ type: "step_finish", part: { reason: "stop", tokens: { input: 10, output: 5, reasoning: 0 }, cost: 0 } }),
      ].join("\n"),
      stderr: "",
    };
  }

  beforeEach(() => {
    runAdapterExecutionTargetProcessMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits exactly one structured line carrying errorCode, adapterSessionId, and the redacted stderrTail", async () => {
    const logs: string[] = [];
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => failureResult());

    const result = await execute(
      makeCtx({
        onLog: async (_stream: "stdout" | "stderr", chunk: string) => void logs.push(chunk),
      }),
    );

    expect(result.errorCode).toBe("opencode_exit_1");
    const failureLines = logs.filter((chunk) => chunk.includes("opencode_adapter_failure"));
    expect(failureLines).toHaveLength(1);
    const payload = JSON.parse(failureLines[0].trimEnd().replace(/^\[paperclip\] /, "")) as Record<string, unknown>;
    expect(payload.errorCode).toBe("opencode_exit_1");
    expect(payload.adapterSessionId).toBe("ses_faillog");
    expect(String(payload.stderrTail)).toContain(FAILURE_STDERR);
    // The seeded secret-shaped value must not survive into the emitted line.
    expect(failureLines[0]).not.toContain(SEED_SECRET);
    expect(failureLines[0]).toContain("***REDACTED***");
    // One physical line per failure, even with a multi-line tail.
    expect(failureLines[0].trimEnd().split("\n")).toHaveLength(1);
  });

  it("emits no failure line for a clean run", async () => {
    const logs: string[] = [];
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => successResult());

    const result = await execute(
      makeCtx({
        onLog: async (_stream: "stdout" | "stderr", chunk: string) => void logs.push(chunk),
      }),
    );

    expect(result.errorCode ?? null).toBeNull();
    expect(logs.some((chunk) => chunk.includes("opencode_adapter_failure"))).toBe(false);
  });
});

// SUP-14939: end-to-end wiring. The stdout below is the EXACT JSONL `error`
// event opencode 1.18.27 emitted after exhausting 503 retries against a router
// admission refusal (verified live, 2026-09-04). It must flow through
// parseOpenCodeJsonl → parsed.errorMessage → classifyOpenCodeFailure and land on
// the run result as a distinct router_abort code, not opencode_exit_1.
describe("execute — SUP-14939 router admission refusal classification", () => {
  const ROUTER_ABORT_STDOUT = JSON.stringify({
    type: "error",
    sessionID: "ses_router_abort",
    error: {
      name: "APIError",
      data: {
        message: 'Service Unavailable: {"reason":"no_eligible_rung","type":"router_abort"}',
        statusCode: 503,
        isRetryable: true,
      },
    },
  });

  function makeCtx(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
    return {
      runId: "run-router-abort",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Agent",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { model: "router/coder", cwd: process.cwd() },
      context: {},
      onLog: async () => {},
      ...overrides,
    };
  }

  beforeEach(() => {
    runAdapterExecutionTargetProcessMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("classifies a live router-abort stdout as router_abort_no_eligible_rung, not opencode_exit_1", async () => {
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: ROUTER_ABORT_STDOUT,
      stderr: "",
    }));

    const result = await execute(makeCtx());

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("router_abort_no_eligible_rung");
    expect(result.errorMeta?.routerAbort).toBe(true);
    expect(result.errorMeta?.routerAbortReason).toBe("no_eligible_rung");
  }, 15000);

  it("still classifies a plain non-zero exit with a router-free stderr as opencode_exit_1", async () => {
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "OpenCode exited with an unexpected error",
    }));

    const result = await execute(makeCtx());

    expect(result.errorCode).toBe("opencode_exit_1");
    expect(result.errorMeta?.routerAbort).toBeUndefined();
  }, 15000);

  it("keeps the launch env small even when executionContinuation is huge", async () => {
    let capturedEnv: Record<string, string> | undefined;
    runAdapterExecutionTargetProcessMock.mockImplementation(
      async (_runId, _target, _command, _args, options) => {
        capturedEnv = (options as { env?: Record<string, string> }).env;
        return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
      },
    );
    const wake = {
      reason: "issue_commented",
      issue: {
        id: "issue-e2big",
        identifier: "E2B-1",
        title: "E2BIG repro",
        status: "in_progress",
      },
      executionContinuation: {
        version: 1,
        companyId: "company-1",
        issueId: "issue-e2big",
        trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
        originCommentIds: ["c-1"],
        objective: "keep the launch small",
        messages: Array.from({ length: 60 }, (_, index) => ({
          id: `msg-${index}`,
          authorType: "agent",
          authorId: null,
          body: `e2big sentinel body ${index} ${"x".repeat(800)}`,
          createdAt: "2026-09-16T00:00:00.000Z",
          updatedAt: "2026-09-16T00:00:00.000Z",
          deleted: false,
          sourceTrust: null,
        })),
        interactionOutcomes: [],
        completedWork: null,
        unresolvedInteractionIds: [],
        coverage: {
          kind: "full_task_history",
          throughCommentId: "c-1",
          summaryThroughCommentId: null,
        },
      },
    };

    await execute(makeCtx({ context: { paperclipWake: wake } }));

    expect(capturedEnv).toBeTruthy();
    // Wake context travels in the prompt; the retired env copy must not reappear.
    expect(capturedEnv!.PAPERCLIP_WAKE_PAYLOAD_JSON).toBeUndefined();
    const envBytes = Object.values(capturedEnv!).reduce((n, v) => n + Buffer.byteLength(String(v), "utf8"), 0);
    expect(envBytes).toBeLessThan(64 * 1024);
  }, 15000);
});

// SUP-10914: every opencode_local run wrote to ONE shared SQLite database
// (`<opencode data dir>/opencode.db`), so a single runaway message held the
// only write lock and every other agent's write blew opencode's 5s busy
// timeout — 63 `adapter_failed` in one hour across 7 agents. Giving each agent
// its own database file keeps a bad run's blast radius inside that agent.
describe("resolveOpenCodeDatabaseFile", () => {
  const emptyProcessEnv: NodeJS.ProcessEnv = {};

  it("derives a stable per-agent database filename", () => {
    expect(
      resolveOpenCodeDatabaseFile({
        agentId: "0e61ff36-2135-408f-ab12-360ed3e7702d",
        env: {},
        processEnv: emptyProcessEnv,
      }),
    ).toBe("opencode-agent-0e61ff36-2135-408f-ab12-360ed3e7702d.db");
  });

  it("returns a relative filename so opencode keeps resolving it inside its own data dir", () => {
    const file = resolveOpenCodeDatabaseFile({
      agentId: "agent-1",
      env: {},
      processEnv: emptyProcessEnv,
    });
    expect(file?.startsWith("/")).toBe(false);
  });

  it("sanitises characters that are not safe in a filename", () => {
    expect(
      resolveOpenCodeDatabaseFile({
        agentId: "../../etc/pas swd",
        env: {},
        processEnv: emptyProcessEnv,
      }),
    ).toBe("opencode-agent-..-..-etc-pas-swd.db");
  });

  it("never overrides an explicitly configured OPENCODE_DB from the run env", () => {
    expect(
      resolveOpenCodeDatabaseFile({
        agentId: "agent-1",
        env: { OPENCODE_DB: "custom.db" },
        processEnv: emptyProcessEnv,
      }),
    ).toBeNull();
  });

  it("never overrides an explicitly configured OPENCODE_DB from the process env", () => {
    expect(
      resolveOpenCodeDatabaseFile({
        agentId: "agent-1",
        env: {},
        processEnv: { OPENCODE_DB: "custom.db" },
      }),
    ).toBeNull();
  });

  it("falls back to the shared database when PAPERCLIP_OPENCODE_SHARED_DB is set", () => {
    expect(
      resolveOpenCodeDatabaseFile({
        agentId: "agent-1",
        env: { PAPERCLIP_OPENCODE_SHARED_DB: "1" },
        processEnv: emptyProcessEnv,
      }),
    ).toBeNull();
  });

  it("falls back to the shared database when the agent has no id", () => {
    expect(
      resolveOpenCodeDatabaseFile({ agentId: "  ", env: {}, processEnv: emptyProcessEnv }),
    ).toBeNull();
  });
});

describe("execute — per-agent opencode database", () => {
  let inheritedDatabase: string | undefined;

  function makeCtx(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
    return {
      runId: "run-db",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Agent",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { model: "router/coder", cwd: process.cwd() },
      context: {},
      onLog: async () => {},
      ...overrides,
    } as AdapterExecutionContext;
  }

  beforeEach(() => {
    inheritedDatabase = process.env.OPENCODE_DB;
    delete process.env.OPENCODE_DB;
    delete process.env.PAPERCLIP_OPENCODE_SHARED_DB;
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (inheritedDatabase === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = inheritedDatabase;
    delete process.env.PAPERCLIP_OPENCODE_SHARED_DB;
  });

  it("points the run at the agent's own database file", async () => {
    const metadata: Array<{ env?: Record<string, string> }> = [];
    await execute(makeCtx({ onMeta: async (value) => { metadata.push(value); } }));
    const call = runAdapterExecutionTargetProcessMock.mock.calls.findLast(
      (entry) => entry[2] === "opencode",
    );
    expect(call?.[4]?.env?.OPENCODE_DB).toBe("opencode-agent-agent-1.db");
    expect(metadata.at(-1)?.env?.OPENCODE_DB).toBe("opencode-agent-agent-1.db");
    expect(resolveOpenCodeDatabaseFile({ agentId: "agent-1", env: {}, processEnv: {} })).toBe(
      "opencode-agent-agent-1.db",
    );
  });

  it("keeps an operator-configured OPENCODE_DB from adapterConfig.env", async () => {
    await execute(
      makeCtx({ config: { model: "router/coder", cwd: process.cwd(), env: { OPENCODE_DB: "shared.db" } } }),
    );
    const call = runAdapterExecutionTargetProcessMock.mock.calls.at(-1);
    expect(call?.[4].env.OPENCODE_DB).toBe("shared.db");
  });
});

// SUP-10914: per-agent databases stop a runaway run from failing OTHER agents,
// but nothing stops it destroying its own — the fix for that (bound the message
// row, emit deltas instead of per-delta full snapshots) is inside opencode and
// unreachable from here. The guard watches the only thing the adapter can see:
// the database and its WAL gaining hundreds of megabytes inside one run.
describe("execute — opencode database growth guard", () => {
  const TRANSIENT_STDERR = "Failed to execute statement / Unexpected server error";
  const cleanupPaths = new Set<string>();
  let inheritedDatabase: string | undefined;

  async function makeDataHome() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-guard-"));
    cleanupPaths.add(root);
    await fs.mkdir(path.join(root, "opencode"), { recursive: true });
    return root;
  }

  function makeCtx(config: Record<string, unknown>, overrides: Partial<AdapterExecutionContext> = {}) {
    return {
      runId: "run-guard",
      agent: {
        id: "agent-guard",
        companyId: "company-1",
        name: "OpenCode Agent",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { model: "router/coder", cwd: process.cwd(), ...config },
      context: {},
      onLog: async () => {},
      ...overrides,
    } as AdapterExecutionContext;
  }

  function guardEnv(dataHome: string, extra: Record<string, string> = {}) {
    return {
      XDG_DATA_HOME: dataHome,
      PAPERCLIP_OPENCODE_DB_GROWTH_LIMIT_MB: "1",
      PAPERCLIP_OPENCODE_DB_GROWTH_POLL_SEC: "1",
      ...extra,
    };
  }

  /**
   * Stand in for a runaway run: the process writes far past the budget and keeps
   * running, exactly as the 431 MB message did, and only exits once the guard
   * has had time to notice and signal it.
   */
  function runawayProcess(databasePath: string, stderr = "") {
    return async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      await fs.writeFile(`${databasePath}-wal`, Buffer.alloc(4 * 1024 * 1024));
      await new Promise((resolve) => setTimeout(resolve, 1800));
      return { exitCode: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr };
    };
  }

  beforeEach(() => {
    inheritedDatabase = process.env.OPENCODE_DB;
    delete process.env.OPENCODE_DB;
    runAdapterExecutionTargetProcessMock.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (inheritedDatabase === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = inheritedDatabase;
    await Promise.all(
      [...cleanupPaths].map(async (filepath) => {
        await fs.rm(filepath, { recursive: true, force: true });
        cleanupPaths.delete(filepath);
      }),
    );
  });

  it("fails a runaway run under its own error code", async () => {
    const dataHome = await makeDataHome();
    const databasePath = path.join(dataHome, "opencode", "opencode-agent-agent-guard.db");
    runAdapterExecutionTargetProcessMock.mockImplementation(runawayProcess(databasePath));

    const logs: string[] = [];
    const result = await execute(
      makeCtx(
        { env: guardEnv(dataHome) },
        { onLog: async (_stream: "stdout" | "stderr", chunk: string) => void logs.push(chunk) },
      ),
    );

    expect(result.errorCode).toBe("opencode_db_growth_limit");
    // SIGTERM leaves no exit code; without synthesis this would read as a success.
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toContain("OpenCode database grew");
    expect(logs.some((line) => line.includes("OpenCode database grew"))).toBe(true);
    const growth = (result.errorMeta as { databaseGrowth?: { growthBytes?: number } } | undefined)
      ?.databaseGrowth;
    expect(growth?.growthBytes).toBeGreaterThanOrEqual(4 * 1024 * 1024);
  }, 20000);

  // Terminating the run is the whole point: without the signal the guard just
  // annotates a run that keeps writing.
  it("signals the running process so the runaway actually stops writing", async () => {
    const dataHome = await makeDataHome();
    const databasePath = path.join(dataHome, "opencode", "opencode-agent-agent-guard.db");
    runAdapterExecutionTargetProcessMock.mockImplementation(runawayProcess(databasePath));

    const kill = vi.fn();
    runningProcesses.set("run-guard", {
      child: { exitCode: null, signalCode: null, kill },
      processGroupId: 0,
    } as unknown as NonNullable<ReturnType<typeof runningProcesses.get>>);

    try {
      await execute(makeCtx({ env: guardEnv(dataHome) }));
    } finally {
      runningProcesses.delete("run-guard");
    }

    expect(kill).toHaveBeenCalledWith("SIGTERM");
  }, 20000);

  // The transient-statement retry exists for lock errors — which a runaway run
  // plausibly emits. Retrying one would replay the same message and write the
  // same bytes again, so the guard has to win.
  it("never retries a run it killed, even when the run also looks transient", async () => {
    const dataHome = await makeDataHome();
    const databasePath = path.join(dataHome, "opencode", "opencode-agent-agent-guard.db");
    runAdapterExecutionTargetProcessMock.mockImplementation(
      runawayProcess(databasePath, TRANSIENT_STDERR),
    );

    const result = await execute(makeCtx({ env: guardEnv(dataHome) }));

    expect(result.errorCode).toBe("opencode_db_growth_limit");
    expect(runAdapterExecutionTargetProcessMock).toHaveBeenCalledTimes(1);
  }, 20000);

  it("lets a run that stays inside its budget finish normally", async () => {
    const dataHome = await makeDataHome();
    const databasePath = path.join(dataHome, "opencode", "opencode-agent-agent-guard.db");
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => {
      await fs.writeFile(databasePath, Buffer.alloc(64 * 1024));
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
    });

    const result = await execute(makeCtx({ env: guardEnv(dataHome) }));

    expect(result.errorCode ?? null).toBeNull();
    expect(result.exitCode).toBe(0);
  }, 20000);

  it("records that the guard is armed in the run's command notes", async () => {
    const dataHome = await makeDataHome();
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    }));

    let commandNotes: string[] = [];
    await execute(
      makeCtx(
        { env: guardEnv(dataHome) },
        { onMeta: async (meta: { commandNotes?: string[] }) => void (commandNotes = meta.commandNotes ?? []) },
      ),
    );

    expect(commandNotes.some((note) => note.includes("database growth guard"))).toBe(true);
    // SUP-11268: the note must state on what basis the measured growth is
    // attributed to this run, not just that the guard is on.
    expect(commandNotes.some((note) => note.includes("Attribution basis"))).toBe(true);
    expect(commandNotes.some((note) => note.includes("per-session accounting"))).toBe(true);
  });

  // On the shared database the growth we would measure may belong to a
  // different agent's run. Killing this run for someone else's writes would be
  // worse than the leak, so the guard stays disarmed.
  it("stays disarmed on a shared database", async () => {
    const dataHome = await makeDataHome();
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    }));

    let commandNotes: string[] = [];
    await execute(
      makeCtx(
        { env: guardEnv(dataHome, { PAPERCLIP_OPENCODE_SHARED_DB: "1" }) },
        { onMeta: async (meta: { commandNotes?: string[] }) => void (commandNotes = meta.commandNotes ?? []) },
      ),
    );

    expect(commandNotes.some((note) => note.includes("database growth guard"))).toBe(false);
  });

  it("stays disarmed when an operator opts out with a zero budget", async () => {
    const dataHome = await makeDataHome();
    const databasePath = path.join(dataHome, "opencode", "opencode-agent-agent-guard.db");
    runAdapterExecutionTargetProcessMock.mockImplementation(runawayProcess(databasePath));

    const result = await execute(
      makeCtx({ env: guardEnv(dataHome, { PAPERCLIP_OPENCODE_DB_GROWTH_LIMIT_MB: "0" }) }),
    );

    expect(result.errorCode).not.toBe("opencode_db_growth_limit");
  }, 20000);
});

describe("execute — sanitizeInheritedPaperclipEnv at spawn points", () => {
  function makeCtx(): AdapterExecutionContext {
    return {
      runId: "run-sanitize",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Agent",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { model: "router/coder", cwd: process.cwd() },
      context: {},
      onLog: async () => {},
    } as AdapterExecutionContext;
  }

  beforeEach(() => {
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes process.env through the shared sanitizer before spawning", async () => {
    const spy = vi.spyOn(serverUtils, "sanitizeInheritedPaperclipEnv");

    process.env.DATABASE_URL = "postgres://example.test/paperclip";
    process.env.ZZZ_SENTINEL = "sentinel-value";
    try {
      await execute(makeCtx());
    } finally {
      delete process.env.DATABASE_URL;
      delete process.env.ZZZ_SENTINEL;
    }

    expect(spy).toHaveBeenCalledWith(process.env);
    const resolveCall = ensureCommandResolvableMock.mock.calls.at(-1);
    const runtimeEnv = resolveCall?.[3];
    // Assert it is present rather than optional-chaining: a missing call would
    // otherwise satisfy `toBeUndefined()` and quietly stop testing the strip.
    expect(runtimeEnv).toBeDefined();
    expect(runtimeEnv!.DATABASE_URL).toBeUndefined();
    expect(runtimeEnv!.ZZZ_SENTINEL).toBe("sentinel-value");
  });
});

// SUP-14869 (GH-APP-8): the opencode-local lane wires the agent-side GitHub App
// credential helper (GH-APP-6) and the `gh` wrapper (GH-APP-7) into the run env
// so the spawned child authenticates to github.com with broker-minted
// installation tokens instead of a long-lived GH_TOKEN / shared PAT. These tests
// assert the gates' effects actually reach the child env the lane composes for
// the spawn — the wiring this card adds — on top of the helper-level behavior
// already covered in adapter-utils/server-utils.test.ts.
describe("execute — GitHub App run-env gates (SUP-14869)", () => {
  let scratchDir: string;
  let fakeGhDir: string;
  let savedPath: string | undefined;

  function makeCtx(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
    return {
      runId: "run-gh-app",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "OpenCode Agent",
        adapterType: "opencode_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { model: "router/coder", cwd: process.cwd() },
      context: {},
      onLog: async () => {},
      ...overrides,
    };
  }

  function spawnEnv(): Record<string, string> {
    const call = runAdapterExecutionTargetProcessMock.mock.calls.at(-1);
    const options = call?.[4] as { env?: Record<string, string> } | undefined;
    return options?.env ?? {};
  }

  async function runOnce(configEnv: Record<string, string>): Promise<void> {
    runAdapterExecutionTargetProcessMock.mockReset();
    runAdapterExecutionTargetProcessMock.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: [JSON.stringify({ type: "text", part: { text: "ok", messageID: "m1" } })].join("\n"),
      stderr: "",
    }));
    await execute(
      makeCtx({
        config: { model: "router/coder", cwd: process.cwd(), env: configEnv },
      }),
    );
  }

  beforeEach(async () => {
    // A real scratch dir the gh gate can materialise its bin shim into, and a
    // throwaway `gh` on PATH so the gate's real-binary probe succeeds.
    scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gh-scratch-"));
    fakeGhDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-gh-bin-"));
    const fakeGh = path.join(fakeGhDir, "gh");
    await fs.writeFile(fakeGh, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf '1.17.9\\n'; fi\nexit 0\n", "utf8");
    await fs.chmod(fakeGh, 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = `${fakeGhDir}${path.delimiter}${savedPath ?? ""}`;
    delete process.env.PAPERCLIP_AGENT_GH_WRAPPER;
    delete process.env.PAPERCLIP_AGENT_GIT_CREDENTIAL_HELPER;
  });

  afterEach(async () => {
    process.env.PATH = savedPath;
    delete process.env.PAPERCLIP_AGENT_GH_WRAPPER;
    delete process.env.PAPERCLIP_AGENT_GIT_CREDENTIAL_HELPER;
    vi.restoreAllMocks();
    await fs.rm(scratchDir, { recursive: true, force: true });
    await fs.rm(fakeGhDir, { recursive: true, force: true });
  });

  it("leaves the child env untouched when both rollout flags are unset (AC1)", async () => {
    await runOnce({ PAPERCLIP_RUN_SCRATCH_DIR: scratchDir });
    const env = spawnEnv();
    expect(env.PAPERCLIP_GH_REAL).toBeUndefined();
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBeUndefined();
    // The gh gate must not have put its run scratch bin dir on the child PATH.
    const binDir = path.join(scratchDir, "bin");
    const pathEntries = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
    expect(pathEntries).not.toContain(binDir);
  });

  it("prepends the run bin dir to the child PATH and sets PAPERCLIP_GH_REAL when the gh wrapper flag is on (AC2)", async () => {
    process.env.PAPERCLIP_AGENT_GH_WRAPPER = "on";
    await runOnce({ PAPERCLIP_RUN_SCRATCH_DIR: scratchDir });
    const env = spawnEnv();
    const binDir = path.join(scratchDir, "bin");
    expect(env.PATH?.startsWith(`${binDir}${path.delimiter}`)).toBe(true);
    expect(env.PAPERCLIP_GH_REAL).toBe(path.join(fakeGhDir, "gh"));
  });

  it("keeps credential helper and gh wrapper wiring when config env is host-mode probe output (fold 2c D4)", async () => {
    process.env.PAPERCLIP_AGENT_GH_WRAPPER = "on";
    process.env.PAPERCLIP_AGENT_GIT_CREDENTIAL_HELPER = "on";
    await runOnce({
      PAPERCLIP_RUN_SCRATCH_DIR: scratchDir,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "/paperclip/vaults/tsp",
      PAPERCLIP_GITHUB_AUTH_MODE: "host",
      PAPERCLIP_GITHUB_HOST_HOME: "/paperclip",
      PAPERCLIP_GIT_METADATA_ROOTS: "[]",
      PAPERCLIP_RUNNER_NETWORK_ROOTS: "[]",
      PAPERCLIP_RUNNER_NETWORK_ACCESS: "enabled",
    });
    const env = spawnEnv();
    expect(env.GIT_CONFIG_COUNT).toBe("4");
    expect(env.GIT_CONFIG_KEY_0).toBe("safe.directory");
    expect([env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_KEY_2, env.GIT_CONFIG_KEY_3]).toEqual([
      "credential.helper",
      "credential.https://github.com.helper",
      "credential.https://www.github.com.helper",
    ]);
    expect(env.PATH?.startsWith(`${path.join(scratchDir, "bin")}${path.delimiter}`)).toBe(true);
    expect(env.PAPERCLIP_GH_REAL).toBe(path.join(fakeGhDir, "gh"));
    expect(env.PAPERCLIP_GITHUB_AUTH_MODE).toBe("host");
    // D4b: the gh wrapper gate gives the run its own gh config dir.
    expect(env.GH_CONFIG_DIR).toBe(path.join(scratchDir, "gh-config"));
    expect(env.XDG_CONFIG_HOME).toEqual(expect.any(String));
  });

  it("installs the git credential helper config when the credential helper flag is on (AC3)", async () => {
    process.env.PAPERCLIP_AGENT_GIT_CREDENTIAL_HELPER = "on";
    await runOnce({ PAPERCLIP_RUN_SCRATCH_DIR: scratchDir });
    const env = spawnEnv();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_COUNT).toBeDefined();
    const count = Number(env.GIT_CONFIG_COUNT);
    const keys: string[] = [];
    for (let i = 0; i < count; i += 1) {
      keys.push(env[`GIT_CONFIG_KEY_${i}`]);
    }
    expect(keys).toContain("credential.helper");
    expect(keys).toContain("credential.https://github.com.helper");
  });
});
