/**
 * Router run-cap start gate (design D, slice S7).
 *
 * The router publishes a fleet run cap on `GET /api/runcap`. This module polls
 * it from the Paperclip server and gates new run starts in the heartbeat claim
 * loop for agents that opt in with `adapterConfig.routerRunCap === true`.
 *
 * - Mode comes from `PAPERCLIP_ROUTER_RUNCAP_MODE`: `off` (default), `shadow`
 *   (logs would-hold decisions and reports the running count, never holds) or
 *   `enforce` (holds queued runs while the gated running count is at the cap).
 *   An unknown value keeps the gate off. Shadow and enforce need
 *   `PAPERCLIP_ROUTER_RUNCAP_URL`; without it the gate stays off. The URL is
 *   logged only as its origin: credentials, query and fragment are dropped and
 *   the path (which may carry a token) is redacted.
 * - Poll: every 15 s with a 3 s timeout. Each poll reports the gated running
 *   count R to the router as query parameters on the same GET.
 * - Staleness: an observation older than 3 min is stale. A stale cap is held for
 *   10 min, then the gate uses the bounded consumer fallback (16). With no
 *   observation at all the gate also uses the fallback. Missing data never
 *   opens the gate fully.
 * - Fail-open: an exception inside the gate admits the start and logs, except
 *   that an unavailable count in enforce follows the count rule below.
 * - Count timeout: one gated running count may take 2 s. A count that overruns
 *   it, or fails, makes the count unavailable for that start, and the poll
 *   reports no running count. Shadow then admits the start (fail-open, logged).
 *   Enforce decides on the latest-started settled count if it started at most
 *   30 s ago, plus every granted start whose reservation ended after it
 *   started; with no such count it holds the start (fail-closed for that
 *   start; the scheduler retries on its next pass). A count that settles after
 *   its timeout still becomes the latest settled count unless a later-started
 *   count already settled. A fresh count adds the same reservation ends, since
 *   it may read before those runs are running. Until an overrunning count
 *   settles, later admissions do not send another query to a stuck database.
 *   A count still unsettled 3 count timeouts after it timed out (6 s, so 8 s
 *   after it started) is abandoned, and the next admission or poll counts
 *   afresh. The count-unavailable warning is spaced per agent like the hold
 *   log.
 *
 * State is a process singleton: `heartbeatService(db)` is constructed many
 * times across routes and services, and they must share one poller and one
 * reservation count. The gate is instance-wide on purpose: the cap protects the
 * host and the router, not one company. It only counts runs; it exposes no
 * company data.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { releasedSilentAuthorDoesNotOccupyDispatchSlot } from "./issue-execution-lease.js";

export type RouterRunCapMode = "off" | "shadow" | "enforce";

export const ROUTER_RUN_CAP_MODE_ENV = "PAPERCLIP_ROUTER_RUNCAP_MODE";
export const ROUTER_RUN_CAP_URL_ENV = "PAPERCLIP_ROUTER_RUNCAP_URL";
export const ROUTER_RUN_CAP_POLL_INTERVAL_MS = 15_000;
export const ROUTER_RUN_CAP_FETCH_TIMEOUT_MS = 3_000;
/** Bound on one gated running count; an overrunning count is unavailable to that admission. */
export const ROUTER_RUN_CAP_COUNT_TIMEOUT_MS = 2_000;
/** Count timeouts, measured from when a count timed out, after which it is abandoned and the gate counts afresh. */
export const ROUTER_RUN_CAP_STALLED_COUNT_EXPIRY_TIMEOUTS = 3;
/** Enforce decides on a settled count that started at most this long ago when a fresh count is unavailable. */
export const ROUTER_RUN_CAP_RECENT_COUNT_MAX_AGE_MS = 30_000;
/** An observation older than this is stale. */
export const ROUTER_RUN_CAP_STALE_AFTER_MS = 3 * 60_000;
/** How long a stale cap is held before the fallback applies. */
export const ROUTER_RUN_CAP_STALE_HOLD_MS = 10 * 60_000;
/** Bounded cap used with no usable observation. Never "unlimited". */
export const ROUTER_RUN_CAP_CONSUMER_FALLBACK = 16;
/** Minimum spacing of hold / would-hold log lines per agent. */
export const ROUTER_RUN_CAP_HOLD_LOG_INTERVAL_MS = 60_000;

export type RouterRunCapObservation = {
  cap: number;
  reason: string;
  /** Router tick time (`tickTs`, else `ts`), epoch ms; null when absent or unparseable. */
  routerTsMs: number | null;
  fetchedAtMs: number;
  /** Freshness anchor: the earlier of the router tick time and the fetch time. */
  observedAtMs: number;
};

export type RouterRunCapCeilingState = "fresh" | "stale_hold" | "stale_fallback" | "no_data";

export type RouterRunCapCeiling = {
  state: RouterRunCapCeilingState;
  cap: number;
  reason: string | null;
  ageMs: number | null;
};

export type RouterRunCapAdmission = {
  /** Starts the claim loop may make. Equals the request outside enforce mode. */
  granted: number;
  /** Returns the reservation. Call once the claimed runs are `running` in the database. */
  release: () => void;
};

export interface RouterRunCapGate {
  readonly mode: RouterRunCapMode;
  admit(input: { agentId: string; companyId: string; requested: number }): Promise<RouterRunCapAdmission>;
  pollOnce(): Promise<void>;
  ceiling(): RouterRunCapCeiling;
  start(): void;
  stop(): void;
}

type GateLogger = Pick<typeof logger, "info" | "warn" | "error">;

/** The gated running count timed out, or an earlier count that timed out has not settled yet. */
class RouterRunCapCountUnavailableError extends Error {}

const REDACTED = "[REDACTED]";

/** The router base URL for logs: the origin only, since the path may carry a token. */
function routerRunCapUrlForLog(baseUrl: string): string {
  const url = new URL(baseUrl);
  return url.pathname === "/" ? `${url.origin}/` : `${url.origin}/${REDACTED}`;
}

/**
 * Returns `value` with every occurrence of the router base path replaced, so a
 * token in the path never reaches a log through an error that echoes the
 * request URL. Errors are copied with their message, stack, string own
 * properties and cause chain redacted.
 */
function redactRouterPath(value: unknown, basePath: string | null, depth = 0): unknown {
  if (basePath === null) return value;
  const redact = (text: string) => text.split(basePath).join(`/${REDACTED}`);
  if (typeof value === "string") return redact(value);
  if (!(value instanceof Error)) return value;
  const copy = new Error(redact(value.message)) as Error & Record<string, unknown>;
  copy.name = value.name;
  copy.stack = value.stack === undefined ? undefined : redact(value.stack);
  for (const [key, field] of Object.entries(value)) copy[key] = typeof field === "string" ? redact(field) : field;
  if (value.cause !== undefined) copy.cause = depth < 5 ? redactRouterPath(value.cause, basePath, depth + 1) : REDACTED;
  return copy;
}

export function parseRouterRunCapMode(raw: string | undefined): { mode: RouterRunCapMode; invalid: boolean } {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "") return { mode: "off", invalid: false };
  if (value === "off" || value === "shadow" || value === "enforce") return { mode: value, invalid: false };
  return { mode: "off", invalid: true };
}

/** Per-agent opt-in. Only the literal boolean `true` opts in. */
export function isRouterRunCapOptedIn(adapterConfig: unknown): boolean {
  return (
    typeof adapterConfig === "object" &&
    adapterConfig !== null &&
    (adapterConfig as Record<string, unknown>).routerRunCap === true
  );
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parses a `/api/runcap` body (v1 `{cap, reason, ts}` or v2 with `tickTs` and
 * `stale`). Returns null when the router itself marks the snapshot stale.
 * Throws on a malformed body.
 */
export function parseRouterRunCapResponse(body: unknown, fetchedAtMs: number): RouterRunCapObservation | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("router run cap response is not a JSON object");
  }
  const record = body as Record<string, unknown>;
  const cap = record.cap;
  if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) {
    throw new Error(`router run cap response has an invalid cap: ${JSON.stringify(cap)}`);
  }
  if (record.stale === true) return null;
  const routerTsMs = parseTimestampMs(record.tickTs) ?? parseTimestampMs(record.ts);
  return {
    cap,
    reason: typeof record.reason === "string" ? record.reason : "",
    routerTsMs,
    fetchedAtMs,
    // A router clock ahead of ours must not extend freshness.
    observedAtMs: routerTsMs === null ? fetchedAtMs : Math.min(routerTsMs, fetchedAtMs),
  };
}

export function resolveRouterRunCapCeiling(
  last: RouterRunCapObservation | null,
  nowMs: number,
): RouterRunCapCeiling {
  if (!last) {
    return { state: "no_data", cap: ROUTER_RUN_CAP_CONSUMER_FALLBACK, reason: null, ageMs: null };
  }
  const ageMs = Math.max(0, nowMs - last.observedAtMs);
  if (ageMs <= ROUTER_RUN_CAP_STALE_AFTER_MS) {
    return { state: "fresh", cap: last.cap, reason: last.reason, ageMs };
  }
  if (ageMs <= ROUTER_RUN_CAP_STALE_AFTER_MS + ROUTER_RUN_CAP_STALE_HOLD_MS) {
    return { state: "stale_hold", cap: last.cap, reason: last.reason, ageMs };
  }
  return { state: "stale_fallback", cap: ROUTER_RUN_CAP_CONSUMER_FALLBACK, reason: last.reason, ageMs };
}

/** Running runs of opted-in agents, instance-wide, with the same slot rule as `maxConcurrentRuns`. */
export async function countRouterRunCapGatedRunning(db: Db): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(and(
      eq(heartbeatRuns.status, "running"),
      // jsonb equality: the boolean true only, like isRouterRunCapOptedIn (not the string "true").
      sql`${agents.adapterConfig} -> 'routerRunCap' = 'true'::jsonb`,
      sql`not ${releasedSilentAuthorDoesNotOccupyDispatchSlot()}`,
    ));
  return Number(row?.count ?? 0);
}

export function createRouterRunCapGate(input: {
  mode: RouterRunCapMode;
  baseUrl: string;
  countGatedRunning: () => Promise<number>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: GateLogger;
  pollIntervalMs?: number;
  fetchTimeoutMs?: number;
  countTimeoutMs?: number;
}): RouterRunCapGate {
  const mode = input.mode;
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const log = input.log ?? logger;
  const pollIntervalMs = input.pollIntervalMs ?? ROUTER_RUN_CAP_POLL_INTERVAL_MS;
  const fetchTimeoutMs = input.fetchTimeoutMs ?? ROUTER_RUN_CAP_FETCH_TIMEOUT_MS;
  const countTimeoutMs = input.countTimeoutMs ?? ROUTER_RUN_CAP_COUNT_TIMEOUT_MS;
  // Redacted from poll-failure logs; a root path carries nothing to hide.
  const basePath = new URL(input.baseUrl).pathname.replace(/\/+$/, "") || null;

  let last: RouterRunCapObservation | null = null;
  let reserved = 0;
  let lastCeilingState: RouterRunCapCeilingState | null = null;
  let pollInFlight: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  const lastHoldLogAt = new Map<string, number>();
  const lastSkipLogAt = new Map<string, number>();
  // Serialises count + reserve so two agents' claim loops cannot both take the last slot.
  let admissionTail: Promise<unknown> = Promise.resolve();
  // A count that overran its timeout and has not settled yet.
  let stalledCount: { settled: Promise<void>; sinceMs: number } | null = null;
  // The latest-started settled count (also one that settled after its
  // timeout), with the release total when it started. Enforce falls back on
  // it when a fresh count is unavailable.
  let latestCount: { running: number; seq: number; startedAtMs: number; releasedBefore: number } | null = null;
  let countSeq = 0;
  // Every granted start whose reservation has ended. The heartbeat ends a
  // reservation only after its claims commit, so a count that started before
  // a release may miss those runs, and one that started after it sees them.
  let releasedTotal = 0;

  function ceiling(): RouterRunCapCeiling {
    const current = resolveRouterRunCapCeiling(last, now());
    if (current.state !== lastCeilingState) {
      const previous = lastCeilingState;
      lastCeilingState = current.state;
      const fields = { mode, state: current.state, previous, cap: current.cap, reason: current.reason, ageMs: current.ageMs };
      if (current.state === "fresh") log.info(fields, "router run cap gate: router cap is fresh");
      else if (current.state === "stale_hold") log.warn(fields, "router run cap gate: router cap is stale; holding the last cap");
      else log.warn(fields, "router run cap gate: no usable router cap; using the consumer fallback");
    }
    return current;
  }

  /**
   * The gated running count, bounded by `countTimeoutMs`, with the release
   * total when it started. An overrunning count is left to settle in the
   * background; until it does, later calls fail at once instead of stacking
   * another query on a stuck database, until the stall expires and a fresh
   * count is tried.
   */
  async function countGatedRunningBounded(): Promise<{ running: number; releasedBefore: number }> {
    if (stalledCount) {
      if (now() - stalledCount.sinceMs < countTimeoutMs * ROUTER_RUN_CAP_STALLED_COUNT_EXPIRY_TIMEOUTS) {
        throw new RouterRunCapCountUnavailableError("an earlier running count has not finished");
      }
      stalledCount = null;
    }
    const seq = ++countSeq;
    const startedAtMs = now();
    const releasedBefore = releasedTotal;
    const count = input.countGatedRunning();
    // Record every settled result, also one that lands after the timeout, so it
    // feeds later decisions; a result never replaces one from a later-started count.
    count.then(
      (running) => {
        if (!latestCount || seq > latestCount.seq) latestCount = { running, seq, startedAtMs, releasedBefore };
      },
      () => {},
    );
    let timeout: NodeJS.Timeout | undefined;
    // Executor form: the server tsconfig lib predates Promise.withResolvers.
    const timedOut = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        const settled: Promise<void> = count.then(
          () => {},
          () => {},
        ).then(() => {
          if (stalledCount?.settled === settled) stalledCount = null;
        });
        stalledCount = { settled, sinceMs: now() };
        reject(new RouterRunCapCountUnavailableError(`running count did not finish within ${countTimeoutMs} ms`));
      }, countTimeoutMs);
      timeout.unref?.();
    });
    try {
      return { running: await Promise.race([count, timedOut]), releasedBefore };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * A count plus every grant whose reservation ended after the count started:
   * those runs may be missing from the count. Grants still reserved are in
   * `reserved`. A run the count already saw is counted twice, which errs
   * toward holding.
   */
  function runningSince(count: { running: number; releasedBefore: number }): number {
    return count.running + (releasedTotal - count.releasedBefore);
  }

  /**
   * Running estimate from the latest-started settled count when it started at
   * most `ROUTER_RUN_CAP_RECENT_COUNT_MAX_AGE_MS` ago. Null with no recent count.
   */
  function recentRunningEstimate(): { running: number; countAgeMs: number } | null {
    if (!latestCount) return null;
    const countAgeMs = now() - latestCount.startedAtMs;
    if (countAgeMs > ROUTER_RUN_CAP_RECENT_COUNT_MAX_AGE_MS) return null;
    return { running: runningSince(latestCount), countAgeMs };
  }

  async function poll() {
    let running: number | null = null;
    try {
      running = (await countGatedRunningBounded()).running;
    } catch (err) {
      log.warn({ err, mode }, "router run cap gate: could not count gated running runs; polling without a report");
    }
    try {
      const url = new URL("api/runcap", input.baseUrl.endsWith("/") ? input.baseUrl : `${input.baseUrl}/`);
      url.searchParams.set("mode", mode);
      url.searchParams.set("state", ceiling().state);
      if (running !== null) url.searchParams.set("running", String(running));
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
      if (!response.ok) throw new Error(`router run cap request failed with HTTP ${response.status}`);
      const observation = parseRouterRunCapResponse(await response.json(), now());
      if (observation) {
        last = observation;
      } else {
        log.warn({ mode }, "router run cap gate: router marked its snapshot stale; keeping the last cap");
      }
    } catch (err) {
      log.warn({ err: redactRouterPath(err, basePath), mode }, "router run cap gate: poll failed; keeping the last cap");
    }
    ceiling();
  }

  function pollOnce(): Promise<void> {
    if (!pollInFlight) {
      pollInFlight = poll().finally(() => {
        pollInFlight = null;
      });
    }
    return pollInFlight;
  }

  /** True at most once per agent per `ROUTER_RUN_CAP_HOLD_LOG_INTERVAL_MS` for the given log. */
  function shouldLog(lastLogAt: Map<string, number>, agentId: string): boolean {
    const at = now();
    const previous = lastLogAt.get(agentId);
    if (previous !== undefined && at - previous < ROUTER_RUN_CAP_HOLD_LOG_INTERVAL_MS) return false;
    lastLogAt.set(agentId, at);
    return true;
  }

  function logHold(fields: Record<string, unknown>, agentId: string, message: string) {
    if (shouldLog(lastHoldLogAt, agentId)) log.info(fields, message);
  }

  async function reserve(agentId: string, companyId: string, requested: number): Promise<RouterRunCapAdmission> {
    let running: number;
    let countBasis: "fresh" | "recent" = "fresh";
    try {
      running = runningSince(await countGatedRunningBounded());
    } catch (err) {
      // Shadow never holds: `admit` fails it open.
      if (mode !== "enforce") throw err;
      const detail = err instanceof RouterRunCapCountUnavailableError ? { reason: err.message } : { err };
      const recent = recentRunningEstimate();
      if (!recent) {
        if (shouldLog(lastSkipLogAt, agentId)) {
          log.warn(
            { mode, agentId, companyId, requested, ...detail },
            "router run cap gate: running count unavailable and no recent count; holding queued runs",
          );
        }
        return { granted: 0, release: () => {} };
      }
      if (shouldLog(lastSkipLogAt, agentId)) {
        log.warn(
          { mode, agentId, companyId, requested, estimatedRunning: recent.running, countAgeMs: recent.countAgeMs, ...detail },
          "router run cap gate: running count unavailable; deciding on a recent count",
        );
      }
      running = recent.running;
      countBasis = "recent";
    }
    const current = ceiling();
    const room = Math.max(0, current.cap - running - reserved);
    const allowed = Math.min(requested, room);
    if (allowed < requested) {
      const fields = {
        mode, agentId, companyId, requested, allowed, running, countBasis, reserved,
        cap: current.cap, capState: current.state, capReason: current.reason,
      };
      if (mode === "enforce") logHold(fields, agentId, "router run cap gate: holding queued runs at the cap");
      else logHold(fields, agentId, "router run cap gate (shadow): would hold queued runs at the cap");
    }
    const granted = mode === "enforce" ? allowed : requested;
    reserved += granted;
    let released = false;
    return {
      granted,
      release: () => {
        if (released) return;
        released = true;
        reserved -= granted;
        releasedTotal += granted;
      },
    };
  }

  async function admit({ agentId, companyId, requested }: { agentId: string; companyId: string; requested: number }) {
    const passThrough: RouterRunCapAdmission = { granted: requested, release: () => {} };
    if (mode === "off" || requested <= 0) return passThrough;
    const result = admissionTail.then(() => reserve(agentId, companyId, requested));
    admissionTail = result.catch(() => {});
    try {
      return await result;
    } catch (err) {
      if (err instanceof RouterRunCapCountUnavailableError) {
        if (shouldLog(lastSkipLogAt, agentId)) {
          log.warn(
            { mode, agentId, companyId, requested, reason: err.message },
            "router run cap gate: running count unavailable; skipping the gate and admitting the start (fail-open)",
          );
        }
      } else {
        log.warn({ err, mode, agentId, companyId }, "router run cap gate failed; admitting the start (fail-open)");
      }
      return passThrough;
    }
  }

  return {
    mode,
    admit,
    pollOnce,
    ceiling,
    start() {
      if (mode === "off" || timer) return;
      void pollOnce();
      timer = setInterval(() => void pollOnce(), pollIntervalMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer ?? undefined);
      timer = null;
    },
  };
}

let processGate: RouterRunCapGate | null = null;

/** The process gate, or null when the gate is off or not started. */
export function getRouterRunCapGate(): RouterRunCapGate | null {
  return processGate;
}

/**
 * Parses the configured router base URL. Keeps only scheme, host, port and
 * path: userinfo, query and fragment are dropped, so a credential in them is
 * never sent or logged (`/api/runcap` is unauthenticated). Returns null for a
 * value that is not an http(s) URL.
 */
export function parseRouterRunCapBaseUrl(raw: string): { url: string; droppedParts: boolean } | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const droppedParts = parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "";
  return { url: `${parsed.origin}${parsed.pathname}`, droppedParts };
}

/**
 * Reads the mode and URL from the environment and starts the process gate.
 * Returns null, and starts nothing, when the mode is off or when shadow or
 * enforce has no usable `PAPERCLIP_ROUTER_RUNCAP_URL`. Never logs the raw URL.
 */
export function startRouterRunCapGate(
  db: Db,
  env: Record<string, string | undefined> = process.env,
  deps: { log?: GateLogger; fetchImpl?: typeof fetch } = {},
): RouterRunCapGate | null {
  const log = deps.log ?? logger;
  const { mode, invalid } = parseRouterRunCapMode(env[ROUTER_RUN_CAP_MODE_ENV]);
  if (invalid) {
    log.warn(
      { value: env[ROUTER_RUN_CAP_MODE_ENV] },
      `${ROUTER_RUN_CAP_MODE_ENV} is not off, shadow or enforce; the router run cap gate stays off`,
    );
  }
  processGate?.stop();
  processGate = null;
  if (mode === "off") return null;
  const rawUrl = env[ROUTER_RUN_CAP_URL_ENV]?.trim() ?? "";
  if (rawUrl === "") {
    log.error(
      { mode },
      `${ROUTER_RUN_CAP_URL_ENV} is not set; the router run cap gate stays off (set it to the router control plane URL)`,
    );
    return null;
  }
  const baseUrl = parseRouterRunCapBaseUrl(rawUrl);
  if (!baseUrl) {
    log.error(
      { mode },
      `${ROUTER_RUN_CAP_URL_ENV} is not an http(s) URL; the router run cap gate stays off`,
    );
    return null;
  }
  if (baseUrl.droppedParts) {
    log.warn(
      { mode },
      `${ROUTER_RUN_CAP_URL_ENV} has credentials, a query or a fragment; the router run cap gate ignores them`,
    );
  }
  processGate = createRouterRunCapGate({
    mode,
    baseUrl: baseUrl.url,
    countGatedRunning: () => countRouterRunCapGatedRunning(db),
    fetchImpl: deps.fetchImpl,
    log,
  });
  processGate.start();
  log.info({ mode, routerUrl: routerRunCapUrlForLog(baseUrl.url) }, "router run cap gate started");
  return processGate;
}
