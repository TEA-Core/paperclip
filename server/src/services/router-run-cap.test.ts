import { describe, expect, it, vi } from "vitest";
import {
  ROUTER_RUN_CAP_CONSUMER_FALLBACK,
  ROUTER_RUN_CAP_STALE_AFTER_MS,
  ROUTER_RUN_CAP_STALE_HOLD_MS,
  createRouterRunCapGate,
  isRouterRunCapOptedIn,
  parseRouterRunCapMode,
  parseRouterRunCapResponse,
  resolveRouterRunCapCeiling,
  type RouterRunCapMode,
} from "./router-run-cap.js";

const T0 = Date.parse("2026-11-28T12:00:00.000Z");

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function harness(input: {
  mode: RouterRunCapMode;
  cap?: number;
  running?: number;
  countGatedRunning?: () => Promise<number>;
  fetchImpl?: typeof fetch;
  fetchTimeoutMs?: number;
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
    baseUrl: "http://router.test:9091",
    countGatedRunning,
    fetchImpl,
    now: () => nowMs,
    log: log as never,
    fetchTimeoutMs: input.fetchTimeoutMs,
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

  it("fails open when the gate throws", async () => {
    const h = harness({ mode: "enforce", cap: 0, countGatedRunning: async () => { throw new Error("db down"); } });
    await expect(h.gate.admit({ agentId: "a", companyId: "c", requested: 2 })).resolves.toMatchObject({ granted: 2 });
    expect(h.log.warn.mock.calls.map((call) => call[1])).toContain(
      "router run cap gate failed; admitting the start (fail-open)",
    );
    // A failed admission does not wedge the queue behind it.
    h.countGatedRunning.mockImplementation(async () => 0);
    expect((await h.gate.admit({ agentId: "a", companyId: "c", requested: 2 })).granted).toBe(2);
  });
});
