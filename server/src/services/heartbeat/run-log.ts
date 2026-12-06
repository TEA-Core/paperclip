import type { heartbeatRuns } from "@paperclipai/db";
import { appendWithByteCap, MAX_EXCERPT_BYTES, parseObject } from "../../adapters/utils.js";
import {
  redactCurrentUserText,
  redactCurrentUserValue,
  redactSecretTokens,
  type CurrentUserRedactionOptions,
} from "../../log-redaction.js";
import { REDACTED_EVENT_VALUE, redactEventPayload, redactSensitiveText, sanitizeRecord } from "../../redaction.js";
import { redactInvitationTokens } from "../../middleware/invitation-token-redaction.js";

const MAX_PERSISTED_LOG_CHUNK_CHARS = 64 * 1024;
const MAX_RUN_EVENT_PAYLOAD_STRING_CHARS = 16 * 1024;
const MAX_RUN_EVENT_PAYLOAD_ARRAY_ITEMS = 50;
const MAX_RUN_EVENT_PAYLOAD_OBJECT_KEYS = 100;
const MAX_RUN_EVENT_PAYLOAD_DEPTH = 6;
const INLINE_BASE64_IMAGE_DATA_RE =
  /("type":"image","source":\{"type":"base64","data":")([A-Za-z0-9+/=]{1024,})(")/g;

export function appendExcerpt(prev: string, chunk: string) {
  return appendWithByteCap(prev, chunk, MAX_EXCERPT_BYTES);
}

function truncateRunEventString(value: string) {
  if (value.length <= MAX_RUN_EVENT_PAYLOAD_STRING_CHARS) return value;
  const omittedChars = value.length - MAX_RUN_EVENT_PAYLOAD_STRING_CHARS;
  return `${value.slice(0, MAX_RUN_EVENT_PAYLOAD_STRING_CHARS)}\n[truncated ${omittedChars} chars]`;
}

function boundRunEventValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return truncateRunEventString(value);
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_RUN_EVENT_PAYLOAD_DEPTH) {
      return {
        _truncated: true,
        type: "array",
        originalLength: value.length,
      };
    }
    const bounded = value
      .slice(0, MAX_RUN_EVENT_PAYLOAD_ARRAY_ITEMS)
      .map((entry) => boundRunEventValue(entry, depth + 1, seen));
    if (value.length > MAX_RUN_EVENT_PAYLOAD_ARRAY_ITEMS) {
      bounded.push({
        _truncated: true,
        omittedItems: value.length - MAX_RUN_EVENT_PAYLOAD_ARRAY_ITEMS,
      });
    }
    return bounded;
  }
  if (typeof value !== "object" || value === undefined) {
    return null;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  const entries = Object.entries(value as Record<string, unknown>);
  if (depth >= MAX_RUN_EVENT_PAYLOAD_DEPTH) {
    const bounded = {
      _truncated: true,
      type: "object",
      keys: entries.map(([key]) => key).slice(0, 20),
    };
    seen.delete(value);
    return bounded;
  }

  const out: Record<string, unknown> = {};
  for (const [key, entryValue] of entries.slice(
    0,
    MAX_RUN_EVENT_PAYLOAD_OBJECT_KEYS,
  )) {
    out[key] = boundRunEventValue(entryValue, depth + 1, seen);
  }
  if (entries.length > MAX_RUN_EVENT_PAYLOAD_OBJECT_KEYS) {
    out._truncated = true;
    out._omittedKeys = entries.length - MAX_RUN_EVENT_PAYLOAD_OBJECT_KEYS;
  }
  seen.delete(value);
  return out;
}

export function boundHeartbeatRunEventPayloadForStorage(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const bounded = boundRunEventValue(payload, 0, new WeakSet());
  return parseObject(bounded) ?? { _truncated: true };
}

// First-class driver/Postgres error text for the `error` column on
// heartbeat_run_events (SUP-15309). The value is stored in the dedicated
// `error` column verbatim and is intentionally NOT passed through the payload
// bounder (boundHeartbeatRunEventPayloadForStorage), whose 16KB string bound is
// exactly what truncated the SUP-15254 error away.
//
// Drizzle wraps driver failures in a `DrizzleQueryError` whose `.message` is the
// top-line "Failed query: ..." and whose own `.stack` is a fresh
// captureStackTrace that never includes the cause; the real Postgres/driver
// error (message, SQLSTATE code, detail, constraint) is reachable ONLY on
// `.cause` (the repo's server/src/db-errors.ts walks this same chain). To retain
// the *underlying* driver error — the whole point of this column — we walk the
// cause chain to the deepest node and format from it, so a large driver error is
// captured intact rather than shadowed by the wrapper's redundant top line.
const RUN_EVENT_ERROR_MAX_CAUSE_DEPTH = 4;

// Walks `.cause` links to the deepest error. Bounded to a small depth and
// cycle-guarded so a malformed chain can never loop.
function runEventErrorDeepestCause(err: unknown): unknown {
  let current: unknown = err;
  let depth = 0;
  while (
    typeof current === "object" &&
    current !== null &&
    depth <= RUN_EVENT_ERROR_MAX_CAUSE_DEPTH
  ) {
    const next = (current as { cause?: unknown }).cause;
    if (typeof next !== "object" || next === null || next === current) break;
    current = next;
    depth += 1;
  }
  return current;
}

// Renders the deepest error node as a single retained string: its stack (which
// carries the driver message + frames) or, lacking that, its message; the
// SQLSTATE code / detail / constraint are appended where the driver surfaces
// them so the exact Postgres failure is reproducible from the row alone.
function runEventErrorNodeText(node: unknown): string | undefined {
  if (node === null || node === undefined) return undefined;
  const record = typeof node === "object" ? (node as Record<string, unknown>) : undefined;
  const stack =
    typeof record?.stack === "string" && record.stack.length > 0 ? record.stack : undefined;
  const message =
    typeof record?.message === "string" && record.message.length > 0
      ? record.message
      : node instanceof Error && node.message.length > 0
        ? node.message
        : undefined;
  const base = stack ?? message ?? String(node);
  const code =
    typeof record?.code === "string" && record.code.length > 0 ? `code: ${record.code}` : undefined;
  const detail =
    typeof record?.detail === "string" && record.detail.length > 0
      ? `detail: ${record.detail}`
      : undefined;
  const constraint =
    typeof record?.constraint === "string" && record.constraint.length > 0
      ? `constraint: ${record.constraint}`
      : typeof record?.constraint_name === "string" && record.constraint_name.length > 0
        ? `constraint: ${record.constraint_name}`
        : undefined;
  const parts = [base, code, detail, constraint].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function runEventErrorText(err: unknown): string | undefined {
  return runEventErrorNodeText(runEventErrorDeepestCause(err));
}

export interface HeartbeatRunEventInput {
  eventType: string;
  stream?: "system" | "stdout" | "stderr";
  level?: "info" | "warn" | "error";
  color?: string;
  message?: string;
  payload?: Record<string, unknown>;
  error?: string;
}

// Builds the exact heartbeat_run_events insert values for a run event. Extracted
// (and exported) so the retention contract is unit-testable: the `error` field is
// never truncated (it gets the same secret and current-user redaction as `message`)
// and is NOT passed through the payload bounder, while `payload` is bounded as before.
export function buildRunEventInsertValues(params: {
  run: Pick<typeof heartbeatRuns.$inferSelect, "companyId" | "id" | "agentId">;
  seq: number;
  event: HeartbeatRunEventInput;
  currentUserRedactionOptions?: CurrentUserRedactionOptions;
}) {
  const { run, seq, event, currentUserRedactionOptions } = params;
  const sanitizedMessage = event.message
    ? redactSensitiveText(
        redactCurrentUserText(event.message, currentUserRedactionOptions),
      )
    : event.message;
  const sanitizedError = event.error
    ? redactSensitiveText(
        redactCurrentUserText(event.error, currentUserRedactionOptions),
      )
    : event.error;
  const boundedPayload = event.payload
    ? boundHeartbeatRunEventPayloadForStorage(event.payload)
    : event.payload;
  const secretSanitizedPayload = boundedPayload ? redactEventPayload(boundedPayload) : boundedPayload;
  const sanitizedPayload = secretSanitizedPayload
    ? redactCurrentUserValue(secretSanitizedPayload, currentUserRedactionOptions)
    : secretSanitizedPayload;
  return {
    companyId: run.companyId,
    runId: run.id,
    agentId: run.agentId,
    seq,
    eventType: event.eventType,
    stream: event.stream,
    level: event.level,
    color: event.color,
    message: sanitizedMessage,
    error: sanitizedError,
    payload: sanitizedPayload,
  };
}

/**
 * Names + Postgres codes along the error `cause` chain (bounded depth). Drizzle/postgres.js
 * wrap driver failures, so the real Postgres error class and SQLSTATE are reachable only by
 * walking the chain (same walk as `isUniqueViolation` in db-errors.ts).
 */
export function contextSnapshotWriteErrorClasses(
  error: unknown,
): Array<{ name: string; code: string | null }> {
  const classes: Array<{ name: string; code: string | null }> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { name?: unknown; code?: unknown; cause?: unknown };
    const name =
      typeof candidate.name === "string" && candidate.name.length > 0
        ? candidate.name
        : current instanceof Error
          ? "Error"
          : String(current);
    const code = typeof candidate.code === "string" && candidate.code.length > 0 ? candidate.code : null;
    classes.push({ name, code });
    current = candidate.cause;
  }
  return classes;
}

// Builds the heartbeat_run_events input emitted when a guarded
// `heartbeat_runs.context_snapshot` write fails (SUP-15431). The `error` column
// carries the deepest driver error text verbatim (only current-user identity is
// redacted downstream, and it is NOT run through the payload bounder), so a
// future guarded failure is diagnosable from GET /api/heartbeat-runs/{runId}/
// events rather than only container logs. The payload keeps the write site, the
// run id, and the bounded error-class chain for the incident signature.
export function buildContextSnapshotWriteFailureEvent(failure: {
  error: unknown;
  writeSite: string;
  runId: string;
}): HeartbeatRunEventInput {
  return {
    eventType: "error",
    stream: "system",
    level: "error",
    message: `heartbeat_runs.context_snapshot write failed at ${failure.writeSite}; continuing run without persisting this snapshot`,
    error: runEventErrorText(failure.error),
    payload: {
      writeSite: failure.writeSite,
      runId: failure.runId,
      errorClasses: contextSnapshotWriteErrorClasses(failure.error),
    },
  };
}

function redactInlineBase64ImageData(chunk: string) {
  return chunk.replace(
    INLINE_BASE64_IMAGE_DATA_RE,
    (_match, prefix: string, data: string, suffix: string) =>
      `${prefix}[omitted base64 image data: ${data.length} chars]${suffix}`,
  );
}

// The run log is a plain-file diagnostic copy that local agents running as the
// same OS user can read. Invitation join links are bearer credentials, so the
// log keeps the route and drops the token, as HTTP logs do. The reply the
// person reads is built from database run events, not from this file.
function redactRunLogInvitationTokens(text: string, enabled: boolean) {
  return enabled ? redactInvitationTokens(text, REDACTED_EVENT_VALUE) : text;
}

export function compactRunLogChunk(
  chunk: string,
  maxChars = MAX_PERSISTED_LOG_CHUNK_CHARS,
  options: { redactInvitations?: boolean } = {},
) {
  const normalized = redactRunLogInvitationTokens(
    redactSensitiveText(redactInlineBase64ImageData(chunk)), options.redactInvitations !== false);
  if (normalized.length <= maxChars) return normalized;

  const headChars = Math.max(0, Math.floor(maxChars * 0.6));
  const tailChars = Math.max(0, Math.floor(maxChars * 0.25));
  const omittedChars = Math.max(0, normalized.length - headChars - tailChars);
  const marker = `\n[paperclip truncated run log chunk: omitted ${omittedChars} chars]\n`;
  return `${normalized.slice(0, headChars)}${marker}${normalized.slice(normalized.length - tailChars)}`;
}


interface CanonicalNativeLogRedaction {
  redactIdentity: <T>(value: T) => T;
  currentUser: CurrentUserRedactionOptions;
  /** False only to reproduce logs written before invite tokens were redacted. */
  redactInvitations?: boolean;
}

function omitCanonicalImageData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitCanonicalImageData);
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  const result = Object.fromEntries(Object.entries(object).map(([key, child]) =>
    [key, omitCanonicalImageData(child)]));
  const source = object.source as Record<string, unknown> | undefined;
  if (object.type === "image" && source?.type === "base64" &&
    typeof source.data === "string" && /^[A-Za-z0-9+/=]{1024,}$/.test(source.data)) {
    result.source = { ...(result.source as Record<string, unknown>),
      data: `[omitted base64 image data: ${source.data.length} chars]` };
  }
  return result;
}

// Fork (SUP-8631): run-log text is also scanned with redactSecretTokens. Apply it
// to every string leaf so canonical envelopes get it without regexing encoded JSON.
function redactCanonicalSecretTokens(value: unknown): unknown {
  if (typeof value === "string") return redactSecretTokens(value);
  if (Array.isArray(value)) return value.map(redactCanonicalSecretTokens);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactCanonicalSecretTokens(child)]));
}

/** Only complete envelopes supplied by the durable native exporter use this path.
 * Redact complete JSON values before encoding so quoted secrets cannot damage
 * the record's structure. Image omission uses the existing field/length policy.
 * The object writer separately bounds the complete encoded outer record.
 */
export function redactCanonicalNativeRunLogChunk(chunk: string, options: CanonicalNativeLogRedaction) {
  const envelope = JSON.parse(chunk);
  if (envelope?.type !== "paperclip.prp.event" || !envelope.event ||
    typeof envelope.event !== "object" || Array.isArray(envelope.event))
    throw new Error("invalid_canonical_native_run_log_envelope");
  const projected = redactCurrentUserValue(
    options.redactIdentity(omitCanonicalImageData(envelope)), options.currentUser,
  );
  // Token characters never need JSON escaping and the marker adds none, so
  // redacting the encoded record keeps it valid JSON.
  return `${redactRunLogInvitationTokens(JSON.stringify(redactCanonicalSecretTokens(sanitizeRecord(projected as Record<string, unknown>))), options.redactInvitations !== false)}\n`;
}

/** New complete-value forms first; old text projections are computed only when
 * an archive needs them. An old malformed projection never repairs evidence.
 */
export function* canonicalNativeRunLogRedactionForms(chunk: string, options: CanonicalNativeLogRedaction) {
  // Current invite-token redaction first; logs written by an earlier release
  // kept the token and must still verify after an upgrade.
  for (const redactInvitations of [true, false]) {
    for (const enabled of [false, true])
      yield redactCanonicalNativeRunLogChunk(chunk, {
        ...options, redactInvitations, currentUser: { ...options.currentUser, enabled },
      });
    for (const enabled of [false, true])
      yield compactRunLogChunk(redactCurrentUserText(options.redactIdentity(chunk), {
        ...options.currentUser, enabled,
      }), Number.MAX_SAFE_INTEGER, { redactInvitations });
  for (const enabled of [false, true]) {
    const textForm = compactRunLogChunk(redactCurrentUserText(options.redactIdentity(chunk), {
      ...options.currentUser, enabled,
    }), Number.MAX_SAFE_INTEGER);
    // Fork (SUP-8631): the fork's text path also applied redactSecretTokens, so
    // archives it wrote carry that projection too.
    const forkTextForm = redactSecretTokens(textForm);
    if (forkTextForm !== textForm) yield forkTextForm;
  }
  }
}
