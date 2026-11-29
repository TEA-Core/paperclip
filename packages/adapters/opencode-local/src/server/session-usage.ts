/**
 * OpenCode V2 per-run usage accounting.
 *
 * `session.usage.updated` events and the `GET /api/session/{id}` payload carry
 * the session's cumulative tokens and cost. Only a run that started its
 * session reports those totals: nobody else can be on a session before the run
 * that created it hands it back, so the totals are exactly what the run spent,
 * title generation included.
 *
 * A resumed session's totals include prior runs and move with any overlapping
 * run on the same session, so a resumed run is charged its own usage records
 * instead. Each run drives its own `opencode serve` process, and a process's
 * event stream carries only the model calls that process made: one
 * `session.step.ended` per assistant message (keyed by its message id) and one
 * `session.compaction.ended`/`failed` per compaction, each with that call's
 * tokens and cost. A step whose record never reached the stream (upstream
 * anomalyco/opencode#53207) is read back from its message after the turn.
 * Step records are keyed by message and compaction records by compaction, so
 * no run is charged another run's usage and no record counts twice. Either
 * way the result is per-run, which is what the adapter's
 * `usageBasis: "per_run"` result promises the server.
 */
export type OpenCodeSessionUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export type OpenCodeSessionTotals = {
  usage: OpenCodeSessionUsage;
  costUsd: number | null;
};

/** How the reconciled usage was derived, recorded on the run result. */
export type OpenCodeRunUsageSource = "session_usage" | "run_records";

export type OpenCodeRunUsageReconciliation = {
  usage: OpenCodeSessionUsage;
  costUsd: number | null;
  usageBasis: "per_run";
  source: OpenCodeRunUsageSource;
  /**
   * True only when the totals come from a complete final record: the
   * post-turn `GET /api/session/{id}` reading, or a last
   * `session.usage.updated` event that carried every counter. A partial last
   * update or the step-sum fallback is reported, but never as complete.
   */
  complete: boolean;
  /** Why the usage is not complete, or which counters were refused. */
  issues: string[];
};

/** The sum of one run's own usage records (see summarizeOpenCodeRunRecords). */
export type OpenCodeRunRecordsUsage = {
  usage: OpenCodeSessionUsage;
  /** Null when any token-bearing record has no valid cost (unpriced). */
  costUsd: number | null;
  /**
   * True when the turn finished, every step the run started has a usage
   * record, and no record had a refused counter.
   */
  complete: boolean;
  /** Refused counters, steps without a record, or an unfinished turn. */
  issues: string[];
};

/**
 * The raw cumulative OpenCode counters, kept apart so a partial
 * `session.usage.updated` event can be merged field by field. An absent field
 * means "not reported yet", never zero.
 */
export type OpenCodeSessionCounters = {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
};

/** One usage record parsed field by field, with what it was missing. */
export type OpenCodeSessionCountersReading = {
  counters: OpenCodeSessionCounters;
  /** Every required counter was present and no present counter was invalid. */
  complete: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function asNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * `tokens.cache` is optional: absent or null reads as no cache counters. A
 * present value that is not an object is malformed (null here), never zero.
 */
function readCacheRecord(value: unknown): Record<string, unknown> | null {
  return value === undefined || value === null ? {} : asRecord(value);
}

/**
 * Read the raw OpenCode counter names (`tokens.input/output/reasoning`,
 * `tokens.cache.read/write`, `cost`) shared by `session.usage.updated` events
 * and the session payload. Missing optional counters count as zero; a present
 * but invalid counter makes the payload untrustworthy, so the caller keeps its
 * existing accounting instead of replacing it with a synthetic value.
 */
function sessionTotalsFromPayload(payload: Record<string, unknown>): OpenCodeSessionTotals | null {
  const tokens = asRecord(payload.tokens);
  if (!tokens) return null;
  const cache = readCacheRecord(tokens.cache);
  if (!cache) return null;

  const input = asNonNegativeInteger(tokens.input);
  const output = asNonNegativeInteger(tokens.output);
  if (input === null || output === null) return null;
  const reasoning = tokens.reasoning === undefined ? 0 : asNonNegativeInteger(tokens.reasoning);
  const cached = cache.read === undefined ? 0 : asNonNegativeInteger(cache.read);
  const written = cache.write === undefined ? 0 : asNonNegativeInteger(cache.write);
  if (reasoning === null || cached === null || written === null) return null;

  // OpenCode charges cache writes as fresh input and reasoning as output; the
  // adapter's UsageSummary folds both the same way.
  const inputTokens = input + written;
  const outputTokens = output + reasoning;
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) return null;

  const cost = payload.cost;
  const costUsd = cost === undefined || cost === null ? null : asNonNegativeNumber(cost);
  if (costUsd === null && cost !== undefined && cost !== null) return null;

  return {
    usage: { inputTokens, cachedInputTokens: cached, outputTokens },
    costUsd,
  };
}

/**
 * Read a usage payload field by field. Unlike `sessionTotalsFromPayload`, a
 * partial or partly invalid payload still yields the counters it did carry,
 * flagged incomplete, so a later partial update is merged instead of lost.
 */
export function readOpenCodeSessionCounters(payload: unknown): OpenCodeSessionCountersReading {
  const record = asRecord(payload);
  const tokens = record ? asRecord(record.tokens) : null;
  if (!record || !tokens) return { counters: {}, complete: false };
  const cache = readCacheRecord(tokens.cache);
  const counters: OpenCodeSessionCounters = {};
  let complete = cache !== null;
  const take = (
    key: keyof OpenCodeSessionCounters,
    value: unknown,
    required: boolean,
    read: (value: unknown) => number | null,
  ) => {
    if (value === undefined || value === null) {
      if (required) complete = false;
      return;
    }
    const parsed = read(value);
    if (parsed === null) {
      complete = false;
      return;
    }
    counters[key] = parsed;
  };
  take("input", tokens.input, true, asNonNegativeInteger);
  take("output", tokens.output, true, asNonNegativeInteger);
  take("reasoning", tokens.reasoning, false, asNonNegativeInteger);
  take("cacheRead", cache?.read, false, asNonNegativeInteger);
  take("cacheWrite", cache?.write, false, asNonNegativeInteger);
  take("cost", record.cost, false, asNonNegativeNumber);
  return { counters, complete };
}

/**
 * Merge cumulative counters field by field. Each counter only grows within a
 * session, so the larger value is the later one: a partial update never
 * overwrites a later value with an earlier one and never clears a field.
 */
export function mergeOpenCodeSessionCounters(
  previous: OpenCodeSessionCounters,
  next: OpenCodeSessionCounters,
): OpenCodeSessionCounters {
  const merged: OpenCodeSessionCounters = { ...previous };
  for (const key of Object.keys(next) as Array<keyof OpenCodeSessionCounters>) {
    const value = next[key];
    if (value === undefined) continue;
    const prior = merged[key];
    merged[key] = prior === undefined ? value : Math.max(prior, value);
  }
  return merged;
}

/**
 * Fold merged counters into session totals, the same way as a complete
 * payload: cache writes count as input and reasoning as output. A counter not
 * reported yet folds as zero; the caller keeps the completeness flag.
 */
export function foldOpenCodeSessionCounters(counters: OpenCodeSessionCounters): OpenCodeSessionTotals | null {
  const inputTokens = (counters.input ?? 0) + (counters.cacheWrite ?? 0);
  const outputTokens = (counters.output ?? 0) + (counters.reasoning ?? 0);
  const cachedInputTokens = counters.cacheRead ?? 0;
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) return null;
  return {
    usage: { inputTokens, cachedInputTokens, outputTokens },
    costUsd: counters.cost ?? null,
  };
}

/**
 * Merge two readings of cumulative session totals field by field, keeping the
 * larger (later) value of each counter and the known cost over an unknown one.
 */
export function mergeOpenCodeSessionTotals(
  previous: OpenCodeSessionTotals | null,
  next: OpenCodeSessionTotals | null,
): OpenCodeSessionTotals | null {
  if (!previous) return next;
  if (!next) return previous;
  return {
    usage: {
      inputTokens: Math.max(previous.usage.inputTokens, next.usage.inputTokens),
      cachedInputTokens: Math.max(previous.usage.cachedInputTokens, next.usage.cachedInputTokens),
      outputTokens: Math.max(previous.usage.outputTokens, next.usage.outputTokens),
    },
    costUsd:
      previous.costUsd === null
        ? next.costUsd
        : next.costUsd === null
          ? previous.costUsd
          : Math.max(previous.costUsd, next.costUsd),
  };
}

/** One message's usage, summed from its merged records, with what they refused. */
export type OpenCodeStepUsageReading = {
  usage: OpenCodeSessionUsage;
  /** Null when the message carries token counters but no valid cost. */
  costUsd: number | null;
  issues: string[];
};

/** The billable fields of a usage record, in the order their issues are named. */
const USAGE_RECORD_FIELDS = [
  "tokens.input",
  "tokens.output",
  "tokens.reasoning",
  "tokens.cache.read",
  "tokens.cache.write",
  "cost",
] as const;
type OpenCodeUsageRecordField = (typeof USAGE_RECORD_FIELDS)[number];
type OpenCodeUsageRecordRefusal = OpenCodeUsageRecordField | "tokens.cache";
const REFUSABLE_USAGE_RECORD_FIELDS: ReadonlySet<string> = new Set([...USAGE_RECORD_FIELDS, "tokens.cache"]);

/** Fields a token-bearing record must carry before its message is recorded. */
const REQUIRED_USAGE_RECORD_FIELDS: ReadonlySet<OpenCodeUsageRecordField> = new Set(["tokens.input", "tokens.output", "cost"]);

/**
 * What a run's records said about one message's usage (its step event, a
 * failed step, a compaction, its message read back), merged field by field.
 */
export type OpenCodeUsageRecord = {
  /** The first record's label, naming the message in issues. */
  label: string;
  /** Some record carried a token counter object. */
  tokens: boolean;
  /** Some record carried a valid `tokens.cache` object. */
  cache: boolean;
  /** The valid value of each field some record carried. */
  values: Partial<Record<OpenCodeUsageRecordField, number>>;
  /** Fields some record refused and no record carried valid. */
  refused: Partial<Record<OpenCodeUsageRecordRefusal, string>>;
};

/**
 * Read one usage record: a `step_finish` part, or a step, compaction or
 * message record carrying `tokens` and `cost`. A counter that is present
 * but not a non-negative safe integer (a cost that is not a non-negative
 * number) is refused, never clamped or floored into the total. A message
 * read back carries only its valid fields and names the refused ones in
 * `refused` (see backfillOpenCodeUsageRecordPart).
 */
export function readOpenCodeUsageRecord(part: unknown, label: string): OpenCodeUsageRecord {
  const raw = asRecord(part) ?? {};
  const tokens = asRecord(raw.tokens);
  const cache = tokens ? readCacheRecord(tokens.cache) : null;
  const record: OpenCodeUsageRecord = {
    label,
    tokens: tokens !== null,
    cache: cache !== null && tokens?.cache !== undefined && tokens.cache !== null,
    values: {},
    refused: {},
  };
  const refuse = (name: OpenCodeUsageRecordRefusal, value: unknown) => {
    record.refused[name] = `${label}: ${name} refused (${JSON.stringify(value) ?? String(value)})`;
  };
  const take = (name: OpenCodeUsageRecordField, value: unknown, read: (value: unknown) => number | null) => {
    if (value === undefined || value === null) return;
    const parsed = read(value);
    if (parsed === null) refuse(name, value);
    else record.values[name] = parsed;
  };
  if (tokens) {
    if (!cache) refuse("tokens.cache", tokens.cache);
    take("tokens.input", tokens.input, asNonNegativeInteger);
    take("tokens.output", tokens.output, asNonNegativeInteger);
    take("tokens.reasoning", tokens.reasoning, asNonNegativeInteger);
    take("tokens.cache.read", cache?.read, asNonNegativeInteger);
    take("tokens.cache.write", cache?.write, asNonNegativeInteger);
  }
  take("cost", raw.cost, asNonNegativeNumber);
  if (Array.isArray(raw.refused)) {
    for (const name of raw.refused) {
      if (typeof name !== "string" || !REFUSABLE_USAGE_RECORD_FIELDS.has(name)) continue;
      record.refused[name as OpenCodeUsageRecordRefusal] ??= `${label}: ${name} refused`;
    }
  }
  return record;
}

/**
 * Merge a later record for the same message into the earlier ones, field by
 * field. A valid value is never replaced by a missing or refused one; a
 * refusal stands only until some record carries that field valid.
 */
export function mergeOpenCodeUsageRecords(
  previous: OpenCodeUsageRecord | undefined,
  next: OpenCodeUsageRecord,
): OpenCodeUsageRecord {
  if (!previous) return next;
  const merged: OpenCodeUsageRecord = {
    label: previous.label,
    tokens: previous.tokens || next.tokens,
    cache: previous.cache || next.cache,
    values: { ...previous.values, ...next.values },
    refused: { ...next.refused, ...previous.refused },
  };
  for (const name of Object.keys(merged.values) as OpenCodeUsageRecordField[]) delete merged.refused[name];
  if (merged.cache) delete merged.refused["tokens.cache"];
  return merged;
}

/**
 * Sum one message's merged records. Cache writes count as input and
 * reasoning as output, matching the session totals. The issues name a
 * missing token counter object, a missing required field (input, output or
 * cost: an absent cost is unpriced, never a free $0), and every field still
 * refused; a message is recorded only when there are none. A record with
 * token counters but no valid cost is unpriced (null cost); a record without
 * token counters keeps the cost it carries.
 */
export function summarizeOpenCodeUsageRecord(record: OpenCodeUsageRecord): OpenCodeStepUsageReading {
  const issues: string[] = [];
  if (!record.tokens) issues.push(`${record.label}: no token counters`);
  if (record.refused["tokens.cache"]) issues.push(record.refused["tokens.cache"]);
  for (const name of USAGE_RECORD_FIELDS) {
    const refused = record.refused[name];
    if (refused) issues.push(refused);
    else if (record.tokens && REQUIRED_USAGE_RECORD_FIELDS.has(name) && record.values[name] === undefined) {
      issues.push(`${record.label}: ${name} missing`);
    }
  }
  const values = record.values;
  return {
    usage: {
      inputTokens: (values["tokens.input"] ?? 0) + (values["tokens.cache.write"] ?? 0),
      cachedInputTokens: values["tokens.cache.read"] ?? 0,
      outputTokens: (values["tokens.output"] ?? 0) + (values["tokens.reasoning"] ?? 0),
    },
    costUsd: values.cost ?? (record.tokens ? null : 0),
    issues,
  };
}

/**
 * The usage-record part for a message read back: only its valid fields, plus
 * the names of the fields it refused, so merging it never replaces a valid
 * value and a refused field keeps the message unrecorded. Null when the
 * message carries no token counters or no valid field.
 */
export function backfillOpenCodeUsageRecordPart(message: unknown): Record<string, unknown> | null {
  const record = readOpenCodeUsageRecord(message, "message");
  const values = record.values;
  if (!record.tokens || Object.keys(values).length === 0) return null;
  const refused = Object.keys(record.refused);
  return {
    tokens: {
      input: values["tokens.input"],
      output: values["tokens.output"],
      reasoning: values["tokens.reasoning"],
      cache: record.cache ? { read: values["tokens.cache.read"], write: values["tokens.cache.write"] } : undefined,
    },
    cost: values.cost,
    refused: refused.length > 0 ? refused : undefined,
  };
}

/**
 * Sum one run's own usage records. `records` holds one reading per message,
 * its records merged field by field; `opened` names every step the run
 * started; `turnFinished` says the turn reached its outcome and the
 * transport read back every step it could. The sum is complete only when the
 * turn finished, every opened step has a record, and no record refused a
 * counter. The cost is null (unpriced) when any record's cost is, so a
 * partly priced run never reports its priced part as the known total.
 */
export function summarizeOpenCodeRunRecords(input: {
  records: ReadonlyMap<string, OpenCodeStepUsageReading>;
  opened: Iterable<string>;
  turnFinished: boolean;
}): OpenCodeRunRecordsUsage {
  const usage: OpenCodeSessionUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let costUsd: number | null = 0;
  const issues: string[] = [];
  for (const record of input.records.values()) {
    usage.inputTokens += record.usage.inputTokens;
    usage.cachedInputTokens += record.usage.cachedInputTokens;
    usage.outputTokens += record.usage.outputTokens;
    costUsd = costUsd === null || record.costUsd === null ? null : costUsd + record.costUsd;
    issues.push(...record.issues);
  }
  for (const key of input.opened) {
    if (!input.records.has(key)) issues.push(`${key}: no usage record`);
  }
  if (!input.turnFinished) issues.push("turn did not finish; usage after the last record may be missing");
  return { usage, costUsd, complete: issues.length === 0, issues };
}

/**
 * Parse the `GET /api/session/{id}` payload. Returns null when the payload
 * does not carry complete token counters, so callers keep the stdout
 * accounting instead of replacing it with a synthetic value.
 */
export function parseOpenCodeSessionTotals(raw: string): OpenCodeSessionTotals | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const root = asRecord(parsed);
  if (!root) return null;
  // `opencode api` wraps responses in `{ data: ... }`; accept the bare session
  // shape too so the parser works across CLI output changes.
  const payload =
    asRecord(root.data) ??
    asRecord(root.info) ??
    asRecord(root.session) ??
    root;
  return sessionTotalsFromPayload(payload);
}

/** Parse a `session.usage.updated` event payload into session totals. */
export function parseOpenCodeSessionUsageEvent(data: unknown): OpenCodeSessionTotals | null {
  const record = asRecord(data);
  return record ? sessionTotalsFromPayload(record) : null;
}

/**
 * Parse the normalized `session-usage` part the event mapper and the transport
 * final-reading line carry (`{ usage: { inputTokens, ... }, costUsd }`).
 */
export function parseOpenCodeSessionUsagePart(part: unknown): OpenCodeSessionTotals | null {
  const record = asRecord(part);
  if (!record) return null;
  const usage = asRecord(record.usage);
  if (!usage) return null;
  const inputTokens = asNonNegativeInteger(usage.inputTokens);
  const cachedInputTokens = asNonNegativeInteger(usage.cachedInputTokens);
  const outputTokens = asNonNegativeInteger(usage.outputTokens);
  if (inputTokens === null || cachedInputTokens === null || outputTokens === null) return null;
  const cost = record.costUsd;
  const costUsd = cost === undefined || cost === null ? null : asNonNegativeNumber(cost);
  if (costUsd === null && cost !== undefined && cost !== null) return null;
  return { usage: { inputTokens, cachedInputTokens, outputTokens }, costUsd };
}

/**
 * Reconcile this run's usage from the serve transport's durable records.
 *
 * For a run that started its session the cumulative session totals are
 * exactly what this run spent, so the result is scoped `per_run` and the
 * server's legacy session-delta heuristic steps aside. The totals are
 * `complete` only when a final record backs them: the post-turn session
 * reading, or a last `session.usage.updated` event that carried every
 * counter. When the last update was partial and no final reading arrived, the
 * merged totals may still miss a counter's latest value, so each counter takes
 * the larger of the session total and the run's own records, and the result
 * is flagged incomplete.
 *
 * A run that resumed a session is charged its own usage records: the
 * session's cumulative total includes prior runs and moves with any
 * overlapping run, so only the run's own records are attributable to it. They
 * are complete when the run's records are (see summarizeOpenCodeRunRecords).
 * A fresh run whose server reported no session usage (an older server) falls
 * back to its own records too, never marked complete because a title model
 * call has no record of its own.
 *
 * A zero cost with nonzero tokens means the model is unpriced, not free: the
 * cost is reported as null so the ledger marks it unpriced instead of $0.00.
 * Run records with any unpriced message report a null cost the same way.
 */
export function reconcileOpenCodeRunUsage(input: {
  sessionUsage: OpenCodeSessionTotals | null;
  /** False when the last usage update was partial or unreadable. */
  sessionUsageComplete?: boolean;
  /** The post-turn `GET /api/session/{id}` reading, when one was taken. */
  sessionUsageFinal?: OpenCodeSessionTotals | null;
  resumedSession: boolean;
  /** This run's own usage records, summed. */
  runUsage: OpenCodeRunRecordsUsage;
}): OpenCodeRunUsageReconciliation {
  const finalRecord = input.sessionUsageFinal ?? null;
  const cumulative = mergeOpenCodeSessionTotals(input.sessionUsage, finalRecord);
  const run = input.runUsage;
  if (cumulative && !input.resumedSession) {
    const complete = finalRecord !== null || (input.sessionUsage !== null && input.sessionUsageComplete !== false);
    const issues: string[] = [];
    let usage = cumulative.usage;
    let costUsd = cumulative.costUsd;
    if (!complete) {
      issues.push("last session usage update was partial and no final session record was read");
      issues.push(...run.issues);
      usage = {
        inputTokens: Math.max(usage.inputTokens, run.usage.inputTokens),
        cachedInputTokens: Math.max(usage.cachedInputTokens, run.usage.cachedInputTokens),
        outputTokens: Math.max(usage.outputTokens, run.usage.outputTokens),
      };
      costUsd =
        run.costUsd === null
          ? null
          : costUsd === null
            ? run.costUsd > 0 ? run.costUsd : null
            : Math.max(costUsd, run.costUsd);
    }
    const tokens = usage.inputTokens + usage.cachedInputTokens + usage.outputTokens;
    return {
      usage,
      costUsd: costUsd !== null && costUsd === 0 && tokens > 0 ? null : costUsd,
      usageBasis: "per_run",
      source: "session_usage",
      complete,
      issues,
    };
  }
  const runTokens = run.usage.inputTokens + run.usage.cachedInputTokens + run.usage.outputTokens;
  return {
    usage: run.usage,
    costUsd: run.costUsd === 0 && runTokens > 0 ? null : run.costUsd,
    usageBasis: "per_run",
    source: "run_records",
    complete: input.resumedSession && run.complete,
    issues: input.resumedSession
      ? run.issues
      : ["session reported no usage; this run's own usage records used", ...run.issues],
  };
}

/**
 * Add a retried attempt's usage to the attempt that replaced it. Each attempt
 * drives its own server and is charged only its own model calls, so the sums
 * are disjoint and the run is billed each call once. The sum is complete only
 * when both are. When either attempt's cost is unknown (unpriced) the summed
 * cost is unknown too; if the other attempt was priced, the sum is incomplete
 * and names the unpriced attempt. The source is the reporting attempt's.
 */
export function addOpenCodeRunUsage(
  earlier: OpenCodeRunUsageReconciliation,
  later: OpenCodeRunUsageReconciliation,
): OpenCodeRunUsageReconciliation {
  const unpriced = (earlier.costUsd === null) !== (later.costUsd === null);
  return {
    usage: {
      inputTokens: earlier.usage.inputTokens + later.usage.inputTokens,
      cachedInputTokens: earlier.usage.cachedInputTokens + later.usage.cachedInputTokens,
      outputTokens: earlier.usage.outputTokens + later.usage.outputTokens,
    },
    costUsd: earlier.costUsd === null || later.costUsd === null ? null : earlier.costUsd + later.costUsd,
    usageBasis: "per_run",
    source: later.source,
    complete: earlier.complete && later.complete && !unpriced,
    issues: [
      ...earlier.issues,
      ...later.issues,
      ...(unpriced ? [`${earlier.costUsd === null ? "earlier" : "later"} attempt: cost unknown (unpriced)`] : []),
    ],
  };
}
