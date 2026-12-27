import { readInstructionsFile } from "@paperclipai/adapter-utils/folder-files";
import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { createUsageCheckpointLog } from "@paperclipai/adapter-utils/usage-checkpoint";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferOpenAiCompatibleBiller, type AdapterExecutionContext, type AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  overrideAdapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  adapterExecutionTargetUsesManagedHome,
  adapterExecutionTargetUsesPaperclipBridge,
  describeAdapterExecutionTarget,
  adapterExecutionTargetSetupEnv,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetLocalWorkspace,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  prepareAdapterExecutionTargetRuntime,
  adapterExecutionTargetDuplexObservabilityRecorder,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  managedRemoteHomeEnvironment,
  readAdapterExecutionTarget,
  readAdapterExecutionTargetHomeDir,
  resolveAdapterExecutionTargetTimeout,
  resolveAdapterExecutionTargetCommandForLogs,
  runAdapterExecutionTargetProcess,
  runAdapterExecutionTargetShellCommand,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asString,
  asNumber,
  asBoolean,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  applyPaperclipGhWrapperGate,
  applyPaperclipGitHubCredentialHelperGate,
  buildRuntimeToolsEnv,
  joinPromptSections,
  renderRunDeadlineNotice,
  buildRunDeadlineEnv,
  buildInvocationEnvForLogs,
  ensurePaperclipSkillSymlink,
  ensurePathInEnv,
  refreshPaperclipWorkspaceEnvForExecution,
  renderTemplate,
  hydrateFreshSessionHandoff,
  selectPaperclipPromptSections,
  selectInitialCommunicationGuidance,
  isPaperclipRecoveryWakePayload,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  readPaperclipIssueIdentifierFromContext,
  readPaperclipIssueWorkModeFromContext,
  resolvePaperclipDesiredSkillNames,
  sanitizeInheritedPaperclipEnv,
  signalRunningProcess,
  runningProcesses,
  type OrphanedProcessEvidence,
  resolveLegacyPaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";
import {
  createOpenCodeJsonlParser,
  describeIncompleteOpenCodeStream,
  isOpenCodeTerminalBillingError,
  isOpenCodeTransientStatementError,
  isOpenCodeUnknownSessionError,
  parseOpenCodeJsonl,
} from "./parse.js";
import {
  addOpenCodeRunUsage,
  reconcileOpenCodeRunUsage,
  type OpenCodeRunUsageReconciliation,
} from "./session-usage.js";
import {
  OPENCODE_MCP_QUIESCENCE_MS,
  OPENCODE_MCP_READY_DEADLINE_MS,
} from "./mcp-readiness-gate.js";
import {
  buildOpenCodeServeArgs,
  runOpenCodeServeProcess,
} from "./serve-transport.js";
import {
  ensureOpenCodeModelConfiguredAndAvailable,
  isTruthyEnvFlag,
  verifyOpenCodeCliVersion,
  parseOpenCodeModelsOutput,
  requireOpenCodeModelId,
} from "./models.js";
import { removeMaintainerOnlySkillSymlinks } from "@paperclipai/adapter-utils/server-utils";
import {
  createOpenCodeV2SessionByteMeasurer,
  describeOpenCodeDatabaseGrowthSpare,
  describeOpenCodeDatabaseGrowthTrip,
  formatBytes,
  readOpenCodeSessionIdFromChunk,
  readOpenCodeV2SessionState,
  resolveOpenCodeDatabaseGrowthLimitBytes,
  resolveOpenCodeDatabasePath,
  resolveOpenCodeDatabasePollIntervalMs,
  startOpenCodeDatabaseGrowthGuard,
  type OpenCodeDatabaseGrowthGuard,
  type OpenCodeDatabaseGrowthTrip,
} from "./db-guard.js";
import { ensureAgentAccessibleDir } from "@paperclipai/adapter-utils/agent-shared-dir";
import { apiKeyBillingType } from "@paperclipai/adapter-utils/api-billing-type";
import { prepareOpenCodeRuntimeConfig, prepareManagedOpenCodeRemoteHomes } from "./runtime-config.js";
import { OPENCODE_V2_CLI_VERSION, SANDBOX_INSTALL_COMMAND } from "../index.js";
import { redactCommandText } from "@paperclipai/adapter-utils/command-redaction";
import {
  prepareOpenCodeIsolatedSkillsHome,
  resolveOpenCodeSkillIsolation,
  resolveOpenCodeSkillsHome,
} from "./skills.js";
import { formatOpenCodeSkillExposureLine } from "./exposure-line.js";
import {
  isOpenCodeV2CliVersion,
  openCodeVersionProbeRefusal,
  probeOpenCodeCliVersion,
  unsupportedDetectedOpenCodeV2CliVersionMessage,
  unsupportedOpenCodeV2CliVersionMessage,
} from "./version.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;]*[a-zA-Z]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "").trim();
}

function stderrTail(text: string, maxLines = 10): string {
  const stripped = stripAnsi(text);
  const lines = stripped.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return "";
  return lines.slice(-maxLines).join("\n");
}

// SUP-14939: when the smart router refuses admission it returns 503 with a body
// like {"reason":"no_eligible_rung","type":"router_abort"}, and opencode exits
// non-zero. That used to classify as opencode_exit_<N> — the SAME code as a
// genuine agent bug, a tool crash, or a model fault — because a non-zero exit
// code is this classifier's top-priority input and the 503 body was only
// reachable inside free-text stderrTail. The router body DOES reach the
// adapter: opencode emits the provider error as a stdout JSONL `error` event,
// which parseOpenCodeJsonl folds into parsedError (verified on opencode 1.18.27,
// 2026-09-04; stderr stays empty on this path). It can also surface on stderr
// under --print-logs, so scan both. Detect it BEFORE the exit-code branch, and
// only on a run that actually failed, so a healthy run whose log happens to
// mention the router is never mislabelled.
const ROUTER_ABORT_SIGNATURES: RegExp[] = [
  /router_abort/i,
  /no_eligible_rung/i,
  /no_eligible_target/i,
  /no eligible (?:rungs?|target)/i,
];

function hasRouterAbortSignature(text: string | null | undefined): boolean {
  if (!text) return false;
  return ROUTER_ABORT_SIGNATURES.some((pattern) => pattern.test(text));
}

// Pull the router `reason` out of the 503 body. Prefers the JSON `"reason"`
// field (clean or backslash-escaped), then the prose form, else "".
function extractRouterAbortReason(text: string): string {
  if (!text) return "";
  const clean = text.match(/"reason"\s*:\s*"([^"\\]+)"/);
  if (clean) return clean[1].trim();
  const escaped = text.match(/\\"reason\\"\s*:\s*\\"([^"\\]+)\\"/);
  if (escaped) return escaped[1].trim();
  const prose = text.match(/no eligible (?:rungs?|target)/i);
  if (prose) return prose[0].toLowerCase().replace(/\s+/g, "_");
  return "";
}

// Collapse a reason into a stable errorCode suffix: "no eligible target" ->
// "no_eligible_target". Returns "" when there is nothing to collapse.
function sanitizeRouterAbortReasonToken(reason: string): string {
  return reason
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// Check the router body on the channels it can reach, in priority order
// (parsedError first, then stderr). Returns the extracted reason — "" when a
// signature is present but no reason is extractable — or null when no signature
// is found at all.
function detectRouterAbortReason(parsedError: string, stderr: string): string | null {
  for (const text of [parsedError, stderr]) {
    if (hasRouterAbortSignature(text)) {
      return extractRouterAbortReason(text);
    }
  }
  return null;
}

/**
 * Classify the underlying cause of a non-timeout adapter failure into a
 * structured errorCode + errorMeta, so the heartbeat layer and downstream
 * consumers get a machine-readable reason instead of a bare ANSI string.
 *
 * Priority order:
 *   0. router admission refusal → router_abort[_<reason>]  (SUP-14939)
 *   1. non-zero exit code → opencode_exit_<N>
 *   2. signal termination → opencode_signal_<SIGNAL>
 *   3. parsed JSONL error → opencode_tool_error
 *   4. stderr content → opencode_stderr_error
 *   5. otherwise → null (success)
 */
export function classifyOpenCodeFailure(input: {
  exitCode: number | null;
  signal: string | null;
  parsedError: string;
  stderrLine: string;
  adapterSessionId: string | null;
  stderr: string;
  toolErrors: string[];
}): { errorCode: string | null; errorMeta: Record<string, unknown> } {
  const { exitCode, signal, parsedError, stderrLine, adapterSessionId, stderr, toolErrors } = input;
  const errorMeta: Record<string, unknown> = {
    adapterSessionId,
    stderrTail: stderrTail(stderr),
  };
  let errorCode: string | null = null;
  const runFailed =
    (exitCode !== null && exitCode !== 0) || signal !== null || parsedError.length > 0;
  const routerAbortReason = runFailed ? detectRouterAbortReason(parsedError, stderr) : null;
  if (routerAbortReason !== null) {
    const token = sanitizeRouterAbortReasonToken(routerAbortReason);
    errorCode = token ? `router_abort_${token}` : "router_abort";
    errorMeta.routerAbort = true;
    if (routerAbortReason) {
      errorMeta.routerAbortReason = routerAbortReason;
    }
  } else if (exitCode !== null && exitCode !== 0) {
    errorCode = `opencode_exit_${exitCode}`;
  } else if (signal) {
    errorCode = `opencode_signal_${signal}`;
  } else if (parsedError) {
    errorCode = "opencode_tool_error";
  } else if (stderrLine) {
    errorCode = "opencode_stderr_error";
  }
  if (parsedError) {
    errorMeta.parsedError = parsedError;
  }
  if (toolErrors.length > 0) {
    errorMeta.toolErrors = toolErrors;
  }
  return { errorCode, errorMeta };
}

/**
 * SUP-13963: a failure that records a non-null `errorCode` must leave a
 * greppable line in the container log. `errorMeta.stderrTail` is captured and
 * persisted on the run record, but until this it reached no log — the next
 * `opencode_exit_N` was an elimination exercise instead of a grep. One
 * structured line per failed run, scrubbed through the adapter's existing
 * redaction helper; the JSON payload keeps multi-line tails on a single
 * physical line so the grep target stays one line per failure.
 */
export function buildOpenCodeFailureLogLine(input: {
  runId: string;
  errorCode: string | null;
  errorMeta?: Record<string, unknown> | null;
}): string | null {
  const { runId, errorCode, errorMeta } = input;
  if (!errorCode) return null;
  const stderrTail = typeof errorMeta?.stderrTail === "string" ? errorMeta.stderrTail : "";
  const adapterSessionId =
    typeof errorMeta?.adapterSessionId === "string" ? errorMeta.adapterSessionId : null;
  return (
    `[paperclip] ${JSON.stringify({
      event: "opencode_adapter_failure",
      runId,
      errorCode,
      adapterSessionId,
      stderrTail: redactCommandText(stderrTail),
    })}\n`
  );
}

// SUP-10914: opencode resolves its SQLite database as
// `OPENCODE_DB` (joined to its data dir when relative) and otherwise defaults to
// `<data dir>/opencode.db`. Every Paperclip run shares one HOME, so every agent
// shared that one database — and opencode opens it with `busy_timeout = 5000`.
// On 2026-08-04 a single 431 MB assistant message, rewritten in full on every
// stream delta, held the only write lock long enough that every other agent's
// write blew that timeout ("Failed to execute statement / database is locked"),
// producing 63 `adapter_failed` in one hour across 7 agents.
//
// Giving each agent its own database file keeps a runaway run's blast radius
// inside that agent. The name stays RELATIVE so opencode still resolves it
// inside its own data dir, which keeps `auth.json` and the rest of the data dir
// shared — only the database is partitioned.
//
// SUP-11268 asked for a per-RUN file so a runaway run could not be confused with
// its siblings. That is not viable: opencode keeps its sessions in this database,
// and a fresh file per run would make every cross-run `--session` resume fail as
// an unknown session (see resolveOpenCodeSessionResume and the unknown-session
// fallback below), silently losing conversation continuity on every run. The
// misattribution it targeted is instead handled per SESSION inside the growth
// guard (SUP-11280), which is why the file stays per agent.
const OPENCODE_DB_AGENT_PREFIX = "opencode-agent-";

export function resolveOpenCodeDatabaseFile(input: {
  agentId: string;
  env: Record<string, string>;
  processEnv?: NodeJS.ProcessEnv;
}): string | null {
  const processEnv = input.processEnv ?? process.env;
  // Escape hatch: fall back to the single shared database.
  if (
    isTruthyEnvFlag(
      input.env.PAPERCLIP_OPENCODE_SHARED_DB ?? processEnv.PAPERCLIP_OPENCODE_SHARED_DB,
    )
  ) {
    return null;
  }
  // An explicitly configured database (adapterConfig.env or the host env) wins.
  const configured = (input.env.OPENCODE_DB ?? processEnv.OPENCODE_DB ?? "").trim();
  if (configured.length > 0) return null;
  const agentId = input.agentId.trim();
  if (agentId.length === 0) return null;
  return `${OPENCODE_DB_AGENT_PREFIX}${agentId.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`;
}

function describeOpenCodeDatabaseNotAdapterResolved(input: {
  env: Record<string, string>;
  executionTargetIsRemote: boolean;
}): string {
  if (input.executionTargetIsRemote) return "remote execution target";
  if (isTruthyEnvFlag(input.env.PAPERCLIP_OPENCODE_SHARED_DB ?? process.env.PAPERCLIP_OPENCODE_SHARED_DB)) {
    return "shared database (PAPERCLIP_OPENCODE_SHARED_DB)";
  }
  return "explicit OPENCODE_DB";
}

function parseModelProvider(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return null;
  return trimmed.slice(0, trimmed.indexOf("/")).trim() || null;
}

function resolveOpenCodeBiller(env: Record<string, string>, provider: string | null): string {
  return provider === "openai" ? inferOpenAiCompatibleBiller(env, "openai") ?? "unknown" : provider ?? "unknown";
}

const REMOTE_OPENCODE_MODELS_PROBE_DEFAULT_TIMEOUT_SEC = 20;
const REMOTE_OPENCODE_MODELS_PROBE_SANDBOX_TIMEOUT_SEC = 120;

export async function verifyRemoteOpenCodeCliVersion(input: {
  runId: string;
  executionTarget: NonNullable<AdapterExecutionContext["executionTarget"]>;
  cliVersion?: unknown;
  command: string;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}) {
  const expectedVersion = asString(input.cliVersion, "").trim();
  if (!expectedVersion) return;
  const probe = await runAdapterExecutionTargetProcess(
    input.runId,
    input.executionTarget,
    input.command,
    ["--version"],
    {
      cwd: input.cwd,
      env: input.env,
      timeoutSec: Math.min(input.timeoutSec > 0 ? input.timeoutSec : 10, 10),
      graceSec: input.graceSec,
      onLog: async () => {},
    },
  );
  if (probe.timedOut || (probe.exitCode ?? 1) !== 0) {
    const detail = firstNonEmptyLine(probe.stderr) || firstNonEmptyLine(probe.stdout);
    throw new Error(`OpenCode CLI version probe failed for ${input.command}${detail ? `: ${detail}` : "."}`);
  }
  const match = /(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/i.exec(`${probe.stdout}\n${probe.stderr}`);
  const actualVersion = match?.[1] ?? null;
  if (actualVersion !== expectedVersion) {
    throw new Error(
      `OpenCode CLI version mismatch: expected ${expectedVersion}, received ${actualVersion ?? "unknown"}.`,
    );
  }
}

export async function ensureRemoteOpenCodeModelConfiguredAndAvailable(input: {
  runId: string;
  executionTarget: NonNullable<AdapterExecutionContext["executionTarget"]>;
  cliVersion?: unknown;
  command: string;
  model: string;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}) {
  const model = requireOpenCodeModelId(input.model);
  const isV2 = isOpenCodeV2CliVersion(asString(input.cliVersion, "").trim());

  // When the caller opts into OPENCODE_ALLOW_ALL_MODELS, OpenCode accepts any
  // provider/model at run time (e.g. gateway-routed models that never appear in
  // `opencode models` output). Honour that on the REMOTE path too by skipping the
  // remote availability probe; we still enforce the provider/model format above.
  // Mirrors the local ensureOpenCodeModelConfiguredAndAvailable bypass. Prefer the
  // explicit run env, then the process env.
  if (isTruthyEnvFlag(input.env.OPENCODE_ALLOW_ALL_MODELS ?? process.env.OPENCODE_ALLOW_ALL_MODELS)) {
    return;
  }

  const defaultProbeTimeoutSec =
    input.executionTarget.kind === "remote" && input.executionTarget.transport === "sandbox"
      ? REMOTE_OPENCODE_MODELS_PROBE_SANDBOX_TIMEOUT_SEC
      : REMOTE_OPENCODE_MODELS_PROBE_DEFAULT_TIMEOUT_SEC;
  const probeTimeoutSec = input.timeoutSec > 0
    ? Math.min(input.timeoutSec, defaultProbeTimeoutSec)
    : defaultProbeTimeoutSec;
  const probe = await runAdapterExecutionTargetProcess(
    input.runId,
    input.executionTarget,
    input.command,
    ["models", ...(isV2 ? ["--standalone"] : [])],
    {
      cwd: input.cwd,
      env: input.env,
      timeoutSec: probeTimeoutSec,
      graceSec: input.graceSec,
      onLog: async () => {},
    },
  );

  if (probe.timedOut) {
    const message = `Remote OpenCode model discovery timed out after ${probeTimeoutSec}s.`;
    if (isV2) throw new Error(`OpenCode V2 model discovery failed for "${model}": ${message}`);
    console.warn(
      `[opencode-local] Remote model availability probe for "${model}" timed out after ${probeTimeoutSec}s; proceeding with the configured model.`,
    );
    return;
  }

  if ((probe.exitCode ?? 1) !== 0) {
    const detail = firstNonEmptyLine(probe.stderr) || firstNonEmptyLine(probe.stdout);
    const message = `Remote \`opencode models\` failed${detail ? `: ${detail}` : "."}`;
    if (isV2) throw new Error(`OpenCode V2 model discovery failed for "${model}": ${message}`);
    console.warn(
      `[opencode-local] Remote \`opencode models\` could not run for "${model}"${
        detail ? ` (${detail})` : ""
      }; proceeding with the configured model.`,
    );
    return;
  }

  const models = parseOpenCodeModelsOutput(probe.stdout);
  if (models.length === 0) {
    if (isV2) throw new Error(`OpenCode V2 model discovery returned no models for "${model}".`);
    console.warn(
      `[opencode-local] Remote \`opencode models\` returned no models; proceeding with the configured model "${model}".`,
    );
    return;
  }

  if (!models.some((entry) => entry.id === model)) {
    const sample = models.slice(0, 12).map((entry) => entry.id).join(", ");
    throw new Error(
      `Configured OpenCode model is unavailable on the remote execution target: ${model}. Available models: ${sample}${models.length > 12 ? ", ..." : ""}`,
    );
  }
}

async function ensureOpenCodeSkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
  skillsEntries: Array<{ key: string; runtimeName: string; source: string }>,
  desiredSkillNames?: string[],
  skillsHome = resolveOpenCodeSkillsHome({}),
) {
  await fs.mkdir(skillsHome, { recursive: true });
  const desiredSet = new Set(desiredSkillNames ?? skillsEntries.map((entry) => entry.key));
  const selectedEntries = skillsEntries.filter((entry) => desiredSet.has(entry.key));
  const removedSkills = await removeMaintainerOnlySkillSymlinks(
    skillsHome,
    selectedEntries.map((entry) => entry.runtimeName),
  );
  for (const skillName of removedSkills) {
    await onLog(
      "stderr",
      `[paperclip] Removed maintainer-only OpenCode skill "${skillName}" from ${skillsHome}\n`,
    );
  }
  for (const entry of selectedEntries) {
    const target = path.join(skillsHome, entry.runtimeName);

    try {
      const result = await ensurePaperclipSkillSymlink(entry.source, target);
      if (result === "skipped") continue;
      await onLog(
        "stderr",
        `[paperclip] ${result === "repaired" ? "Repaired" : "Injected"} OpenCode skill "${entry.key}" into ${skillsHome}\n`,
      );
    } catch (err) {
      await onLog(
        "stderr",
        `[paperclip] Failed to inject OpenCode skill "${entry.key}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

async function buildOpenCodeSkillsDir(config: Record<string, unknown>): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-skills-"));
  // Same 0700-mkdtemp hazard as the runtime config (SUP-13484): this path is handed
  // to the agent child, which runs at uid 1001 and cannot traverse a 0700 server dir.
  await ensureAgentAccessibleDir(tmp);
  const target = path.join(tmp, "skills");
  await fs.mkdir(target, { recursive: true });
  await ensureAgentAccessibleDir(target);
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredNames = new Set(resolveLegacyPaperclipDesiredSkillNames(config, availableEntries));
  for (const entry of availableEntries) {
    if (!desiredNames.has(entry.key)) continue;
    if (isPaperclipSkillSourceMissing(entry)) continue;
    await fs.symlink(entry.source, path.join(target, entry.runtimeName));
  }
  return target;
}

export type OpenCodeSessionResumeDecision =
  | { resume: true; sessionId: string }
  | {
      resume: false;
      sessionId: string | null;
      reason:
        | "no_session"
        | "session_missing"
        | "unknown_cwd"
        | "cwd_mismatch"
        | "execution_target_mismatch"
        | "session_too_large";
    };

// `opencode run --session <s> --dir <d>` hangs forever when <d> is not the
// directory <s> was created in: opencode bootstraps <d>, then bootstraps the
// session's own recorded directory, exits its prompt loop, and then never
// terminates or writes a byte to stdout. Because the process adapter waits on
// child exit, that pins the heartbeat run at `running` with no exit code.
//
// So a resume requires positive proof that the session belongs to the directory
// we are about to run in. An unknown session cwd is NOT proof: sessions carried
// on the legacy `agent_runtime_state.session_id` fallback have no recorded cwd,
// and resuming those into whatever workspace resolution picked is exactly how
// the hang was reached. A fresh session that works beats a resumed session that
// hangs.
// SUP-14964: bound cross-run session reuse by the size of the session's replayed
// transcript. opencode assembles every resumed run's prompt from the session's
// accumulated messages, so a session that keeps growing monotonically across runs
// eventually sends a prompt past the router's context ceiling and hard-fails
// (503 no_eligible_rung -> opencode_exit_1, zero tokens). Nothing else bounds the
// transcript: the per-agent database is deliberately kept (see the per-agent
// partitioning note above resolveOpenCodeDatabaseFile), and the db-guard's 256 MB
// per-run GROWTH limit is ~61x larger than the ~4.2 MB prompt that already
// exceeded the ceiling on the first failing run, so it cannot fire first.
// Starting a fresh session instead of resuming an oversized one is the cheap
// lever that is fully in our control; transcript compaction is a separate, larger
// design and out of scope here.
//
// Measured mapping (recorded BEFORE choosing the threshold):
//   * Live router (07953a7d, SUP-14904): 4,194,304 prompt chars -> 932,158
//     prompt_tokens (200 OK); 5,200,000 chars -> 503 no_eligible_rung. That is
//     4.50 chars/token (0.22223 tokens/char).
//   * Local per-agent opencode DB, 3 largest sessions:
//     SUM(LENGTH(part.data)) + SUM(LENGTH(message.data)) equals 1.01-1.02x the
//     reconstructed text length, i.e. the stored transcript bytes are ~1:1 with
//     the prompt chars and slightly overstate them (the safe direction for a
//     guard). The `event` table is the full-snapshot stream opencode rewrites per
//     delta; it never re-enters the prompt, so it is deliberately excluded.
//   * Route ceiling: both coder-le-default rungs declare maxContextTokens =
//     1,048,576.
//
// The byte value that maps to the ceiling exactly is 1,048,576 / 0.22223 =
// 4,718,400. The default cap of 4,000,000 bytes therefore holds the estimated
// resumed prompt at ~888,920 tokens, ~159,656 tokens (~15.2%) under the ceiling --
// headroom that also covers the fixed system prompt, tool definitions, and the
// new wake payload that ride along with the transcript.
const DEFAULT_OPENCODE_SESSION_RESUME_MAX_BYTES = 4_000_000;

/**
 * Byte cap on a session's replayed transcript for cross-run resume.
 * `PAPERCLIP_OPENCODE_SESSION_MAX_BYTES` overrides it; a non-positive value
 * disables the size gate entirely (resume on a valid same-cwd session, as before
 * this change). A malformed value falls back to the default rather than
 * silently disabling the gate.
 */
export function resolveOpenCodeSessionResumeMaxBytes(input: {
  env: Record<string, string>;
  processEnv?: NodeJS.ProcessEnv;
}): number {
  const processEnv = input.processEnv ?? process.env;
  const raw = (
    typeof input.env.PAPERCLIP_OPENCODE_SESSION_MAX_BYTES === "string"
      ? input.env.PAPERCLIP_OPENCODE_SESSION_MAX_BYTES
      : processEnv.PAPERCLIP_OPENCODE_SESSION_MAX_BYTES ?? ""
  ).trim();
  if (raw.length === 0) return DEFAULT_OPENCODE_SESSION_RESUME_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_OPENCODE_SESSION_RESUME_MAX_BYTES;
  if (parsed <= 0) return 0;
  return Math.floor(parsed);
}

/**
 * On-disk bytes of one opencode session's replayed transcript: its message parts
 * plus its message rows. This is what opencode re-sends into the next resumed
 * prompt, so it is the size the router's context ceiling actually constrains.
 *
 * Read-only and deliberately tolerant, exactly like db-guard's per-session
 * accounting: a schema that does not match, a database that cannot be opened, or
 * a missing driver all return null, and the caller falls back to the unbounded
 * resume behaviour rather than to a wrong number.
 */
export async function measureOpenCodeSessionTranscriptBytes(
  databasePath: string,
  sessionId: string,
): Promise<number | null> {
  if (sessionId.trim().length === 0) return null;
  try {
    const sqlite = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (
        path: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare: (sql: string) => { get: (...params: unknown[]) => Record<string, unknown> | undefined };
        close: () => void;
      };
    };
    const db = new sqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      const readSum = (sql: string) => {
        const row = db.prepare(sql).get(sessionId);
        const value = row?.bytes;
        if (typeof value === "bigint") return Number(value);
        return typeof value === "number" && Number.isFinite(value) ? value : 0;
      };
      // The replayed transcript is the session's messages and their parts. The
      // `event` snapshot stream (which db-guard's growth accounting sums) is
      // deliberately excluded: it is full-snapshot data opencode rewrites per
      // delta and it never re-enters the resumed prompt, so including it would
      // overstate the prompt ~2x and start fresh sessions far too early.
      return (
        readSum("SELECT SUM(LENGTH(data)) AS bytes FROM part WHERE session_id = ?") +
        readSum("SELECT SUM(LENGTH(data)) AS bytes FROM message WHERE session_id = ?")
      );
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function resolveOpenCodeSessionResume(input: {
  sessionId: string;
  sessionCwd: string;
  executionCwd: string;
  executionTargetMatches: boolean;
  /**
   * Measured bytes of the session's replayed transcript (see
   * measureOpenCodeSessionTranscriptBytes, or readOpenCodeV2SessionState on a V2
   * database). null/undefined = not measured, which
   * skips the size gate so the session behaves exactly as it did before this
   * change.
   */
  sessionTranscriptBytes?: number | null;
  /**
   * Byte cap for sessionTranscriptBytes; a value of 0 disables the gate. Defaults
   * to DEFAULT_OPENCODE_SESSION_RESUME_MAX_BYTES when omitted.
   */
  maxSessionTranscriptBytes?: number;
  /**
   * False when a V2 database was read successfully and holds no such session.
   * undefined = not checked (V1, or the read failed), which skips the gate.
   */
  sessionExists?: boolean;
}): OpenCodeSessionResumeDecision {
  if (input.sessionId.length === 0) {
    return { resume: false, sessionId: null, reason: "no_session" };
  }
  if (!input.executionTargetMatches) {
    return { resume: false, sessionId: input.sessionId, reason: "execution_target_mismatch" };
  }
  if (input.sessionExists === false) {
    return { resume: false, sessionId: input.sessionId, reason: "session_missing" };
  }
  if (input.sessionCwd.length === 0) {
    return { resume: false, sessionId: input.sessionId, reason: "unknown_cwd" };
  }
  if (path.resolve(input.sessionCwd) !== path.resolve(input.executionCwd)) {
    return { resume: false, sessionId: input.sessionId, reason: "cwd_mismatch" };
  }
  // SUP-14964: last gate. Only reached when every hard correctness check above
  // passed and the session would otherwise resume. Declining an oversized
  // session here starts a fresh one instead of resuming into a prompt the router
  // cannot serve.
  const maxBytes = input.maxSessionTranscriptBytes ?? DEFAULT_OPENCODE_SESSION_RESUME_MAX_BYTES;
  const transcriptBytes = input.sessionTranscriptBytes;
  if (
    typeof transcriptBytes === "number" &&
    Number.isFinite(transcriptBytes) &&
    maxBytes > 0 &&
    transcriptBytes > maxBytes
  ) {
    return { resume: false, sessionId: input.sessionId, reason: "session_too_large" };
  }
  return { resume: true, sessionId: input.sessionId };
}

// OpenCode 1.18+ resolves the directory its session is rooted at from PWD, not
// from the process cwd, so a stale inherited PWD silently moves the session (and
// the directory its write permissions are scoped to) off the provisioned
// execution workspace. runChildProcess now keeps PWD aligned with the spawn cwd;
// passing --dir as well pins the run directory explicitly instead of relying on
// that env side channel alone.
export function buildOpenCodeRunArgs(input: {
  cliVersion?: string;
  dir: string;
  model: string;
  variant: string;
  extraArgs: string[];
  printLogs: boolean;
  resumeSessionId: string | null;
  autoApprovePermissions?: boolean;
}): string[] {
  const isV2 = isOpenCodeV2CliVersion(input.cliVersion);
  const args = isV2 ? ["run", "--standalone", "--format", "json"] : ["run", "--format", "json"];
  if (input.printLogs) args.push("--print-logs");
  const extraOptionArgs = input.extraArgs.slice(0, input.extraArgs.indexOf("--") === -1 ? undefined : input.extraArgs.indexOf("--"));
  if (!isV2 && input.dir && !extraOptionArgs.some((arg) => arg === "--dir" || arg.startsWith("--dir="))) args.push("--dir", input.dir);
  if (input.resumeSessionId) args.push("--session", input.resumeSessionId);
  if (input.model) args.push("--model", input.variant && isV2 ? `${input.model}#${input.variant}` : input.model);
  if (input.variant && !isV2) args.push("--variant", input.variant);
  if (!isV2 && input.autoApprovePermissions) args.push("--auto");
  if (input.extraArgs.length > 0) args.push(...input.extraArgs);
  return args;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const command = asString(config.command, "opencode");
  const configuredCliVersion = asString(config.cliVersion, "").trim();
  if (configuredCliVersion && configuredCliVersion !== OPENCODE_V2_CLI_VERSION) {
    throw new Error(unsupportedOpenCodeV2CliVersionMessage(configuredCliVersion));
  }
  const model = asString(config.model, "").trim();
  const variant = asString(config.variant, "").trim();

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  await ensureAdapterExecutionTargetLocalWorkspace(executionTarget, cwd);
  const openCodeSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredOpenCodeSkillNames = resolveLegacyPaperclipDesiredSkillNames(config, openCodeSkillEntries);
  let localSkillsDir: string | null = null;
  let isolatedSkillsHome: string | null = null;
  if (!executionTargetIsRemote) {
    if (resolveOpenCodeSkillIsolation(config) === "desired-only") {
      // Desired-only local run: build the filtered per-run skills dir (the same
      // builder remote staging already uses) plus a per-run HOME whose
      // .claude/skills points at it, instead of injecting into the shared
      // skills home. The shared home is never read or written on this path.
      localSkillsDir = await buildOpenCodeSkillsDir(config);
      let isolated: { home: string; warnings: string[] };
      try {
        isolated = await prepareOpenCodeIsolatedSkillsHome({ config, skillsDir: localSkillsDir });
      } catch (err) {
        await fs
          .rm(path.dirname(localSkillsDir), { recursive: true, force: true })
          .catch(() => undefined);
        localSkillsDir = null;
        throw err;
      }
      isolatedSkillsHome = isolated.home;
      for (const warning of isolated.warnings) {
        await onLog("stdout", `[paperclip] ${warning}\n`);
      }
    } else {
      await ensureOpenCodeSkillsInjected(
        onLog,
        openCodeSkillEntries,
        desiredOpenCodeSkillNames,
        resolveOpenCodeSkillsHome(config),
      );
    }
  }
  // One line per run naming the skill mode, how many skills it exposes
  // (SUP-17881) and their sorted names, so the union-vs-desired-only
  // cost of every run and the shared home's membership are readable from the
  // run log. The format is a frozen contract: see exposure-line.ts.
  if (!executionTargetIsRemote) {
    if (isolatedSkillsHome && localSkillsDir) {
      const exposedNames = await fs.readdir(localSkillsDir).catch((): string[] => []);
      await onLog(
        "stdout",
        formatOpenCodeSkillExposureLine({
          mode: "desired-only",
          names: exposedNames,
          location: isolatedSkillsHome,
        }),
      );
    } else {
      const skillsHome = resolveOpenCodeSkillsHome(config);
      const sharedNames = await fs.readdir(skillsHome).catch((): string[] => []);
      await onLog(
        "stdout",
        formatOpenCodeSkillExposureLine({
          mode: "shared",
          names: sharedNames,
          location: skillsHome,
        }),
      );
    }
  } else if (resolveOpenCodeSkillIsolation(config) === "desired-only") {
    await onLog(
      "stdout",
      `[paperclip] skillIsolation=desired-only is a no-op on remote targets; remote skill staging already exposes only the desired set.\n`,
    );
  }

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  env.PAPERCLIP_RUN_ID = runId;
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  const issueIdentifier = readPaperclipIssueIdentifierFromContext(context);
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  // Unset rather than empty when there is no issue: the router drops an empty header,
  // and an absent issue must read as absent rather than as a blank key.
  if (issueIdentifier) env.PAPERCLIP_ISSUE_IDENTIFIER = issueIdentifier;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  refreshPaperclipWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceHints,
    agentHome,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });
  // Prevent OpenCode from writing an opencode.json config file into the
  // project working directory (which would pollute the git repo).  Model
  // selection is already handled via the --model CLI flag.  Set after the
  // envConfig loop so user overrides cannot disable this guard.
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
  // Partition the shared opencode SQLite database per agent (SUP-10914). Set
  // after the envConfig merge so an operator-configured OPENCODE_DB still wins.
  const openCodeDatabaseFile = resolveOpenCodeDatabaseFile({ agentId: agent.id, env });
  if (openCodeDatabaseFile) {
    env.OPENCODE_DB = openCodeDatabaseFile;
  }
  if (authToken) {
    env.PAPERCLIP_API_KEY = authToken;
  }
  // Wire the agent-side GitHub App credential helper (GH-APP-6 / SUP-14752) and
  // the `gh` wrapper (GH-APP-7 / SUP-14857) into this run's env so git/gh
  // authenticate against github.com with on-demand, broker-minted installation
  // tokens instead of a long-lived GH_TOKEN / shared PAT (SUP-14869). The
  // helpers ship with the server, so their paths resolve from the server's own
  // module tree — independent of the run's cwd. Both gates read the rollout flag
  // from the server process env — a read-only reference (`flagEnv`), never copied
  // into the child env — and are byte-identical no-ops when their flag is unset.
  // The gh gate also resolves the real `gh` from the inherited base PATH
  // (read-only `basePath`) and the scratch bin dir from PAPERCLIP_RUN_SCRATCH_DIR
  // in the run env, matching the process-adapter reference wiring. These
  // mutations run BEFORE prepareOpenCodeRuntimeConfig so they flow into
  // preparedRuntimeConfig.env, the object that composes the child env. `__moduleDir`
  // is one level deeper than
  // the process-adapter wiring this resolver was calibrated against, so step up
  // one directory — that makes the resolver's repo-root candidate resolve to the
  // server's `scripts/` dir rather than a `packages/` subpath.
  applyPaperclipGitHubCredentialHelperGate(env, {
    flagEnv: process.env, // spawn-env-guard: read-only — gate only reads the rollout flag; nothing is copied into the child env
    moduleDir: path.resolve(__moduleDir, ".."),
    cwd,
  });
  applyPaperclipGhWrapperGate(env, {
    flagEnv: process.env, // spawn-env-guard: read-only — gate only reads the rollout flag; nothing is copied into the child env
    moduleDir: path.resolve(__moduleDir, ".."),
    basePath: process.env.PATH ?? "", // spawn-env-guard: read-only — gate only resolves the real `gh` from the inherited PATH; not written to the child env
    cwd,
    onWarn: (message) => {
      void onLog("stderr", `paperclip-gh-wrapper: ${message}\n`);
    },
  });
  const adapterExecutionTimeout = resolveAdapterExecutionTargetTimeout(
    executionTarget,
    asNumber(config.timeoutSec, 0),
  );
  const timeoutSec = adapterExecutionTimeout.timeoutSec;
  const graceSec = asNumber(config.graceSec, 20);
  const deadlineEnv = buildRunDeadlineEnv(timeoutSec);
  Object.assign(env, deadlineEnv);
  const initialRuntimeEnv = Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...sanitizeInheritedPaperclipEnv(process.env), ...env })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const initialSetupEnv = await adapterExecutionTargetSetupEnv(executionTarget, env, initialRuntimeEnv);
  await ensureAdapterExecutionTargetRuntimeCommandInstalled({
    runId,
    target: executionTarget,
    installCommand: ctx.runtimeCommandSpec?.installCommand,
    detectCommand: ctx.runtimeCommandSpec?.detectCommand,
    cwd,
    env: initialSetupEnv,
    timeoutSec,
    graceSec,
    onLog,
  });
  await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, initialSetupEnv, {
    installCommand: SANDBOX_INSTALL_COMMAND,
    timeoutSec,
  });
  // A configured cliVersion (already checked against the pin above) is verified
  // against the binary later. Otherwise the version comes from the binary, and a
  // version that cannot be determined is refused, never run as V1.
  let cliVersion: string | undefined = configuredCliVersion || undefined;
  let versionRefusal: string | null = null;
  if (!configuredCliVersion) {
    const probe = await probeOpenCodeCliVersion({
      runId: `${runId}:opencode-version`,
      command,
      target: executionTarget,
      cwd: effectiveExecutionCwd,
      env: initialSetupEnv,
      timeoutSec,
      graceSec,
    });
    if (!probe.ok) {
      versionRefusal = openCodeVersionProbeRefusal(command, probe).message;
    } else {
      cliVersion = probe.version.version;
      // Only a detected 2.x version other than the pin is refused.
      if (isOpenCodeV2CliVersion(cliVersion) && cliVersion !== OPENCODE_V2_CLI_VERSION) {
        versionRefusal = unsupportedDetectedOpenCodeV2CliVersionMessage(command, cliVersion);
      }
    }
  }
  if (versionRefusal) {
    // The per-run skills dirs were staged above and the try/finally that
    // removes them starts later, so remove them before refusing the version.
    await Promise.all([
      localSkillsDir ? fs.rm(path.dirname(localSkillsDir), { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
      isolatedSkillsHome ? fs.rm(isolatedSkillsHome, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
    ]);
    throw new Error(versionRefusal);
  }
  const openCodeV2 = isOpenCodeV2CliVersion(cliVersion);
  const runtimeMcpServers = openCodeV2 ? await ctx.runtimeMcp?.getServers() ?? [] : [];
  const preparedRuntimeConfig = await prepareOpenCodeRuntimeConfig({
    env,
    config,
    openCodeV2,
    runtimeMcpServers,
    useSourceGlobalPaths: !executionTargetIsRemote,
    sandboxToolOomPreference: executionTarget?.kind === "remote" && executionTarget.transport === "sandbox",
  });
  if (openCodeDatabaseFile) {
    preparedRuntimeConfig.env.OPENCODE_DB = openCodeDatabaseFile;
  }
  const localRuntimeConfigHome = preparedRuntimeConfig.runtimeConfigHome;
  if (isolatedSkillsHome) {
    preparedRuntimeConfig.env.HOME = isolatedSkillsHome;
    const configuredHome = asString(parseObject(config.env).HOME, "");
    if (configuredHome) {
      preparedRuntimeConfig.notes.push(
        `skillIsolation=desired-only overrides the configured env HOME ${configuredHome} with the per-run HOME ${isolatedSkillsHome}; the run's skill listing is scoped to its desiredSkills.`,
      );
    }
  }
  try {
    const runtimeEnv = Object.fromEntries(
      Object.entries(ensurePathInEnv({ ...sanitizeInheritedPaperclipEnv(process.env), ...preparedRuntimeConfig.env })).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const adapterExecutionTimeout = resolveAdapterExecutionTargetTimeout(
      executionTarget,
      asNumber(config.timeoutSec, 0),
    );
    const timeoutSec = adapterExecutionTimeout.timeoutSec;
    const graceSec = asNumber(config.graceSec, 20);
    const setupEnv = await adapterExecutionTargetSetupEnv(executionTarget, preparedRuntimeConfig.env, runtimeEnv);
    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId,
      target: executionTarget,
      installCommand: ctx.runtimeCommandSpec?.installCommand,
      detectCommand: ctx.runtimeCommandSpec?.detectCommand,
      cwd,
      env: setupEnv,
      timeoutSec,
      graceSec,
      onLog,
    });
    await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, setupEnv, {
      installCommand: SANDBOX_INSTALL_COMMAND,
      timeoutSec,
    });
    if (openCodeV2 && !executionTargetIsRemote) {
      await verifyOpenCodeCliVersion({ cliVersion, command, cwd, env: runtimeEnv });
    }
    const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
    let loggedEnv = buildInvocationEnvForLogs(preparedRuntimeConfig.env, {
      runtimeEnv,
      includeRuntimeKeys: ["HOME"],
      resolvedCommand,
    });
    if (!executionTargetIsRemote) {
      await ensureOpenCodeModelConfiguredAndAvailable({
        cliVersion,
        model,
        command,
        cwd,
        env: runtimeEnv,
      });
    }

    const extraArgs = (() => {
      const fromExtraArgs = asStringArray(config.extraArgs);
      if (fromExtraArgs.length > 0) return fromExtraArgs;
      return asStringArray(config.args);
    })();
    let restoreRemoteWorkspace: (() => Promise<void>) | null = null;
    let remoteRuntimeRootDir: string | null = null;
    let paperclipBridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;

    if (executionTarget?.kind === "remote") {
      localSkillsDir = await buildOpenCodeSkillsDir(config);
      await onLog(
        "stdout",
        `[paperclip] Syncing workspace and OpenCode runtime assets to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
      );
      const preparedExecutionTargetRuntime = await prepareAdapterExecutionTargetRuntime({
        privateRuntime: Boolean(config.managedAiConnection),
        runId,
        target: executionTarget,
        adapterKey: "opencode",
        timeoutSec,
        workspaceLocalDir: cwd,
        installCommand: SANDBOX_INSTALL_COMMAND,
        detectCommand: command,
        onProgress: (line) => onLog("stdout", line),
        onRuntimeProgress: ctx.onRuntimeProgress,
        assets: [
          {
            key: "skills",
            localDir: localSkillsDir,
            followSymlinks: true,
          },
          ...(localRuntimeConfigHome
            ? [{
              key: "xdgConfig",
              localDir: localRuntimeConfigHome,
            }]
            : []),
        ],
      });
      restoreRemoteWorkspace = () =>
        preparedExecutionTargetRuntime.restoreWorkspace((line) => onLog("stdout", line));
      effectiveExecutionCwd = preparedExecutionTargetRuntime.workspaceRemoteDir ?? effectiveExecutionCwd;
      refreshPaperclipWorkspaceEnvForExecution({
        env: preparedRuntimeConfig.env,
        envConfig,
        workspaceCwd: effectiveWorkspaceCwd,
        workspaceSource,
        workspaceId,
        workspaceRepoUrl,
        workspaceRepoRef,
        workspaceHints,
        agentHome,
        executionTargetIsRemote,
        executionCwd: effectiveExecutionCwd,
      });
      remoteRuntimeRootDir = preparedExecutionTargetRuntime.runtimeRootDir;
      if (executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === false && config.managedAiConnection && remoteRuntimeRootDir) Object.assign(preparedRuntimeConfig.env, managedRemoteHomeEnvironment(remoteRuntimeRootDir));
      const managedHome = adapterExecutionTargetUsesManagedHome(executionTarget, Boolean(config.managedAiConnection));
      if (managedHome && preparedExecutionTargetRuntime.runtimeRootDir) {
        preparedRuntimeConfig.env.HOME = preparedExecutionTargetRuntime.runtimeRootDir;
      }
      if (localRuntimeConfigHome && preparedExecutionTargetRuntime.assetDirs.xdgConfig) {
        preparedRuntimeConfig.env.XDG_CONFIG_HOME = preparedExecutionTargetRuntime.assetDirs.xdgConfig;
      }
      prepareManagedOpenCodeRemoteHomes({
        env: preparedRuntimeConfig.env,
        config,
        runtimeRootDir: preparedExecutionTargetRuntime.runtimeRootDir,
        runId,
        configDir: preparedExecutionTargetRuntime.assetDirs.xdgConfig,
      });
      const remoteHomeDir = config.managedAiConnection
        ? preparedRuntimeConfig.env.HOME
        : managedHome && preparedExecutionTargetRuntime.runtimeRootDir
          ? preparedExecutionTargetRuntime.runtimeRootDir
          : await readAdapterExecutionTargetHomeDir(runId, executionTarget, {
            cwd,
            env: preparedRuntimeConfig.env,
            timeoutSec,
            graceSec,
            onLog,
          });
      if (remoteHomeDir && preparedExecutionTargetRuntime.assetDirs.skills) {
        const remoteSkillsDir = path.posix.join(remoteHomeDir, ".claude", "skills");
        await runAdapterExecutionTargetShellCommand(
          runId,
          executionTarget,
          `mkdir -p ${JSON.stringify(path.posix.dirname(remoteSkillsDir))} && rm -rf ${JSON.stringify(remoteSkillsDir)} && cp -a ${JSON.stringify(preparedExecutionTargetRuntime.assetDirs.skills)} ${JSON.stringify(remoteSkillsDir)}`,
          { cwd, env: preparedRuntimeConfig.env, timeoutSec, graceSec, onLog },
        );
      }
      if (openCodeV2) {
        await verifyRemoteOpenCodeCliVersion({
          runId,
          executionTarget,
          cliVersion,
          command,
          cwd,
          env: preparedRuntimeConfig.env,
          timeoutSec,
          graceSec,
        });
      }
      await ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId,
        executionTarget,
        cliVersion,
        command,
        model,
        cwd,
        env: preparedRuntimeConfig.env,
        timeoutSec,
        graceSec,
      });
    }
    const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
    if (executionTargetIsRemote && adapterExecutionTargetUsesPaperclipBridge(runtimeExecutionTarget)) {
      paperclipBridge = await startAdapterExecutionTargetPaperclipBridge({
        runId,
        target: runtimeExecutionTarget,
        enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(runtimeExecutionTarget),
        duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(runtimeExecutionTarget),
        runtimeRootDir: remoteRuntimeRootDir,
        adapterKey: "opencode",
        timeoutSec,
        hostApiToken: preparedRuntimeConfig.env.PAPERCLIP_API_KEY,
        onLog,
      });
      if (paperclipBridge) {
        Object.assign(preparedRuntimeConfig.env, paperclipBridge.env);
        loggedEnv = buildInvocationEnvForLogs(preparedRuntimeConfig.env, {
          runtimeEnv: Object.fromEntries(
            Object.entries(ensurePathInEnv({ ...sanitizeInheritedPaperclipEnv(process.env), ...preparedRuntimeConfig.env })).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
          includeRuntimeKeys: ["HOME"],
          resolvedCommand,
        });
      }
    }

    const runtimeSessionParams = parseObject(runtime.sessionParams);
    const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
    const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
    const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
    // SUP-14964: measure the session's replayed transcript BEFORE deciding to
    // resume, so an oversized session drops to a fresh session instead of
    // resuming into a prompt the router cannot serve. Only measurable on the
    // per-agent database this adapter set up itself on a local target; on the
    // shared DB or a remote target the size is unknown and the gate is skipped,
    // preserving the previous resume behaviour.
    const sessionResumeMaxBytes = resolveOpenCodeSessionResumeMaxBytes({ env: runtimeEnv });
    let sessionTranscriptBytes: number | null = null;
    let sessionExists: boolean | undefined;
    let resumeSessionCwd = runtimeSessionCwd;
    if (openCodeV2 && (!openCodeDatabaseFile || executionTargetIsRemote)) {
      await onLog(
        "stderr",
        `[paperclip] WARNING: OpenCode V2 database file is not adapter-resolved (${describeOpenCodeDatabaseNotAdapterResolved({ env, executionTargetIsRemote })}). The V2 session is resumed WITHOUT the existence check, WITHOUT the resume size cap and WITHOUT the growth guard.\n`,
      );
    }
    if (runtimeSessionId && openCodeDatabaseFile && !executionTargetIsRemote) {
      const sessionTranscriptDbPath = resolveOpenCodeDatabasePath({
        databaseFile: openCodeDatabaseFile,
        env: runtimeEnv,
      });
      if (sessionTranscriptDbPath && openCodeV2) {
        // SUP-19141: a V2 database has no V1 `part`/`message` rows, so the V1
        // measure would return null and skip the size gate without a word.
        const v2State = await readOpenCodeV2SessionState(sessionTranscriptDbPath, runtimeSessionId);
        if (v2State.ok) {
          sessionTranscriptBytes = v2State.state.transcriptBytes;
          sessionExists = v2State.state.exists;
          // The database records the directory the session is rooted at; prefer
          // it to the copy carried in saved session params.
          if (v2State.state.cwd) resumeSessionCwd = v2State.state.cwd;
        } else {
          await onLog(
            "stderr",
            `[paperclip] WARNING: OpenCode V2 session state unavailable for "${runtimeSessionId}" at ${sessionTranscriptDbPath}: ${v2State.error}. The session is resumed WITHOUT the resume size cap and WITHOUT the session-existence check.\n`,
          );
        }
      } else if (sessionTranscriptDbPath) {
        sessionTranscriptBytes = await measureOpenCodeSessionTranscriptBytes(
          sessionTranscriptDbPath,
          runtimeSessionId,
        );
      }
    }
    const resumeDecision = resolveOpenCodeSessionResume({
      sessionId: runtimeSessionId,
      sessionCwd: resumeSessionCwd,
      executionCwd: effectiveExecutionCwd,
      executionTargetMatches: adapterExecutionTargetSessionMatches(
        runtimeRemoteExecution,
        runtimeExecutionTarget,
      ),
      sessionExists,
      sessionTranscriptBytes,
      maxSessionTranscriptBytes: sessionResumeMaxBytes,
    });
    const sessionId = resumeDecision.resume ? resumeDecision.sessionId : null;
    if (!resumeDecision.resume && resumeDecision.reason === "session_missing") {
      await onLog(
        "stdout",
        `[paperclip] OpenCode V2 session "${runtimeSessionId}" is absent from its database and will not be resumed. Starting a fresh session.\n`,
      );
    }
    if (!resumeDecision.resume && resumeDecision.reason === "execution_target_mismatch") {
      await onLog(
        "stdout",
        `[paperclip] OpenCode session "${runtimeSessionId}" does not match the current remote execution identity and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh remote session.\n`,
      );
    } else if (!resumeDecision.resume && resumeDecision.reason === "unknown_cwd") {
      await onLog(
        "stdout",
        `[paperclip] OpenCode session "${runtimeSessionId}" has no recorded workspace directory, so it cannot be proven to belong to "${effectiveExecutionCwd}" and will not be resumed. Starting a fresh session.\n`,
      );
    } else if (!resumeDecision.resume && resumeDecision.reason === "cwd_mismatch") {
      await onLog(
        "stdout",
        `[paperclip] OpenCode session "${runtimeSessionId}" was saved for cwd "${resumeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
      );
    } else if (!resumeDecision.resume && resumeDecision.reason === "session_too_large") {
      // SUP-14964: make the size-based fresh-session start observable in the run
      // record so it is never silently indistinguishable from a lost session.
      await onLog(
        "stdout",
        `[paperclip] OpenCode session "${runtimeSessionId}" replayed transcript is ${formatBytes(sessionTranscriptBytes ?? 0)}, above the ${formatBytes(sessionResumeMaxBytes)} resume cap, so resuming it would push the prompt past the router's context ceiling. Not resuming; starting a fresh session.\n`,
      );
    }
    const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
    const resolvedInstructionsFilePath = instructionsFilePath
      ? path.resolve(cwd, instructionsFilePath)
      : "";
    const instructionsDir = resolvedInstructionsFilePath ? `${path.dirname(resolvedInstructionsFilePath)}/` : "";
    let instructionsPrefix = "";
    if (resolvedInstructionsFilePath && !sessionId) {
      try {
          const instructionsContents = await readInstructionsFile(ctx, resolvedInstructionsFilePath);
        instructionsPrefix =
          `${instructionsContents}\n\n` +
          `The above agent instructions were loaded from ${resolvedInstructionsFilePath}. ` +
          `Resolve any relative file references from ${instructionsDir}.\n\n` +
          `Your execution workspace path is: ${cwd} (also available as the environment variable $PAPERCLIP_WORKSPACE_CWD).\n\n`;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await onLog(
          "stdout",
          `[paperclip] Warning: could not read agent instructions file "${resolvedInstructionsFilePath}": ${reason}\n`,
        );
      }
    }

    const commandNotes = (() => {
      const notes = [...preparedRuntimeConfig.notes];
      if (!resolvedInstructionsFilePath) return notes;
      if (sessionId) {
        notes.push(`Skipped instructions prepend (resumed session ${sessionId})`);
        return notes;
      }
      if (instructionsPrefix.length > 0) {
        notes.push(`Loaded agent instructions from ${resolvedInstructionsFilePath}`);
        notes.push(
          `Prepended instructions + path directive to stdin prompt (relative references from ${instructionsDir}).`,
        );
        notes.push(
          `Injected literal workspace path ${cwd} into prompt.`,
        );
        return notes;
      }
      notes.push(
        `Configured instructionsFilePath ${resolvedInstructionsFilePath}, but file could not be read; continuing without injected instructions.`,
      );
      return notes;
    })();

    const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
    const templateData = {
      agentId: agent.id,
      companyId: agent.companyId,
      runId,
      company: { id: agent.companyId },
      agent,
      run: { id: runId, source: "on_demand" },
      context,
    };
    const deadlineNotice = renderRunDeadlineNotice(
      timeoutSec,
      Number(deadlineEnv.PAPERCLIP_RUN_DEADLINE_EPOCH ?? 0),
    );
    const buildPrompt = (resumedSession: boolean) => {
      const renderedBootstrapPrompt =
        !resumedSession && bootstrapPromptTemplate.trim().length > 0
          ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
          : "";
      const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
        resumedSession,
        includeCommunicationGuidance: false,
      });
      const shouldUseResumeDeltaPrompt = resumedSession && wakePrompt.length > 0;
      const renderedPrompt = shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
      const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
      const basePrompt = joinPromptSections([
        instructionsPrefix,
        renderedBootstrapPrompt,
        deadlineNotice,
        wakePrompt,
        taskContextNote,
        sessionHandoffNote,
        renderedPrompt,
      ]);
      return {
        basePrompt,
        promptMetrics: {
          promptChars: basePrompt.length,
          instructionsChars: instructionsPrefix.length,
          deadlineNoticeChars: deadlineNotice.length,
          bootstrapPromptChars: renderedBootstrapPrompt.length,
          wakePromptChars: wakePrompt.length,
          taskContextChars: taskContextNote.length,
          sessionHandoffChars: sessionHandoffNote.length,
          heartbeatPromptChars: renderedPrompt.length,
        },
      };
    };

    // Optional diagnostic: surface OpenCode's own logs on stderr (captured into the
    // run result) so failures that OpenCode otherwise wraps as an opaque
    // "Unexpected server error" can be diagnosed in remote/sandbox runs where the
    // log file is unreachable. Toggle via PAPERCLIP_OPENCODE_PRINT_LOGS (run env,
    // then process env).
    const printLogs = isTruthyEnvFlag(
      env.PAPERCLIP_OPENCODE_PRINT_LOGS ?? process.env.PAPERCLIP_OPENCODE_PRINT_LOGS,
    );
    // SUP-10914: watch this agent's own database for the runaway-message
    // signature and terminate the run before it writes hundreds of megabytes.
    // Only armed when we set the per-agent database ourselves: on the shared
    // database (operator-configured OPENCODE_DB, or PAPERCLIP_OPENCODE_SHARED_DB)
    // the growth we would measure may belong to a different agent's run, and
    // killing this run for someone else's writes would be worse than the leak.
    // Remote targets are skipped because the file is not on this host.
    const databaseGuardPath =
      openCodeDatabaseFile && !executionTargetIsRemote
        ? resolveOpenCodeDatabasePath({ databaseFile: openCodeDatabaseFile, env: runtimeEnv })
        : null;
    const databaseGuardLimitBytes = databaseGuardPath
      ? resolveOpenCodeDatabaseGrowthLimitBytes({ env: runtimeEnv })
      : 0;
    const databaseGuardPollIntervalMs = resolveOpenCodeDatabasePollIntervalMs({ env: runtimeEnv });
    let databaseGuardTrip: OpenCodeDatabaseGrowthTrip | null = null;
    if (databaseGuardPath && databaseGuardLimitBytes > 0) {
      commandNotes.push(
        `Armed OpenCode database growth guard on ${databaseGuardPath} (limit ${formatBytes(databaseGuardLimitBytes)} per run). ` +
          `Attribution basis: per-session accounting. Growth is attributed to this run's own ` +
          `opencode session before the run is terminated, so a sibling run's writes on this ` +
          `agent's shared database do not kill this run.`,
      );
    }

    const buildArgs = (resumeSessionId: string | null) =>
      buildOpenCodeRunArgs({
        cliVersion,
        dir: effectiveExecutionCwd,
        model,
        variant,
        extraArgs,
        printLogs,
        resumeSessionId,
        autoApprovePermissions: asBoolean(config.dangerouslySkipPermissions, true),
      });

    // Local V2 runs go through `opencode serve` so the adapter can wait for its
    // injected MCP servers before the first prompt (see serve-transport.ts).
    // Remote targets cannot reach a loopback server, and explicit extraArgs are
    // `opencode run` flags, so both keep the one-shot `run` path.
    const oneShotReason = !openCodeV2
      ? null
      : executionTargetIsRemote
        ? "the execution target is remote"
        : extraArgs.length > 0
          ? asStringArray(config.extraArgs).length > 0
            ? "extraArgs are configured"
            : "args are configured"
          : null;
    const useServeTransport = openCodeV2 && oneShotReason === null;
    if (useServeTransport) {
      commandNotes.push(
        `Running OpenCode V2 through a private \`opencode serve\` (loopback, per-run port and password); ` +
          (runtimeMcpServers.length > 0
            ? `the first prompt waits for ${runtimeMcpServers.length} injected MCP server(s) to report connected and remain quiet for ` +
              `${OPENCODE_MCP_QUIESCENCE_MS}ms (fails after ${OPENCODE_MCP_READY_DEADLINE_MS / 1000}s).`
            : `no MCP server was injected, so the first prompt does not wait.`),
      );
      if (printLogs) {
        const warning =
          "PAPERCLIP_OPENCODE_PRINT_LOGS is not applied on the serve path (opencode serve rejects --standalone, " +
          "so --print-logs cannot be passed); OpenCode's own logs stay in its log file.";
        commandNotes.push(warning);
        await onLog("stdout", `[paperclip] Warning: ${warning}\n`);
      }
    } else if (oneShotReason) {
      const warning =
        `OpenCode V2 is using the one-shot \`opencode run\` path because ${oneShotReason}; ` +
        `Paperclip-named MCP tools may be missing from the first request (upstream anomalyco/opencode#60893).`;
      commandNotes.push(warning);
      await onLog("stdout", `[paperclip] Warning: ${warning}\n`);
    }

    // Remote targets receive only the prepared environment, never host keys.
    const accountingEnv = executionTargetIsRemote ? preparedRuntimeConfig.env : runtimeEnv;
    const runAttempt = async (resumeSessionId: string | null) => {
      await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
      const { basePrompt, promptMetrics } = buildPrompt(Boolean(resumeSessionId));
      const prompt = joinPromptSections([
        selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeSessionId) }),
        basePrompt,
      ]);
      const args = useServeTransport ? buildOpenCodeServeArgs() : buildArgs(resumeSessionId);
      if (onMeta) {
        await onMeta({
          adapterType: "opencode_local",
          command: resolvedCommand,
          cwd: effectiveExecutionCwd,
          commandNotes,
          commandArgs: useServeTransport
            ? [
                ...args,
                ...(resumeSessionId ? [`<resume session ${resumeSessionId}>`] : []),
                `<api prompt ${prompt.length} chars>`,
              ]
            : [...args, `<stdin prompt ${prompt.length} chars>`],
          env: loggedEnv,
          prompt,
          promptMetrics: { ...promptMetrics, promptChars: prompt.length },
          context,
        });
      }

      let terminalBillingErrorDetected: string | null = null;
      const consumeAccounting = createOpenCodeJsonlParser();
      let hasAccounting = false;
      const accountingLog = createUsageCheckpointLog(onLog, ctx.onUsage ?? (async () => {}), stdout => {
        hasAccounting = true;
        const parsed = consumeAccounting(stdout);
        const provider = parseModelProvider(model || null);
        return { usage: parsed.usageReported ? parsed.usage : undefined, costUsd: parsed.costUsd,
          costStatus: parsed.usageComplete || parsed.costUsd != null ? undefined : "unpriced",
          usageBasis: "per_run", provider, biller: resolveOpenCodeBiller(accountingEnv, provider), billingType: apiKeyBillingType(provider, accountingEnv), model, complete: false };
      });
      // Assigned just below; the log interceptor closes over it so the guard
      // learns which opencode session this run writes to as soon as the first
      // JSONL line lands, which is what lets it tell its own growth from a
      // sibling run's on the same per-agent database (SUP-11280).
      let databaseGuard: OpenCodeDatabaseGrowthGuard | null = null;
      const earlyAbortOnLog: typeof onLog = async (stream, chunk) => {
        await accountingLog(stream, chunk);
        if (stream === "stdout" && databaseGuard) {
          databaseGuard.noteSessionId(readOpenCodeSessionIdFromChunk(chunk));
        }
        if (stream === "stderr" && terminalBillingErrorDetected === null) {
          const detected = isOpenCodeTerminalBillingError("", chunk);
          if (detected) {
            terminalBillingErrorDetected = detected;
            await onLog(
              "stdout",
              `[paperclip] Terminal provider billing/usage error detected in stderr; aborting run early: ${detected}\n`,
            );
            const running = runningProcesses.get(runId);
            if (running) {
              signalRunningProcess(running, "SIGTERM");
            }
          }
        }
      };

      databaseGuard = databaseGuardPath
        ? startOpenCodeDatabaseGrowthGuard({
            databasePath: databaseGuardPath,
            limitBytes: databaseGuardLimitBytes,
            pollIntervalMs: databaseGuardPollIntervalMs,
            sessionId: resumeSessionId,
            // SUP-19141: a V2 database keeps a session in session_v2/session_message;
            // the default measurer reads V1 tables and would attribute nothing.
            measureSessionBytes: openCodeV2
              ? createOpenCodeV2SessionByteMeasurer((message) => {
                  void onLog("stderr", `[paperclip] ${message}\n`);
                })
              : undefined,
            onSpare: (spare) => {
              void onLog("stdout", `[paperclip] ${describeOpenCodeDatabaseGrowthSpare(spare)}\n`);
            },
            onTrip: (trip) => {
              databaseGuardTrip = trip;
              void (async () => {
                await onLog(
                  "stdout",
                  `[paperclip] ${describeOpenCodeDatabaseGrowthTrip(trip)}\n`,
                );
                const running = runningProcesses.get(runId);
                if (running) {
                  signalRunningProcess(running, "SIGTERM");
                }
              })();
            },
          })
        : null;

      try {
        const proc = useServeTransport
          ? await runOpenCodeServeProcess({
              runId,
              command,
              cwd,
              env: preparedRuntimeConfig.env,
              timeoutSec,
              graceSec,
              prompt,
              model,
              variant,
              resumeSessionId,
              mcpServers: runtimeMcpServers.map((server) => ({ name: server.name, token: server.token })),
              onSpawn,
              onLog: earlyAbortOnLog,
            })
          : await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
              onProcessStopped: providerStop.beginInvocation(),
              // Keep a long sandbox run off the synchronous command HTTP request.
              // Probes and preparation keep their existing execution paths.
              ...(runtimeExecutionTarget?.kind === "remote" && runtimeExecutionTarget.transport === "sandbox"
                && runtimeExecutionTarget.providerKey === "daytona" ? { useSession: true } : {}),
              cwd,
              env: preparedRuntimeConfig.env,
              stdin: prompt,
              timeoutSec,
              graceSec,
              onSpawn,
              onRuntimeProgress: ctx.onRuntimeProgress,
              onLog: earlyAbortOnLog,
              runLogTail: paperclipBridge?.runLogTail,
              settleRunDisposition: paperclipBridge?.settleRunDisposition,
            });
        // Parse any unterminated final record before deciding whether its usage
        // is complete. A clean exit alone cannot turn absent counters into zero.
        await accountingLog.flush();
        const retainedAccounting = consumeAccounting("");
        await accountingLog.flush({ complete: proc.exitCode === 0 && !proc.timedOut && !proc.signal
          && (retainedAccounting.usageComplete || retainedAccounting.costUsd != null) });
        // Display output is capped by the process transport. Keep accounting
        // from the full stream, including when no checkpoint callback is installed.
        const parsed = parseOpenCodeJsonl(proc.stdout);
        if (hasAccounting) {
          const retained = consumeAccounting("");
          parsed.usage = retained.usage;
          parsed.usageReported = retained.usageReported;
          parsed.usageComplete = retained.usageComplete;
          parsed.missingUsage = retained.missingUsage;
          parsed.missingCost = retained.missingCost;
          parsed.costUsd = retained.costUsd;
        }
        return {
          proc,
          rawStderr: proc.stderr,
          parsed,
          // Only the serve transport carries the durable usage records; the
          // CLI paths keep the step-sum reporting.
          usageReconciliation: useServeTransport
            ? reconcileOpenCodeRunUsage({
                sessionUsage: parsed.sessionUsage,
                sessionUsageComplete: parsed.sessionUsageComplete,
                sessionUsageFinal: parsed.sessionUsageFinal,
                resumedSession: Boolean(resumeSessionId),
                // This run's own usage records; parsed.usage stays the CLI
                // paths' step sums.
                runUsage: parsed.runUsage,
              })
            : null,
        };
      } finally {
        databaseGuard?.stop();
      }
    };

    // SUP-13963: emit the structured failure line for any result carrying a
    // non-null errorCode. The billing-abort branch records no errorCode and
    // stays quiet (that condition has its own stdout line above).
    const emitAdapterFailureLog = async (result: {
      errorCode?: string | null;
      errorMeta?: Record<string, unknown>;
    }): Promise<void> => {
      const line = buildOpenCodeFailureLogLine({
        runId,
        errorCode: result.errorCode ?? null,
        errorMeta: result.errorMeta,
      });
      if (line) await onLog("stderr", line);
    };

    const toResult = async (
      attempt: {
        proc: {
          exitCode: number | null;
          signal: string | null;
          timedOut: boolean;
          stdout: string;
          stderr: string;
          orphanedProcess?: OrphanedProcessEvidence | null;
          // Transport-level error code from the run-disposition seam; a lost
          // duplex control channel surfaces `duplex_channel_lost` here.
          errorCode?: string | null;
        };
        rawStderr: string;
        parsed: ReturnType<typeof parseOpenCodeJsonl>;
        // Serve-transport runs reconcile per-run usage from the session's
        // records; null keeps the legacy step-sum reporting.
        usageReconciliation: OpenCodeRunUsageReconciliation | null;
      },
      clearSessionOnMissingSession = false,
      errorCode: string | null = null,
      // Set when the adapter itself ended the run for a reason the process's own
      // exit status cannot express (currently: the database growth guard).
      errorMessageOverride: string | null = null,
    ): Promise<AdapterExecutionResult> => {
      // Reconciled usage wins when the serve transport produced it: it is
      // scoped to this run (session totals for a run that started the session,
      // its own usage records for a resumed one) and is
      // reported with `usageBasis: "per_run"` so the server passes it through.
      // Otherwise the step sums stand.
      const reconciled = attempt.usageReconciliation;
      const usage = reconciled
        ? {
            inputTokens: reconciled.usage.inputTokens,
            outputTokens: reconciled.usage.outputTokens,
            cachedInputTokens: reconciled.usage.cachedInputTokens,
          }
        : attempt.parsed.usageReported ? attempt.parsed.usage : undefined;
      const costUsd = reconciled ? reconciled.costUsd : attempt.parsed.costUsd;
      const costStatus = attempt.parsed.usageComplete || costUsd != null ? undefined : "unpriced" as const;
      // Record how the usage was derived and whether a final record backs it,
      // so an incomplete or refused reading is visible on the run.
      const usageResultFields = reconciled
        ? {
            usageSource: reconciled.source,
            usageComplete: reconciled.complete,
            ...(reconciled.issues.length > 0 ? { usageIssues: reconciled.issues } : {}),
          }
        : {};
      const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
      const incompleteStreamError = describeIncompleteOpenCodeStream(attempt.parsed.finalStepReason) ?? "";
      const effectiveParsedError = parsedError || incompleteStreamError;
      const rawExitCode = attempt.proc.exitCode;
      const failedForOverride = Boolean(errorMessageOverride) && (rawExitCode ?? 0) === 0;
      const synthesizedExitCode =
        failedForOverride || (effectiveParsedError && (rawExitCode ?? 0) === 0) ? 1 : rawExitCode;

      const terminalBillingError = isOpenCodeTerminalBillingError(
        "",
        attempt.proc.stderr,
      );
      if (terminalBillingError) {
        const billingModelId = model || null;
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          finishReason: attempt.parsed.finalStepReason,
          errorMessage: `Terminal provider billing/usage error: ${terminalBillingError}`,
          usageComplete: false,
          usage,
          usageBasis: "per_run",
          sessionId: attempt.parsed.sessionId ?? runtimeSessionId ?? runtime.sessionId ?? null,
          sessionParams: null,
          sessionDisplayId: attempt.parsed.sessionId ?? runtimeSessionId ?? runtime.sessionId ?? null,
          provider: parseModelProvider(billingModelId),
          biller: resolveOpenCodeBiller(accountingEnv, parseModelProvider(billingModelId)),
          model: billingModelId,
          billingType: apiKeyBillingType(parseModelProvider(billingModelId), accountingEnv),
          costUsd,
          costStatus,
          resultJson: {
            stdout: attempt.proc.stdout,
            stderr: attempt.proc.stderr,
            paperclipToolCallCount: attempt.parsed.paperclipToolCallCount,
            ...usageResultFields,
            ...(synthesizedExitCode === 0 && !attempt.proc.signal && attempt.parsed.finalResponseText
              ? { finalResponse: { disposition: "final", text: attempt.parsed.finalResponseText } }
              : {}),
          },
          summary: attempt.parsed.summary,
          clearSession: Boolean(clearSessionOnMissingSession && !attempt.parsed.sessionId),
        };
      }

      const resolvedSessionId =
        attempt.parsed.sessionId ??
        (clearSessionOnMissingSession ? null : runtimeSessionId ?? runtime.sessionId ?? null);
      const resolvedSessionParams = resolvedSessionId
        ? ({
            sessionId: resolvedSessionId,
            cwd: effectiveExecutionCwd,
            ...(workspaceId ? { workspaceId } : {}),
            ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
            ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
            ...(executionTargetIsRemote
              ? {
                  remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
                }
              : {}),
          } as Record<string, unknown>)
        : null;

      // A timeout is a SIGTERM mid-turn, not a lost session: OpenCode already
      // emitted its session id on stdout, and the session itself survives on
      // disk. Hand the resolved session back so the next run resumes it instead
      // of restarting cold and re-deriving the same context. Usage is carried
      // too — the tokens were spent whether or not the run reached the wall.
      if (attempt.proc.timedOut) {
        const result: AdapterExecutionResult = {
          exitCode: attempt.proc.exitCode,
          signal: attempt.proc.signal,
          timedOut: true,
          // A provider or output-observation timeout can arrive before the
          // configured execution deadline. The boolean does not prove which
          // timer fired, and provider stderr is not safe exception text.
          errorMessage: "OpenCode execution timed out",
          errorCode: "timeout",
          // Upstream keeps provider stderr out of the timed-out result: a
          // gateway timeout page can carry provider tokens. The redacted tail
          // still reaches the run log through emitAdapterFailureLog below.
          errorMeta: {
            adapterSessionId: runtimeSessionId ?? runtime.sessionId ?? null,
            // Present only when the run timed out and the process outlived
            // every signal we could send it, so an operator reading the run
            // sees the process is still out there rather than assuming the
            // timeout stopped it.
            ...(attempt.proc.orphanedProcess
              ? { orphanedProcess: attempt.proc.orphanedProcess }
              : {}),
          },
          finishReason: attempt.parsed.finalStepReason,
          usageComplete: false,
          usage,
          usageBasis: "per_run",
          sessionId: resolvedSessionId,
          sessionParams: resolvedSessionParams,
          sessionDisplayId: resolvedSessionId,
          provider: parseModelProvider(model || null),
          biller: resolveOpenCodeBiller(accountingEnv, parseModelProvider(model || null)),
          model,
          billingType: apiKeyBillingType(parseModelProvider(model || null), accountingEnv),
          costUsd,
          costStatus,
          resultJson: { adapterExecutionTimeout },
          clearSession: Boolean(clearSessionOnMissingSession && !attempt.parsed.sessionId),
        };
        await emitAdapterFailureLog({
          errorCode: result.errorCode,
          errorMeta: { ...result.errorMeta, stderrTail: stderrTail(attempt.proc.stderr) },
        });
        return result;
      }

      const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
      const fallbackErrorMessage =
        effectiveParsedError ||
        (stderrLine
          ? `OpenCode exited with code ${synthesizedExitCode ?? -1}: ${stderrLine}`
          : `OpenCode exited with code ${synthesizedExitCode ?? -1}`);
      const modelId = model || null;

      const adapterSessionId = runtimeSessionId ?? runtime.sessionId ?? null;
      const { errorCode: classifiedErrorCode, errorMeta } = classifyOpenCodeFailure({
        exitCode: synthesizedExitCode,
        signal: attempt.proc.signal,
        parsedError: effectiveParsedError,
        stderrLine,
        adapterSessionId,
        stderr: attempt.proc.stderr,
        toolErrors: attempt.parsed.toolErrors,
      });
      if (databaseGuardTrip) {
        errorMeta.databaseGrowth = {
          databasePath: databaseGuardTrip.databasePath,
          baselineBytes: databaseGuardTrip.baselineBytes,
          observedBytes: databaseGuardTrip.observedBytes,
          growthBytes: databaseGuardTrip.growthBytes,
          limitBytes: databaseGuardTrip.limitBytes,
        };
      }

      const result: AdapterExecutionResult = {
        exitCode: synthesizedExitCode,
        signal: attempt.proc.signal,
        timedOut: false,
        finishReason: attempt.parsed.finalStepReason,
        usageComplete: attempt.proc.exitCode === 0 && !attempt.proc.signal
          && (attempt.parsed.usageComplete || costUsd != null),
        usageBasis: "per_run",
        errorMessage:
          errorMessageOverride ??
          ((synthesizedExitCode ?? 0) === 0 ? null : stripAnsi(fallbackErrorMessage)),
        errorCode: errorCode ?? classifiedErrorCode ?? attempt.proc.errorCode ?? null,
        errorMeta: Object.keys(errorMeta).length > 0 ? errorMeta : undefined,
        usage,
        sessionId: resolvedSessionId,
        sessionParams: resolvedSessionParams,
        sessionDisplayId: resolvedSessionId,
        provider: parseModelProvider(modelId),
        biller: resolveOpenCodeBiller(accountingEnv, parseModelProvider(modelId)),
        model: modelId,
        billingType: apiKeyBillingType(parseModelProvider(modelId), accountingEnv),
        costUsd,
        costStatus,
        resultJson: {
          adapterExecutionTimeout,
          stdout: attempt.proc.stdout,
          stderr: attempt.proc.stderr,
          paperclipToolCallCount: attempt.parsed.paperclipToolCallCount,
          exitCode: synthesizedExitCode,
          errorCode: errorCode ?? classifiedErrorCode ?? attempt.proc.errorCode ?? null,
          ...(Object.keys(errorMeta).length > 0 ? { errorMeta } : {}),
          ...usageResultFields,
          ...(synthesizedExitCode === 0 && !attempt.proc.signal && attempt.parsed.finalResponseText
            ? { finalResponse: { disposition: "final", text: attempt.parsed.finalResponseText } }
            : {}),
        },
        summary: attempt.parsed.summary,
        clearSession: Boolean(clearSessionOnMissingSession && !attempt.parsed.sessionId),
      };
      await emitAdapterFailureLog(result);
      return result;
    };


    // A guard-tripped attempt must never be retried: the retry would replay the
    // same runaway message and write the same bytes again. This short-circuits
    // both the unknown-session retry and the transient-statement retry loop —
    // and a runaway run plausibly emits lock errors of its own, which is exactly
    // what the latter retries on.
    const databaseGuardResult = async (
      attempt: Awaited<ReturnType<typeof runAttempt>>,
    ): Promise<AdapterExecutionResult | null> => {
      if (!databaseGuardTrip) return null;
      return toResult(
        attempt,
        false,
        "opencode_db_growth_limit",
        describeOpenCodeDatabaseGrowthTrip(databaseGuardTrip),
      );
    };

    // A transient retry replaces an attempt that may already have spent model
    // calls. Each attempt is charged only its own calls, so carrying the
    // earlier attempts' usage into the attempt that reports the run bills
    // every call exactly once. The step sums combine as one parse of both
    // attempts' streams would: a refused step leaves the usage incomplete and
    // a missing cost leaves it unpriced (null); an attempt without steps adds
    // nothing. Everything else is the later attempt's.
    type OpenCodeAttempt = Awaited<ReturnType<typeof runAttempt>>;
    const withEarlierAttemptUsage = (earlier: OpenCodeAttempt, later: OpenCodeAttempt): OpenCodeAttempt => {
      const usageReported = earlier.parsed.usageReported || later.parsed.usageReported;
      const missingUsage = earlier.parsed.missingUsage || later.parsed.missingUsage;
      const missingCost = earlier.parsed.missingCost || later.parsed.missingCost;
      const reportedCost = earlier.parsed.costUsd === null && later.parsed.costUsd === null
        ? null
        : (earlier.parsed.costUsd ?? 0) + (later.parsed.costUsd ?? 0);
      return {
        ...later,
        parsed: {
          ...later.parsed,
          usage: {
            inputTokens: earlier.parsed.usage.inputTokens + later.parsed.usage.inputTokens,
            cachedInputTokens: earlier.parsed.usage.cachedInputTokens + later.parsed.usage.cachedInputTokens,
            outputTokens: earlier.parsed.usage.outputTokens + later.parsed.usage.outputTokens,
          },
          usageReported,
          usageComplete: usageReported && !missingUsage,
          missingUsage,
          missingCost,
          costUsd: missingCost ? null : reportedCost,
        },
        usageReconciliation:
          earlier.usageReconciliation && later.usageReconciliation
            ? addOpenCodeRunUsage(earlier.usageReconciliation, later.usageReconciliation)
            : later.usageReconciliation,
      };
    };

    try {
      const initial = await runAttempt(sessionId);
      const initialGuardResult = await databaseGuardResult(initial);
      if (initialGuardResult) return initialGuardResult;
      const initialFailed =
        !initial.proc.timedOut && ((initial.proc.exitCode ?? 0) !== 0 || Boolean(initial.parsed.errorMessage));
      if (
        sessionId &&
        initialFailed &&
        isOpenCodeUnknownSessionError(initial.proc.stdout, initial.rawStderr)
      ) {
        await onLog(
          "stdout",
          `[paperclip] OpenCode session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
        );
        const retry = await runAttempt(null);
        return (await databaseGuardResult(retry)) ?? toResult(retry, true);
      }

      if (
        initialFailed &&
        !initial.proc.timedOut &&
        isOpenCodeTransientStatementError(initial.rawStderr) &&
        initial.parsed.paperclipToolCallCount === 0 &&
        initial.parsed.summary.trim() === ""
      ) {
        const backoffs = [500, 1500];
        let attempt = initial;
        for (let attemptIndex = 0; attemptIndex < backoffs.length; attemptIndex++) {
          const delay = backoffs[attemptIndex];
          await new Promise((resolve) => setTimeout(resolve, delay));
          await onLog(
            "stdout",
            `[paperclip] transient opencode statement error, retry ${attemptIndex + 1}/2 after ${delay}ms: ${firstNonEmptyLine(attempt.rawStderr)}\n`,
          );
          const retry = withEarlierAttemptUsage(attempt, await runAttempt(sessionId));
          const retryGuardResult = await databaseGuardResult(retry);
          if (retryGuardResult) return retryGuardResult;
          const retryFailed =
            !retry.proc.timedOut &&
            ((retry.proc.exitCode ?? 0) !== 0 || Boolean(retry.parsed.errorMessage));
          if (!retryFailed) {
            return toResult(retry);
          }
          const retryTransient =
            !retry.proc.timedOut &&
            isOpenCodeTransientStatementError(retry.rawStderr) &&
            retry.parsed.paperclipToolCallCount === 0 &&
            retry.parsed.summary.trim() === "";
          if (!retryTransient) {
            return toResult(retry);
          }
          attempt = retry;
        }
        return toResult(attempt, false, "opencode_statement_failed");
      }

      return toResult(initial);
    } finally {
      try {
        await providerStop.collectBeforeRestore();
      } finally {
        await Promise.all([
          paperclipBridge?.stop(),
          restoreRemoteWorkspace?.(),
          localSkillsDir ? fs.rm(path.dirname(localSkillsDir), { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
          isolatedSkillsHome ? fs.rm(isolatedSkillsHome, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
        ]);
      }
    }
  } finally {
    await preparedRuntimeConfig.cleanup();
  }
}
