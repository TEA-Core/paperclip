import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalAgentProcessBoundary, type LocalPeerEndpoints, type LocalProcessInspector } from "../middleware/local-agent-process-boundary.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFile: vi.fn(actual.readFile), readdir: vi.fn(actual.readdir) };
});

const peer = { remoteAddress: "127.0.0.1", remotePort: 54321, localAddress: "127.0.0.1", localPort: 3100 };

function loopbackPeer(endpoints: Partial<LocalPeerEndpoints> = {}) {
  return Object.assign(new EventEmitter(), { ...peer, ...endpoints, destroyed: false });
}

function owningInspector() {
  return {
    findPeerPids: vi.fn<LocalProcessInspector["findPeerPids"]>(async (sockets) => sockets.map(() => process.pid)),
    ancestries: vi.fn<LocalProcessInspector["ancestries"]>(),
    ancestorPids: vi.fn<LocalProcessInspector["ancestorPids"]>(async () => [process.pid]),
  } satisfies LocalProcessInspector;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.mocked(fs.readFile).mockReset();
  vi.mocked(fs.readdir).mockReset();
});

describe("socket ownership proof lifetime", () => {
  it.each([
    { missing: "remoteAddress", value: "" },
    { missing: "remotePort", value: 0 },
    { missing: "localAddress", value: "" },
    { missing: "localPort", value: 0 },
  ] as const)("refuses incomplete endpoint $missing without an owner lookup", async ({ missing, value }) => {
    const inspector = owningInspector();
    const boundary = createLocalAgentProcessBoundary({ inspector });
    const incomplete = loopbackPeer({ [missing]: value });
    expect(incomplete[missing]).toBe(value);
    expect(await boundary.grantsImplicitBoard(incomplete)).toBe(false);
    expect(inspector.findPeerPids).not.toHaveBeenCalled();
    expect(await boundary.grantsImplicitBoard(loopbackPeer())).toBe(true);
    expect(inspector.findPeerPids).toHaveBeenCalledTimes(1);
  });

  it("does not start proof for a peer already destroyed", async () => {
    const inspector = owningInspector();
    const boundary = createLocalAgentProcessBoundary({ inspector });
    const closed = loopbackPeer();
    closed.destroyed = true;
    expect(await boundary.grantsImplicitBoard(closed)).toBe(false);
    expect(inspector.findPeerPids).not.toHaveBeenCalled();
    expect(await boundary.grantsImplicitBoard(loopbackPeer())).toBe(true);
    expect(inspector.findPeerPids).toHaveBeenCalledTimes(1);
  });

  it("refuses a peer destroyed while awaiting its cached positive proof", async () => {
    const inspector = owningInspector();
    const boundary = createLocalAgentProcessBoundary({ inspector });
    const socket = loopbackPeer();
    expect(await boundary.grantsImplicitBoard(socket)).toBe(true);
    expect(await boundary.grantsImplicitBoard(socket)).toBe(true);
    const waiting = boundary.grantsImplicitBoard(socket);
    socket.destroyed = true;
    socket.emit("close");
    expect(await waiting).toBe(false);
    expect(inspector.findPeerPids).toHaveBeenCalledTimes(1);
  });

  it("releases the deadline timer and close listener when a peer settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const boundary = createLocalAgentProcessBoundary({ inspector: owningInspector() });
    const socket = loopbackPeer();
    const baseline = vi.getTimerCount();
    const pending = boundary.grantsImplicitBoard(socket);
    expect(socket.listenerCount("close")).toBe(1);
    expect(vi.getTimerCount()).toBe(baseline + 1);
    expect(await pending).toBe(true);
    expect(socket.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it("aborts the inspection when no peer remains at the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const inspector = owningInspector();
    let started!: (value: AbortSignal) => void;
    let finish!: () => void;
    const active = new Promise<AbortSignal>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    inspector.findPeerPids.mockImplementationOnce(async (sockets, signal) => {
      started(signal!);
      await held;
      signal?.throwIfAborted();
      return sockets.map(() => process.pid);
    });
    const boundary = createLocalAgentProcessBoundary({ inspector });
    const expired = loopbackPeer();
    const pending = boundary.grantsImplicitBoard(expired);
    try {
      const signal = await active;
      expect(signal.aborted).toBe(false);
      let settled: boolean | undefined;
      void pending.then((result) => { settled = result; });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);
      expect(signal.aborted).toBe(true);
      finish();
      const fresh = loopbackPeer({ remotePort: 54322 });
      expect(await boundary.grantsImplicitBoard(fresh)).toBe(true);
      expect(inspector.findPeerPids).toHaveBeenCalledTimes(2);
    } finally {
      finish();
    }
  });

  it("distinguishes a whole-scan unsupported result from proven ownership", async () => {
    const inspector = owningInspector();
    inspector.findPeerPids.mockResolvedValueOnce("unsupported");
    const boundary = createLocalAgentProcessBoundary({ inspector });
    const unknown = loopbackPeer();
    expect(await boundary.classify(unknown)).toBe("unsupported");
    expect(await boundary.grantsImplicitBoard(unknown)).toBe(true);
    expect(await boundary.classify(loopbackPeer({ remotePort: 54322 }))).toBe("operator");
    expect(inspector.findPeerPids).toHaveBeenCalledTimes(2);
  });

  it("denies an ancestor lookup error and proves a fresh peer after recovery", async () => {
    const inspector = owningInspector();
    inspector.ancestorPids.mockRejectedValueOnce(new Error("fixture ancestor scan failed"));
    const boundary = createLocalAgentProcessBoundary({ inspector });
    expect(await boundary.grantsImplicitBoard(loopbackPeer())).toBe(false);
    expect(await boundary.grantsImplicitBoard(loopbackPeer({ remotePort: 54322 }))).toBe(true);
    expect(inspector.ancestorPids).toHaveBeenCalledTimes(2);
  });
});

it.skipIf(process.platform !== "linux").each([
  { scenario: "stable socket and same user", firstInode: "321", afterInode: "321", uidDelta: 0, grant: true },
  { scenario: "inode changed", firstInode: "321", afterInode: "322", uidDelta: 0, grant: false },
  { scenario: "UID differs", firstInode: "321", afterInode: "321", uidDelta: 1, grant: false },
])("revalidates the hidden process case: $scenario", async ({ firstInode, afterInode, uidDelta, grant }) => {
  const uid = process.getuid!();
  const hidden = process.pid + 20_000;
  const parent = hidden + 1;
  const actual = await vi.importActual<typeof fs>("node:fs/promises");
  const tableReads: string[] = [];
  let hiddenDirectory = false;
  vi.mocked(fs.readdir).mockImplementation((async (file) => {
    if (file === "/proc") return [String(hidden)];
    if (file === `/proc/${process.pid}/fd/`) return [];
    if (file === `/proc/${hidden}/fd/`) {
      hiddenDirectory = true;
      throw Object.assign(new Error("fixture hidden FD directory"), { code: "EACCES" });
    }
    return actual.readdir(file);
  }) as typeof fs.readdir);
  vi.mocked(fs.readFile).mockImplementation(async (file, options) => {
    if (file === "/proc/net/tcp") {
      const inode = tableReads.length ? afterInode : firstInode;
      tableReads.push(inode);
      return `header\n0: 0100007F:D431 0100007F:0C1C 01 00000000:00000000 00:00000000 00000000 ${uid + uidDelta} 0 ${inode}\n`;
    }
    if (file === "/proc/net/tcp6") return "header\n";
    if (file === `/proc/${hidden}/status`) return `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;
    if (file === `/proc/${hidden}/stat`) return `${hidden} (hidden) S ${parent}\n`;
    if (file === `/proc/${parent}/stat` || file === `/proc/${process.pid}/stat`) return `1 (parent) S 1\n`;
    if (file === `/proc/${hidden}/cmdline` || file === `/proc/${parent}/cmdline`) return "operator\0";
    if (file === `/proc/${hidden}/environ` || file === `/proc/${parent}/environ`) return "";
    return actual.readFile(file, options);
  });
  const boundary = createLocalAgentProcessBoundary({ serverEnvironment: {} });
  expect(await boundary.grantsImplicitBoard(loopbackPeer())).toBe(grant);
  expect(hiddenDirectory).toBe(true);
  expect(tableReads).toEqual([firstInode, afterInode]);
});
