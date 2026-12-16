import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createServer, get, type OutgoingHttpHeaders, type RequestListener } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import express, { type ErrorRequestHandler } from "express";
import { companyMemberships, instanceUserRoles, type Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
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
const outcomes = { ...local.LocalPeerClassification, otherCompany: "other_company" } as const;
type Outcome = (typeof outcomes)[keyof typeof outcomes];
const expected = {
  operator: "admitted",
  unsupported: "admitted",
  owner_unproven: "anonymous",
  agent_run: "anonymous",
  scan_timeout: "anonymous",
  scan_error: "anonymous",
  closed_socket: "closed",
  other_company: 403,
} as const satisfies Record<Outcome, "admitted" | "anonymous" | "closed" | number>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
    request(caller: Caller, company = companyId) {
      const id = String(sequence++);
      const arrival = deferred<Socket>();
      const response = deferred<number | "closed">();
      arrivals.set(id, arrival.resolve);
      const path = `/api/companies/${company}/${caller === "http" ? "probe" : "events/ws"}?case=${id}`;
      const client = get({ host: "127.0.0.1", port, path, agent: false, headers: callers[caller].headers }, (res) => {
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
  vi.useRealTimers();
  vi.restoreAllMocks();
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

  it.each(Object.values(outcomes))("enforces %s", async (outcome) => {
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
      if (outcome === "scan_timeout" || outcome === "closed_socket") await fixture.started;
      else expect(await first.response).toBe(callers[caller].admitted);

      const target = outcome === "scan_timeout" ? first : service.request(caller, outcome === "other_company" ? otherCompany : companyId);
      const socket = await target.arrival;
      const port = socket.remotePort;
      expect(port).toBeGreaterThan(0);
      expect(socket.remoteAddress).toBe(firstAddress);
      if (target !== first) expect(port).not.toBe(firstPort);
      if (outcome === "scan_timeout") await vi.advanceTimersByTimeAsync(10_000);
      if (outcome === "closed_socket") {
        const closed = once(socket, "close");
        target.client.destroy();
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

  it.skipIf(process.platform !== "linux")("rejects a fresh peer if Linux socket tables cannot be read", async () => {
    const actual = await vi.importActual<typeof fs>("node:fs/promises");
    const rejectedReads: string[] = [];
    vi.mocked(fs.readFile).mockImplementation(async (file, options) => {
      if (file === "/proc/net/tcp" || file === "/proc/net/tcp6") {
        rejectedReads.push(file);
        throw Object.assign(new Error("fixture socket table read failure"), { code: "EIO" });
      }
      return actual.readFile(file, options);
    });
    const service = await serve(local.createLocalAgentProcessBoundary(), false);
    try {
      expect(await service.request(caller).response).toBe(callers[caller].anonymous);
      expect(rejectedReads.sort()).toEqual(["/proc/net/tcp", "/proc/net/tcp6"]);
    } finally {
      await service.close();
      vi.mocked(fs.readFile).mockReset();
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

it.skipIf(process.platform !== "linux")("bounds FD reads while an HTTP request and WebSocket upgrade obtain their own proof", async () => {
  const actual = (await vi.importActual<typeof fs>("node:fs/promises")).readlink;
  const fds = Array.from({ length: 96 }, () => openSync("/dev/null", "r"));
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
