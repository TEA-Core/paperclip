import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withAgentStartLock } from "../services/agent-start-lock.ts";

describe("heartbeat agent start lock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not let a stale start lock freeze later queued-run starts", async () => {
    vi.useFakeTimers();

    const agentId = randomUUID();
    const firstStart = vi.fn(() => new Promise<void>(() => undefined));
    const secondStart = vi.fn(async () => "started");

    void withAgentStartLock(agentId, firstStart);
    await Promise.resolve();
    expect(firstStart).toHaveBeenCalledTimes(1);

    const secondStartResult = withAgentStartLock(agentId, secondStart);
    await Promise.resolve();
    expect(secondStart).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000);

    await expect(secondStartResult).resolves.toBe("started");
    expect(secondStart).toHaveBeenCalledTimes(1);
  });

  it("runs a nested start for the same agent inside the held lock without waiting on itself", async () => {
    vi.useFakeTimers();

    const agentId = randomUUID();
    const nestedStart = vi.fn(async () => "nested");
    const outer = withAgentStartLock(agentId, async () => withAgentStartLock(agentId, nestedStart));

    await vi.advanceTimersByTimeAsync(0);
    expect(nestedStart).toHaveBeenCalledTimes(1);
    await expect(outer).resolves.toBe("nested");
  });

  it("serializes work that inherited a released hold behind the next holder", async () => {
    vi.useFakeTimers();

    const agentId = randomUUID();
    let resumeInherited!: () => void;
    let inherited!: Promise<string>;
    await withAgentStartLock(agentId, async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      resumeInherited = resolve;
      inherited = promise.then(() => withAgentStartLock(agentId, async () => "inherited"));
    });

    const { promise: nextRelease, resolve: releaseNext } = Promise.withResolvers<void>();
    const next = withAgentStartLock(agentId, () => nextRelease);
    await vi.advanceTimersByTimeAsync(0);
    let settled = false;
    const late = inherited.then((value) => { settled = true; return value; });
    resumeInherited();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
    } finally {
      releaseNext();
      await next;
      await late;
    }
    await expect(late).resolves.toBe("inherited");
  });
});
