import { inspect } from "node:util";
import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ROUTER_RUN_CAP_CONSUMER_FALLBACK,
  ROUTER_RUN_CAP_HOLD_LOG_INTERVAL_MS,
  ROUTER_RUN_CAP_MODE_ENV,
  ROUTER_RUN_CAP_RECENT_COUNT_MAX_AGE_MS,
  ROUTER_RUN_CAP_STALE_AFTER_MS,
  ROUTER_RUN_CAP_STALE_HOLD_MS,
  ROUTER_RUN_CAP_STALLED_COUNT_EXPIRY_TIMEOUTS,
  ROUTER_RUN_CAP_URL_ENV,
  createRouterRunCapGate,
  getRouterRunCapGate,
  isRouterRunCapOptedIn,
  parseRouterRunCapMode,
  parseRouterRunCapResponse,
  resolveRouterRunCapCeiling,
  startRouterRunCapGate,
  type RouterRunCapMode,
} from "./router-run-cap.js";

const T0 = Date.parse("2026-11-28T12:00:00.000Z");
const SKIPPED = "router run cap gate: running count unavailable; skipping the gate and admitting the start (fail-open)";
const RECENT = "router run cap gate: running count unavailable; deciding on a recent count";
const HOLD_NO_RECENT = "router run cap gate: running count unavailable and no recent count; holding queued runs";
// Executor form: the server tsconfig lib predates Promise.withResolvers.
const never = () => new Promise<number>(() => {});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function harness(input: {
  mode: RouterRunCapMode;
  baseUrl?: string;
  cap?: number;
  running?: number;
  countGatedRunning?: () => Promise<number>;
  fetchImpl?: typeof fetch;
  fetchTimeoutMs?: number;
  countTimeoutMs?: number;
}) {
  let nowMs = T0;
  let cap = input.cap ?? 8;
  let running = input.running ?? 0;
  const requests: URL[] = [];
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const countGatedRunning = vi.fn(input.countGatedRunning ?? (async () => running));
  const fetchImpl =
    input.fetchImpl ??
    (vi.fn(async (url: URL | RequestInfo) => {
      requests.push(new URL(String(url)));
      return jsonResponse({ cap, reason: "slack", ts: new Date(nowMs).toISOString() });
    }) as unknown as typeof fetch);
  const gate = createRouterRunCapGate({
    mode: input.mode,
    baseUrl: input.baseUrl ?? "http://router.test:9091",
    countGatedRunning,
    fetchImpl,
    now: () => nowMs,
    log: log as never,
    fetchTimeoutMs: input.fetchTimeoutMs,
    countTimeoutMs: input.countTimeoutMs,
  });
  return {
    gate,
    log,
    requests,
    countGatedRunning,
    advance: (ms: number) => {
      nowMs += ms;
    },
    setCap: (value: number) => {
      cap = value;
    },
    setRunning: (value: number) => {
      running = value;
    },
  };
}

describe("parseRouterRunCapMode", () => {
  it("defaults to off and keeps an unknown value off", () => {
    expect(parseRouterRunCapMode(undefined)).toEqual({ mode: "off", invalid: false });
    expect(parseRouterRunCapMode("  ")).toEqual({ mode: "off", invalid: false });
    expect(parseRouterRunCapMode(" Shadow ")).toEqual({ mode: "shadow", invalid: false });
    expect(parseRouterRunCapMode("ENFORCE")).toEqual({ mode: "enforce", invalid: false });
    expect(parseRouterRunCapMode("on")).toEqual({ mode: "off", invalid: true });
  });
});

describe("isRouterRunCapOptedIn", () => {
  it("opts in only on the literal boolean true", () => {
    expect(isRouterRunCapOptedIn({ routerRunCap: true })).toBe(true);
    expect(isRouterRunCapOptedIn({ routerRunCap: "true" })).toBe(false);
    expect(isRouterRunCapOptedIn({ routerRunCap: 1 })).toBe(false);
    expect(isRouterRunCapOptedIn({})).toBe(false);
    expect(isRouterRunCapOptedIn(null)).toBe(false);
  });
});

describe("parseRouterRunCapResponse", () => {
  it("prefers the v2 tick time over the v1 read time", () => {
    const parsed = parseRouterRunCapResponse(
      { cap: 32, reason: "host_hold_temp", ts: new Date(T0).toISOString(), tickTs: new Date(T0 - 5_000).toISOString() },
      T0,
    );
    expect(parsed).toEqual({ cap: 32, reason: "host_hold_temp", routerTsMs: T0 - 5_000, fetchedAtMs: T0, observedAtMs: T0 - 5_000 });
  });

  it("does not let a router clock ahead of ours extend freshness", () => {
    const parsed = parseRouterRunCapResponse({ cap: 8, reason: "max", ts: new Date(T0 + 60_000).toISOString() }, T0);
    expect(parsed?.observedAtMs).toBe(T0);
  });

  it("accepts cap 0 (no new starts) and returns null for a router-declared stale snapshot", () => {
    expect(parseRouterRunCapResponse({ cap: 0, reason: "host_floor_temp" }, T0)).toMatchObject({ cap: 0, observedAtMs: T0 });
    expect(parseRouterRunCapResponse({ cap: 8, reason: "max", stale: true }, T0)).toBeNull();
  });

  it("ignores an unparseable router timestamp instead of propagating NaN", () => {
    const parsed = parseRouterRunCapResponse({ cap: 6, reason: "slack", ts: "not-a-date", tickTs: "also-bad" }, T0);
    expect(parsed).toEqual({ cap: 6, reason: "slack", routerTsMs: null, fetchedAtMs: T0, observedAtMs: T0 });
    expect(resolveRouterRunCapCeiling(parsed, T0 + 1_000)).toEqual({ state: "fresh", cap: 6, reason: "slack", ageMs: 1_000 });
    // An unparseable tick time falls back to a valid read time.
    const readTime = parseRouterRunCapResponse({ cap: 6, ts: new Date(T0 - 2_000).toISOString(), tickTs: "bad" }, T0);
    expect(readTime?.observedAtMs).toBe(T0 - 2_000);
  });

  it("rejects a malformed body", () => {
    for (const body of [null, [], "8", { cap: -1 }, { cap: 2.5 }, { cap: "8" }, {}]) {
      expect(() => parseRouterRunCapResponse(body, T0)).toThrow();
    }
  });
});

describe("resolveRouterRunCapCeiling", () => {
  const observation = { cap: 4, reason: "capacity_saturated", routerTsMs: T0, fetchedAtMs: T0, observedAtMs: T0 };

  it("uses the bounded fallback with no observation", () => {
    expect(resolveRouterRunCapCeiling(null, T0)).toEqual({
      state: "no_data",
      cap: ROUTER_RUN_CAP_CONSUMER_FALLBACK,
      reason: null,
      ageMs: null,
    });
  });

  it("holds a stale cap for the hold window, then falls back", () => {
    expect(resolveRouterRunCapCeiling(observation, T0 + ROUTER_RUN_CAP_STALE_AFTER_MS)).toMatchObject({ state: "fresh", cap: 4 });
    expect(resolveRouterRunCapCeiling(observation, T0 + ROUTER_RUN_CAP_STALE_AFTER_MS + 1)).toMatchObject({
      state: "stale_hold",
      cap: 4,
    });
    const holdEnd = T0 + ROUTER_RUN_CAP_STALE_AFTER_MS + ROUTER_RUN_CAP_STALE_HOLD_MS;
    expect(resolveRouterRunCapCeiling(observation, holdEnd)).toMatchObject({ state: "stale_hold", cap: 4 });
    expect(resolveRouterRunCapCeiling(observation, holdEnd + 1)).toMatchObject({
      state: "stale_fallback",
      cap: ROUTER_RUN_CAP_CONSUMER_FALLBACK,
    });
  });
});

describe("router run cap gate poll", () => {
  it("reports the gated running count on the poll and adopts the published cap", async () => {
    const h = harness({ mode: "shadow", cap: 5, running: 3 });
    await h.gate.pollOnce();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]!.pathname).toBe("/api/runcap");
    expect(Object.fromEntries(h.requests[0]!.searchParams)).toEqual({ mode: "shadow", state: "no_data", running: "3" });
    expect(h.gate.ceiling()).toMatchObject({ state: "fresh", cap: 5, reason: "slack" });
  });

  it("keeps a path prefix in the router base URL", async () => {
    for (const baseUrl of ["http://router.test:9091/router", "http://router.test:9091/router/"]) {
      const h = harness({ mode: "shadow", baseUrl });
      await h.gate.pollOnce();
      expect(h.requests[0]!.pathname).toBe("/router/api/runcap");
    }
  });

  it("still polls when the running count fails, without a running report", async () => {
    const h = harness({ mode: "enforce", cap: 5, countGatedRunning: async () => { throw new Error("db down"); } });
    await h.gate.pollOnce();
    expect(h.requests[0]!.searchParams.has("running")).toBe(false);
    expect(h.gate.ceiling()).toMatchObject({ state: "fresh", cap: 5 });
  });

  it("keeps the last cap through failed polls, holds it while stale, then falls back", async () => {
    let fail = false;
    let nowMs = T0;
    const fetchImpl = vi.fn(async () => {
      if (fail) throw new Error("connect ECONNREFUSED");
      return jsonResponse({ cap: 2, reason: "capacity_saturated", ts: new Date(nowMs).toISOString() });
    }) as unknown as typeof fetch;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const gate = createRouterRunCapGate({
      mode: "enforce",
      baseUrl: "http://router.test:9091",
      countGatedRunning: async () => 0,
      fetchImpl,
      now: () => nowMs,
      log: log as never,
    });
    await gate.pollOnce();
    fail = true;
    nowMs += ROUTER_RUN_CAP_STALE_AFTER_MS + 1;
    await gate.pollOnce();
    expect(gate.ceiling()).toMatchObject({ state: "stale_hold", cap: 2 });
    nowMs += ROUTER_RUN_CAP_STALE_HOLD_MS;
    await gate.pollOnce();
    expect(gate.ceiling()).toMatchObject({ state: "stale_fallback", cap: ROUTER_RUN_CAP_CONSUMER_FALLBACK });
    const messages = log.warn.mock.calls.map((call) => call[1]);
    expect(messages).toContain("router run cap gate: router cap is stale; holding the last cap");
    expect(messages).toContain("router run cap gate: no usable router cap; using the consumer fallback");
  });

  it("treats a non-2xx answer and a router-declared stale snapshot as no new observation", async () => {
    let body: unknown = { cap: 3, reason: "slack" };
    let status = 200;
    const fetchImpl = vi.fn(async () => jsonResponse(body, status)) as unknown as typeof fetch;
    const gate = createRouterRunCapGate({
      mode: "enforce",
      baseUrl: "http://router.test:9091",
      countGatedRunning: async () => 0,
      fetchImpl,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });
    await gate.pollOnce();
    status = 503;
    body = { cap: 48 };
    await gate.pollOnce();
    status = 200;
    body = { cap: 48, reason: "max", stale: true };
    await gate.pollOnce();
    expect(gate.ceiling()).toMatchObject({ state: "fresh", cap: 3 });
  });

  it("aborts a poll at the fetch timeout", async () => {
    // Executor form: the server tsconfig lib predates Promise.withResolvers.
    const fetchImpl = vi.fn(
      (_url: URL | RequestInfo, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const h = harness({ mode: "enforce", fetchImpl, fetchTimeoutMs: 20 });
    await h.gate.pollOnce();
    expect(h.gate.ceiling()).toMatchObject({ state: "no_data", cap: ROUTER_RUN_CAP_CONSUMER_FALLBACK });
    expect(h.log.warn.mock.calls.map((call) => call[1])).toContain("router run cap gate: poll failed; keeping the last cap");
  });
});

describe("router run cap gate admission", () => {
  it("passes every start through in off mode without counting", async () => {
    const h = harness({ mode: "off", cap: 0 });
    await expect(h.gate.admit({ agentId: "a", companyId: "c", requested: 3 })).resolves.toMatchObject({ granted: 3 });
    expect(h.countGatedRunning).not.toHaveBeenCalled();
  });

  it("returns a zero request without counting or reserving", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 0 });
    await h.gate.pollOnce();
    h.countGatedRunning.mockClear();
    const zero = await h.gate.admit({ agentId: "a", companyId: "c", requested: 0 });
    expect(zero.granted).toBe(0);
    expect(h.countGatedRunning).not.toHaveBeenCalled();
    expect((await h.gate.admit({ agentId: "b", companyId: "c", requested: 1 })).granted).toBe(1);
  });

  it("enforce grants only the room under the cap and holds at cap 0", async () => {
    const h = harness({ mode: "enforce", cap: 3, running: 2 });
    await h.gate.pollOnce();
    const first = await h.gate.admit({ agentId: "a", companyId: "c", requested: 2 });
    expect(first.granted).toBe(1);
    first.release();
    h.setCap(0);
    await h.gate.pollOnce();
    expect((await h.gate.admit({ agentId: "a", companyId: "c", requested: 1 })).granted).toBe(0);
    expect(h.log.info.mock.calls.map((call) => call[1])).toContain("router run cap gate: holding queued runs at the cap");
  });

  it("shadow grants every start and logs the would-hold decision", async () => {
    const h = harness({ mode: "shadow", cap: 1, running: 1 });
    await h.gate.pollOnce();
    expect((await h.gate.admit({ agentId: "a", companyId: "c", requested: 2 })).granted).toBe(2);
    expect(h.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "shadow", requested: 2, allowed: 0, running: 1, cap: 1 }),
      "router run cap gate (shadow): would hold queued runs at the cap",
    );
  });

  it("uses the bounded fallback in enforce before the first observation", async () => {
    const h = harness({ mode: "enforce", running: ROUTER_RUN_CAP_CONSUMER_FALLBACK - 1 });
    expect((await h.gate.admit({ agentId: "a", companyId: "c", requested: 4 })).granted).toBe(1);
  });

  it("serialises concurrent admissions so two claim loops cannot both take the last slot", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 0 });
    await h.gate.pollOnce();
    const [a, b] = await Promise.all([
      h.gate.admit({ agentId: "a", companyId: "c", requested: 1 }),
      h.gate.admit({ agentId: "b", companyId: "c", requested: 1 }),
    ]);
    expect(a.granted + b.granted).toBe(1);
    // Releasing twice must not free a slot the reservation never held.
    a.release();
    a.release();
    b.release();
    expect((await h.gate.admit({ agentId: "c", companyId: "c", requested: 2 })).granted).toBe(1);
  });

  it("enforce counts a grant whose reservation ended while a fresh count ran", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 0 });
    await h.gate.pollOnce();
    const first = await h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    expect(first.granted).toBe(1);
    // The count reads before the claimed run commits; the claim commits and the reservation ends while it runs.
    h.countGatedRunning.mockImplementationOnce(async () => {
      first.release();
      return 0;
    });
    expect((await h.gate.admit({ agentId: "b", companyId: "c", requested: 1 })).granted).toBe(0);
  });

  it("a failing count fails open in shadow, holds in enforce without a recent count, and the next good count gates again", async () => {
    const fail = async (): Promise<number> => {
      throw new Error("db down");
    };
    const shadow = harness({ mode: "shadow", cap: 0, countGatedRunning: fail });
    await expect(shadow.gate.admit({ agentId: "a", companyId: "c", requested: 2 })).resolves.toMatchObject({ granted: 2 });
    expect(shadow.log.warn.mock.calls.map((call) => call[1])).toContain(
      "router run cap gate failed; admitting the start (fail-open)",
    );

    const h = harness({ mode: "enforce", cap: 0, countGatedRunning: fail });
    expect((await h.gate.admit({ agentId: "a", companyId: "c", requested: 2 })).granted).toBe(0);
    expect(h.log.warn.mock.calls.map((call) => call[1])).toContain(HOLD_NO_RECENT);
    // A failed count does not wedge the queue behind it, and the next good count gates again.
    h.countGatedRunning.mockImplementation(async () => 0);
    h.setCap(3);
    await h.gate.pollOnce();
    expect((await h.gate.admit({ agentId: "a", companyId: "c", requested: 2 })).granted).toBe(2);
  });
});

describe("router run cap gate running-count timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Lets every pending promise callback run. */
  async function flushMicrotasks() {
    await new Promise((resolve) => setImmediate(resolve));
  }

  it("shadow admits within the count timeout when the running count never resolves", async () => {
    // Cap 0: a gated decision would grant nothing.
    const h = harness({ mode: "shadow", cap: 0, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    h.countGatedRunning.mockImplementation(never);
    vi.useFakeTimers();
    const result: { admission: { granted: number } | null } = { admission: null };
    void h.gate.admit({ agentId: "a", companyId: "c", requested: 2 }).then((admission) => {
      result.admission = admission;
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(result.admission).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(result.admission).toMatchObject({ granted: 2 });
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "shadow", agentId: "a", companyId: "c", requested: 2 }),
      SKIPPED,
    );
  });

  it("enforce decides at the count timeout on the recent count when the running count never resolves", async () => {
    const h = harness({ mode: "enforce", cap: 2, running: 1, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    h.countGatedRunning.mockImplementation(never);
    vi.useFakeTimers();
    const result: { admission: { granted: number } | null } = { admission: null };
    void h.gate.admit({ agentId: "a", companyId: "c", requested: 2 }).then((admission) => {
      result.admission = admission;
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(result.admission).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    // The poll's count (1 running) leaves room for one start: neither fail-open (2) nor a blind hold (0).
    expect(result.admission).toMatchObject({ granted: 1 });
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "enforce", agentId: "a", estimatedRunning: 1 }),
      RECENT,
    );
  });

  it("enforce never admits past the cap when every count settles just after the timeout", async () => {
    let running = 0;
    // Each count reads the running runs when it starts and answers 10 ms after the timeout.
    const slowCount = () => {
      const snapshot = running;
      return new Promise<number>((resolve) => {
        setTimeout(() => resolve(snapshot), 60);
      });
    };
    vi.useFakeTimers();
    const h = harness({ mode: "enforce", cap: 1, countTimeoutMs: 50, countGatedRunning: slowCount });
    const poll = h.gate.pollOnce();
    await vi.advanceTimersByTimeAsync(60);
    await poll;

    let admitted = 0;
    for (const agentId of ["a", "b", "c", "d"]) {
      const pending = h.gate.admit({ agentId, companyId: "c", requested: 1 });
      await vi.advanceTimersByTimeAsync(60);
      const admission = await pending;
      admitted += admission.granted;
      // The claimed run is running now; the reservation ends.
      running += admission.granted;
      admission.release();
    }
    expect(admitted).toBe(1);
    expect(running).toBe(1);
  });

  it("enforce holds once the last settled count is older than the age bound", async () => {
    const h = harness({ mode: "enforce", cap: 5, running: 0, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    h.countGatedRunning.mockImplementation(never);
    vi.useFakeTimers();
    h.advance(ROUTER_RUN_CAP_RECENT_COUNT_MAX_AGE_MS);
    const withinBound = h.gate.admit({ agentId: "a", companyId: "c", requested: 2 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(withinBound).resolves.toMatchObject({ granted: 2 });

    h.advance(1);
    expect((await h.gate.admit({ agentId: "b", companyId: "c", requested: 2 })).granted).toBe(0);
    expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ mode: "enforce", agentId: "b" }), HOLD_NO_RECENT);
  });

  it("enforce on a recent count still counts an open reservation and a released grant", async () => {
    const h = harness({ mode: "enforce", cap: 2, running: 0, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    const first = await h.gate.admit({ agentId: "a", companyId: "c", requested: 2 });
    expect(first.granted).toBe(2);
    h.countGatedRunning.mockImplementation(never);
    vi.useFakeTimers();
    // A second pass while the first reservation is still open.
    const second = h.gate.admit({ agentId: "b", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(second).resolves.toMatchObject({ granted: 0 });
    // The first runs are running now, and the recent count predates them.
    first.release();
    expect((await h.gate.admit({ agentId: "c", companyId: "c", requested: 1 })).granted).toBe(0);

    // The runs end and the stalled count is abandoned: a fresh count gates again.
    vi.useRealTimers();
    h.countGatedRunning.mockImplementation(async () => 0);
    h.advance(50 * ROUTER_RUN_CAP_STALLED_COUNT_EXPIRY_TIMEOUTS);
    expect((await h.gate.admit({ agentId: "d", companyId: "c", requested: 1 })).granted).toBe(1);
  });

  it("enforce never drops a grant from a late count that started before the grant was running", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 0, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    const first = await h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    expect(first.granted).toBe(1);
    // A poll count reads before the claimed run is running, and settles after its timeout.
    let finishPollCount!: (running: number) => void;
    h.countGatedRunning.mockImplementationOnce(() => new Promise<number>((resolve) => {
      finishPollCount = resolve;
    }));
    vi.useFakeTimers();
    const poll = h.gate.pollOnce();
    await vi.advanceTimersByTimeAsync(50);
    await poll;
    vi.useRealTimers();
    finishPollCount(0);
    await flushMicrotasks();

    // The claimed run is running now; its reservation ends.
    first.release();
    h.countGatedRunning.mockImplementation(never);
    vi.useFakeTimers();
    const second = h.gate.admit({ agentId: "b", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    // The late count (0) plus the grant that ended after it started: at the cap.
    await expect(second).resolves.toMatchObject({ granted: 0 });
  });

  it("a count that started earlier and settles later never replaces a newer settled count", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 1, countTimeoutMs: 50 });
    // The poll's count starts first and stalls, so it can only settle after a
    // newer count has. A comparator that lets it replace the newer result, or
    // blocks the newer result, flips the final decision.
    let finishOlderCount!: (running: number) => void;
    h.countGatedRunning.mockImplementationOnce(() => new Promise<number>((resolve) => {
      finishOlderCount = resolve;
    }));
    vi.useFakeTimers();
    const polled = h.gate.pollOnce();
    await vi.advanceTimersByTimeAsync(50);
    await polled;
    await expect(h.gate.admit({ agentId: "a", companyId: "c", requested: 1 })).resolves.toMatchObject({ granted: 0 });
    // The older count is abandoned; a newer count settles first and sees the running run.
    h.advance(50 * ROUTER_RUN_CAP_STALLED_COUNT_EXPIRY_TIMEOUTS);
    expect((await h.gate.admit({ agentId: "b", companyId: "c", requested: 1 })).granted).toBe(0);

    vi.useRealTimers();
    // The older-started count settles last, with a value that would open the slot.
    finishOlderCount(0);
    await flushMicrotasks();
    h.countGatedRunning.mockImplementation(never);
    vi.useFakeTimers();
    const third = h.gate.admit({ agentId: "c", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    // Decided on the newer count (1 running), not the older one (0).
    await expect(third).resolves.toMatchObject({ granted: 0 });
  });

  it("an older stalled count that settles does not clear a newer stalled count", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 1, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    h.countGatedRunning.mockClear();
    let finishOlderCount!: (running: number) => void;
    h.countGatedRunning.mockImplementationOnce(() => new Promise<number>((resolve) => {
      finishOlderCount = resolve;
    }));
    vi.useFakeTimers();
    const first = h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(first).resolves.toMatchObject({ granted: 0 });
    // The older count is abandoned; a newer count stalls too.
    h.advance(50 * ROUTER_RUN_CAP_STALLED_COUNT_EXPIRY_TIMEOUTS);
    h.countGatedRunning.mockImplementationOnce(never);
    const second = h.gate.admit({ agentId: "b", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(second).resolves.toMatchObject({ granted: 0 });
    expect(h.countGatedRunning).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
    finishOlderCount(1);
    await flushMicrotasks();
    // The newer count is still stalled: the next start decides without another query.
    expect((await h.gate.admit({ agentId: "c", companyId: "c", requested: 1 })).granted).toBe(0);
    expect(h.countGatedRunning).toHaveBeenCalledTimes(2);
  });

  it("enforce treats a count that fails at the timeout like an unavailable count, then counts afresh", async () => {
    const h = harness({ mode: "enforce", cap: 2, running: 1, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    vi.useFakeTimers();
    h.countGatedRunning.mockImplementationOnce(() => new Promise<number>((_resolve, reject) => {
      setTimeout(() => reject(new Error("connection terminated")), 50);
    }));
    const raced = h.gate.admit({ agentId: "a", companyId: "c", requested: 2 });
    await vi.advanceTimersByTimeAsync(50);
    // Decided on the recent count (1 running), not failed open (2).
    await expect(raced).resolves.toMatchObject({ granted: 1 });

    vi.useRealTimers();
    await flushMicrotasks();
    h.setRunning(0);
    // A fresh count: 0 running plus the open reservation of 1 leaves one slot.
    expect((await h.gate.admit({ agentId: "b", companyId: "c", requested: 2 })).granted).toBe(1);
  });

  it("decides behind a stalled count without another query, then counts afresh once it settles", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 1, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    let finishStalledCount!: (running: number) => void;
    h.countGatedRunning.mockClear();
    h.countGatedRunning.mockImplementationOnce(() => new Promise<number>((resolve) => {
      finishStalledCount = resolve;
    }));
    vi.useFakeTimers();
    const first = h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    const second = h.gate.admit({ agentId: "b", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    // Both decide on the recent count (at the cap); the second neither waits a second timeout nor stacks a query.
    await expect(first).resolves.toMatchObject({ granted: 0 });
    await expect(second).resolves.toMatchObject({ granted: 0 });
    expect(h.countGatedRunning).toHaveBeenCalledTimes(1);
    expect(h.log.warn.mock.calls.filter((call) => call[1] === RECENT)).toHaveLength(2);

    vi.useRealTimers();
    finishStalledCount(1);
    await flushMicrotasks();
    // A fresh count runs again and sees the freed slot.
    h.setRunning(0);
    expect((await h.gate.admit({ agentId: "c", companyId: "c", requested: 1 })).granted).toBe(1);
    expect(h.countGatedRunning).toHaveBeenCalledTimes(2);
  });

  it("a stalled count that later fails also lets the gate count again", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 1, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    let failStalledCount!: (err: Error) => void;
    h.countGatedRunning.mockImplementationOnce(() => new Promise<number>((_resolve, reject) => {
      failStalledCount = reject;
    }));
    vi.useFakeTimers();
    const stalled = h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(stalled).resolves.toMatchObject({ granted: 0 });

    vi.useRealTimers();
    failStalledCount(new Error("connection terminated"));
    await flushMicrotasks();
    h.setRunning(0);
    expect((await h.gate.admit({ agentId: "b", companyId: "c", requested: 1 })).granted).toBe(1);
  });

  it("abandons a count that never settles after the expiry bound and gates again with a fresh count", async () => {
    const h = harness({ mode: "enforce", cap: 1, running: 1, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    h.countGatedRunning.mockClear();
    h.countGatedRunning.mockImplementationOnce(never);
    vi.useFakeTimers();
    const stalled = h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(stalled).resolves.toMatchObject({ granted: 0 });

    h.setRunning(0);
    h.advance(50 * ROUTER_RUN_CAP_STALLED_COUNT_EXPIRY_TIMEOUTS - 1);
    // Still stalled: decided on the recent count (1 running) without a query.
    expect((await h.gate.admit({ agentId: "b", companyId: "c", requested: 1 })).granted).toBe(0);
    expect(h.countGatedRunning).toHaveBeenCalledTimes(1);

    h.advance(1);
    expect((await h.gate.admit({ agentId: "c", companyId: "c", requested: 1 })).granted).toBe(1);
    expect(h.countGatedRunning).toHaveBeenCalledTimes(2);
  });

  it("spaces the count-unavailable warning per agent", async () => {
    const h = harness({ mode: "enforce", cap: 0, countTimeoutMs: 50 });
    await h.gate.pollOnce();
    h.countGatedRunning.mockImplementation(never);
    vi.useFakeTimers();
    const first = h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    await first;
    await h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    await h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    const warned = () =>
      h.log.warn.mock.calls
        .filter((call) => call[1] === RECENT || call[1] === HOLD_NO_RECENT)
        .map((call) => call[0].agentId);
    expect(warned()).toEqual(["a"]);

    await h.gate.admit({ agentId: "b", companyId: "c", requested: 1 });
    expect(warned()).toEqual(["a", "b"]);

    h.advance(ROUTER_RUN_CAP_HOLD_LOG_INTERVAL_MS);
    const later = h.gate.admit({ agentId: "a", companyId: "c", requested: 1 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(later).resolves.toMatchObject({ granted: 0 });
    expect(warned()).toEqual(["a", "b", "a"]);
  });

  it("polls without a running report while the count is stalled, and reports again once it settles", async () => {
    let finishStalledCount!: (running: number) => void;
    const h = harness({
      mode: "enforce",
      cap: 4,
      countTimeoutMs: 50,
      countGatedRunning: () => new Promise<number>((resolve) => {
        finishStalledCount = resolve;
      }),
    });
    vi.useFakeTimers();
    const poll = h.gate.pollOnce();
    await vi.advanceTimersByTimeAsync(50);
    await poll;
    expect(h.requests[0]!.searchParams.has("running")).toBe(false);
    expect(h.gate.ceiling()).toMatchObject({ state: "fresh", cap: 4 });

    vi.useRealTimers();
    finishStalledCount(2);
    await flushMicrotasks();
    h.countGatedRunning.mockImplementation(async () => 3);
    await h.gate.pollOnce();
    expect(h.requests[1]!.searchParams.get("running")).toBe("3");
  });
});

describe("startRouterRunCapGate", () => {
  const SECRET = "s3cr3t-runcap-token";
  const fakeDb = {} as Db;

  afterEach(() => {
    // Mode off stops and clears the process gate.
    startRouterRunCapGate(fakeDb, {});
  });

  function capturingLog() {
    const lines: string[] = [];
    const record = (...args: unknown[]) => {
      lines.push(args.map((arg) => inspect(arg, { depth: 10 })).join(" "));
    };
    return { lines, log: { info: vi.fn(record), warn: vi.fn(record), error: vi.fn(record) } };
  }

  it("never logs or sends a credential in the router URL (userinfo, query or fragment)", async () => {
    for (const rawUrl of [
      `http://ops:${SECRET}@router.test:9091`,
      `http://router.test:9091/?token=${SECRET}`,
      `http://router.test:9091/#${SECRET}`,
    ]) {
      const { lines, log } = capturingLog();
      const requested: string[] = [];
      // The error echoes the request URL, so a credential left in it would reach the poll-failure log.
      const fetchImpl = vi.fn(async (url: URL | RequestInfo) => {
        requested.push(String(url));
        throw new Error(`connect ECONNREFUSED ${String(url)}`);
      }) as unknown as typeof fetch;
      const gate = startRouterRunCapGate(
        fakeDb,
        { [ROUTER_RUN_CAP_MODE_ENV]: "shadow", [ROUTER_RUN_CAP_URL_ENV]: rawUrl },
        { log: log as never, fetchImpl },
      );
      expect(gate).not.toBeNull();
      await gate!.pollOnce();
      // The fake database throws, so admission fails open and logs the error too.
      await gate!.admit({ agentId: "a", companyId: "c", requested: 1 });

      expect(requested).toEqual(["http://router.test:9091/api/runcap?mode=shadow&state=no_data"]);
      expect(lines.join("\n")).toContain("router.test:9091");
      expect(log.info).toHaveBeenCalledWith({ mode: "shadow", routerUrl: "http://router.test:9091/" }, "router run cap gate started");
      for (const line of lines) expect(line).not.toContain(SECRET);
    }
  });

  it("never logs a token in the router URL path, but still polls that path", async () => {
    const { lines, log } = capturingLog();
    const requested: string[] = [];
    // The error and its cause echo the request URL, so a path token would reach the poll-failure log.
    const fetchImpl = vi.fn(async (url: URL | RequestInfo) => {
      requested.push(String(url));
      throw new Error(`connect ECONNREFUSED ${String(url)}`, { cause: new Error(`request to ${String(url)} failed`) });
    }) as unknown as typeof fetch;
    const gate = startRouterRunCapGate(
      fakeDb,
      { [ROUTER_RUN_CAP_MODE_ENV]: "enforce", [ROUTER_RUN_CAP_URL_ENV]: `http://router.test:9091/runcap/${SECRET}` },
      { log: log as never, fetchImpl },
    );
    expect(gate).not.toBeNull();
    await gate!.pollOnce();

    expect(requested).toEqual([`http://router.test:9091/runcap/${SECRET}/api/runcap?mode=enforce&state=no_data`]);
    expect(log.info).toHaveBeenCalledWith(
      { mode: "enforce", routerUrl: "http://router.test:9091/[REDACTED]" },
      "router run cap gate started",
    );
    expect(log.warn.mock.calls.map((call) => call[1])).toContain("router run cap gate: poll failed; keeping the last cap");
    expect(lines.join("\n")).toContain("ECONNREFUSED http://router.test:9091/[REDACTED]/api/runcap");
    for (const line of lines) expect(line).not.toContain(SECRET);
  });

  it("refuses an invalid URL without logging its value", () => {
    for (const rawUrl of [`not a url ${SECRET}`, `ftp://ops:${SECRET}@router.test/`]) {
      const { lines, log } = capturingLog();
      const gate = startRouterRunCapGate(
        fakeDb,
        { [ROUTER_RUN_CAP_MODE_ENV]: "enforce", [ROUTER_RUN_CAP_URL_ENV]: rawUrl },
        { log: log as never },
      );
      expect(gate).toBeNull();
      expect(getRouterRunCapGate()).toBeNull();
      expect(log.error).toHaveBeenCalledTimes(1);
      for (const line of lines) expect(line).not.toContain(SECRET);
    }
  });

  it("refuses shadow and enforce without a router URL instead of falling back to loopback", () => {
    for (const mode of ["shadow", "enforce"] as const) {
      const { log } = capturingLog();
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      expect(startRouterRunCapGate(fakeDb, { [ROUTER_RUN_CAP_MODE_ENV]: mode }, { log: log as never, fetchImpl })).toBeNull();
      expect(getRouterRunCapGate()).toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledWith(
        { mode },
        expect.stringContaining(`${ROUTER_RUN_CAP_URL_ENV} is not set`),
      );
    }
  });

  it("stays off silently by default", () => {
    const { log } = capturingLog();
    expect(startRouterRunCapGate(fakeDb, {}, { log: log as never })).toBeNull();
    expect(getRouterRunCapGate()).toBeNull();
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });
});
