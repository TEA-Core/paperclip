import { ANTIGRAVITY_SWARM_UNAVAILABLE } from "./antigravity-swarm-refusal.js";
import { CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE } from "./chat-control-recovery-stop.js";
import { PENDING_TASK_WORKSPACE_RECOVERY_HOLD_CODE } from "./execution-workspace-policy.js";
import { TRUST_PRESET_DENY_REASONS } from "./trust-preset-resolver.js";

// FORK-DIVERGENCE(e2big-wake-env): launch refused because the spawn envelope
// (argv + env) would exceed the kernel limit. Recorded on the run so recovery
// treats it as non-retryable preflight rather than a transient spawn blip.
export const SPAWN_ENVELOPE_TOO_LARGE_FAILURE_CODE = "spawn_envelope_too_large";

// Fold 2c / D12 (operator decision 2026-09-15): upstream first-strike refusals.
// A run that failed with one of these codes is structurally refused, not
// transiently failed — re-dispatching the same agent onto the same issue policy
// computes the same refusal and fails identically. Upstream blocks these on the
// FIRST failure (wake-queue isImmediateRecoverySourceBlocked ->
// sourceRequiresExplicitRecovery); the fork does the same in
// releaseIssueExecutionAndPromote (isNonRetryablePreflightFailedRun).
//
// This set lives in a leaf module (not heartbeat.ts) because recovery/service.ts
// must read it too, and heartbeat.ts imports recovery/service.ts — importing
// heartbeat from recovery would close an import cycle. heartbeat.ts re-exports
// nothing; both modules import from here.
export const NON_RETRYABLE_PREFLIGHT_FAILURE_CODES = new Set<string>([
  // Upstream #17509 (d0c8f0b090): a project access denial is a structural refusal too.
  "project_access_denied",
  "permission_denied",
  "github_repo_not_accessible",
  "github_auth_required",
  "codex_auth_required",
  "ephemeral_execution_configuration_required",
  "task_workspace_binding_unavailable",
  "plugin_workspace_owner_mismatch",
  "low_trust_isolation_unavailable",
  "low_trust_requires_isolated_workspace",
  "low_trust_boundary_mismatch",
  "low_trust_requires_sandbox_environment",
  "low_trust_runtime_services_denied",
  "missing_low_trust_boundary_scope",
  "binding_not_allowed",
  ...TRUST_PRESET_DENY_REASONS,
  "chat_failed_run_retry_not_authorized",
  CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
  PENDING_TASK_WORKSPACE_RECOVERY_HOLD_CODE,
  SPAWN_ENVELOPE_TOO_LARGE_FAILURE_CODE,
  ANTIGRAVITY_SWARM_UNAVAILABLE,
]);

export function isNonRetryablePreflightFailureCode(
  errorCode: string | null | undefined,
): boolean {
  return errorCode != null && NON_RETRYABLE_PREFLIGHT_FAILURE_CODES.has(errorCode);
}
