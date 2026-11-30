import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "../types.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  asString,
  asNumber,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  isForbiddenConfigEnvKey,
  isPaperclipRuntimeEnvKey,
  buildInvocationEnvForLogs,
  ensurePathInEnv,
  resolveCommandForLogs,
  runChildProcess,
} from "../utils.js";
import {
  applyPaperclipGhWrapperGate,
  applyPaperclipGitHubCredentialHelperGate,
} from "@paperclipai/adapter-utils/server-utils";

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  let spawned = false;
  try {
    return await executeProcess({ ...ctx, onSpawn: async (meta) => {
      // Set this before metadata persistence: a failed callback cannot prove
      // that the already-created process did no billable work.
      spawned = true;
      await ctx.onSpawn?.(meta);
    } });
  } catch (error) {
    if (spawned) throw error;
    return { exitCode: 1, signal: null, timedOut: false,
      errorMessage: error instanceof Error ? error.message : String(error),
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    };
  }
}

async function executeProcess(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, config, onLog, onMeta, authToken } = ctx;
  const command = asString(config.command, "");
  if (!command) throw new Error("Process adapter missing command");

  const args = asStringArray(config.args);
  const cwd = asString(config.cwd, process.cwd());
  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  for (const [k, v] of Object.entries(envConfig)) {
    if (typeof v !== "string") continue;
    // Runtime PAPERCLIP_* always wins over config, and PAPERCLIP_API_KEY is
    // never accepted from config — the harness-minted run token is the only
    // source. Other PAPERCLIP_* keys Paperclip did not assign flow through.
    if (isForbiddenConfigEnvKey(k)) continue;
    if (isPaperclipRuntimeEnvKey(k) && k in env) continue;
    env[k] = v;
  }
  env.PAPERCLIP_RUN_ID = runId;
  if (authToken) env.PAPERCLIP_API_KEY = authToken;
  // Wire the agent-side GitHub App credential helper into this run's git so
  // git/gh authenticate against github.com with on-demand, broker-minted
  // installation tokens instead of a long-lived GH_TOKEN (SUP-14752 / GH-APP-6).
  // The helper ships with the server (not the run's workspace), so its path is
  // resolved from the server's own module tree — independent of cwd. Activation
  // is gated behind PAPERCLIP_AGENT_GIT_CREDENTIAL_HELPER (off by default) so
  // rollout is a reversible env change; behavior is byte-identical when the
  // flag is unset. When on, the existence check is the safety net — we never
  // point git at a helper that is not present, and GIT_TERMINAL_PROMPT=0 makes
  // git fail fast instead of prompting. See docs/deploy/secrets.md.
  applyPaperclipGitHubCredentialHelperGate(env, {
    flagEnv: process.env,
    moduleDir: path.dirname(fileURLToPath(import.meta.url)),
    cwd,
  });
  // GH-APP-7: materialize the agent-side `gh` wrapper as a `gh` shim in the
  // run's scratch bin dir and prepend it to the child PATH so agent `gh` calls
  // mint on-demand broker installation tokens instead of reading a shared
  // long-lived PAT (SUP-14857). Gated behind PAPERCLIP_AGENT_GH_WRAPPER (off by
  // default); byte-identical when unset. The gate is lane-agnostic: it reads the
  // scratch dir from the run env and the base PATH from the argument, never
  // process.env, and resolves the wrapper from the server install. See
  // docs/deploy/secrets.md.
  applyPaperclipGhWrapperGate(env, {
    flagEnv: process.env,
    moduleDir: path.dirname(fileURLToPath(import.meta.url)),
    basePath: process.env.PATH ?? "",
    cwd,
    onWarn: (message) => {
      void onLog("stderr", `paperclip-gh-wrapper: ${message}\n`);
    },
  });
  // runtimeEnv is only used to resolve the command path and log HOME below;
  // the child env is built inside runChildProcess from
  // sanitizeInheritedPaperclipEnv(process.env) + env, so a PAPERCLIP_API_KEY
  // on the server process never reaches the child.
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  const resolvedCommand = await resolveCommandForLogs(command, cwd, runtimeEnv);
  const loggedEnv = buildInvocationEnvForLogs(env, {
    runtimeEnv,
    includeRuntimeKeys: ["HOME"],
    resolvedCommand,
  });

  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 15);

  if (onMeta) {
    await onMeta({
      adapterType: "process",
      command: resolvedCommand,
      cwd,
      commandArgs: args,
      env: loggedEnv,
    });
  }

  const instructions = parseObject(ctx.context.connectionInstructions);
  let instructionsDirectory: string | undefined;
  // Override configured/inherited paths even when the connection was removed.
  env.PAPERCLIP_CONNECTION_INSTRUCTIONS_FILE = "";
  let proc: Awaited<ReturnType<typeof runChildProcess>>;
  try {
    if (typeof instructions.text === "string" && instructions.text) {
      instructionsDirectory = await mkdtemp(join(tmpdir(), "paperclip-connection-instructions-"));
      const instructionsFile = join(instructionsDirectory, "instructions.json");
      await writeFile(instructionsFile, JSON.stringify(instructions), { mode: 0o600 });
      env.PAPERCLIP_CONNECTION_INSTRUCTIONS_FILE = instructionsFile;
    }
    proc = await runChildProcess(runId, command, args, {
      cwd, env, timeoutSec, graceSec, onLog, onSpawn: ctx.onSpawn,
    });
  } finally {
    if (instructionsDirectory) await rm(instructionsDirectory, { recursive: true, force: true });
  }

  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s`,
    };
  }

  if ((proc.exitCode ?? 0) !== 0) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: false,
      errorMessage: `Process exited with code ${proc.exitCode ?? -1}`,
      resultJson: {
        stdout: proc.stdout,
        stderr: proc.stderr,
      },
    };
  }

  return {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut: false,
    resultJson: {
      stdout: proc.stdout,
      stderr: proc.stderr,
    },
  };
}
