import { CHAT_PROVIDERS } from "../types/chat-channels.js";
import { taskWorkspaceSelectionSchema } from "./task-workspace.js";
import { z } from "zod";
import { maxStringLength } from "./text.js";
import { ISSUE_CHAT_BOOTSTRAP_MAX_IDS, ISSUE_DOCUMENT_BATCH_MAX_IDS, ISSUE_SUMMARIES_MAX_IDS } from "../constants.js";
import { normalizeIssueIdentifier } from "../issue-references.js";

import {
  ISSUE_APPROVAL_AUTHORITIES,
  ISSUE_EXECUTION_DECISION_OUTCOMES,
  ISSUE_EXECUTION_MONITOR_CLEAR_REASONS,
  ISSUE_EXECUTION_MONITOR_KINDS,
  ISSUE_EXECUTION_MONITOR_RECOVERY_POLICIES,
  ISSUE_EXECUTION_MONITOR_STATE_STATUSES,
  ISSUE_EXECUTION_POLICY_MODES,
  ISSUE_EXECUTION_STAGE_TYPES,
  ISSUE_EXECUTION_STATE_STATUSES,
  ISSUE_COMMENT_AUTHOR_TYPES,
  ISSUE_COMMENT_METADATA_ROW_TYPES,
  ISSUE_COMMENT_PRESENTATION_KINDS,
  ISSUE_COMMENT_PRESENTATION_TONES,
  ISSUE_COMMENT_PRESENTATION_DENSITIES,
  ISSUE_HARNESS_KINDS,
  ISSUE_MONITOR_SCHEDULED_BY,
  ISSUE_PARENT_LINK_KINDS,
  ISSUE_PRIORITIES,
  ISSUE_RECOVERY_ACTION_KINDS,
  ISSUE_RECOVERY_ACTION_OUTCOMES,
  ISSUE_RECOVERY_ACTION_OWNER_TYPES,
  ISSUE_RECOVERY_ACTION_STATUSES,
  ISSUE_REVIEW_POLICIES,
  ISSUE_DELIVERY_REQUIREMENTS,
  ISSUE_SCOPES,
  ISSUE_WORK_MODES,
  clampIssueRequestDepth,
  ISSUE_STATUSES,
  ISSUE_THREAD_INTERACTION_CONTINUATION_POLICIES,
  ISSUE_THREAD_INTERACTION_CANONICAL_RESOLVER_POLICIES,
  ISSUE_THREAD_INTERACTION_EFFECTIVE_RESOLVER_POLICY_SOURCES,
  ISSUE_THREAD_INTERACTION_KINDS,
  ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES,
  ISSUE_THREAD_INTERACTION_RESOLVER_POLICY_PROVENANCES,
  ISSUE_THREAD_INTERACTION_STATUSES,
  ISSUE_WATCHDOG_DISCOVERY_KINDS,
  REQUEST_CHECKBOX_CONFIRMATION_OPTION_LIMIT,
  REQUEST_ITEM_VERDICTS_ITEM_LIMIT,
  REQUEST_DECISION_VIEW_MAX_HTML_BYTES,
  REQUEST_DECISION_VIEW_MAX_DATA_BYTES,
  REQUEST_DECISION_VIEW_MAX_MEDIA_COUNT,
  REQUEST_DECISION_VIEW_MAX_MEDIA_VALUE_BYTES,
  REQUEST_DECISION_VIEW_MAX_TOTAL_MEDIA_BYTES,
  REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES,
  REQUEST_DECISION_VIEW_MAX_SUMMARY_CHARS,
  REQUEST_DECISION_VIEW_MIN_HEIGHT,
  REQUEST_DECISION_VIEW_MAX_HEIGHT,
} from "../constants.js";
import { commentBodyTextSchema, multilineTextSchema } from "./text.js";
import {
  lowTrustReviewPresetPolicySchema,
  trustAuthorizationPolicySchema,
} from "./trust-policy.js";
import { objectWithoutDefaults } from "./partial.js";
import { questionSetToAskUserQuestionsPayload } from "../question-set.js";
import {
  kvLabelValueSchema,
  writableKvLabelKeySchema,
} from "../headless/labels.js";
import { resolveLabelColorHex } from "../unified-labels.js";
import {
  SCHEMA_REF_REGEX,
  normalizeChannelPath,
} from "../headless/pure.js";
import { schemaBlockSchema } from "../headless/schemas.js";

export const issueSummariesQuerySchema = z.object({
  navigation: z.literal("true").optional(),
  ids: z.string().transform((value) => value.split(",").map((id) => id.trim().toLowerCase()))
    .pipe(z.array(z.string().guid()).min(1).max(ISSUE_SUMMARIES_MAX_IDS))
    .transform((ids) => [...new Set(ids)]),
}).strict();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_ISSUE_KV_LABELS = 64;
export const MAX_ISSUE_SCHEMA_BLOCKS = 32;

export const issueKvLabelsSchema = z
  .record(writableKvLabelKeySchema, kvLabelValueSchema)
  .refine((labels) => Object.keys(labels).length <= MAX_ISSUE_KV_LABELS, {
    message: `kvLabels may contain at most ${MAX_ISSUE_KV_LABELS} entries`,
  });

export const issueKvLabelsPatchSchema = z
  .record(writableKvLabelKeySchema, kvLabelValueSchema.nullable())
  .refine(
    (labels) =>
      Object.keys(labels).length <= MAX_ISSUE_KV_LABELS * 2 &&
      Object.values(labels).filter((value) => value !== null).length <=
        MAX_ISSUE_KV_LABELS,
    {
      message: `kvLabels may contain at most ${MAX_ISSUE_KV_LABELS} non-null entries`,
    },
  );

export const issueResultSchemaRefSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    SCHEMA_REF_REGEX,
    "resultSchemaRef must match <name>@<positive-integer> (e.g. finding@1)",
  );

function isValidIssueChannelInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 140) return false;
  if (UUID_RE.test(trimmed)) return true;
  try {
    normalizeChannelPath(trimmed, { allowSubtreePrefix: false });
    return true;
  } catch {
    return false;
  }
}

export const issueChannelInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(140)
  .refine(isValidIssueChannelInput, {
    message:
      "channel must be a channel UUID or path like 'build/auth' or '#build/auth'",
  });

export const issueSchemaBlocksSchema = z
  .array(schemaBlockSchema)
  .max(MAX_ISSUE_SCHEMA_BLOCKS);

/** A task reference as the UI routes use it: a UUID or an identifier such as `ABC-12`. */
function normalizeIssueRef(value: string): string | null {
  const trimmed = value.trim();
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();
  return normalizeIssueIdentifier(trimmed);
}

export const issueChatBootstrapQuerySchema = z.object({
  ids: z.string()
    .transform((value, ctx) => {
      const refs = value.split(",").filter((ref) => ref.trim()).map(normalizeIssueRef);
      if (refs.some((ref) => ref === null)) {
        ctx.addIssue({ code: "custom", message: "Each id must be a task UUID or identifier" });
        return z.NEVER;
      }
      return [...new Set(refs as string[])];
    })
    .pipe(z.array(z.string()).min(1).max(ISSUE_CHAT_BOOTSTRAP_MAX_IDS)),
}).strict();

export const issueBlockedInboxStateSchema = z.enum([
  "needs_attention",
  "awaiting_decision",
  "external_wait",
  "recovery_open",
  "missing_disposition",
]);

export const issueBlockedInboxSeveritySchema = z.enum([
  "critical",
  "high",
  "medium",
  "low",
]);

export const issueBlockedInboxReasonSchema = z.enum([
  "blocked_by_unassigned_issue",
  "blocked_by_assigned_backlog_issue",
  "blocked_by_uninvokable_assignee",
  "blocked_by_cancelled_issue",
  "blocked_chain_stalled",
  "invalid_review_participant",
  "in_review_without_action_path",
  "missing_successful_run_disposition",
  "pending_board_decision",
  "pending_user_decision",
  "external_owner_action",
  "open_recovery_issue",
]);

export const issueBlockedInboxIssueRefSchema = z
  .object({
    id: z.string().guid(),
    identifier: z.string().nullable(),
    title: z.string(),
    status: z.enum(ISSUE_STATUSES),
    priority: z.enum(ISSUE_PRIORITIES),
    assigneeAgentId: z.string().guid().nullable(),
    assigneeUserId: z.string().nullable(),
  })
  .strict();

export const issueBlockedInboxAttentionSchema = z
  .object({
    kind: z.literal("blocked"),
    state: issueBlockedInboxStateSchema,
    reason: issueBlockedInboxReasonSchema,
    severity: issueBlockedInboxSeveritySchema,
    stoppedSinceAt: z.string().datetime().nullable(),
    owner: z
      .object({
        type: z.enum(["agent", "user", "board", "external", "unknown"]),
        agentId: z.string().guid().nullable(),
        userId: z.string().nullable(),
        label: z.string().nullable(),
      })
      .strict(),
    action: z
      .object({
        label: z.string().trim().min(1),
        detail: z.string().nullable(),
      })
      .strict(),
    sourceIssue: issueBlockedInboxIssueRefSchema.nullable(),
    leafIssue: issueBlockedInboxIssueRefSchema.nullable(),
    recoveryIssue: issueBlockedInboxIssueRefSchema.nullable(),
    approvalId: z.string().guid().nullable(),
    interactionId: z.string().guid().nullable(),
    sampleIssueIdentifier: z.string().nullable(),
    redaction: z
      .object({
        externalDetailsRedacted: z.boolean(),
        secretFieldsOmitted: z.literal(true),
      })
      .strict(),
  })
  .strict();

export const ISSUE_EXECUTION_WORKSPACE_PREFERENCES = [
  "inherit",
  "shared_workspace",
  "isolated_workspace",
  "operator_branch",
  "reuse_existing",
  "agent_default",
] as const;

// Mirrors git check-ref-format for a single branch name. The runtime verifies
// the branch actually exists before attaching, so this only rejects values
// that could never be a branch (path escapes, option injection, ref syntax).
export function isValidExistingBranchName(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.startsWith("."))
    return false;
  if (value.endsWith("/") || value.endsWith(".") || value.endsWith(".lock"))
    return false;
  if (
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value.includes("/.")
  )
    return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(value)) return false;
  return true;
}

const executionWorkspaceStrategySchema = z
  .object({
    type: z
      .enum([
        "project_primary",
        "git_worktree",
        "adapter_managed",
        "cloud_sandbox",
      ])
      .optional(),
    baseRef: z.string().optional().nullable(),
    branchTemplate: z.string().optional().nullable(),
    existingBranch: z
      .string()
      .trim()
      .refine(isValidExistingBranchName, {
        message: "existingBranch must be a valid git branch name",
      })
      .optional()
      .nullable(),
    worktreeParentDir: z.string().optional().nullable(),
    provisionCommand: z.string().optional().nullable(),
    runtimeProvisionCommand: z.string().optional().nullable(),
    teardownCommand: z.string().optional().nullable(),
  })
  .strict()
  .superRefine((strategy, ctx) => {
    if (!strategy.existingBranch) return;
    if (strategy.type !== "git_worktree") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["existingBranch"],
        message:
          'existingBranch requires workspaceStrategy.type "git_worktree"',
      });
    }
    if (strategy.branchTemplate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["existingBranch"],
        message: "existingBranch and branchTemplate are mutually exclusive",
      });
    }
  });

const ipv4CidrPattern =
  /^(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\/(?:3[0-2]|[12]?\d)$/;
const protectedTaskEgressCidrs = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "224.0.0.0/4",
] as const;

function ipv4CidrRange(cidr: string): [number, number] | null {
  if (!ipv4CidrPattern.test(cidr)) return null;
  const [address, prefixText] = cidr.split("/");
  const addressValue = address
    .split(".")
    .reduce((value, octet) => value * 256 + Number(octet), 0);
  const prefix = Number(prefixText);
  const blockSize = 2 ** (32 - prefix);
  const start = Math.floor(addressValue / blockSize) * blockSize;
  return [start, start + blockSize - 1];
}

function isAllowedTaskEgressCidr(cidr: string): boolean {
  const range = ipv4CidrRange(cidr);
  if (!range) return false;
  return protectedTaskEgressCidrs.every((protectedCidr) => {
    const protectedRange = ipv4CidrRange(protectedCidr);
    return (
      protectedRange !== null &&
      (range[1] < protectedRange[0] || range[0] > protectedRange[1])
    );
  });
}

export const issueExecutionWorkspaceSettingsSchema = z
  .object({
    mode: z.enum(ISSUE_EXECUTION_WORKSPACE_PREFERENCES).optional(),
    sharedWorkspaceConcurrency: z
      .enum(["auto", "serialize", "allow"])
      .optional(),
    environmentId: z.string().guid().optional().nullable(),
    workspaceStrategy: executionWorkspaceStrategySchema.optional().nullable(),
    workspaceRuntime: z.record(z.string(), z.unknown()).optional().nullable(),
    networkEgress: z
      .object({
        allowFqdns: z
          .array(
            z
              .string()
              .trim()
              .toLowerCase()
              .regex(
                /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
                "Network egress FQDNs must be hostnames without a URL scheme or path",
              )
              .max(253),
          )
          .max(100)
          .optional(),
        allowCidrs: z
          .array(
            z
              .string()
              .trim()
              .regex(
                ipv4CidrPattern,
                "Invalid IPv4 CIDR (must use octets 0-255 and prefix 0-32)",
              )
              .max(64)
              .refine(
                isAllowedTaskEgressCidr,
                "Task-scoped network egress CIDRs cannot overlap private, loopback, link-local, CGNAT, or multicast ranges",
              ),
          )
          .max(100)
          .optional(),
      })
      .strict()
      .optional()
      .nullable(),
  })
  .strict()
  .superRefine((settings, ctx) => {
    if (
      settings.workspaceStrategy?.existingBranch &&
      settings.mode !== "isolated_workspace"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["workspaceStrategy", "existingBranch"],
        message: 'existingBranch requires mode "isolated_workspace"',
      });
    }
  });

export const issueAssigneeAdapterOverridesSchema = z
  .object({
    adapterConfig: z.record(z.string(), z.unknown())
      .refine(config => !Object.prototype.hasOwnProperty.call(config, "homeMode"), "homeMode must be set by an operator on the agent, not on a task")
      .refine(config => !config.env || typeof config.env !== "object" || !Object.keys(config.env).some(key => key.toUpperCase() === "PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME"), "Prepared harness homes must be provisioned by the execution environment, not on a task")
      .refine(config => !config.env || typeof config.env !== "object" || !Object.keys(config.env).some(key => ["BASH_ENV", "ZDOTDIR", "GH_CONFIG_DIR", "PAPERCLIP_GITHUB_LAUNCHER_DIR"].includes(key.toUpperCase())), "Managed shell helpers must be provisioned by the execution environment, not on a task")
      .optional(),
    useProjectWorkspace: z.boolean().optional(),
  })
  .strict();

const issueExecutionStagePrincipalBaseSchema = z.object({
  type: z.enum(["agent", "user"]),
  agentId: z.string().guid().optional().nullable(),
  userId: z.string().optional().nullable(),
});

export const issueExecutionStagePrincipalSchema =
  issueExecutionStagePrincipalBaseSchema.strict().superRefine((value, ctx) => {
    if (value.type === "agent") {
      if (!value.agentId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Agent participants require agentId",
          path: ["agentId"],
        });
      }
      if (value.userId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Agent participants cannot set userId",
          path: ["userId"],
        });
      }
      return;
    }
    if (!value.userId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "User participants require userId",
        path: ["userId"],
      });
    }
    if (value.agentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "User participants cannot set agentId",
        path: ["agentId"],
      });
    }
  });

export const issueExecutionStageParticipantSchema =
  issueExecutionStagePrincipalBaseSchema
    .extend({
      id: z.string().guid().optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.type === "agent") {
        if (!value.agentId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Agent participants require agentId",
            path: ["agentId"],
          });
        }
        if (value.userId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Agent participants cannot set userId",
            path: ["userId"],
          });
        }
        return;
      }
      if (!value.userId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "User participants require userId",
          path: ["userId"],
        });
      }
      if (value.agentId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "User participants cannot set agentId",
          path: ["agentId"],
        });
      }
    });

/**
 * The principal recorded on execution *state* (`currentParticipant`,
 * `returnAssignee`), as opposed to the one accepted on execution *policy*.
 *
 * State principals are copied straight off a policy stage's participant list, so
 * they carry that participant's `id`. Before SUP-12029/SUP-12041 made these
 * schemas strict that extra key was silently tolerated on the way in and has been
 * persisted into `issues.execution_state` ever since; rejecting it now makes
 * `parseIssueExecutionState` return null for the row and the issue silently loses
 * its place in the review chain. Unknown keys are still rejected — this permits
 * exactly the one key the writer has always produced.
 */
export const issueExecutionStatePrincipalSchema = issueExecutionStageParticipantSchema;

export const issueExecutionStageSchema = z.object({
  id: z.string().guid().optional(),
  type: z.enum(ISSUE_EXECUTION_STAGE_TYPES),
  phase: z.enum(["pre_merge", "post_merge"]).optional().default("pre_merge"),
  approvalsNeeded: z.literal(1).optional().default(1),
  participants: z.array(issueExecutionStageParticipantSchema).default([]),
}).strict();

export const issueExecutionMonitorPolicySchema = z.object({
  nextCheckAt: z.string().datetime(),
  notes: z.string().max(500).optional().nullable().default(null),
  scheduledBy: z
    .enum(ISSUE_MONITOR_SCHEDULED_BY)
    .optional()
    .default("assignee"),
  kind: z
    .enum(ISSUE_EXECUTION_MONITOR_KINDS)
    .optional()
    .nullable()
    .default(null),
  serviceName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .nullable()
    .default(null),
  externalRef: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .nullable()
    .default(null),
  timeoutAt: z.string().datetime().optional().nullable().default(null),
  maxAttempts: z
    .number()
    .int()
    .positive()
    .max(100)
    .optional()
    .nullable()
    .default(null),
  recoveryPolicy: z
    .enum(ISSUE_EXECUTION_MONITOR_RECOVERY_POLICIES)
    .optional()
    .nullable()
    .default(null),
}).strict();

const GIT_COMMIT_SHA_DIGITS = "(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})";

/**
 * A full git commit sha: 40 hex digits (SHA-1) or 64 (SHA-256), either case,
 * surrounding whitespace trimmed. The delivered head recorded on
 * `deliveryIdentity.headSha` must be one, so the R20 same-head stall signal can
 * never be forged with an arbitrary string.
 */
export const gitCommitShaSchema = z
  .string()
  .trim()
  .regex(new RegExp(`^${GIT_COMMIT_SHA_DIGITS}$`), "must be a full git commit sha (40 or 64 hex digits)");

/**
 * The same rule as a wire pattern for API documentation: a pattern cannot
 * trim, so it admits the surrounding whitespace `gitCommitShaSchema` trims
 * away, and it spells out both hex cases instead of relying on a regex flag.
 */
export const GIT_COMMIT_SHA_WIRE_PATTERN = new RegExp(`^\\s*${GIT_COMMIT_SHA_DIGITS}\\s*$`);

/**
 * SUP-25193: board-attached landing proof (`POST /issues/:id/landing-proof`).
 * Names one merged pull request in the card's project repository and at least
 * one of its commits; the server verifies every field against GitHub.
 */
export const attachIssueLandingProofSchema = z.object({
  owner: z.string().trim().min(1),
  repo: z.string().trim().min(1),
  pullRequestNumber: z.number().int().positive(),
  mergeCommitSha: gitCommitShaSchema.optional(),
  headSha: gitCommitShaSchema.optional(),
  reason: z.string().trim().min(1).max(2000),
}).strict().refine(
  (body) => body.mergeCommitSha !== undefined || body.headSha !== undefined,
  { message: "mergeCommitSha or headSha is required", path: ["mergeCommitSha"] },
);
export type AttachIssueLandingProof = z.infer<typeof attachIssueLandingProofSchema>;

// R20: bounds only. The cross-field rule (afterRounds within the resolved
// round ceiling) needs the server's default ceiling, so it is enforced where
// every policy write normalizes: normalizeIssueExecutionPolicy.
export const issueExecutionStallEscalationPolicySchema = z.object({
  afterRounds: z.number().int().positive().max(50),
  toAgentId: z.string().trim().uuid(),
}).strict();

export const requiredQualityReviewSchema = z.object({
  version: z.literal(1),
  deliverables: z.array(z.object({
    key: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
    label: z.string().trim().min(1).max(120),
  }).strict()).min(1).max(10),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.deliverables.map(item => item.key)).size !== value.deliverables.length)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Quality review deliverable keys must be unique", path: ["deliverables"] });
});

export const issueExecutionPolicySchema = z.object({
  requiredQualityReview: requiredQualityReviewSchema.optional(),
  mode: z.enum(ISSUE_EXECUTION_POLICY_MODES).optional().default("normal"),
  commentRequired: z.boolean().optional().default(true),
  stages: z.array(issueExecutionStageSchema).default([]),
  approvalAuthority: z.enum(ISSUE_APPROVAL_AUTHORITIES).optional(),
  returnAssigneeAgentId: z.string().trim().uuid().optional().nullable(),
  // Optional PR-base override for delivery (read first by deliver.sh Phase 2c).
  // A stacked carrier-child bases its PR on this ref instead of the repository
  // default branch. Reuses the existing branch-name refinement so it rejects the
  // same path-escape / ref-syntax values `existingBranch` rejects.
  baseRef: z.string().trim().refine(isValidExistingBranchName, {
    message: "baseRef must be a valid git branch name",
  }).optional().nullable(),
  monitor: issueExecutionMonitorPolicySchema.optional().nullable(),
  reviewPreset: lowTrustReviewPresetPolicySchema.optional(),
  authorizationPolicy: trustAuthorizationPolicySchema.optional(),
  maxReviewRounds: z
    .number()
    .int()
    .positive()
    .max(50)
    .optional()
    .nullable()
    .default(null),
  stallEscalation: issueExecutionStallEscalationPolicySchema.optional().nullable(),
}).strict();

export const issueExecutionMonitorStateSchema = z.object({
  status: z.enum(ISSUE_EXECUTION_MONITOR_STATE_STATUSES),
  nextCheckAt: z.string().datetime().nullable(),
  lastTriggeredAt: z.string().datetime().nullable(),
  attemptCount: z.number().int().nonnegative().default(0),
  notes: z.string().max(500).nullable(),
  scheduledBy: z.enum(ISSUE_MONITOR_SCHEDULED_BY).nullable(),
  kind: z
    .enum(ISSUE_EXECUTION_MONITOR_KINDS)
    .nullable()
    .optional()
    .default(null),
  serviceName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .nullable()
    .optional()
    .default(null),
  externalRef: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .nullable()
    .optional()
    .default(null),
  timeoutAt: z.string().datetime().nullable().optional().default(null),
  maxAttempts: z
    .number()
    .int()
    .positive()
    .max(100)
    .nullable()
    .optional()
    .default(null),
  recoveryPolicy: z
    .enum(ISSUE_EXECUTION_MONITOR_RECOVERY_POLICIES)
    .nullable()
    .optional()
    .default(null),
  // Optional without a default: states that never recovered stay byte-identical.
  exhaustionRecoveredAt: z.string().datetime().nullable().optional(),
  clearedAt: z.string().datetime().nullable(),
  clearReason: z.enum(ISSUE_EXECUTION_MONITOR_CLEAR_REASONS).nullable(),
});

export const issueReviewRequestSchema = z
  .object({
    instructions: z.string().trim().min(1).max(20000),
  })
  .strict();

export const issueExecutionStateSchema = z.object({
  status: z.enum(ISSUE_EXECUTION_STATE_STATUSES),
  currentStageId: z.string().guid().nullable(),
  currentStageAttemptId: z.string().guid().nullable().optional(),
  currentStageIndex: z.number().int().nonnegative().nullable(),
  currentStageType: z.enum(ISSUE_EXECUTION_STAGE_TYPES).nullable(),
  currentParticipant: issueExecutionStatePrincipalSchema.nullable(),
  returnAssignee: issueExecutionStatePrincipalSchema.nullable(),
  /**
   * The assignee of record at the moment the issue was delivered to
   * `in_review` — i.e. the principal that authored the diff. Recorded
   * distinctly from `currentParticipant`/the issue assignee (which becomes
   * the review participant at delivery) and from `returnAssignee` (the
   * bounce target). Without it, an external-lane hand-PATCH delivery records
   * participant == assignee, the cold-read shape of a self-approved stage
   * (SUP-13899).
   */
  deliveryAuthor: issueExecutionStatePrincipalSchema.nullable().optional().default(null),
  /**
   * The engine's record of who seated `currentParticipant` (SUP-24563).
   * Written only by the execution-policy engine; no route accepts an
   * execution state, the plugin host refuses one on issue create, and a
   * plugin issue update never writes it.
   */
  participantSeat: z
    .object({
      participant: issueExecutionStatePrincipalSchema,
      seatedBy: issueExecutionStatePrincipalSchema.nullable(),
    })
    .strict()
    .nullable()
    .optional(),
  reviewRequest: issueReviewRequestSchema.nullable().optional().default(null),
  completedStageIds: z.array(z.string().guid()).default([]),
  skippedStageIds: z.array(z.string().guid()).optional().default([]),
  lastDecisionId: z.string().guid().nullable(),
  lastDecisionOutcome: z.enum(ISSUE_EXECUTION_DECISION_OUTCOMES).nullable(),
  monitor: issueExecutionMonitorStateSchema.optional().nullable(),
  changesRequestedCount: z.number().int().nonnegative().optional().default(0),
  pendingSince: z.string().nullable().optional(),
  completedStageRounds: z.record(z.string(), z.string()).optional(),
  // R20 review-stall bookkeeping, written only by the server. The head keys
  // accept any string so an odd stored value never makes the state
  // unparseable; the stall trigger ignores a value that is not a full git sha.
  // `stallHandoff` is validated: only the engine writes it.
  deliveredHeadSha: z.string().nullable().optional(),
  bouncedHeadSha: z.string().nullable().optional(),
  stallHandoff: z.object({
    stageId: z.string().guid(),
    arbiterAgentId: z.string().guid(),
    fromParticipant: issueExecutionStatePrincipalSchema.nullable(),
    changesRequestedCount: z.number().int().nonnegative(),
    signals: z.array(z.enum(["same_head_rebounced", "code_acceptable"])),
    handedOffAt: z.string(),
  }).nullable().optional(),
  /**
   * Out-of-band publish record written by merge-arming / the approval-status
   * reconciler via jsonb_set (SUP-16977). Enumerated, not modeled: consumers
   * read the raw jsonb column and cast, so the schema must preserve the key
   * without owning its shape. An enumerated `z.unknown()` member — NOT a
   * catchall — keeps typo-checking on every other key of the ladder intact.
   */
  approvalStatus: z.unknown().optional(),
  /**
   * Out-of-band delivery provenance block stamped by `deliver.sh` (Phase 7b)
   * and preserved across whole-object round-trips (SUP-18038). Enumerated,
   * not modeled: consumers read the raw jsonb column and cast, so the schema
   * must preserve the key without owning its shape. An enumerated `z.unknown()`
   * member — NOT a catchall — keeps typo-checking on every other key of the
   * ladder intact.
   */
  delivery: z.unknown().optional(),
  deliveredByAgentIds: z.array(z.string().guid()).optional(),
  // Preserve the untrusted claim, without admitting other unknown state keys.
  childCarrierClaim: z.unknown().optional(),
});

export const issueRecoveryActionReadModelSchema = z.object({
  id: z.string().guid(),
  companyId: z.string().guid(),
  sourceIssueId: z.string().guid(),
  recoveryIssueId: z.string().guid().nullable(),
  kind: z.enum(ISSUE_RECOVERY_ACTION_KINDS),
  status: z.enum(ISSUE_RECOVERY_ACTION_STATUSES),
  ownerType: z.enum(ISSUE_RECOVERY_ACTION_OWNER_TYPES),
  ownerAgentId: z.string().guid().nullable(),
  ownerUserId: z.string().nullable(),
  previousOwnerAgentId: z.string().guid().nullable(),
  returnOwnerAgentId: z.string().guid().nullable(),
  cause: z.string().min(1),
  fingerprint: z.string().min(1),
  evidence: z.record(z.string(), z.unknown()),
  nextAction: z.string().min(1),
  wakePolicy: z.record(z.string(), z.unknown()).nullable(),
  monitorPolicy: z.record(z.string(), z.unknown()).nullable(),
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive().nullable(),
  timeoutAt: z.union([z.date(), z.string().datetime()]).nullable(),
  lastAttemptAt: z.union([z.date(), z.string().datetime()]).nullable(),
  outcome: z.enum(ISSUE_RECOVERY_ACTION_OUTCOMES).nullable(),
  resolutionNote: z.string().nullable(),
  resolvedAt: z.union([z.date(), z.string().datetime()]).nullable(),
  createdAt: z.union([z.date(), z.string().datetime()]),
  updatedAt: z.union([z.date(), z.string().datetime()]),
});

export type IssueRecoveryActionReadModel = z.infer<
  typeof issueRecoveryActionReadModelSchema
>;

const RESOLVE_ISSUE_RECOVERY_ACTION_OUTCOMES = [
  "restored",
  "false_positive",
  "blocked",
  "cancelled",
] as const;

export const resumeWorkspaceFinalizationSchema = z.object({
  actionId: z.string().guid(),
  runId: z.string().guid(),
  ownerToken: z.string().guid(),
  controllerAndCopybackStopped: z.literal(true),
  stopEvidence: z.string().trim().min(20).max(12000),
}).strict();

/** Board attestation that a native run's previous server stopped, for a
 * controller row an ephemeral server cannot judge by PID. */
export const confirmNativeControllerStoppedSchema = z.object({
  actionId: z.string().guid(),
  runId: z.string().guid(),
  stopEvidence: z.string().trim().min(20).max(12000),
}).strict();

export const confirmRunStoppedSchema = z.object({
  runId: z.string().guid(),
  stopEvidence: z.string().trim().min(20).max(12000),
}).strict();

/** Board attestation that the owner of a record Paperclip cannot judge (saved
 * before owners were recorded) has stopped, so recovery may settle the record. */
export const confirmOwnerGoneSchema = z.object({
  actionId: z.string().guid(),
  recordId: z.string().guid(),
  stopEvidence: z.string().trim().min(20).max(12000),
  /** The record version the board saw (`evidence.recordUpdatedAt`); required when the request names one. */
  recordVersion: z.string().datetime({ offset: true }).optional(),
}).strict();

export const retryWorkspaceExportSchema = z.object({
  actionId: z.string().guid(),
  runId: z.string().guid(),
  repairNote: z.string().trim().min(20).max(12000),
}).strict();

export const taskRetrySchema = z.object({
  idempotencyKey: z.string().guid(),
  observedRunId: z.string().guid().nullable(),
  retryAction: z.literal("move_forward").optional(),
}).strict();

export const recoverWorkspaceSchema = z.object({
  actionId: z.string().guid(),
  runId: z.string().guid(),
  idempotencyKey: z.string().guid(),
}).strict();

export const reconstructWorkspaceSchema = z.object({
  actionId: z.string().guid(),
  runId: z.string().guid(),
  expectedStatusVersion: z.number().int().nonnegative(),
  attachmentIds: z.array(z.string().guid()).min(1).max(20).refine(ids => new Set(ids).size === ids.length),
  missingWork: z.string().trim().min(20).max(12000),
  actionOutcome: z.enum(["completed", "not_performed", "mixed"]),
  outcomeEvidence: z.string().trim().min(20).max(12000),
  acknowledgeLostWork: z.literal(true),
}).strict();

export const resolveIssueRecoveryActionSchema = z
  .object({
    workspaceBaseRef: z.object({
      requestedRef: z.string().trim().min(1).max(1024),
      branch: z.string().trim().refine(isValidExistingBranchName, { message: "Choose a valid Git branch name" }),
    }).strict().optional(),
    executionReconciliation: z
      .object({
        runId: z.string().guid(),
        providerStopped: z.literal(true),
        controllerStopped: z.literal(true).optional(),
        controllerAuthorityDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
        actionOutcome: z.enum(["completed", "not_performed", "mixed"]),
        outcomeEvidence: z.string().trim().min(20).max(12000),
        workspaceRepairEvidence: z.string().trim().min(20).max(12000).optional(),
      })
      .strict()
      .optional(),
    actionId: z.string().guid().optional(),
    outcome: z.enum(RESOLVE_ISSUE_RECOVERY_ACTION_OUTCOMES),
    // Base enum mirrors ISSUE_STATUSES so every live status is expressible as a
    // sourceIssueStatus; the per-outcome matrix below then narrows which statuses
    // each verdict may set. Hardcoding the list here is what let `in_progress` and
    // `backlog` — live statuses the shipped `undispatchable_assignee` and
    // `stillborn_assigned_backlog` detectors mint on — fall out of the resolve
    // matrix, leaving a recovery action on such a card with no disposition that
    // left it truthful (SUP-15486, repeating SUP-13874 / SUP-14035).
    sourceIssueStatus: z.enum(ISSUE_STATUSES),
    resolutionNote: multilineTextSchema.optional().nullable(),
    // SUP-21910: the resolve door can land a card on `done` (owner_completed),
    // so it accepts the same structured done-tier declaration the PATCH close
    // door accepts. The route renders it into the resolution note and runs the
    // shared done-transition guard on it before writing the terminal status.
    doneTier: z.lazy(() => doneTierDeclarationSchema).nullish(),
    // SUP-21910: same sanctioned no-deliverable-head escape hatch the PATCH
    // close door accepts, so a board operator can still land a done restore on
    // a card with no deliverable head once the shared guard governs this door.
    doneTransitionOverride: z
      .object({
        disposition: z.string().min(1),
        reason: z.string().optional(),
      })
      .nullish(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.workspaceBaseRef && (!value.actionId || value.outcome !== "restored" || value.sourceIssueStatus !== "todo" || value.executionReconciliation)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workspaceBaseRef"], message: "Branch repair must retry the exact recovery action" });
    }
    const reconciliation = value.executionReconciliation;
    const controllerContainment = reconciliation?.controllerStopped !== undefined
      || reconciliation?.controllerAuthorityDigest !== undefined;
    if (controllerContainment && (!value.actionId || value.outcome !== "restored"
      || reconciliation?.controllerStopped !== true || !reconciliation?.controllerAuthorityDigest)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["executionReconciliation"],
        message: "Controller containment requires the exact recovery action, both stop confirmations, and its authority digest" });
      return;
    }
    if (value.outcome === "restored") {
      // A retained-source repair records evidence without changing task state.
      // The route verifies the exact server-owned source and unchanged status.
      if (value.executionReconciliation?.workspaceRepairEvidence || controllerContainment) return;
      // `restored` is deliberately NOT widened to in_progress/backlog (SUP-15486):
      // the route's corrective machinery (safe hand-back gate + re-dispatch wakeup)
      // is wired only to todo/done/in_review, and there is no "restore a card to
      // in_progress" or "to backlog" semantics the route can act on — re-dispatch
      // fires only on todo, and backlog has no dispatch-from-this-route path. A bogus
      // alert on a live in_progress/backlog card is a false_positive (leave it where
      // it is), not a restore. Widen this only with matching route behaviour.
      if (
        value.sourceIssueStatus !== "todo" &&
        value.sourceIssueStatus !== "done" &&
        value.sourceIssueStatus !== "in_review"
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Restored recovery actions must move the source issue to todo, done, or in_review",
          path: ["sourceIssueStatus"],
        });
      }
      return;
    }

    if (value.outcome === "blocked") {
      if (value.sourceIssueStatus !== "blocked") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Blocked recovery actions must move the source issue to blocked",
          path: ["sourceIssueStatus"],
        });
      }
      return;
    }

    if (value.outcome === "false_positive" || value.outcome === "cancelled") {
      // A false-positive/cancelled verdict is a statement that the alert was never valid, not that
      // the work closed. `sourceIssueStatus` is applied verbatim as the card's new status, so `todo`,
      // `in_progress`, and `backlog` each leave a live card exactly where it is, and `cancelled` is an
      // honest no-op for a card that is already terminal: without these the matrix has no value that
      // both satisfies the refine and leaves such a source truthful, so a recovery action on a live
      // in_progress/backlog (or a cancelled) source issue would have no legal disposition
      // (SUP-13874 / SUP-14035 / SUP-15486). The only status that must stay off-limits is `blocked`:
      // a bogus alert must never be the thing that force-blocks a card. Board-only enforcement for
      // these outcomes lives in the route (`assertBoard`), not in this schema.
      if (value.sourceIssueStatus === "blocked") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "This recovery outcome requires a non-blocked source issue status",
          path: ["sourceIssueStatus"],
        });
      }
      return;
    }
  });

export type ResolveIssueRecoveryAction = z.infer<
  typeof resolveIssueRecoveryActionSchema
>;

const issueRequestDepthInputSchema = z
  .number()
  .int()
  .nonnegative()
  .transform((value) => clampIssueRequestDepth(value));

type IssueCreateStatusDefaultInput = {
  status?: unknown;
  assigneeAgentId?: unknown;
  assigneeUserId?: unknown;
};

export function resolveCreateIssueStatusDefault(
  input: IssueCreateStatusDefaultInput,
): {
  status: (typeof ISSUE_STATUSES)[number];
  defaulted: boolean;
  reason: "explicit" | "assigned_omitted_status" | "unassigned_omitted_status";
} {
  if (typeof input.status === "string") {
    return {
      status: input.status as (typeof ISSUE_STATUSES)[number],
      defaulted: false,
      reason: "explicit",
    };
  }

  const hasAssignee =
    (typeof input.assigneeAgentId === "string" &&
      input.assigneeAgentId.length > 0) ||
    (typeof input.assigneeUserId === "string" &&
      input.assigneeUserId.length > 0);
  return {
    status: hasAssignee ? "todo" : "backlog",
    defaulted: true,
    reason: hasAssignee
      ? "assigned_omitted_status"
      : "unassigned_omitted_status",
  };
}

function withCreateIssueStatusDefault<T extends z.ZodRawShape>(
  schema: z.ZodObject<T>,
) {
  return z.preprocess((input) => {
    if (!input || typeof input !== "object" || Array.isArray(input))
      return input;
    const raw = input as Record<string, unknown>;
    if (raw.status !== undefined) return input;
    return {
      ...raw,
      status: resolveCreateIssueStatusDefault(raw).status,
    };
  }, schema);
}

/**
 * Strict on purpose. Zod strips unrecognized keys by default, so a payload naming a field that
 * does not exist — `blockedBy` instead of `blockedByIssueIds`, `labels` instead of `labelIds` —
 * used to return 2xx with the field silently discarded. Nothing surfaced the loss, so a caller
 * that set dependencies at create time produced a tree that looked fired and had zero dependency
 * edges. Strictness turns every such payload into a 400 that names the offending key.
 *
 * `.strict()` propagates through `.partial()`, `.omit()` and `.extend()`, so the input and
 * child schemas derived from this one inherit it. The update schema is one exception to the
 * inheritance: `objectWithoutDefaults` rebuilds the shape with a bare `z.object()` and drops the
 * base strictness, so `updateIssueObjectSchema` re-asserts `.strict()` by hand. The end result is
 * that create and update agree on unknown-key handling — both reject an unrecognized key with a
 * 400 that names it — so neither path can silently discard a supplied field such as a misspelled
 * parent reference (`parentIssueId` for `parentId`).
 */
const createIssueBaseSchema = z.object({
  projectId: z.string().guid().optional().nullable(),
  projectWorkspaceId: z.string().guid().optional().nullable(),
  goalId: z.string().guid().optional().nullable(),
  visibility: z.enum(["open", "private"]).optional().default("open"),
  parentId: z.string().guid().optional().nullable(),
  // ADR-103 M2: the parent edge's kind, written beside parent_id. Optional on the
  // wire so an omitted kind keeps the column's `decomposition` default (and, on a
  // re-parent, leaves the stored kind untouched); an invalid value is a 400.
  parentLinkKind: z.enum(ISSUE_PARENT_LINK_KINDS).optional(),
  blockedByIssueIds: z.array(z.string().guid()).optional(),
  unblockDescriptor: z
    .object({
      owner: z.union([
        z.object({ agentId: z.string().guid() }).strict(),
        z.object({ userId: z.string().trim().min(1) }).strict(),
        z.literal("board"),
      ]),
      action: multilineTextSchema.pipe(z.string().trim().min(1).max(2_000)),
    })
    .strict()
    .optional()
    .nullable(),
  /**
   * Inherit the project and workspace strategy of this issue. The new task never
   * shares the source issue's realized workspace; it gets its own from the project base.
   */
  inheritExecutionWorkspaceFromIssueId: z.string().guid().optional().nullable(),
  title: z.string().min(1),
  description: multilineTextSchema.optional().nullable(),
  status: z.enum(ISSUE_STATUSES),
  scope: z.enum(ISSUE_SCOPES).optional(),
  workMode: z.enum(ISSUE_WORK_MODES).optional().default("standard"),
  harnessKind: z.enum(ISSUE_HARNESS_KINDS).optional().nullable(),
  priority: z.enum(ISSUE_PRIORITIES).optional().default("medium"),
  reviewPolicy: z.enum(ISSUE_REVIEW_POLICIES).optional().nullable(),
  deliveryRequirement: z.enum(ISSUE_DELIVERY_REQUIREMENTS).optional(),
  // SUP-23042: classification input for the reflection-coach proposal flow.
  // The server honors it only when the creating actor is the built-in
  // Reflection Coach and the value is an exact agent-instructions consent
  // target; it is never persisted on the issue.
  proposalTargetKey: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe(
      "Consent target the reflection proposal will gate (coach flow only); server-side classification input, not stored",
    )
    .optional(),
  assigneeAgentId: z.string().guid().optional().nullable(),
  assigneeUserId: z.string().optional().nullable(),
  requestDepth: issueRequestDepthInputSchema.optional().default(0),
  createdByUserId: z.string().optional().nullable(),
  responsibleUserId: z.string().optional().nullable(),
  billingCode: z.string().optional().nullable(),
  assigneeAdapterOverrides: issueAssigneeAdapterOverridesSchema
    .optional()
    .nullable(),
  executionPolicy: issueExecutionPolicySchema.optional().nullable(),
  executionWorkspaceId: z.string().guid().optional().nullable(),
  executionWorkspacePreference: z
    .enum(ISSUE_EXECUTION_WORKSPACE_PREFERENCES)
    .optional()
    .nullable(),
  workspaceSelection: taskWorkspaceSelectionSchema.optional(),
  executionWorkspaceSettings: issueExecutionWorkspaceSettingsSchema
    .optional()
    .nullable(),
  labelIds: z.array(z.string().guid()).optional(),
  kvLabels: issueKvLabelsSchema.optional(),
  resultSchemaRef: issueResultSchemaRefSchema.optional().nullable(),
  channel: issueChannelInputSchema.optional().nullable(),
  schemaBlocks: issueSchemaBlocksSchema.optional(),
  watchdogDiscovery: z
    .object({
      kind: z.enum(ISSUE_WATCHDOG_DISCOVERY_KINDS),
      evidenceMarkdown: multilineTextSchema.optional().nullable(),
    })
    .strict()
    .optional()
    .nullable(),
  watchdog: z
    .object({
      agentId: z.string().guid(),
      instructions: multilineTextSchema.optional().nullable(),
    })
    .strict()
    .optional()
    .nullable(),
  parkDeliberately: z.boolean().optional().default(false),
}).strict();

export function isAssignedBacklogBlockingCreate(input: {
  status?: unknown;
  assigneeAgentId?: unknown;
  parentId?: unknown;
  blockedByIssueIds?: unknown;
  parkDeliberately?: unknown;
}): boolean {
  if (input.parkDeliberately === true) return false;
  if (typeof input.status !== "string" || input.status !== "backlog") return false;
  const hasAssignee = typeof input.assigneeAgentId === "string" && input.assigneeAgentId.length > 0;
  if (!hasAssignee) return false;
  const hasParent = typeof input.parentId === "string" && input.parentId.length > 0;
  const hasBlockers = Array.isArray(input.blockedByIssueIds) && input.blockedByIssueIds.length > 0;
  return hasParent || hasBlockers;
}

function requireBlockedStatusForUnblockDescriptor(
  value: { status?: string; unblockDescriptor?: unknown },
  ctx: z.RefinementCtx,
) {
  if (
    value.unblockDescriptor != null &&
    value.status !== undefined &&
    value.status !== "blocked"
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "unblockDescriptor requires blocked status",
      path: ["unblockDescriptor"],
    });
  }
}

const createIssueDuplicateGuardSchema = {
  initialPlan: z.string().min(1).max(200000).optional().nullable(),
  idempotencyKey: z.string().trim().min(1).max(255).optional().nullable(),
  allowDuplicate: z
    .boolean()
    .describe(
      "Bypasses recent-title duplicate detection; idempotency keys always replay their original issue",
    )
    .optional()
    .default(false),
};

// Narrow intent flag set by the onboarding wizard on the single first task. The
// server owns the resulting origin kind (clients cannot set arbitrary origin
// kinds) and uses it to seed the agent greeting instead of an LLM welcome step.
const onboardingFirstTaskMarkerSchema = {
  onboardingFirstTask: z.boolean().optional(),
};

export const createIssueInputSchema = createIssueBaseSchema.extend({
  title: z.string().optional(),
  status: createIssueBaseSchema.shape.status.optional(),
  ...createIssueDuplicateGuardSchema,
  ...onboardingFirstTaskMarkerSchema,
});

function requireTitleOrDescription(
  value: { title?: string; description?: string | null },
  ctx: z.RefinementCtx,
) {
  if (!value.title?.trim() && !value.description?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["title"], message: "Provide a title or task description" });
  }
}

export const createIssueSchema = withCreateIssueStatusDefault(
  createIssueBaseSchema.extend({
    title: z.string().optional(),
    pluginAvailabilityNotification: z.object({
      pluginName: z.string().trim().min(1).max(240),
    }).strict().optional(),
    ...createIssueDuplicateGuardSchema,
    ...onboardingFirstTaskMarkerSchema,
  }),
).superRefine(requireBlockedStatusForUnblockDescriptor).superRefine(requireTitleOrDescription);

export const setIssueTitleSchema = z.object({
  title: z.string().trim().min(1).max(240),
  onlyIfProvisional: z.boolean().optional().default(false),
  idempotencyKey: z.string().trim().min(1).max(240).optional(),
}).strict();

export type SetIssueTitle = z.input<typeof setIssueTitleSchema>;

export type CreateIssue = z.infer<typeof createIssueSchema>;

export const upsertIssueWatchdogSchema = z
  .object({
    agentId: z.string().guid(),
    instructions: multilineTextSchema.optional().nullable(),
  })
  .strict();

export type UpsertIssueWatchdog = z.infer<typeof upsertIssueWatchdogSchema>;

/**
 * `parentId` stays omitted because the child route takes the parent from the
 * URL, so a body-level `parentId` has no correct reading.
 *
 * `parentLinkKind` does NOT stay omitted. M2 dropped it here on the premise
 * that "child edges are always decomposition", but M4's own close-ladder gate
 * refutes that: when it refuses an edge it tells the caller, in the 409 body, to
 * `set parent_link_kind: 'process'` — and on this route, the one agents use to
 * file sub-work, `.strict()` turned that documented remedy into a 400
 * `unrecognized_keys`. A remedy the wire refuses is not a remedy. The premise
 * was never enforced anywhere either: the same procedural edge has always been
 * writable through `POST /companies/:id/issues` with `parentId` +
 * `parentLinkKind`, so the omission bought no invariant — it only made the
 * lawful escape hatch unreachable from the ergonomic route (the one that also
 * carries workspace inheritance, acceptance criteria and blockParentUntilDone).
 */
const createChildIssueObjectSchema = createIssueBaseSchema
  .omit({
    parentId: true,
    inheritExecutionWorkspaceFromIssueId: true,
    watchdogDiscovery: true,
  })
  .extend({
    acceptanceCriteria: z
      .array(z.string().trim().min(1).max(500))
      .max(20)
      .optional(),
    blockParentUntilDone: z.boolean().optional().default(false),
  });

export const createChildIssueSchema = withCreateIssueStatusDefault(
  // Upstream #14761: a child task may be prompt-only (title optional when a
  // description is present). Kept off createChildIssueObjectSchema so the
  // accepted-plan decomposition children below still require a title.
  createChildIssueObjectSchema.extend({
    title: z.string().optional(),
  }),
).superRefine(requireBlockedStatusForUnblockDescriptor).superRefine(requireTitleOrDescription);

export type CreateChildIssue = z.infer<typeof createChildIssueSchema>;

/**
 * The accepted-plan decomposition route keeps the omission, because this is the
 * one place where "always decomposition" is true by construction: these children
 * ARE the decomposition of the accepted plan revision they are filed against.
 * A `process` child here would be a contradiction in terms and would let a plan
 * decomposition sidestep the very close ladder it is supposed to arm.
 */
export const createAcceptedPlanDecompositionSchema = z.object({
  acceptedPlanRevisionId: z.string().guid(),
  children: z
    .array(
      withCreateIssueStatusDefault(
        createChildIssueObjectSchema.omit({ parentLinkKind: true }),
      ).superRefine(requireBlockedStatusForUnblockDescriptor),
    )
    .min(1)
    .max(25),
});

export type CreateAcceptedPlanDecomposition = z.infer<
  typeof createAcceptedPlanDecompositionSchema
>;

export const issueLabelColorSchema = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const resolved = resolveLabelColorHex(value);
    if (!resolved) {
      ctx.addIssue({
        code: "custom",
        message: "Color must be a 6-digit hex value or valid swatch id",
      });
      return z.NEVER;
    }
    return resolved;
  });

export const createIssueLabelSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    labelKey: writableKvLabelKeySchema.optional(),
    labelValue: kvLabelValueSchema.nullable().optional(),
    color: issueLabelColorSchema,
  })
  .refine((data) => Boolean(data.name || data.labelKey), {
    message: "Provide either name or labelKey",
    path: ["name"],
  });

export type CreateIssueLabel = z.infer<typeof createIssueLabelSchema>;

export const updateIssueLabelSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    color: issueLabelColorSchema.optional(),
  })
  .refine((data) => data.name !== undefined || data.color !== undefined, {
    message: "Provide name or color to update",
  });

export type UpdateIssueLabel = z.infer<typeof updateIssueLabelSchema>;

const issueCommentAttachmentIdsSchema = z
  .array(z.string().uuid())
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "Attachment ids must be unique",
  });

/**
 * Attribution is create-only, but "create-only" is not the same failure class as a misspelled key.
 * `blockedBy` for `blockedByIssueIds` is a caller bug with no correct reading, so it must 400 (see
 * `createIssueBaseSchema`). `createdByUserId` on an update is a *known* server-owned field that a
 * caller round-tripping a full issue object — GET, edit one field, PATCH — legitimately carries,
 * and the only sensible reading is "ignore it". Rejecting that breaks every such client, so these
 * keys are accepted for shape and then dropped from the parsed output.
 */
export const ISSUE_CREATE_ONLY_ATTRIBUTION_KEYS = ["createdByUserId", "responsibleUserId"] as const;

/**
 * Drops the create-only attribution keys from an update payload after validation.
 *
 * Dropping rather than merely undefining is load-bearing: the PATCH handler rest-spreads the
 * parsed body into the column update (`...updateFields` in `server/src/routes/issues.ts`), so a
 * key left present — zod keeps a key whose validator yields `undefined` when the key was supplied —
 * would reach the write path. Deleting it keeps attribution unmutable exactly as `.omit()` did.
 */
export function stripCreateOnlyIssueAttribution<Schema extends z.ZodTypeAny>(schema: Schema) {
  return schema.transform((value) => {
    const next: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const key of ISSUE_CREATE_ONLY_ATTRIBUTION_KEYS) delete next[key];
    return next as Omit<z.infer<Schema>, (typeof ISSUE_CREATE_ONLY_ATTRIBUTION_KEYS)[number]>;
  });
}

/**
 * ZodObject form of the update payload, for consumers that need `.extend()` / `.merge()` /
 * `.partial()` — those methods do not exist on the transformed schema. Anything that parses a real
 * update payload must wrap this with `stripCreateOnlyIssueAttribution`.
 */
const doneTierTextSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !/[\r\n]/.test(value));

const doneTierLandedAtTipSchema = z
  .object({
    mode: z.literal("landedAtTip"),
    mergeCommit: z.string().regex(/^[0-9a-f]{7,40}$/i),
  })
  .strict();

const doneTierLandingDelegatedSchema = z
  .object({
    mode: z.literal("landingDelegated"),
    prNumber: z.number().int().positive(),
    carrier: z.literal("done-close-landing-backstop"),
  })
  .strict();

// SUP-22570: the record_only close with no repository deliverable. It carries
// no repository evidence by construction; the server proves the claim.
const doneTierNoRepositoryLandingSchema = z
  .object({
    mode: z.literal("noRepositoryLanding"),
  })
  .strict();

export const doneTierDeclarationSchema = z.discriminatedUnion("tier", [
  z
    .object({
      tier: z.literal("tier2"),
      probeEvidence: doneTierTextSchema,
    })
    .strict(),
  z
    .object({
      tier: z.literal("tier1"),
      reason: doneTierTextSchema,
      landing: z.discriminatedUnion("mode", [
        doneTierLandedAtTipSchema,
        doneTierLandingDelegatedSchema,
        doneTierNoRepositoryLandingSchema,
      ]),
    })
    .strict(),
]);

export type DoneTierDeclaration = z.infer<typeof doneTierDeclarationSchema>;

export const recordOnlyDispositionSchema = z.object({
  disposition: z.enum(["close_record_only", "cancel_record_only"]),
  reason: z.string().trim().min(1).max(4000),
  expectedStatusVersion: z.number().int().nonnegative(),
}).strict();

export type RecordOnlyDisposition = z.infer<typeof recordOnlyDispositionSchema>;

/**
 * Names the merged pull request that superseded a `repository_delivery` card,
 * sent with `status: "cancelled"` on an issue update. The server verifies every
 * field itself: the pull request must be merged on GitHub, it must be in the
 * card's delivery repository, and it must be recorded as a `pull_request` work
 * product on a sibling or the parent card of the same company.
 */
export const issueSupersededPullRequestSchema = z
  .object({
    owner: z.string().trim().min(1),
    repo: z.string().trim().min(1),
    pullRequestNumber: z.number().int().positive(),
  })
  .strict()
  .describe(
    "Names the merged pull request that superseded this card; send it with status=cancelled to close a repository_delivery card that has no pull request of its own and no published merge stamp. Refused with 422 superseded_delivery_proof_unverified unless GitHub reports the pull request merged, it is in this card's repository, and a sibling or the parent card of the same company records it as a pull request.",
  );
export type IssueSupersededPullRequest = z.infer<typeof issueSupersededPullRequestSchema>;

// This is a request to prove first-review admission, never a close declaration.
const reviewEntryPreconditionSchema = z.object({
  kind: z.enum(["noRepositoryDelivery", "defaultBranchLanding"]),
  expectedStatusVersion: z.number().int().nonnegative(),
  expectedExecutionWorkspaceId: z.string().uuid(),
  expectedExecutionPolicy: z.record(z.string(), z.unknown()).nullable(),
  expectedExecutionState: z.record(z.string(), z.unknown()).nullable(),
  entryRulingRevisionId: z.string().uuid(),
  artifact: z.object({
    documentKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    revisionId: z.string().uuid(),
  }).strict(),
}).strict();

export const updateIssueObjectSchema = objectWithoutDefaults(
  createIssueBaseSchema.omit({
    workspaceSelection: true,
    watchdog: true,
    parkDeliberately: true,
  }),
)
  .partial()
  .extend({
    kvLabels: issueKvLabelsPatchSchema.optional(),
    expectedStatusVersion: z.number().int().nonnegative().optional(),
    /** Reject a policy write if the policy changed after the caller read it. */
    expectedExecutionPolicy: z.record(z.string(), z.unknown()).optional().nullable(),
    /** Reject a stage decision unless this stage is still pending with the caller as its active participant. */
    expectedExecutionStageId: z.string().guid().optional(),
    /** Reject a stage decision unless the pending stage attempt matches (distinguishes resubmitted review rounds). */
    expectedExecutionStageAttemptId: z.string().guid().nullable().optional(),
    requestDepth: issueRequestDepthInputSchema.optional(),
    assigneeAgentId: z.string().trim().min(1).optional().nullable(),
    comment: commentBodyTextSchema.pipe(z.string().min(1)).optional(),
    doneTier: doneTierDeclarationSchema.optional(),
    reviewEntryPrecondition: reviewEntryPreconditionSchema.optional(),
    summary: multilineTextSchema.pipe(z.string().min(1)).optional(),
    output: z.record(z.string(), z.unknown()).optional(),
    commentClientRequestId: z.string().uuid().optional(),
    commentKvLabels: issueKvLabelsSchema.optional(),
    commentSchemaBlocks: issueSchemaBlocksSchema.optional(),
    /** Only valid with a comment; the route binds these in the update transaction. */
    attachmentIds: issueCommentAttachmentIdsSchema.optional(),
    onBehalfOfUserId: z.string().trim().min(1).optional().nullable(),
    reviewInteractionId: z.string().guid().optional(),
    reviewRequest: issueReviewRequestSchema.optional().nullable(),
    /** Only read on a `cancelled` update; never an issue column. */
    supersededByPullRequest: issueSupersededPullRequestSchema.optional(),
    reopen: z.boolean().optional(),
    resume: z.boolean().optional(),
    interrupt: z.boolean().optional(),
    /** Assignment-only handoff; the following structured goal action owns the wake. */
    deferWakeForGoal: z.boolean().optional(),
    hiddenAt: z.string().datetime().nullable().optional(),
    // SUP-22840: top-level convenience alias for `executionPolicy.monitor` on
    // UPDATE bodies only. Some generated MCP surfaces advertise `monitor` at
    // the top level of the update payload; the canonical home stays
    // `executionPolicy.monitor`. The PATCH route translates the alias into the
    // canonical partial policy write after validation, preserving every other
    // stored policy field. A body carrying BOTH the alias and an
    // `executionPolicy` key (even `null`) fails closed via the refinement
    // below rather than guessing which spelling wins.
    monitor: issueExecutionMonitorPolicySchema.optional().nullable(),
    // `objectWithoutDefaults` rebuilds the shape with a bare `z.object()`, which
    // drops the base schema's `.strict()`. Re-assert it here: the fork keeps the
    // create-only attribution keys IN the shape (they are removed by the
    // `stripCreateOnlyIssueAttribution` transform, so a spoof is a silent strip,
    // not a 400), and strictness is what still makes a typo like `blockedBy` for
    // `blockedByIssueIds` a 400 instead of a silently dropped dependency edge.
  })
  .strict();

/**
 * SUP-22840: the update payload accepts `monitor` as a top-level alias for
 * `executionPolicy.monitor`. A body carrying both spellings has no single
 * correct reading (they may disagree), so it is refused here — on every
 * surface that parses an update body (shared `updateIssueSchema`, the PATCH
 * route schema) — with the issue pinned at `["monitor"]`, the surprising key.
 */
export const ISSUE_UPDATE_MONITOR_ALIAS_CONFLICT_MESSAGE =
  "monitor cannot be combined with executionPolicy in the same update: send the top-level monitor alias alone, or nest the monitor inside executionPolicy.monitor";

export function refineIssueUpdateMonitorAliasConflict(
  body: { monitor?: unknown; executionPolicy?: unknown },
  ctx: z.RefinementCtx,
): void {
  if (body.monitor === undefined || body.executionPolicy === undefined) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: ISSUE_UPDATE_MONITOR_ALIAS_CONFLICT_MESSAGE,
    path: ["monitor"],
  });
}

export const updateIssueSchema = stripCreateOnlyIssueAttribution(
  updateIssueObjectSchema.superRefine(refineIssueUpdateMonitorAliasConflict),
);

export type UpdateIssue = z.infer<typeof updateIssueSchema>;

const updateIssueRequestBodySchema = stripCreateOnlyIssueAttribution(
  updateIssueObjectSchema
    .omit({ expectedStatusVersion: true })
    .strict()
    .superRefine(refineIssueUpdateMonitorAliasConflict),
);

export const updateIssueRequestSchema = z.union([
  updateIssueRequestBodySchema,
  z.strictObject({
    status: z.literal("todo"),
    expectedStatusVersion: updateIssueObjectSchema.shape.expectedStatusVersion.unwrap(),
  }),
]);

export type IssueExecutionWorkspaceSettings = z.infer<
  typeof issueExecutionWorkspaceSettingsSchema
>;

export const approveIssueHeadSchema = z.object({
  approvedHeadSha: z.string().regex(/^[0-9a-f]{40}$/),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  reason: z.string().trim().min(1).max(4000),
}).strict();
export type ApproveIssueHead = z.infer<typeof approveIssueHeadSchema>;

const releaseAssuranceEventIdSchema = z.string().uuid();
const releaseAssuranceHeadShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const releaseAssuranceRepoSchema = z.string().trim().min(1).max(100);

/** Board enrollment of a card + exact PR in release assurance (records a HOLD). */
export const enrollReleaseAssuranceSchema = z.object({
  eventId: releaseAssuranceEventIdSchema,
  owner: releaseAssuranceRepoSchema,
  repo: releaseAssuranceRepoSchema,
  pullRequestNumber: z.number().int().positive(),
  raAgentId: z.string().uuid(),
  reason: z.string().trim().min(1).max(4000),
}).strict();
export type EnrollReleaseAssurance = z.infer<typeof enrollReleaseAssuranceSchema>;

/** A head-bound release decision for an enrolled card. GO carries its evidence. */
export const releaseAssuranceDecisionSchema = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("go"),
    eventId: releaseAssuranceEventIdSchema,
    headSha: releaseAssuranceHeadShaSchema,
    evidenceDigest: z.string().regex(/^[0-9a-f]{64}$/),
    ciRunIds: z.array(z.number().int().positive()).min(1).max(200),
    reason: z.string().trim().min(1).max(4000),
  }).strict(),
  z.object({
    decision: z.literal("no_go"),
    eventId: releaseAssuranceEventIdSchema,
    headSha: releaseAssuranceHeadShaSchema,
    reason: z.string().trim().min(1).max(4000),
  }).strict(),
]);
export type ReleaseAssuranceDecision = z.infer<typeof releaseAssuranceDecisionSchema>;

export const releaseIssueHeadSchema = z.object({
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  reason: z.string().trim().min(1).max(1000),
}).strict();
export type ReleaseIssueHead = z.infer<typeof releaseIssueHeadSchema>;

// The explicit override for a card the default release refuses (no completed approving ladder or
// certified delivery, or cancelled). Its own request field, so the default body cannot reach it.
export const overrideReleaseIssueHeadSchema = z.object({
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  overrideReason: z.string().trim().min(10).max(1000),
}).strict();
export type OverrideReleaseIssueHead = z.infer<typeof overrideReleaseIssueHeadSchema>;

export const stalledReviewDecisionSchema = z
  .object({
    action: z.enum(["approve", "request_changes", "send_back"]),
    note: multilineTextSchema.pipe(z.string().min(1)).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.action === "request_changes" && !value.note?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["note"],
        message: "Request changes requires a note",
      });
    }
  });

export type StalledReviewDecision = z.infer<typeof stalledReviewDecisionSchema>;

// Checkout is the one write that flips a card back into `in_progress`, so it may
// only name statuses a live card can still hold. Terminal statuses (`done`,
// `cancelled`) are rejected here so a request that names them fails closed at
// validation, before the route can rebuild a closed execution worktree. This is
// the outermost layer; `issuesSvc.checkout` also refuses terminal cards on their
// own, so a code path that bypasses this schema still cannot re-open a closed
// card.
export const CHECKOUT_EXPECTED_ISSUE_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
] as const;

export const checkoutIssueSchema = z.object({
  agentId: z.string().guid(),
  expectedStatuses: z.array(z.enum(CHECKOUT_EXPECTED_ISSUE_STATUSES)).nonempty(),
});

export type CheckoutIssue = z.infer<typeof checkoutIssueSchema>;

const commentMetadataLabelSchema = z.string().trim().min(1).max(120);
export const ISSUE_COMMENT_METADATA_TEXT_MAX_LENGTH = 2000;
const commentMetadataTextSchema = z.string().trim().min(1).max(ISSUE_COMMENT_METADATA_TEXT_MAX_LENGTH);

export const issueCommentAuthorTypeSchema = z.enum(ISSUE_COMMENT_AUTHOR_TYPES);

export const issueCommentPresentationSchema = z
  .object({
    kind: z.enum(ISSUE_COMMENT_PRESENTATION_KINDS).default("message"),
    tone: z.enum(ISSUE_COMMENT_PRESENTATION_TONES).default("neutral"),
    title: z.string().trim().min(1).max(160).nullable().optional(),
    detailsDefaultOpen: z.boolean().optional().default(false),
    density: z.enum(ISSUE_COMMENT_PRESENTATION_DENSITIES).optional(),
  })
  .strict();

export type IssueCommentPresentation = z.infer<
  typeof issueCommentPresentationSchema
>;

const issueCommentMetadataBaseRowSchema = z.object({
  type: z.enum(ISSUE_COMMENT_METADATA_ROW_TYPES),
  label: commentMetadataLabelSchema.nullable().optional(),
});

const issueCommentMetadataTextRowSchema = issueCommentMetadataBaseRowSchema
  .extend({
    type: z.literal("text"),
    text: commentMetadataTextSchema,
  })
  .strict();

const issueCommentMetadataCodeRowSchema = issueCommentMetadataBaseRowSchema
  .extend({
    type: z.literal("code"),
    code: z.string().min(1).max(4000),
    language: z.string().trim().min(1).max(40).nullable().optional(),
  })
  .strict();

const issueCommentMetadataKeyValueRowSchema = issueCommentMetadataBaseRowSchema
  .extend({
    type: z.literal("key_value"),
    label: commentMetadataLabelSchema,
    value: commentMetadataTextSchema,
  })
  .strict();

const issueCommentMetadataIssueLinkRowSchema = issueCommentMetadataBaseRowSchema
  .extend({
    type: z.literal("issue_link"),
    issueId: z.string().guid().nullable().optional(),
    identifier: z.string().trim().min(1).max(80).nullable().optional(),
    title: z.string().trim().min(1).max(240).nullable().optional(),
  })
  .strict();

const issueCommentMetadataAgentLinkRowSchema = issueCommentMetadataBaseRowSchema
  .extend({
    type: z.literal("agent_link"),
    agentId: z.string().guid(),
    name: z.string().trim().min(1).max(160).nullable().optional(),
  })
  .strict();

const issueCommentMetadataRunLinkRowSchema = issueCommentMetadataBaseRowSchema
  .extend({
    type: z.literal("run_link"),
    runId: z.string().guid(),
    agentId: z.string().guid().nullable().optional(),
    title: z.string().trim().min(1).max(160).nullable().optional(),
  })
  .strict();

export const issueCommentMetadataRowSchema = z
  .discriminatedUnion("type", [
    issueCommentMetadataTextRowSchema,
    issueCommentMetadataCodeRowSchema,
    issueCommentMetadataKeyValueRowSchema,
    issueCommentMetadataIssueLinkRowSchema,
    issueCommentMetadataAgentLinkRowSchema,
    issueCommentMetadataRunLinkRowSchema,
  ])
  .superRefine((value, ctx) => {
    if (value.type === "issue_link" && !value.issueId && !value.identifier) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Issue link rows require issueId or identifier",
        path: ["issueId"],
      });
    }
  });

export const issueCommentMetadataSectionSchema = z
  .object({
    title: z.string().trim().min(1).max(160).nullable().optional(),
    rows: z.array(issueCommentMetadataRowSchema).min(1).max(50),
  })
  .strict();

export const issueCommentMetadataSchema = z
  .object({
    version: z.literal(1),
    chatMessage: z.object({
      sourceTaskId: z.uuid(),
      sourceTaskIdentifier: z.string().min(1).max(80),
      sourceRunId: z.uuid(),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict().optional(),
    recoveryResponsibility: z.enum(["system", "user"]).optional(),
    onboardingWelcomeAgentId: z.uuid().optional(),
    attachmentPreparation: z.object({ attachmentId: z.uuid() }).strict().optional(),
    sourceChannel: z.enum(CHAT_PROVIDERS).optional(),
    sourceRunId: z.string().guid().nullable().optional(),
    authorizationReason: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .nullable()
      .optional(),
    recovery: z.object({
      kind: z.literal("disposition_repair_escalated"),
      actionId: z.string().guid(),
      attemptCount: z.number().int().nonnegative(),
      maxAttempts: z.number().int().positive(),
      reason: z.string().trim().min(1).max(160),
      assigneeAgentId: z.string().guid().nullable(),
    }).strict().optional(),
    sections: z.array(issueCommentMetadataSectionSchema).max(20),
  })
  .strict()
  .refine(metadata => metadata.onboardingWelcomeAgentId !== undefined || metadata.sections.length > 0, {
    path: ["sections"],
    message: "Comment metadata requires at least one section",
  });

export type IssueCommentMetadata = z.infer<typeof issueCommentMetadataSchema>;

export const sendChatMessageSchema = z.object({
  body: multilineTextSchema.pipe(z.string().trim().min(1).max(20000)),
  idempotencyKey: z.string().trim().min(1).max(240),
}).strict();

export const markIssueReadSchema = z.object({ throughCommentId: z.uuid().optional() }).strict();

export const addIssueCommentSchema = z.object({
  clientRequestId: z.string().uuid().optional(),
  body: commentBodyTextSchema.pipe(z.string().min(1)),
  doneTier: doneTierDeclarationSchema.optional(),
  attachmentIds: issueCommentAttachmentIdsSchema.optional(),
  kvLabels: issueKvLabelsSchema.optional(),
  schemaBlocks: issueSchemaBlocksSchema.optional(),
  onBehalfOfUserId: z.string().trim().min(1).optional().nullable(),
  authorType: issueCommentAuthorTypeSchema.optional(),
  presentation: issueCommentPresentationSchema.nullable().optional(),
  metadata: issueCommentMetadataSchema.nullable().optional(),
  reopen: z.boolean().optional(),
  resume: z.boolean().optional(),
  interrupt: z.boolean().optional(),
  /**
   * A native command the signed-in user started with the composer's leading
   * `/name` (parseLeadingUserCommand). Only "swarm" (Google Antigravity) exists.
   */
  nativeCommand: z.literal("swarm").optional(),
});

export type AddIssueComment = z.infer<typeof addIssueCommentSchema>;

/**
 * A comment request that carries `nativeCommand: "swarm"`. Its body is the swarm's
 * request, and an empty one passes validation so the route answers every request
 * without one with the same documented refusal (422 `antigravity_swarm_unavailable`).
 * Ordinary comments keep `addIssueCommentSchema` and its non-empty body.
 */
export const addIssueSwarmCommentSchema = addIssueCommentSchema.extend({
  body: multilineTextSchema.pipe(z.string()),
  nativeCommand: z.literal("swarm"),
});

export const issueThreadInteractionStatusSchema = z.enum(
  ISSUE_THREAD_INTERACTION_STATUSES,
);
export const issueThreadInteractionKindSchema = z.enum(
  ISSUE_THREAD_INTERACTION_KINDS,
);
export const issueThreadInteractionCanonicalResolverPolicySchema = z
  .enum(ISSUE_THREAD_INTERACTION_CANONICAL_RESOLVER_POLICIES)
  .describe("Canonical resolver audience: anyone, not_creator, or human_only.");
export const issueThreadInteractionResolverPolicySchema = z
  .enum(ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES)
  .describe(
    "Resolver audience. Use anyone, not_creator, or human_only; board_or_agents and board_only are deprecated compatibility aliases.",
  );
export const issueThreadInteractionResolverPolicyProvenanceSchema = z.enum(
  ISSUE_THREAD_INTERACTION_RESOLVER_POLICY_PROVENANCES,
);
export const issueThreadInteractionEffectiveResolverPolicySourceSchema = z.enum(
  ISSUE_THREAD_INTERACTION_EFFECTIVE_RESOLVER_POLICY_SOURCES,
);
export const issueThreadInteractionContinuationPolicySchema = z.enum(
  ISSUE_THREAD_INTERACTION_CONTINUATION_POLICIES,
);

export const connectionIntentPhaseSchema = z.enum([
  "requested",
  "authorizing",
  "needs_retry",
]);
const connectionIntentBrandAssetSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    if (/^\/brands\/apps\/[a-z0-9][a-z0-9._-]*\.(?:svg|png)$/i.test(value))
      return true;
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  }, "Connection intent brand assets must be HTTPS URLs or local app brand paths");

export const connectionIntentPayloadSchema = z
  .object({
    agentSetup: z.literal(true).optional(),
    agentSetupOperationId: z.string().guid().optional(),
    setupAccess: z.object({
      connectionId: z.string().guid(),
      access: z.union([z.literal("all_agents"), z.object({ agentIds: z.array(z.string().guid()).max(250) }).strict()]),
    }).strict().optional(),
    savedSetup: z.object({ endpointId: z.string().guid(), connectionId: z.string().guid(), action: z.enum(["enter_credentials", "rotate_credentials", "confirm_identity"]).optional(), credentialRotation: z.object({ previousId: z.string().guid().nullable() }).strict().optional(), credentialEntry: z.object({
      previousGenerations: z.record(z.string().refine(field => ["signingSecret", "webhookSecret", "privateKey", "clientSecret", "projectSecret"].includes(field)), z.string().uuid().nullable()).refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 5),
      requireAll: z.boolean(),
    }).strict().optional() }).strict()
      .refine(value => value.action !== "rotate_credentials" || !!value.credentialRotation, "Rotation requests need a completion boundary").optional(),
    accessRequest: z.object({
      connectionId: z.string().guid(),
      connectionName: z.string().trim().min(1).max(160),
      tools: z.array(z.object({
        catalogEntryId: z.string().guid(),
        toolName: z.string().trim().min(1).max(160),
        versionHash: z.string().min(1).max(256),
        permission: z.enum(["allowed", "ask_first"]),
      }).strict()).min(1).max(500).refine(tools => new Set(tools.map(tool => tool.catalogEntryId)).size === tools.length, "Requested tools must be unique"),
    }).strict().optional(),
    upstreamService: z.object({ slug: z.string().min(1).max(120), name: z.string().min(1).max(160), selectionInteractionId: z.string().guid().optional() }).strict().optional(),
    purpose: z.enum(["ai", "channel"]).optional(),
    version: z.literal(1),
    serviceSlug: z.string().trim().min(1).max(120),
    serviceName: z.string().trim().min(1).max(160),
    serviceLogoUrl: connectionIntentBrandAssetSchema.nullable().optional(),
    serviceDarkLogoUrl: connectionIntentBrandAssetSchema.nullable().optional(),
    requestingAgentId: z.string().guid(),
    requestingAgentName: z.string().trim().min(1).max(160),
    phase: connectionIntentPhaseSchema,
  })
  .strict()
  .refine(value => !value.agentSetup || value.purpose === "ai", "Agent setup cards require AI authentication")
  .refine(value => !value.agentSetupOperationId || value.agentSetup === true, "A setup operation requires an agent setup card");

export const connectionIntentResultSchema = z
  .object({
    version: z.literal(1),
    instruction: z.string().max(4000).optional(),
    outcome: z.enum(["connected", "declined", "superseded", "expired"]),
    connectionId: z.string().guid().nullable().optional(),
    reason: z.string().trim().max(4000).nullable().optional(),
    supersededByInteractionId: z.string().guid().nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.outcome === "connected" && !value.connectionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["connectionId"],
        message: "Connected intents require a connection id",
      });
    }
    if (value.outcome === "superseded" && !value.supersededByInteractionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["supersededByInteractionId"],
        message: "Superseded intents require the replacement interaction id",
      });
    }
  });

export const issueDocumentKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9_-]*$/,
    "Document key must be lowercase letters, numbers, _ or -",
  );

export const issueDocumentBatchQuerySchema = z.object({
  key: z.string().trim().toLowerCase().pipe(issueDocumentKeySchema),
  issueIds: z.string().max(ISSUE_DOCUMENT_BATCH_MAX_IDS * 40)
    .transform(value => value.split(",").map(id => id.trim().toLowerCase()))
    .pipe(z.array(z.string().guid()).min(1).max(ISSUE_DOCUMENT_BATCH_MAX_IDS))
    .transform(ids => [...new Set(ids)]),
  includeBody: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
}).strict();

export const suggestedTaskDraftSchema = z
  .object({
    clientKey: z.string().trim().min(1).max(120),
    parentClientKey: z.string().trim().min(1).max(120).nullable().optional(),
    parentId: z.string().guid().nullable().optional(),
    title: z.string().trim().min(1).max(240),
    description: multilineTextSchema
      .pipe(z.string().trim().max(20000))
      .nullable()
      .optional(),
    initialPlan: z.string().trim().min(1).max(200000).nullable().optional(),
    requiredQualityReview: requiredQualityReviewSchema.optional(),
    priority: z.enum(ISSUE_PRIORITIES).nullable().optional(),
    workMode: z.enum(ISSUE_WORK_MODES).nullable().optional(),
    assigneeAgentId: z.string().guid().nullable().optional(),
    assigneeUserId: z.string().trim().min(1).nullable().optional(),
    projectId: z.string().guid().nullable().optional(),
    goalId: z.string().guid().nullable().optional(),
    billingCode: z.string().trim().max(120).nullable().optional(),
    labels: z.array(z.string().trim().min(1).max(48)).max(20).optional(),
    hiddenInPreview: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.assigneeAgentId && value.assigneeUserId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Suggested tasks can only target one assignee",
        path: ["assigneeAgentId"],
      });
    }
  });

export const suggestTasksPayloadSchema = z
  .object({
    version: z.literal(1),
    defaultParentId: z.string().guid().nullable().optional(),
    tasks: z.array(suggestedTaskDraftSchema).min(1).max(50),
  })
  .superRefine((value, ctx) => {
    const seenClientKeys = new Set<string>();
    for (const [index, task] of value.tasks.entries()) {
      if (seenClientKeys.has(task.clientKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "clientKey must be unique within one interaction",
          path: ["tasks", index, "clientKey"],
        });
        continue;
      }
      seenClientKeys.add(task.clientKey);
    }
  });

export const suggestTasksResultCreatedTaskSchema = z.object({
  clientKey: z.string().trim().min(1).max(120),
  issueId: z.string().guid(),
  identifier: z.string().trim().min(1).nullable().optional(),
  title: z.string().trim().min(1).nullable().optional(),
  parentIssueId: z.string().guid().nullable().optional(),
  parentIdentifier: z.string().trim().min(1).nullable().optional(),
});

export const suggestTasksResultSchema = z.object({
  version: z.literal(1),
  outcome: z
    .enum(["skipped", "withdrawn", "issue_closed", "addressee_deleted"])
    .optional(),
  reason: z.string().trim().max(4000).nullable().optional(),
  createdTasks: z.array(suggestTasksResultCreatedTaskSchema).max(50).optional(),
  skippedClientKeys: z
    .array(z.string().trim().min(1).max(120))
    .max(50)
    .optional(),
  rejectionReason: z.string().trim().max(4000).nullable().optional(),
});

export const askUserQuestionsQuestionOptionSchema = z.object({
  id: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(1000),
  description: z.string().trim().max(4000).nullable().optional(),
  freeText: z
    .boolean()
    .optional()
    .describe(
      "When true, selecting this option reveals an inline text field; the typed value is returned as the question's otherText. Use this for a real \"I'll describe it\" choice instead of authoring a dead option that does nothing. At most one free-text option per question.",
    ),
});

export const askUserQuestionsQuestionSchema = z.object({
  id: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(4000),
  helpText: z.string().trim().max(4000).nullable().optional(),
  selectionMode: z.enum(["single", "multi"]),
  required: z.boolean().optional(),
  allowOther: z.boolean().optional(),
  options: z.array(askUserQuestionsQuestionOptionSchema).min(1).max(129),
});

const paperclipQuestionOptionSchema = z.object({
  id: maxStringLength(z.string().min(1), 160),
  label: maxStringLength(z.string().min(1), 1000),
  description: maxStringLength(z.string(), 4000).optional(),
  recommended: z.boolean().optional(),
});

const paperclipQuestionSchema = z
  .object({
    id: maxStringLength(z.string().min(1), 160),
    header: maxStringLength(z.string(), 1000).optional(),
    prompt: maxStringLength(z.string().min(1), 4000),
    helpText: maxStringLength(z.string(), 4000).optional(),
    required: z.boolean(),
    answerMode: z.enum(["single_select", "multi_select", "text"]),
    initialText: z.string().refine(value => value.length <= 200000 && Array.from(value).length <= 100000, "initial text exceeds 100000 Unicode code points").optional(),
    options: z.array(paperclipQuestionOptionSchema).max(128).optional(),
    customAnswer: z
      .object({
        enabled: z.boolean(),
        label: maxStringLength(z.string(), 1000).optional(),
        placeholder: maxStringLength(z.string(), 1000).optional(),
      })
      .optional(),
    textValidation: z
      .object({
        minLength: z.number().int().min(0).max(100000).optional(),
        maxLength: z.number().int().min(0).max(100000).optional(),
        pattern: maxStringLength(z.string(), 1000).optional(),
        inputType: z.enum(["text", "number", "integer"]).optional(),
        minimum: z.number().finite().optional(),
        maximum: z.number().finite().optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.initialText !== undefined && value.answerMode !== "text") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "only text questions can define initial text", path: ["initialText"] });
    }
    if (
      value.answerMode === "text" &&
      value.options &&
      value.options.length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "text questions cannot define options",
        path: ["options"],
      });
    }
    if (
      value.answerMode !== "text" &&
      (!value.options || value.options.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "select questions require options",
        path: ["options"],
      });
    }
    if (value.answerMode === "text" && value.customAnswer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "text questions cannot define customAnswer",
        path: ["customAnswer"],
      });
    }
    if (
      value.textValidation?.minLength !== undefined &&
      value.textValidation.maxLength !== undefined &&
      value.textValidation.minLength > value.textValidation.maxLength
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "minLength cannot exceed maxLength",
        path: ["textValidation"],
      });
    }
    if (
      value.textValidation?.minimum !== undefined &&
      value.textValidation.maximum !== undefined &&
      value.textValidation.minimum > value.textValidation.maximum
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "minimum cannot exceed maximum",
        path: ["textValidation"],
      });
    }
    if (value.textValidation?.pattern !== undefined) {
      try {
        new RegExp(value.textValidation.pattern);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "pattern must be a valid regular expression",
          path: ["textValidation", "pattern"],
        });
      }
    }
    const optionIds = value.options?.map((option) => option.id) ?? [];
    if (new Set(optionIds).size !== optionIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "option ids must be unique",
        path: ["options"],
      });
    }
  });

export const paperclipQuestionSetPayloadSchema = z
  .object({
    schema: z.literal("paperclip.question_set.v1"),
    title: maxStringLength(z.string(), 1000).optional(),
    description: maxStringLength(z.string(), 100_000).optional(),
    submitLabel: maxStringLength(z.string(), 200).optional(),
    questions: z.array(paperclipQuestionSchema).min(1).max(64),
  })
  .superRefine((value, ctx) => {
    const questionIds = value.questions.map((question) => question.id);
    if (new Set(questionIds).size !== questionIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "question ids must be unique",
        path: ["questions"],
      });
    }
  });

const askUserQuestionsPayloadFields = {
  version: z.literal(1),
  title: z.string().trim().max(240).nullable().optional(),
  submitLabel: z.string().trim().max(120).nullable().optional(),
  supersedeOnUserComment: z.boolean().optional(),
  questions: z.array(askUserQuestionsQuestionSchema).min(1).max(64),
  /** Exact canonical presentation retained for a recovered harness request. */
  questionSet: paperclipQuestionSetPayloadSchema.optional(),
  /** Stable correlation for draft handoff from a live runtime request. */
  runtimeRequestId: z.string().trim().min(1).max(255).nullable().optional(),
};

export const askUserQuestionsPayloadSchema = z
  .object(askUserQuestionsPayloadFields)
  .superRefine((value, ctx) => {
    const seenQuestionIds = new Set<string>();
    for (const [questionIndex, question] of value.questions.entries()) {
      if (seenQuestionIds.has(question.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Question ids must be unique within one interaction",
          path: ["questions", questionIndex, "id"],
        });
      }
      seenQuestionIds.add(question.id);

      const seenOptionIds = new Set<string>();
      let freeTextOptionCount = 0;
      for (const [optionIndex, option] of question.options.entries()) {
        if (seenOptionIds.has(option.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Option ids must be unique within one question",
            path: ["questions", questionIndex, "options", optionIndex, "id"],
          });
        }
        seenOptionIds.add(option.id);
        if (option.freeText) {
          freeTextOptionCount += 1;
          if (freeTextOptionCount > 1) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "A question may declare at most one free-text option",
              path: [
                "questions",
                questionIndex,
                "options",
                optionIndex,
                "freeText",
              ],
            });
          }
        }
      }
    }
  });

export const askUserQuestionsAnswerSchema = z.object({
  questionId: z.string().trim().min(1).max(160),
  optionIds: z.array(z.string().trim().min(1).max(160)).max(129),
  // The persisted question determines whether this is exact editor text or a
  // legacy custom answer; normalize only after that trusted context is known.
  otherText: z.string().max(100000)
    .nullable()
    .optional(),
});

export const askUserQuestionsResultSchema = z.object({
  workLookup: z.object({
    sources: z.string().max(8000).nullable(),
    name: z.string(),
    domain: z.string(),
  }).optional(),
  version: z.literal(1),
  outcome: z
    .enum(["skipped", "withdrawn", "issue_closed", "addressee_deleted"])
    .optional(),
  reason: z.string().trim().max(4000).nullable().optional(),
  answers: z.array(askUserQuestionsAnswerSchema).max(64),
  cancelled: z.literal(true).optional(),
  cancellationReason: z.string().trim().max(4000).nullable().optional(),
  expirationReason: z
    .enum([
      "superseded_by_comment",
      "expired_issue_terminal",
      "withdrawn_by_author",
      "superseded_by_newer_interaction",
    ])
    .optional(),
  commentId: z.string().guid().nullable().optional(),
  // Set alongside expirationReason "superseded_by_newer_interaction": the id of
  // the newer sibling ask_user_questions that replaced this one (PAP-437).
  supersededByInteractionId: z.string().guid().nullable().optional(),
  summaryMarkdown: z.string().max(20000).nullable().optional(),
});

const requestConfirmationHrefSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((value) => {
    if (value.startsWith("#")) return true;
    if (value.startsWith("/")) return !value.startsWith("//");
    return /^https?:\/\//i.test(value);
  }, "href must be a root-relative path, same-page fragment, or http(s) URL");

const requestConfirmationTargetBaseSchema = z.object({
  label: z.string().trim().min(1).max(120).nullable().optional(),
  href: requestConfirmationHrefSchema.nullable().optional(),
});

export const requestConfirmationIssueDocumentTargetSchema =
  requestConfirmationTargetBaseSchema.extend({
    type: z.literal("issue_document"),
    issueId: z.string().guid().nullable().optional(),
    documentId: z.string().guid().nullable().optional(),
    key: issueDocumentKeySchema,
    revisionId: z.string().guid(),
    revisionNumber: z.number().int().positive().nullable().optional(),
  });

export const requestConfirmationCustomTargetSchema =
  requestConfirmationTargetBaseSchema.extend({
    type: z.literal("custom"),
    key: z.string().trim().min(1).max(120),
    revisionId: z.string().trim().min(1).max(255).nullable().optional(),
    revisionNumber: z.number().int().positive().nullable().optional(),
  });

export const requestConfirmationIssueAttachmentTargetSchema =
  requestConfirmationTargetBaseSchema.extend({
    type: z.literal("issue_attachment"),
    issueId: z.string().guid().nullable().optional(),
    attachmentId: z.string().guid(),
    assetId: z.string().guid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/, "sha256 must identify the exact attachment bytes"),
  });

export const requestConfirmationTargetSchema = z.discriminatedUnion("type", [
  requestConfirmationIssueDocumentTargetSchema,
  requestConfirmationIssueAttachmentTargetSchema,
  requestConfirmationCustomTargetSchema,
]);

export const requestConfirmationToolActionPayloadSchema = z.object({
  version: z.literal(1),
  actionRequestId: z.string().guid(),
  invocationId: z.string().guid(),
  toolName: z.string().trim().min(1).max(500),
  toolDisplayName: z.string().trim().min(1).max(500),
  connectionId: z.string().guid().nullable(),
  applicationId: z.string().guid().nullable(),
  appDisplayName: z.string().trim().min(1).max(500).nullable(),
  risk: z.enum(["read", "write", "destructive"]),
  rememberActionScope: z.string().trim().min(1).max(1000).optional(),
  previewMarkdown: z.string().trim().min(1).max(20000),
  argumentsSummaryJson: z.string().max(20000),
  argumentsHash: z.string().trim().min(1).max(255),
  expiresAt: z.string().datetime({ offset: true }).nullable(),
});

export const requestConfirmationSecretProposalPayloadSchema = z.object({
  version: z.literal(1),
  proposalId: z.string().guid(),
  sourceSecretLabel: z.string().trim().min(1).max(500),
  configPath: z.string().trim().min(1).max(500),
  targetAgentId: z.string().guid(),
  targetAgentName: z.string().trim().min(1).max(500),
  justification: z.string().trim().min(1).max(20000),
  expiresAt: z.string().datetime({ offset: true }),
});

export const requestConfirmationAdoptionCarrierSchema = z.object({
  issueId: z.string().guid(),
}).strict();

const qualityReviewBindingSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
  requirementHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

export const requestConfirmationPayloadSchema = z.object({
  projectGitAuthorization: z.object({ version: z.literal(1), projectId: z.string().uuid() }).strict().optional(),
  qualityReview: qualityReviewBindingSchema.optional(),
  version: z.literal(1),
  prompt: z.string().trim().min(1).max(1000),
  acceptLabel: z.string().trim().min(1).max(80).nullable().optional(),
  rejectLabel: z.string().trim().min(1).max(80).nullable().optional(),
  rejectRequiresReason: z.boolean().optional(),
  rejectReasonLabel: z.string().trim().min(1).max(160).nullable().optional(),
  allowDeclineReason: z.boolean().optional().default(true),
  declineReasonPlaceholder: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .nullable()
    .optional(),
  detailsMarkdown: z.string().max(20000).nullable().optional(),
  supersedeOnUserComment: z.boolean().optional(),
  target: requestConfirmationTargetSchema.nullable().optional(),
  toolAction: requestConfirmationToolActionPayloadSchema.optional(),
  secretProposal: requestConfirmationSecretProposalPayloadSchema.optional(),
  adoptionCarrier: requestConfirmationAdoptionCarrierSchema.nullable().optional(),
  // Explicit close authority: an eligible human acceptance also closes the
  // issue. Never inferred from prompt, label, or title text.
  closeIssueOnAccept: z.boolean().optional(),
});

export const requestCheckboxConfirmationOptionSchema = z.object({
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
});

export const requestCheckboxConfirmationPayloadSchema = z
  .object({
    version: z.literal(1),
    prompt: z.string().trim().min(1).max(1000),
    detailsMarkdown: z.string().max(20000).nullable().optional(),
    options: z
      .array(requestCheckboxConfirmationOptionSchema)
      .min(1)
      .max(REQUEST_CHECKBOX_CONFIRMATION_OPTION_LIMIT),
    defaultSelectedOptionIds: z
      .array(z.string().trim().min(1).max(120))
      .max(REQUEST_CHECKBOX_CONFIRMATION_OPTION_LIMIT)
      .optional()
      .default([]),
    minSelected: z.number().int().min(0).optional().default(0),
    maxSelected: z.number().int().min(0).nullable().optional(),
    acceptLabel: z.string().trim().min(1).max(80).nullable().optional(),
    rejectLabel: z.string().trim().min(1).max(80).nullable().optional(),
    rejectRequiresReason: z.boolean().optional(),
    rejectReasonLabel: z.string().trim().min(1).max(160).nullable().optional(),
    allowDeclineReason: z.boolean().optional().default(true),
    declineReasonPlaceholder: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .nullable()
      .optional(),
    supersedeOnUserComment: z.boolean().optional(),
    target: requestConfirmationTargetSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const optionIds = new Set<string>();
    for (const [index, option] of value.options.entries()) {
      if (optionIds.has(option.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Option ids must be unique within one checkbox confirmation",
          path: ["options", index, "id"],
        });
      }
      optionIds.add(option.id);
    }

    const defaultSelectedOptionIds = new Set<string>();
    for (const [index, optionId] of value.defaultSelectedOptionIds.entries()) {
      if (defaultSelectedOptionIds.has(optionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "defaultSelectedOptionIds must be unique",
          path: ["defaultSelectedOptionIds", index],
        });
        continue;
      }
      defaultSelectedOptionIds.add(optionId);
      if (!optionIds.has(optionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "defaultSelectedOptionIds must reference existing option ids",
          path: ["defaultSelectedOptionIds", index],
        });
      }
    }

    const maxSelected = value.maxSelected ?? null;
    if (value.minSelected > value.options.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "minSelected cannot exceed the option count",
        path: ["minSelected"],
      });
    }
    if (value.defaultSelectedOptionIds.length < value.minSelected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "defaultSelectedOptionIds must satisfy minSelected",
        path: ["defaultSelectedOptionIds"],
      });
    }
    if (maxSelected != null) {
      if (maxSelected < value.minSelected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "maxSelected must be greater than or equal to minSelected",
          path: ["maxSelected"],
        });
      }
      if (maxSelected > value.options.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "maxSelected cannot exceed the option count",
          path: ["maxSelected"],
        });
      }
      if (value.defaultSelectedOptionIds.length > maxSelected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "defaultSelectedOptionIds cannot exceed maxSelected",
          path: ["defaultSelectedOptionIds"],
        });
      }
    }
  });

export const requestConfirmationResumeFailureSchema = z.object({
  status: z.enum(["retrying", "needs_attention"]),
  errorCode: z.string().trim().min(1).max(120).nullable(),
  attempt: z.number().int().min(0).max(100),
  maxAttempts: z.number().int().min(0).max(100),
  runId: z.string().guid().nullable().optional(),
  retryRunId: z.string().guid().nullable().optional(),
  recoveryActionId: z.string().guid().nullable().optional(),
  updatedAt: z.string().trim().min(1).nullable().optional(),
});

export const requestConfirmationToolActionResultSchema = z.object({
  version: z.literal(1),
  rememberedAction: z.boolean().optional(),
  status: z.enum(["approved", "executing", "executed", "failed", "expired"]),
  errorCode: z.string().trim().min(1).max(120).nullable().optional(),
  errorMessage: z.string().trim().min(1).max(4000).nullable().optional(),
  // Populated on `executed` so the card can report the outcome (e.g. "Row 42
  // added") instead of a bare checkmark, with an optional deep-link when the
  // connector returns a URL (PAP-13745 §5 Executed / Peak-End).
  resultSummary: z.string().trim().min(1).max(4000).nullable().optional(),
  resultHref: z.string().trim().url().max(2000).nullable().optional(),
  updatedAt: z.string().datetime({ offset: true }),
});

export const requestConfirmationSecretProposalResultSchema = z.object({
  version: z.literal(1),
  status: z.enum(["executed", "failed", "rejected", "withdrawn", "expired"]),
  errorCode: z.string().trim().min(1).max(120).nullable().optional(),
  updatedAt: z.string().datetime({ offset: true }),
});

export const requestConfirmationResultSchema = z.object({
  version: z.literal(1),
  outcome: z.enum([
    "accepted",
    "rejected",
    "superseded_by_comment",
    "superseded_by_newer_request",
    "stale_target",
    "skipped",
    "withdrawn",
    "issue_closed",
    "addressee_deleted",
  ]),
  reason: z.string().trim().max(4000).nullable().optional(),
  commentId: z.string().guid().nullable().optional(),
  supersededByInteractionId: z.string().guid().nullable().optional(),
  staleTarget: requestConfirmationTargetSchema.nullable().optional(),
  resumeFailure: requestConfirmationResumeFailureSchema.nullable().optional(),
  toolAction: requestConfirmationToolActionResultSchema.optional(),
  secretProposal: requestConfirmationSecretProposalResultSchema.optional(),
});

export const requestBoardApprovalPayloadSchema = z.object({
  version: z.literal(1),
  prompt: z.string().trim().min(1).max(1000),
  detailsMarkdown: z.string().max(20000).nullable().optional(),
  acceptLabel: z.string().trim().min(1).max(80).nullable().optional(),
  rejectLabel: z.string().trim().min(1).max(80).nullable().optional(),
  rejectRequiresReason: z.boolean().optional(),
  rejectReasonLabel: z.string().trim().min(1).max(160).nullable().optional(),
  allowDeclineReason: z.boolean().optional().default(true),
  declineReasonPlaceholder: z.string().trim().min(1).max(240).nullable().optional(),
  supersedeOnUserComment: z.boolean().optional(),
  target: requestConfirmationTargetSchema.nullable().optional(),
});

export const requestBoardApprovalResultSchema = z.object({
  version: z.literal(1),
  outcome: z.enum([
    "accepted",
    "rejected",
    "superseded_by_comment",
    "stale_target",
    "withdrawn_by_author",
    "expired_issue_terminal",
  ]),
  reason: z.string().trim().max(4000).nullable().optional(),
  commentId: z.string().uuid().nullable().optional(),
  staleTarget: requestConfirmationTargetSchema.nullable().optional(),
});

export const requestCheckboxConfirmationResultSchema =
  requestConfirmationResultSchema
    .extend({
      selectedOptionIds: z
        .array(z.string().trim().min(1).max(120))
        .max(REQUEST_CHECKBOX_CONFIRMATION_OPTION_LIMIT)
        .optional(),
    })
    .superRefine((value, ctx) => {
      const selectedOptionIds = value.selectedOptionIds ?? [];
      const seenOptionIds = new Set<string>();
      for (const [index, optionId] of selectedOptionIds.entries()) {
        if (seenOptionIds.has(optionId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "selectedOptionIds must be unique",
            path: ["selectedOptionIds", index],
          });
        }
        seenOptionIds.add(optionId);
      }
    });

export const requestItemVerdictValueSchema = z.enum([
  "approve",
  "reject",
  "defer",
]);

export const requestItemVerdictsItemSchema = z.object({
  qualityReview: qualityReviewBindingSchema.optional(),
  target: requestConfirmationTargetSchema.nullable().optional(),
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  previewMarkdown: z.string().max(20000).nullable().optional(),
  href: requestConfirmationHrefSchema.nullable().optional(),
  attachmentId: z.string().guid().nullable().optional(),
});

export const requestItemVerdictsPayloadSchema = z
  .object({
    version: z.literal(1),
    prompt: z.string().trim().min(1).max(1000),
    detailsMarkdown: z.string().max(20000).nullable().optional(),
    items: z
      .array(requestItemVerdictsItemSchema)
      .min(1)
      .max(REQUEST_ITEM_VERDICTS_ITEM_LIMIT),
    verdicts: z
      .array(requestItemVerdictValueSchema)
      .min(2)
      .max(3)
      .optional()
      .default(["approve", "reject"]),
    requireReasonOn: z
      .array(requestItemVerdictValueSchema)
      .max(3)
      .optional()
      .default(["reject"]),
    reasonLabel: z.string().trim().min(1).max(160).nullable().optional(),
    allowBulkApprove: z.boolean().optional().default(true),
    supersedeOnUserComment: z.boolean().optional(),
    target: requestConfirmationTargetSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const itemIds = new Set<string>();
    const qualityKeys = new Set<string>();
    for (const [index, item] of value.items.entries()) {
      if (item.qualityReview) {
        if (qualityKeys.has(item.qualityReview.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Quality review keys must be unique within one request", path: ["items", index, "qualityReview", "key"] });
        qualityKeys.add(item.qualityReview.key);
      }
      if (itemIds.has(item.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Item ids must be unique within one item verdict request",
          path: ["items", index, "id"],
        });
      }
      itemIds.add(item.id);
    }

    const verdicts = new Set<string>();
    for (const [index, verdict] of value.verdicts.entries()) {
      if (verdicts.has(verdict)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "verdicts must be unique",
          path: ["verdicts", index],
        });
      }
      verdicts.add(verdict);
    }
    if (!verdicts.has("approve") || !verdicts.has("reject")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "verdicts must include approve and reject; defer is optional",
        path: ["verdicts"],
      });
    }

    const reasonVerdicts = new Set<string>();
    for (const [index, verdict] of value.requireReasonOn.entries()) {
      if (reasonVerdicts.has(verdict)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "requireReasonOn must be unique",
          path: ["requireReasonOn", index],
        });
        continue;
      }
      reasonVerdicts.add(verdict);
      if (!verdicts.has(verdict)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "requireReasonOn must reference enabled verdicts",
          path: ["requireReasonOn", index],
        });
      }
    }
  });

export const requestItemVerdictsResultItemSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    verdict: requestItemVerdictValueSchema,
    reason: z.string().trim().max(4000).nullable().optional(),
    resolvedByUserId: z.string().trim().min(1).max(255).nullable().optional(),
    resolvedByAgentId: z.string().guid().nullable().optional(),
    resolvedByRunId: z.string().guid().nullable().optional(),
    resolvedAt: z.union([z.string().datetime(), z.date()]),
    commentId: z.string().guid().nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.resolvedByUserId && !value.resolvedByAgentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "a user or agent resolver is required",
        path: ["resolvedByUserId"],
      });
    }
    if (value.resolvedByAgentId && !value.resolvedByRunId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "resolvedByRunId is required for an agent resolver",
        path: ["resolvedByRunId"],
      });
    }
  });

export const requestItemVerdictsResultSchema = z
  .object({
    version: z.literal(1),
    outcome: z.enum([
      "resolved",
      "superseded_by_comment",
      "stale_target",
      "cancelled",
      "skipped",
      "withdrawn",
      "issue_closed",
      "addressee_deleted",
    ]),
    reason: z.string().trim().max(4000).nullable().optional(),
    complete: z.boolean(),
    items: z
      .array(requestItemVerdictsResultItemSchema)
      .max(REQUEST_ITEM_VERDICTS_ITEM_LIMIT),
    commentId: z.string().guid().nullable().optional(),
    staleTarget: requestConfirmationTargetSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const itemIds = new Set<string>();
    for (const [index, item] of value.items.entries()) {
      if (itemIds.has(item.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "result item ids must be unique",
          path: ["items", index, "id"],
        });
      }
      itemIds.add(item.id);
    }
  });

const decisionViewUtf8Bytes = (value: string) =>
  new TextEncoder().encode(value).length;

const DECISION_VIEW_MEDIA_KEY_REGEX = /^[a-zA-Z0-9_.-]{1,120}$/;
const DECISION_VIEW_SAFE_DATA_IMAGE_REGEX =
  /^data:image\/(svg\+xml|png|jpeg|gif|webp)(;[a-z0-9=.+-]+)*,/i;

function decisionViewJsonBytes(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") return null;
    return decisionViewUtf8Bytes(serialized);
  } catch {
    return null;
  }
}

export const requestDecisionViewPayloadSchema = z
  .object({
    version: z.literal(1),
    prompt: z.string().trim().min(1).max(1000),
    html: z
      .string()
      .min(1)
      .refine(
        (html) => decisionViewUtf8Bytes(html) <= REQUEST_DECISION_VIEW_MAX_HTML_BYTES,
        `Decision view HTML exceeds ${REQUEST_DECISION_VIEW_MAX_HTML_BYTES} bytes`,
      ),
    data: z.record(z.string(), z.unknown()).nullable().optional(),
    media: z.record(z.string(), z.string().trim()).nullable().optional(),
    submitLabel: z.string().trim().min(1).max(80).nullable().optional(),
    cancelLabel: z.string().trim().min(1).max(80).nullable().optional(),
    requireDraft: z.boolean().optional().default(true),
    defaultHeight: z
      .number()
      .int()
      .min(REQUEST_DECISION_VIEW_MIN_HEIGHT)
      .max(REQUEST_DECISION_VIEW_MAX_HEIGHT)
      .nullable()
      .optional(),
    supersedeOnUserComment: z.boolean().optional(),
    target: requestConfirmationTargetSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.data != null) {
      const dataBytes = decisionViewJsonBytes(value.data);
      if (dataBytes === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Decision view data must be JSON-serializable",
          path: ["data"],
        });
      } else if (dataBytes > REQUEST_DECISION_VIEW_MAX_DATA_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Decision view data exceeds ${REQUEST_DECISION_VIEW_MAX_DATA_BYTES} bytes`,
          path: ["data"],
        });
      }
    }

    if (value.media != null) {
      const entries = Object.entries(value.media);
      if (entries.length > REQUEST_DECISION_VIEW_MAX_MEDIA_COUNT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Decision view media supports at most ${REQUEST_DECISION_VIEW_MAX_MEDIA_COUNT} entries`,
          path: ["media"],
        });
      }
      let totalBytes = 0;
      for (const [key, src] of entries) {
        if (!DECISION_VIEW_MEDIA_KEY_REGEX.test(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Decision view media keys must match /^[a-zA-Z0-9_.-]{1,120}$/",
            path: ["media", key],
          });
          continue;
        }
        if (!DECISION_VIEW_SAFE_DATA_IMAGE_REGEX.test(src)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Decision view media entries must be data:image/* URIs",
            path: ["media", key],
          });
          continue;
        }
        const entryBytes = decisionViewUtf8Bytes(src);
        if (entryBytes > REQUEST_DECISION_VIEW_MAX_MEDIA_VALUE_BYTES) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Decision view media entry exceeds ${REQUEST_DECISION_VIEW_MAX_MEDIA_VALUE_BYTES} bytes`,
            path: ["media", key],
          });
        }
        totalBytes += entryBytes;
      }
      if (totalBytes > REQUEST_DECISION_VIEW_MAX_TOTAL_MEDIA_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Decision view media exceeds ${REQUEST_DECISION_VIEW_MAX_TOTAL_MEDIA_BYTES} bytes total`,
          path: ["media"],
        });
      }
    }
  });

export const requestDecisionViewResultSchema = z
  .object({
    version: z.literal(1),
    outcome: z.enum([
      "submitted",
      "cancelled",
      "superseded_by_comment",
      "superseded_by_newer_request",
      "stale_target",
      "skipped",
      "withdrawn",
      "issue_closed",
      "addressee_deleted",
    ]),
    value: z.unknown().optional(),
    summary: z.string().trim().max(REQUEST_DECISION_VIEW_MAX_SUMMARY_CHARS).nullable().optional(),
    reason: z.string().trim().max(4000).nullable().optional(),
    commentId: z.string().guid().nullable().optional(),
    supersededByInteractionId: z.string().guid().nullable().optional(),
    staleTarget: requestConfirmationTargetSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.value !== undefined) {
      const valueBytes = decisionViewJsonBytes(value.value);
      if (valueBytes === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Decision view result value must be JSON-serializable",
          path: ["value"],
        });
      } else if (valueBytes > REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Decision view result value exceeds ${REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES} bytes`,
          path: ["value"],
        });
      }
    }
  });

const createIssueThreadInteractionCommon = {
  resolverPolicy: issueThreadInteractionResolverPolicySchema.optional(),
  addresseeAgentId: z.string().guid().nullable().optional(),
  addresseeUserId: z.string().trim().min(1).nullable().optional(),
};

// Validate dual representations on creation, not when reading historical rows.
// Otherwise a partial canonical form can hide required storage questions.
const createLegacyAskUserQuestionsPayloadSchema = askUserQuestionsPayloadSchema.superRefine((value, ctx) => {
  if (!value.questionSet) return;
  const shown = new Set(value.questionSet.questions.map((question) => question.id));
  const stored = new Set(value.questions.map((question) => question.id));
  if (shown.size !== stored.size || [...shown].some((id) => !stored.has(id))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["questionSet", "questions"],
      message: "questionSet must present every questions entry with the same question IDs. Include choice questions as well as text questions; a partial form hides required answers.",
    });
  }
  const storedById = new Map(value.questions.map((question) => [question.id, question]));
  for (const [index, question] of value.questionSet.questions.entries()) {
    const storage = storedById.get(question.id);
    if (!storage) continue;
    const mismatch = (field: string) => ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["questionSet", "questions", index, field],
      message: `questionSet ${field} must match the corresponding questions entry.`,
    });
    if (question.prompt.trim() !== storage.prompt) mismatch("prompt");
    // An omitted storage flag adds no constraint; an explicit flag must agree.
    if (storage.required !== undefined && question.required !== storage.required) mismatch("required");
    const mode = question.answerMode === "multi_select" ? "multi" : "single";
    if (storage.selectionMode !== mode) mismatch("answerMode");
    if (question.answerMode === "text") {
      if (storage.options.length !== 1 || !storage.options[0].freeText) mismatch("answerMode");
    } else {
      // Text/custom-answer sentinels are storage compatibility, not visible choices.
      const choices = storage.options.filter((option) => !option.freeText);
      const canonical = new Map((question.options ?? []).map((option) => [option.id, option.label.trim()]));
      if (choices.length !== canonical.size || choices.some((option) => canonical.get(option.id) !== option.label)) mismatch("options");
      const allowsCustomAnswer = storage.allowOther === true || storage.options.some((option) => option.freeText);
      if (Boolean(question.customAnswer?.enabled) !== allowsCustomAnswer) mismatch("customAnswer");
    }
  }
});

const createAskUserQuestionsPayloadSchema = z.union([
  createLegacyAskUserQuestionsPayloadSchema,
  z.object({
    ...askUserQuestionsPayloadFields,
    // Do not discard an explicitly supplied conflicting compatibility form.
    questions: z.never().optional(),
    questionSet: paperclipQuestionSetPayloadSchema,
  }).transform(({ questions: _questions, ...value }): z.input<typeof createLegacyAskUserQuestionsPayloadSchema> => ({
    ...questionSetToAskUserQuestionsPayload(value.questionSet),
    ...value,
  })).pipe(createLegacyAskUserQuestionsPayloadSchema),
]);

export const createIssueThreadInteractionSchema = z.discriminatedUnion("kind", [
  z.object({
    ...createIssueThreadInteractionCommon,
    kind: z.literal("suggest_tasks"),
    idempotencyKey: z.string().trim().max(255).nullable().optional(),
    sourceCommentId: z.string().guid().nullable().optional(),
    sourceRunId: z.string().guid().nullable().optional(),
    title: z.string().trim().max(240).nullable().optional(),
    summary: z.string().trim().max(1000).nullable().optional(),
    continuationPolicy: issueThreadInteractionContinuationPolicySchema
      .optional()
      .default("wake_assignee"),
    payload: suggestTasksPayloadSchema,
  }),
  z.object({
    ...createIssueThreadInteractionCommon,
    kind: z.literal("ask_user_questions"),
    idempotencyKey: z.string().trim().max(255).nullable().optional(),
    sourceCommentId: z.string().guid().nullable().optional(),
    sourceRunId: z.string().guid().nullable().optional(),
    title: z.string().trim().max(240).nullable().optional(),
    summary: z.string().trim().max(1000).nullable().optional(),
    continuationPolicy: issueThreadInteractionContinuationPolicySchema
      .optional()
      .default("wake_assignee"),
    payload: createAskUserQuestionsPayloadSchema,
  }),
  z.object({
    ...createIssueThreadInteractionCommon,
    kind: z.literal("request_confirmation"),
    idempotencyKey: z.string().trim().max(255).nullable().optional(),
    sourceCommentId: z.string().guid().nullable().optional(),
    sourceRunId: z.string().guid().nullable().optional(),
    title: z.string().trim().max(240).nullable().optional(),
    summary: z.string().trim().max(1000).nullable().optional(),
    continuationPolicy: issueThreadInteractionContinuationPolicySchema
      .optional()
      .default("none"),
    payload: requestConfirmationPayloadSchema,
  }),
  z.object({
    ...createIssueThreadInteractionCommon,
    kind: z.literal("request_checkbox_confirmation"),
    idempotencyKey: z.string().trim().max(255).nullable().optional(),
    sourceCommentId: z.string().guid().nullable().optional(),
    sourceRunId: z.string().guid().nullable().optional(),
    title: z.string().trim().max(240).nullable().optional(),
    summary: z.string().trim().max(1000).nullable().optional(),
    continuationPolicy: issueThreadInteractionContinuationPolicySchema
      .optional()
      .default("wake_assignee"),
    payload: requestCheckboxConfirmationPayloadSchema,
  }),
  z.object({
    ...createIssueThreadInteractionCommon,
    kind: z.literal("request_item_verdicts"),
    idempotencyKey: z.string().trim().max(255).nullable().optional(),
    sourceCommentId: z.string().guid().nullable().optional(),
    sourceRunId: z.string().guid().nullable().optional(),
    title: z.string().trim().max(240).nullable().optional(),
    summary: z.string().trim().max(1000).nullable().optional(),
    continuationPolicy: issueThreadInteractionContinuationPolicySchema
      .optional()
      .default("wake_assignee"),
    payload: requestItemVerdictsPayloadSchema,
  }),
  z.object({
    ...createIssueThreadInteractionCommon,
    kind: z.literal("request_board_approval"),
    idempotencyKey: z.string().trim().max(255).nullable().optional(),
    sourceCommentId: z.string().uuid().nullable().optional(),
    sourceRunId: z.string().uuid().nullable().optional(),
    title: z.string().trim().max(240).nullable().optional(),
    summary: z.string().trim().max(1000).nullable().optional(),
    continuationPolicy: issueThreadInteractionContinuationPolicySchema.optional().default("wake_assignee"),
    payload: requestBoardApprovalPayloadSchema,
  }),
  z.object({
    ...createIssueThreadInteractionCommon,
    kind: z.literal("request_decision_view"),
    idempotencyKey: z.string().trim().max(255).nullable().optional(),
    sourceCommentId: z.string().guid().nullable().optional(),
    sourceRunId: z.string().guid().nullable().optional(),
    title: z.string().trim().max(240).nullable().optional(),
    summary: z.string().trim().max(1000).nullable().optional(),
    continuationPolicy: issueThreadInteractionContinuationPolicySchema
      .optional()
      .default("wake_assignee"),
    payload: requestDecisionViewPayloadSchema,
  }),
]);

export type CreateIssueThreadInteraction = z.infer<
  typeof createIssueThreadInteractionSchema
>;
export type CreateIssueThreadInteractionInput = z.input<
  typeof createIssueThreadInteractionSchema
>;

export const acceptIssueThreadInteractionSchema = z
  .object({
    rememberAction: z.boolean().optional(),
    selectedClientKeys: z
      .array(z.string().trim().min(1).max(120))
      .min(1)
      .max(50)
      .optional(),
    selectedOptionIds: z
      .array(z.string().trim().min(1).max(120))
      .max(REQUEST_CHECKBOX_CONFIRMATION_OPTION_LIMIT)
      .optional(),
    // Board-only documented basis for closing a native completion review past
    // legacy (disposition-less) landing debt when no landing proof exists.
    landingDebtCloseNote: z.string().trim().min(1).max(2000).optional(),
  })
  .superRefine((value, ctx) => {
    const seenClientKeys = new Set<string>();
    for (const [index, clientKey] of (
      value.selectedClientKeys ?? []
    ).entries()) {
      if (seenClientKeys.has(clientKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "selectedClientKeys must be unique",
          path: ["selectedClientKeys", index],
        });
        continue;
      }
      seenClientKeys.add(clientKey);
    }

    const seenOptionIds = new Set<string>();
    for (const [index, optionId] of (value.selectedOptionIds ?? []).entries()) {
      if (seenOptionIds.has(optionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "selectedOptionIds must be unique",
          path: ["selectedOptionIds", index],
        });
        continue;
      }
      seenOptionIds.add(optionId);
    }
  });
export type AcceptIssueThreadInteraction = z.infer<
  typeof acceptIssueThreadInteractionSchema
>;

/** Records an agent's interpretation of a real user reply without widening resolver permissions. */
export const resolveConfirmationFromCommentSchema = z.object({
  commentId: z.string().guid(),
  decision: z.enum(["accept", "reject"]),
  selectedOptionIds: z.array(z.string().trim().min(1).max(120))
    .max(REQUEST_CHECKBOX_CONFIRMATION_OPTION_LIMIT).optional(),
  reason: z.string().trim().max(4000).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.decision === "reject" && value.selectedOptionIds !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["selectedOptionIds"], message: "Selections apply only to acceptance" });
  }
  if (value.selectedOptionIds && new Set(value.selectedOptionIds).size !== value.selectedOptionIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["selectedOptionIds"], message: "Selections must be unique" });
  }
});
export type ResolveConfirmationFromComment = z.infer<typeof resolveConfirmationFromCommentSchema>;

export const rejectIssueThreadInteractionSchema = z.object({
  reason: z.string().trim().max(4000).optional(),
});
export type RejectIssueThreadInteraction = z.infer<
  typeof rejectIssueThreadInteractionSchema
>;

export const cancelIssueThreadInteractionSchema = z.object({
  reason: z.string().trim().max(4000).optional(),
});
export type CancelIssueThreadInteraction = z.infer<
  typeof cancelIssueThreadInteractionSchema
>;

export const skipIssueThreadInteractionSchema = z.object({
  reason: z.string().trim().max(4000).optional(),
});
export type SkipIssueThreadInteraction = z.infer<
  typeof skipIssueThreadInteractionSchema
>;

export const withdrawIssueThreadInteractionSchema = z.object({
  reason: z.string().trim().max(4000).optional(),
});
export type WithdrawIssueThreadInteraction = z.infer<
  typeof withdrawIssueThreadInteractionSchema
>;

export const respondIssueThreadInteractionSchema = z.object({
  answers: z.array(askUserQuestionsAnswerSchema).max(64),
  summaryMarkdown: multilineTextSchema
    .pipe(z.string().max(20000))
    .nullable()
    .optional(),
});
export type RespondIssueThreadInteraction = z.infer<
  typeof respondIssueThreadInteractionSchema
>;

export const submitIssueThreadInteractionVerdictsSchema = z
  .object({
    verdicts: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(120),
          verdict: requestItemVerdictValueSchema,
          reason: z.string().trim().max(4000).nullable().optional(),
        }),
      )
      .min(1)
      .max(REQUEST_ITEM_VERDICTS_ITEM_LIMIT),
  })
  .superRefine((value, ctx) => {
    const itemIds = new Set<string>();
    for (const [index, verdict] of value.verdicts.entries()) {
      if (itemIds.has(verdict.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "verdict item ids must be unique",
          path: ["verdicts", index, "id"],
        });
      }
      itemIds.add(verdict.id);
    }
  });
export type SubmitIssueThreadInteractionVerdicts = z.infer<
  typeof submitIssueThreadInteractionVerdictsSchema
>;

export const submitIssueThreadInteractionDecisionSchema = z
  .object({
    value: z.unknown(),
    summary: z.string().trim().min(1).max(REQUEST_DECISION_VIEW_MAX_SUMMARY_CHARS),
  })
  .strict()
  .superRefine((body, ctx) => {
    const valueBytes = decisionViewJsonBytes(body.value);
    if (valueBytes === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Decision value must be JSON-serializable",
        path: ["value"],
      });
    } else if (valueBytes > REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Decision value exceeds ${REQUEST_DECISION_VIEW_MAX_RESULT_VALUE_BYTES} bytes`,
        path: ["value"],
      });
    }
  });
export type SubmitIssueThreadInteractionDecision = z.infer<
  typeof submitIssueThreadInteractionDecisionSchema
>;

export const linkIssueApprovalSchema = z.object({
  approvalId: z.string().guid(),
});

export type LinkIssueApproval = z.infer<typeof linkIssueApprovalSchema>;

export const createIssueAttachmentMetadataSchema = z.object({
  issueCommentId: z.string().guid().optional().nullable(),
  // A file attached to the task itself, not a comment-composer upload. Sent as
  // a multipart field, so the string forms are accepted.
  issueLevel: z
    .union([z.boolean(), z.enum(["true", "false"]).transform((value) => value === "true")])
    .optional(),
});

export type CreateIssueAttachmentMetadata = z.infer<
  typeof createIssueAttachmentMetadataSchema
>;

export const ISSUE_DOCUMENT_FORMATS = ["markdown"] as const;

export const issueDocumentFormatSchema = z.enum(ISSUE_DOCUMENT_FORMATS);

export const upsertIssueDocumentSchema = z.object({
  title: z.string().trim().max(200).nullable().optional(),
  format: issueDocumentFormatSchema,
  body: z.string().max(524288),
  changeSummary: z.string().trim().max(500).nullable().optional(),
  baseRevisionId: z.string().guid().nullable().optional(),
});

export const restoreIssueDocumentRevisionSchema = z.object({});

export type IssueDocumentFormat = z.infer<typeof issueDocumentFormatSchema>;
export type UpsertIssueDocument = z.infer<typeof upsertIssueDocumentSchema>;
export type RestoreIssueDocumentRevision = z.infer<
  typeof restoreIssueDocumentRevisionSchema
>;
