import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createServer, get, type OutgoingHttpHeaders, type RequestListener } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import express, { type ErrorRequestHandler } from "express";
import { companyMemberships, instanceUserRoles, type Db } from "@paperclipai/db";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { HttpError } from "../errors.js";
import { actorMiddleware } from "../middleware/auth.js";
import * as local from "../middleware/local-agent-process-boundary.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { assertCompanyAccess } from "../routes/authz.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readlink: vi.fn(actual.readlink), readFile: vi.fn(actual.readFile) };
});

const companyId = "company-a";
const otherCompany = "company-b";
const callers = {
  http: { admitted: 204, anonymous: 401, headers: {} },
  websocket: {
    admitted: 101,
    anonymous: 403,
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": Buffer.alloc(16).toString("base64"),
    },
  },
} satisfies Record<string, { admitted: number; anonymous: number; headers: OutgoingHttpHeaders }>;

type Caller = keyof typeof callers;
const expected = {
  operator: "admitted",
  unsupported: "admitted",
  owner_unproven: "anonymous",
  agent_run: "anonymous",
  scan_timeout: "anonymous",
  scan_error: "anonymous",
  closed_socket: "closed",
  other_company: 403,
} as const;
type Outcome = keyof typeof expected;
const consumerInventory = ["http", "websocket"] as const;
const exercised = new Map<Outcome, Set<Caller>>();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function ioObserved(ready: () => boolean) {
  for (let turn = 0; turn < 128 && !ready(); turn += 1) await nextTurn();
  return ready();
}

function fixtureInspector(outcome: Outcome) {
  const agentPid = process.pid + 1;
  const agentMarker = local.AGENT_RUN_ENVIRONMENT_MARKERS[0];
  const hold = deferred<void>();
  const scan = deferred<void>();
  const ports: number[] = [];
  const inspector: local.LocalProcessInspector = {
    async findPeerPids(sockets, signal) {
      ports.push(...sockets.map((socket) => socket.remotePort));
      if (ports.length === 1 && (outcome === "scan_timeout" || outcome === "closed_socket")) {
        scan.resolve();
        if (outcome === "scan_timeout") {
          expect(signal).toBeDefined();
          signal?.addEventListener("abort", () => hold.resolve(), { once: true });
        }
        await hold.promise;
        signal?.throwIfAborted();
      }
      return sockets.map(() => {
        if (outcome === "scan_error" && ports.length > 1) throw new Error("fixture scan error");
        if (outcome === "owner_unproven" && ports.length > 1) return null;
        if (outcome === "agent_run" && ports.length > 1) return agentPid;
        return process.pid;
      });
    },
    async ancestries(pids) {
      expect(pids).toEqual([agentPid]);
      return new Map([[agentPid, [{ pid: agentPid, ppid: 1, executable: "fixture-agent", environment: new Map([[agentMarker, "fixture-run"]]) }]]]);
    },
    async ancestorPids(pid) {
      return [pid];
    },
  };
  return { inspector, ports, release: hold.resolve, started: scan.promise };
}

async function serve(boundary: local.LocalAgentProcessBoundary, sessionMode: boolean) {
  const companies = [{ companyId, status: "active", membershipRole: "member" }];
  const user = { id: "fixture-user", name: "Fixture", email: "fixture@example.invalid" };
  const resolveSession = async (): Promise<BetterAuthSessionResult> => ({ user, session: { id: "session", userId: user.id } });
  const db = { select: () => ({ from: (table: unknown) => ({ where: async () => {
    if (table === companyMemberships) return companies;
    if (table === instanceUserRoles) return [];
    throw new Error("Unexpected test database query");
  } }) }) } as unknown as Db;
  const deploymentMode = sessionMode ? "authenticated" : "local_trusted";
  vi.spyOn(local, "localAgentProcessBoundary").mockReturnValue(boundary);
  const arrivals = new Map<string, (socket: Socket) => void>();
  const sockets = new Set<Socket>();
  const seen = (req: { url?: string; socket: Socket }) => arrivals.get(new URL(req.url!, "http://test").searchParams.get("case")!)?.(req.socket);
  const app = express();
  app.use((req, _res, next) => { seen(req); next(); });
  app.use(actorMiddleware(db, { deploymentMode, resolveSession }));
  app.get("/api/companies/:companyId/probe", (req, res) => {
    assertCompanyAccess(req, req.params.companyId);
    res.sendStatus(204);
  });
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    res.sendStatus(error instanceof HttpError ? error.status : 500);
  };
  app.use(errorHandler);
  const server = createServer(app as unknown as RequestListener);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", seen);
  const wss = setupLiveEventsWebSocketServer(server, db, { deploymentMode, resolveSessionFromHeaders: resolveSession });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address() as AddressInfo;
  let sequence = 0;
  return {
    async rawUpgrade() {
      const id = String(sequence++);
      const arrival = deferred<Socket>();
      arrivals.set(id, arrival.resolve);
      const client = connect(port, "127.0.0.1");
      const chunks: Buffer[] = [];
      client.on("data", (chunk: Buffer) => chunks.push(chunk));
      await once(client, "connect");
      client.write(
        `GET /api/companies/${companyId}/events/ws?case=${id} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
        + `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${callers.websocket.headers["sec-websocket-key"]}\r\n\r\n`,
      );
      return { client, socket: await arrival.promise, chunks };
    },
    request(caller: Caller, company = companyId) {
      const id = String(sequence++);
      const arrival = deferred<Socket>();
      const response = deferred<number | "closed">();
      arrivals.set(id, arrival.resolve);
      const path = `/api/companies/${company}/${caller === "http" ? "probe" : "events/ws"}?case=${id}`;
      const headers = caller === "websocket"
        ? { ...callers[caller].headers, origin: `http://127.0.0.1:${port}` }
        : callers[caller].headers;
      const client = get({ host: "127.0.0.1", port, path, agent: false, headers }, (res) => {
        res.resume();
        response.resolve(res.statusCode!);
      });
      client.once("upgrade", (res, socket) => {
        response.resolve(res.statusCode!);
        socket.destroy();
      });
      client.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNRESET") response.resolve("closed");
        else response.reject(error);
      });
      return { client, arrival: arrival.promise, response: response.promise };
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      wss.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(() => {
  for (const [outcome, transports] of exercised) {
    expect([...transports].sort(), `${outcome} exercised both documented consumers`).toEqual(consumerInventory);
  }
});

describe.each(Object.keys(callers) as Caller[])("local board admission via %s", (caller) => {
  it("admits an operator whose ownership proof completes after three seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const fixture = fixtureInspector("operator");
    const inspect = fixture.inspector.findPeerPids;
    const started = deferred<void>();
    const release = deferred<void>();
    fixture.inspector.findPeerPids = async (sockets, signal) => {
      started.resolve();
      await release.promise;
      return inspect(sockets, signal);
    };
    const service = await serve(local.createLocalAgentProcessBoundary({ inspector: fixture.inspector }), false);
    try {
      const request = service.request(caller);
      await request.arrival;
      await started.promise;
      await vi.advanceTimersByTimeAsync(3_000);
      release.resolve();
      expect(await request.response).toBe(callers[caller].admitted);
    } finally {
      release.resolve();
      await service.close();
    }
  });

  it.each(Object.keys(expected) as Outcome[])("enforces %s", async (outcome) => {
    const fixture = fixtureInspector(outcome);
    const boundary = local.createLocalAgentProcessBoundary({
      inspector: outcome === "unsupported" ? null : fixture.inspector,
      serverEnvironment: {},
    });
    const service = await serve(boundary, outcome === "other_company");
    try {
      if (outcome === "scan_timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const first = service.request(caller);
      const firstSocket = await first.arrival;
      const firstPort = firstSocket.remotePort;
      const firstAddress = firstSocket.remoteAddress;
      expect(firstPort).toBeGreaterThan(0);
      const transports = exercised.get(outcome) ?? new Set<Caller>();
      transports.add(caller);
      exercised.set(outcome, transports);
      if (outcome === "scan_timeout" || outcome === "closed_socket") await fixture.started;
      else expect(await first.response).toBe(callers[caller].admitted);

      const target = outcome === "scan_timeout" ? first : service.request(caller, outcome === "other_company" ? otherCompany : companyId);
      const socket = await target.arrival;
      const port = socket.remotePort;
      expect(port).toBeGreaterThan(0);
      expect(socket.remoteAddress).toBe(firstAddress);
      if (target !== first) expect(port).not.toBe(firstPort);
      if (outcome === "scan_timeout") {
        let timedOut: local.LocalPeerClassification | undefined;
        void boundary.classify(socket).then((result) => { timedOut = result; });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(timedOut).toBe("scan_timeout");
      }
      if (outcome === "closed_socket") {
        const closed = once(socket, "close");
        target.client.destroy();
        expect(await ioObserved(() => socket.destroyed), "closed peer must not wait for its deadline").toBe(true);
        await closed;
        fixture.release();
        expect(await first.response).toBe(callers[caller].admitted);
        expect(fixture.ports).toEqual([firstPort]);
      }
      const result = expected[outcome];
      expect(await target.response).toBe(result === "admitted" || result === "anonymous" ? callers[caller][result] : result);
      if (outcome === "scan_timeout") {
        const fresh = service.request(caller);
        const freshPort = (await fresh.arrival).remotePort;
        expect(freshPort).not.toBe(firstPort);
        expect(await fresh.response).toBe(callers[caller].admitted);
        expect(fixture.ports).toEqual([firstPort, freshPort]);
      }
      if (outcome === "other_company" || outcome === "unsupported") expect(fixture.ports).toEqual([]);
      if (outcome === "operator" || outcome === "owner_unproven" || outcome === "agent_run" || outcome === "scan_error") {
        expect(fixture.ports).toEqual([firstPort, port]);
      }
    } finally {
      fixture.release();
      await service.close();
    }
  });

  it.each([
    { ms: 4_999, classification: undefined, status: "admitted" },
    { ms: 5_000, classification: "scan_timeout", status: "anonymous" },
    { ms: 5_001, classification: "scan_timeout", status: "anonymous" },
    { ms: 9_999, classification: "scan_timeout", status: "anonymous" },
  ] as const)("sticks to the admission timer at $ms ms", async ({ ms, classification, status }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const fixture = fixtureInspector("scan_timeout");
    const boundary = local.createLocalAgentProcessBoundary({ inspector: fixture.inspector });
    const service = await serve(boundary, false);
    try {
      const request = service.request(caller);
      const socket = await request.arrival;
      await fixture.started;
      expect(fixture.ports).toEqual([socket.remotePort]);
      let settled: local.LocalPeerClassification | undefined;
      void boundary.classify(socket).then((result) => { settled = result; });
      await vi.advanceTimersByTimeAsync(ms);
      expect(settled).toBe(classification);
      fixture.release();
      expect(await request.response).toBe(callers[caller][status]);
    } finally {
      fixture.release();
      await service.close();
    }
  });

  it.each([
    { ms: 4_999, status: "admitted" },
    { ms: 5_000, status: "anonymous" },
    { ms: 5_001, status: "anonymous" },
    { ms: 9_999, status: "anonymous" },
  ] as const)("checks the monotonic time of proof at $ms ms without timer dispatch", async ({ ms, status }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
    const fixture = fixtureInspector("closed_socket");
    const boundary = local.createLocalAgentProcessBoundary({ inspector: fixture.inspector });
    const service = await serve(boundary, false);
    try {
      const request = service.request(caller);
      const socket = await request.arrival;
      await fixture.started;
      expect(fixture.ports).toEqual([socket.remotePort]);
      monotonic.mockReturnValue(ms);
      fixture.release();
      expect(await request.response).toBe(callers[caller][status]);
    } finally {
      fixture.release();
      await service.close();
    }
  });

  it.skipIf(process.platform !== "linux").each([
    { fault: "EIO", targets: ["/proc/net/tcp6"], status: "anonymous" },
    { fault: "EACCES", targets: ["/proc/net/tcp6"], status: "anonymous" },
    { fault: "ENOENT", targets: ["/proc/net/tcp6"], status: "admitted" },
    { fault: "ENOENT", targets: ["/proc/net/tcp", "/proc/net/tcp6"], status: "anonymous" },
    { fault: "EIO", targets: ["/proc/net/tcp", "/proc/net/tcp6"], status: "anonymous" },
  ] as const)("checks Linux table error $fault on $targets without losing fresh admission", async ({ fault, targets, status }) => {
    const actual = await vi.importActual<typeof fs>("node:fs/promises");
    const rejectedReads: string[] = [];
    const unreadable = new Set<string>(targets);
    let inject = true;
    vi.mocked(fs.readFile).mockImplementation(async (file, options) => {
      if (inject && typeof file === "string" && unreadable.has(file)) {
        rejectedReads.push(file);
        throw Object.assign(new Error("fixture socket table read failure"), { code: fault });
      }
      return actual.readFile(file, options);
    });
    const service = await serve(local.createLocalAgentProcessBoundary(), false);
    try {
      const initial = service.request(caller);
      const firstSocket = await initial.arrival;
      const firstPort = firstSocket.remotePort;
      expect(await initial.response).toBe(callers[caller][status]);
      expect(rejectedReads.sort()).toEqual([...targets].sort());
      inject = false;
      const fresh = service.request(caller);
      expect((await fresh.arrival).remotePort).not.toBe(firstPort);
      expect(await fresh.response).toBe(callers[caller].admitted);
    } finally {
      await service.close();
      vi.mocked(fs.readFile).mockReset();
    }
  });

  it.skipIf(process.platform !== "linux").each([
    { fault: "EIO", status: "anonymous" },
    { fault: "ENOENT", status: "admitted" },
  ] as const)("checks Linux FD readlink $fault and allows a healthy fresh peer", async ({ fault, status }) => {
    const actual = await vi.importActual<typeof fs>("node:fs/promises");
    const descriptor = openSync("/dev/null", "r");
    const target = `/proc/${process.pid}/fd/${descriptor}`;
    let injected = false;
    vi.mocked(fs.readlink).mockImplementation(async (file, options) => {
      if (file === target && !injected) {
        injected = true;
        throw Object.assign(new Error("fixture FD readlink failure"), { code: fault });
      }
      return actual.readlink(file, options);
    });
    const service = await serve(local.createLocalAgentProcessBoundary(), false);
    try {
      const first = service.request(caller);
      const firstPort = (await first.arrival).remotePort;
      expect(await first.response).toBe(callers[caller][status]);
      expect(injected).toBe(true);
      const fresh = service.request(caller);
      expect((await fresh.arrival).remotePort).not.toBe(firstPort);
      expect(await fresh.response).toBe(callers[caller].admitted);
    } finally {
      await service.close();
      closeSync(descriptor);
      vi.mocked(fs.readlink).mockReset();
    }
  });
});

it("drops disconnected peers from the next scan and admits the waiting fresh burst", async () => {
  const fixture = fixtureInspector("closed_socket");
  const batchSizes: number[] = [];
  const inspect = fixture.inspector.findPeerPids;
  fixture.inspector.findPeerPids = (sockets, signal) => {
    batchSizes.push(sockets.length);
    return inspect(sockets, signal);
  };
  const service = await serve(local.createLocalAgentProcessBoundary({ inspector: fixture.inspector }), false);
  try {
    const initial = service.request("http");
    await fixture.started;
    const firstPort = (await initial.arrival).remotePort;
    const detached = service.request("websocket");
    const socket = await detached.arrival;
    const droppedPort = socket.remotePort;
    const closed = once(socket, "close");
    detached.client.destroy();
    await closed;
    expect(droppedPort).toBeGreaterThan(0);
    expect(await detached.response).toBe("closed");

    const burst = Array.from({ length: 12 }, (_, index) => {
      const caller: Caller = index % 2 === 0 ? "http" : "websocket";
      return { expectedStatus: callers[caller].admitted, ...service.request(caller) };
    });
    const arrivals = await Promise.all(burst.map((request) => request.arrival));
    const queuedPorts = arrivals.map((peer) => peer.remotePort);
    expect(new Set(queuedPorts).size).toBe(12);
    expect(batchSizes).toEqual([1]);
    fixture.release();

    expect(await initial.response).toBe(204);
    for (const request of burst) expect(await request.response).toBe(request.expectedStatus);
    expect(fixture.ports).not.toContain(droppedPort);
    expect(fixture.ports.slice(1).sort()).toEqual(queuedPorts.sort());
    expect(fixture.ports[0]).toBe(firstPort);
    expect(batchSizes).toEqual([1, 12]);
  } finally {
    fixture.release();
    await service.close();
  }
});

it.each([
  { mode: "both live", closeFirst: false, missing: false, first: 204, second: 101 },
  { mode: "first closes active", closeFirst: true, missing: false, first: "closed", second: 101 },
  { mode: "second has no proof result", closeFirst: false, missing: true, first: 204, second: 403 },
] as const)("groups independent same-turn socket owners: $mode", async ({ closeFirst, missing, first, second }) => {
  vi.useFakeTimers({ toFake: ["setImmediate"] });
  const release = deferred<void>();
  const started = deferred<AbortSignal>();
  const scans: number[][] = [];
  const fixture = fixtureInspector("operator");
  fixture.inspector.findPeerPids = async (peers, signal) => {
    scans.push(peers.map(({ remotePort }) => remotePort));
    started.resolve(signal!);
    await release.promise;
    signal?.throwIfAborted();
    return missing ? [process.pid] : peers.map(() => process.pid);
  };
  const service = await serve(local.createLocalAgentProcessBoundary({ inspector: fixture.inspector }), false);
  try {
    const http = service.request("http");
    const ws = service.request("websocket");
    const [httpSocket, wsSocket] = await Promise.all([http.arrival, ws.arrival]);
    const httpPort = httpSocket.remotePort!;
    const wsPort = wsSocket.remotePort!;
    expect(httpPort).not.toBe(wsPort);
    await vi.advanceTimersByTimeAsync(0);
    const batch = await started.promise;
    expect(scans).toHaveLength(1);
    expect(new Set(scans[0])).toEqual(new Set([httpPort, wsPort]));
    expect(batch.aborted).toBe(false);

    const cleanup = vi.spyOn(httpSocket, "off");
    if (closeFirst) {
      const closed = once(httpSocket, "close");
      http.client.destroy();
      await closed;
      expect(batch.aborted, "the second peer still needs its scan").toBe(false);
    }
    const settledCloseRemovals = cleanup.mock.calls.filter(([event]) => event === "close").length;
    release.resolve();
    if (missing) {
      const ordered = scans[0]!;
      expect(await http.response).toBe(ordered[0] === httpPort ? 204 : 401);
      expect(await ws.response).toBe(ordered[0] === wsPort ? 101 : 403);
    } else {
      expect(await http.response).toBe(first);
      expect(await ws.response).toBe(second);
    }
    if (closeFirst) expect(cleanup.mock.calls.filter(([event]) => event === "close")).toHaveLength(settledCloseRemovals);
  } finally {
    release.resolve();
    await service.close();
  }
});

const emptyPing = Buffer.from([0x89, 0x80, 0, 0, 0, 0]);
const emptyPong = Buffer.from([0x8a, 0]);

it.skipIf(process.platform !== "linux").each([
  { mode: "valid proof", halfClose: false },
  { mode: "buffered EOF waits for admission deadline", halfClose: true },
])("keeps pending upgrade bytes intact: $mode", async ({ halfClose }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const fixture = fixtureInspector("closed_socket");
  const boundary = local.createLocalAgentProcessBoundary({ inspector: fixture.inspector });
  const service = await serve(boundary, false);
  const { client, socket, chunks } = await service.rawUpgrade();
  try {
    await fixture.started;
    expect(fixture.ports).toEqual([socket.remotePort]);
    expect(socket.readableLength).toBe(0);
    expect(chunks).toHaveLength(0);
    const headersRead = socket.bytesRead;
    await new Promise<void>((resolve, reject) => client.write(emptyPing, (error) => error ? reject(error) : resolve()));
    expect(await ioObserved(() => socket.bytesRead === headersRead + emptyPing.length)).toBe(true);
    await nextTurn();
    expect(socket.readableLength).toBe(emptyPing.length);
    expect(chunks).toHaveLength(0);

    if (halfClose) {
      const localPort = socket.localPort!.toString(16).toUpperCase().padStart(4, "0");
      const remotePort = socket.remotePort!.toString(16).toUpperCase().padStart(4, "0");
      await new Promise<void>((resolve) => client.end(resolve));
      let closeWait = false;
      for (let turn = 0; turn < 32 && !closeWait; turn += 1) {
        const table = await fs.readFile("/proc/net/tcp", "utf8");
        closeWait = table.includes(`0100007F:${localPort} 0100007F:${remotePort} 08 `);
      }
      expect(closeWait, "server TCP stack received peer FIN").toBe(true);
      expect(socket.destroyed).toBe(false);
      expect(socket.readableLength).toBe(emptyPing.length);
      let decision: local.LocalPeerClassification | undefined;
      void boundary.classify(socket).then((result) => { decision = result; });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(decision).toBe("scan_timeout");
      expect(Buffer.concat(chunks).toString("ascii")).not.toContain("HTTP/1.1 101");
    } else {
      fixture.release();
      const hasUpgrade = () => Buffer.concat(chunks).includes("HTTP/1.1 101");
      expect(await ioObserved(hasUpgrade)).toBe(true);
      expect(socket.listenerCount("readable"), "the pending handshake must not retain a reader").toBe(0);
      expect(await ioObserved(() => Buffer.concat(chunks).includes(emptyPong))).toBe(true);
    }
  } finally {
    fixture.release();
    client.destroy();
    await service.close();
  }
});

it.skipIf(process.platform !== "linux").each([31, 32, 33, 96])("bounds FD reads for HTTP and WebSocket with %i extra descriptors", async (count) => {
  const actual = (await vi.importActual<typeof fs>("node:fs/promises")).readlink;
  const fds = Array.from({ length: count }, () => openSync("/dev/null", "r"));
  let active = 0;
  let peak = 0;
  let observed = 0;
  vi.mocked(fs.readlink).mockImplementation(async (file, options) => {
    active += 1;
    observed += 1;
    peak = Math.max(peak, active);
    try {
      await nextTurn();
      return await actual(file, options);
    } finally {
      active -= 1;
    }
  });
  const service = await serve(local.createLocalAgentProcessBoundary(), false);
  try {
    const http = service.request("http");
    const websocket = service.request("websocket");
    const peers = await Promise.all([http.arrival, websocket.arrival]);
    expect(peers[0]!.remotePort).not.toBe(peers[1]!.remotePort);
    expect(await http.response).toBe(callers.http.admitted);
    expect(await websocket.response).toBe(callers.websocket.admitted);
    expect(observed).toBeGreaterThan(32);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
  } finally {
    await service.close();
    for (const fd of fds) closeSync(fd);
    vi.mocked(fs.readlink).mockReset();
  }
});
