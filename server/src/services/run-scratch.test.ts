import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HEARTBEAT_RUN_SCRATCH_MARKER,
  buildHeartbeatRunScratchEnv,
  cleanupHeartbeatRunScratch,
  discoverRunScratchDirs,
  prepareHeartbeatRunScratch,
  reapAbandonedRunScratchDirs,
  resolveRecordableRunProcessGroupId,
  terminateProcessesWithCwdUnderDir,
  terminateRunScratchProcessGroup,
  sweepOrphanedRunScratch,
  type HeartbeatRunScratch,
  type RunScratchSweepRunState,
} from "./run-scratch.js";

const cleanupDirs = new Set<string>();

async function trackScratch(scratch: HeartbeatRunScratch) {
  cleanupDirs.add(scratch.dir);
  return scratch;
}

afterEach(async () => {
  await Promise.all(
    Array.from(cleanupDirs, (dir) =>
      fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
  cleanupDirs.clear();
});

describe("heartbeat run scratch cleanup", () => {
  it("removes only a marked run-owned scratch directory", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
      issueId: "issue-1",
      issueIdentifier: "PAP-13071",
      now: new Date("2026-07-08T00:00:00.000Z"),
    }));
    await fs.writeFile(path.join(scratch.dir, "tool-cache.txt"), "cache");

    const result = await cleanupHeartbeatRunScratch({ scratch });

    expect(result).toEqual({ removed: true, dir: scratch.dir });
    await expect(fs.stat(scratch.dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves paperclip-named directories without the ownership marker", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-run-unmarked-"));
    cleanupDirs.add(dir);
    const scratch: HeartbeatRunScratch = {
      dir,
      markerPath: path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER),
      metadata: {
        version: 1,
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        issueId: null,
        issueIdentifier: null,
        createdAt: new Date("2026-07-08T00:00:00.000Z").toISOString(),
      },
    };

    const result = await cleanupHeartbeatRunScratch({ scratch });

    expect(result).toEqual({ removed: false, dir, reason: "unmarked" });
    await expect(fs.stat(dir)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
  });

  it("preserves marked scratch when the marker owner does not match the run", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));
    const mismatched = {
      ...scratch,
      metadata: {
        ...scratch.metadata,
        runId: "run-2",
      },
    };

    const result = await cleanupHeartbeatRunScratch({ scratch: mismatched });

    expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "owner_mismatch" });
    await expect(fs.stat(scratch.dir)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
  });

  it("skips cleanup while the run process group is still alive", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const result = await cleanupHeartbeatRunScratch({
      scratch,
      processGroupId: 123,
      isProcessGroupAlive: () => true,
    });

    expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "process_group_alive" });
    await expect(fs.stat(scratch.dir)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
  });

  it("builds explicit scratch env without clobbering configured temp dirs", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const result = buildHeartbeatRunScratchEnv({ TMPDIR: "/custom/tmp" }, scratch);

    expect(result.env.PAPERCLIP_RUN_SCRATCH_DIR).toBe(scratch.dir);
    expect(result.env.PAPERCLIP_TASK_SCRATCH_DIR).toBe(scratch.dir);
    expect(result.env.PAPERCLIP_SCRATCH_DIR).toBe(scratch.dir);
    expect(result.env.PAPERCLIP_TMPDIR).toBe(scratch.dir);
    expect(result.env.TMPDIR).toBeUndefined();
    expect(result.env.TEMP).toBe(scratch.dir);
    expect(result.env.TMP).toBe(scratch.dir);
    expect(result.tempKeysApplied).toEqual(["TEMP", "TMP"]);
  });

  it("keeps a Chromium singleton socket under the scratch dir within sun_path for a 40-byte temp root", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "935e7da6-046b-4c1d-9f00-0123456789ab",
      issueId: "issue-1",
      issueIdentifier: "EKU-3054",
    }));
    const tmpRoot = "/home/user/.cache/paperclip/default/tmp";
    const socketPath = path.posix.join(tmpRoot, path.basename(scratch.dir), "org.chromium.Chromium.8HVkOk", "SingletonSocket");

    expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(107);
    expect(scratch.metadata.issueIdentifier).toBe("EKU-3054");
  });

  it("lets a per-run sweep find the run's scratch dir", async () => {
    const runId = randomUUID();
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId }));

    const result = await sweepOrphanedRunScratch({
      runId,
      resolveRunStates: async (ids) => new Map(ids.map((id) => [id, "terminal" as const])),
    });

    expect(result.removed).toEqual([scratch.dir]);
  });

  it("scopes toolchain homes to the run scratch (SUP-15937)", async () => {
    // The incident: a run's rustup install wrote into the shared home
    // ($HOME=/paperclip) and appended a hook pointing at its now-reaped scratch
    // CARGO_HOME, so every later `sh -l` aborted on the dangling source.
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const result = buildHeartbeatRunScratchEnv({}, scratch);

    expect(result.env.CARGO_HOME).toBe(path.join(scratch.dir, "cargo"));
    expect(result.env.RUSTUP_HOME).toBe(path.join(scratch.dir, "rustup"));
  });

  it("does not shadow an operator-configured toolchain home", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const result = buildHeartbeatRunScratchEnv(
      { CARGO_HOME: "/opt/shared/cargo", RUSTUP_HOME: "  " },
      scratch,
    );

    // Configured values win; only a blank one is treated as unset.
    expect(result.env.CARGO_HOME).toBeUndefined();
    expect(result.env.RUSTUP_HOME).toBe(path.join(scratch.dir, "rustup"));
  });
});

describe("run scratch process group termination (SUP-13949)", () => {
  const noopSleep = async () => undefined;

  it("reports no_group rather than signalling when there is no process group", async () => {
    const kill = vi.fn();
    const result = await terminateRunScratchProcessGroup({
      processGroupId: null,
      isProcessGroupAlive: () => true,
      kill,
      sleep: noopSleep,
    });
    expect(result).toEqual({ terminated: false, reason: "no_group", escalatedToKill: false });
    expect(kill).not.toHaveBeenCalled();
  });

  it("never signals a group that is already gone", async () => {
    const kill = vi.fn();
    const result = await terminateRunScratchProcessGroup({
      processGroupId: 4242,
      isProcessGroupAlive: () => false,
      kill,
      sleep: noopSleep,
    });
    expect(result).toEqual({ terminated: true, reason: "already_gone", escalatedToKill: false });
    // The liveness gate is also the pid-reuse guard: signalling a pgid that no
    // longer names a group can reach an unrelated process.
    expect(kill).not.toHaveBeenCalled();
  });

  it("stops at SIGTERM when the group exits within the grace period", async () => {
    const kill = vi.fn();
    let alive = true;
    const result = await terminateRunScratchProcessGroup({
      processGroupId: 4242,
      isProcessGroupAlive: () => alive,
      kill: (target, signal) => {
        kill(target, signal);
        if (signal === "SIGTERM") alive = false;
      },
      sleep: noopSleep,
    });
    expect(result).toEqual({ terminated: true, reason: "signalled", escalatedToKill: false });
    expect(kill.mock.calls).toEqual([[-4242, "SIGTERM"]]);
  });

  it("escalates to SIGKILL on the whole group when SIGTERM is ignored", async () => {
    const kill = vi.fn();
    let alive = true;
    const result = await terminateRunScratchProcessGroup({
      processGroupId: 4242,
      isProcessGroupAlive: () => alive,
      kill: (target, signal) => {
        kill(target, signal);
        if (signal === "SIGKILL") alive = false;
      },
      sleep: noopSleep,
    });
    expect(result).toEqual({ terminated: true, reason: "signalled", escalatedToKill: true });
    // Negative pid both times: killing the leader's pid alone is what left the
    // grandchildren behind in the first place.
    expect(kill.mock.calls).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
  });

  it("reports survived when even SIGKILL does not clear the group", async () => {
    const result = await terminateRunScratchProcessGroup({
      processGroupId: 4242,
      isProcessGroupAlive: () => true,
      kill: () => undefined,
      sleep: noopSleep,
    });
    expect(result).toEqual({ terminated: false, reason: "survived", escalatedToKill: true });
  });

  it("treats an ESRCH from the signal as the group having drained", async () => {
    let alive = true;
    const result = await terminateRunScratchProcessGroup({
      processGroupId: 4242,
      isProcessGroupAlive: () => alive,
      kill: () => {
        alive = false;
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      },
      sleep: noopSleep,
    });
    expect(result).toEqual({ terminated: true, reason: "already_gone", escalatedToKill: false });
  });
});

describe("run scratch cleanup with process group termination (SUP-13949)", () => {
  it("terminates a live group and then removes the directory", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const terminateProcessGroup = vi.fn(async () => ({
      terminated: true as const,
      reason: "signalled" as const,
      escalatedToKill: true,
    }));
    const result = await cleanupHeartbeatRunScratch({
      scratch,
      processGroupId: 4242,
      isProcessGroupAlive: () => true,
      terminateProcessGroup,
    });

    expect(terminateProcessGroup).toHaveBeenCalledWith(4242);
    expect(result).toMatchObject({ removed: true, dir: scratch.dir });
    await expect(fs.stat(scratch.dir)).rejects.toThrow();
  });

  it("keeps the directory when the group survives termination", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const result = await cleanupHeartbeatRunScratch({
      scratch,
      processGroupId: 4242,
      isProcessGroupAlive: () => true,
      terminateProcessGroup: async () => ({
        terminated: false as const,
        reason: "survived" as const,
        escalatedToKill: true,
      }),
    });

    // Removing the path would leave the survivors running with a missing cwd,
    // which is strictly worse than leaving the evidence in place.
    expect(result).toMatchObject({ removed: false, reason: "process_group_survived" });
    await expect(fs.stat(scratch.dir)).resolves.toBeTruthy();
  });

  it("still terminates nothing when the group is already dead", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));
    const terminateProcessGroup = vi.fn();

    const result = await cleanupHeartbeatRunScratch({
      scratch,
      processGroupId: 4242,
      isProcessGroupAlive: () => false,
      terminateProcessGroup,
    });

    expect(terminateProcessGroup).not.toHaveBeenCalled();
    expect(result).toEqual({ removed: true, dir: scratch.dir });
  });
});

describe("abandoned run scratch reaper (SUP-13949)", () => {
  async function makeTmpRoot() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-scratch-reaper-test-"));
    cleanupDirs.add(root);
    return root;
  }

  async function seedScratch(root: string, runId: string, createdAt: string) {
    const dir = await fs.mkdtemp(path.join(root, `paperclip-run-pap-1-${runId}-`));
    await fs.writeFile(
      path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER),
      JSON.stringify({
        version: 1,
        companyId: "company-1",
        agentId: "agent-1",
        runId,
        issueId: null,
        issueIdentifier: null,
        createdAt,
      }),
    );
    return dir;
  }

  const old = "2026-08-23T00:00:00.000Z";
  const now = new Date("2026-08-25T00:00:00.000Z");
  const terminated = async () => ({
    terminated: true as const,
    reason: "signalled" as const,
    escalatedToKill: false,
  });

  it("discovers only marked directories", async () => {
    const root = await makeTmpRoot();
    const marked = await seedScratch(root, "run-1", old);
    const current = path.join(root, "pc-12345678-abcdef");
    await fs.rename(await seedScratch(root, "12345678", old), current);
    await fs.mkdir(path.join(root, "paperclip-run-not-ours-abcdef"));
    await fs.mkdir(path.join(root, "pc-unmarked-abcdef"));
    await fs.mkdir(path.join(root, "some-other-tool-dir"));

    const found = await discoverRunScratchDirs({ tmpRoot: root });
    // os.tmpdir() is shared with the rest of the host; the name prefix alone is
    // not proof of ownership, so an unmarked directory is never a candidate.
    expect(found.map((f) => f.dir).sort()).toEqual([marked, current].sort());
  });

  it("terminates the group and removes the directory of a finished run", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-1", old);
    const terminateProcessGroup = vi.fn(terminated);

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const, processGroupId: 4242 }),
      terminateProcessGroup,
    });

    expect(terminateProcessGroup).toHaveBeenCalledWith(4242);
    expect(outcomes).toMatchObject([{ dir, runId: "run-1", reaped: true }]);
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it("never touches a directory whose run is still active", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-1", old);
    const terminateProcessGroup = vi.fn(terminated);

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "active" as const }),
      terminateProcessGroup,
    });

    expect(terminateProcessGroup).not.toHaveBeenCalled();
    expect(outcomes).toMatchObject([{ reaped: false, reason: "active" }]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("refuses to act when liveness cannot be resolved", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-1", old);
    const terminateProcessGroup = vi.fn(terminated);

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "unknown" as const }),
      terminateProcessGroup,
    });

    // A database blip must not turn the backstop into a killer of live runs.
    expect(terminateProcessGroup).not.toHaveBeenCalled();
    expect(outcomes).toMatchObject([{ reaped: false, reason: "unknown" }]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("leaves a freshly created directory alone even if its run reads finished", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-1", "2026-08-24T23:59:00.000Z");

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const, processGroupId: 4242 }),
      terminateProcessGroup: terminated,
    });

    // The teardown that owns this directory may still be writing its cleanup
    // event; the sweep must not race it for the same path.
    expect(outcomes).toMatchObject([{ reaped: false, reason: "too_recent" }]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("treats an unparseable createdAt as brand new rather than infinitely old", async () => {
    const root = await makeTmpRoot();
    const dir = await fs.mkdtemp(path.join(root, "paperclip-run-pap-1-run-9-"));
    await fs.writeFile(
      path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER),
      JSON.stringify({
        version: 1,
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-9",
        issueId: null,
        issueIdentifier: null,
        createdAt: "not-a-date",
      }),
    );

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const, processGroupId: 4242 }),
      terminateProcessGroup: terminated,
    });

    expect(outcomes).toMatchObject([{ reaped: false, reason: "too_recent" }]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("keeps the directory when the group survives, and reports it", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-1", old);

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const, processGroupId: 4242 }),
      terminateProcessGroup: async () => ({
        terminated: false as const,
        reason: "survived" as const,
        escalatedToKill: true,
      }),
    });

    expect(outcomes).toMatchObject([{ reaped: false, reason: "process_group_survived" }]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("does not let one failing directory strand the ones behind it", async () => {
    const root = await makeTmpRoot();
    const bad = await seedScratch(root, "run-bad", old);
    const good = await seedScratch(root, "run-good", old);
    const onError = vi.fn();

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      onError,
      resolveLiveness: async (metadata) => {
        if (metadata.runId === "run-bad") throw new Error("lookup exploded");
        return { liveness: "finished" as const, processGroupId: 4242 };
      },
      terminateProcessGroup: terminated,
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.find((o) => o.runId === "run-bad")).toMatchObject({ reaped: false, reason: "error" });
    expect(outcomes.find((o) => o.runId === "run-good")).toMatchObject({ reaped: true });
    await expect(fs.stat(bad)).resolves.toBeTruthy();
    await expect(fs.stat(good)).rejects.toThrow();
  });

  it("returns nothing when the temp root does not exist", async () => {
    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: path.join(os.tmpdir(), "run-scratch-reaper-absent-root"),
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const }),
      terminateProcessGroup: terminated,
    });
    expect(outcomes).toEqual([]);
  });

  it("removes a finished directory with no recorded process group through the cwd fallback", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-nogroup", old);
    const terminateCwdProcesses = vi.fn(async () => ({
      terminated: true as const,
      matchedPids: [21],
      escalatedToKill: false,
    }));

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const }),
      terminateProcessGroup: async () => ({
        terminated: false as const,
        reason: "no_group" as const,
        escalatedToKill: false,
      }),
      terminateCwdProcesses,
    });

    expect(terminateCwdProcesses).toHaveBeenCalledTimes(1);
    expect(terminateCwdProcesses).toHaveBeenCalledWith(dir);
    expect(outcomes).toEqual([
      {
        dir,
        runId: "run-nogroup",
        reaped: true,
        terminatedProcessGroup: { terminated: false, reason: "no_group", escalatedToKill: false },
        terminatedCwdProcesses: { terminated: true, matchedPids: [21], escalatedToKill: false },
      },
    ]);
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it("keeps the directory when a cwd-matched process survives SIGKILL", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-cwdsurvivor", old);

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const }),
      terminateProcessGroup: async () => ({
        terminated: false as const,
        reason: "no_group" as const,
        escalatedToKill: false,
      }),
      terminateCwdProcesses: async () => ({
        terminated: false as const,
        matchedPids: [21],
        survivors: [21],
        escalatedToKill: true,
      }),
    });

    expect(outcomes).toEqual([
      { dir, runId: "run-cwdsurvivor", reaped: false, reason: "process_group_survived" },
    ]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("keeps the historical refusal when no cwd fallback is supplied", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-nogroup-legacy", old);

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const }),
      terminateProcessGroup: async () => ({
        terminated: false as const,
        reason: "no_group" as const,
        escalatedToKill: false,
      }),
    });

    expect(outcomes).toEqual([
      { dir, runId: "run-nogroup-legacy", reaped: false, reason: "process_group_survived" },
    ]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("does not run the cwd fallback when liveness is unknown", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-unknown", old);
    const terminateCwdProcesses = vi.fn();

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "unknown" as const }),
      terminateProcessGroup: async () => ({
        terminated: false as const,
        reason: "no_group" as const,
        escalatedToKill: false,
      }),
      terminateCwdProcesses,
    });

    expect(terminateCwdProcesses).not.toHaveBeenCalled();
    expect(outcomes).toEqual([{ dir, runId: "run-unknown", reaped: false, reason: "unknown" }]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });

  it("does not run the cwd fallback when the recorded group is still alive", async () => {
    const root = await makeTmpRoot();
    const dir = await seedScratch(root, "run-survived-group", old);
    const terminateCwdProcesses = vi.fn();

    const outcomes = await reapAbandonedRunScratchDirs({
      tmpRoot: root,
      now,
      resolveLiveness: async () => ({ liveness: "finished" as const, processGroupId: 4242 }),
      terminateProcessGroup: async () => ({
        terminated: false as const,
        reason: "survived" as const,
        escalatedToKill: true,
      }),
      terminateCwdProcesses,
    });

    expect(terminateCwdProcesses).not.toHaveBeenCalled();
    expect(outcomes).toEqual([
      { dir, runId: "run-survived-group", reaped: false, reason: "process_group_survived" },
    ]);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
  });
});

describe("run spawn process group recording (SUP-13966)", () => {
  const serverPid = 100;

  // The server's group is 100. A detached child leads its own group; a
  // non-detached child (the ACP lane) sits in the server's group.
  const getpgid = (pid: number): number => {
    if (pid === serverPid) return serverPid;
    if (pid === 4242) return 4242;
    if (pid === 500) return serverPid;
    throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  };

  it("records the group the adapter reported when it is not the server's own", async () => {
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 4242,
        reported: 4242,
        getpgid,
        serverPid,
      }),
    ).resolves.toBe(4242);
  });

  it("falls back to the child's own group when the adapter meta omits it", async () => {
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 4242,
        getpgid,
        serverPid,
      }),
    ).resolves.toBe(4242);
  });

  it("never persists the server's own group for a child that joins it", async () => {
    // Non-detached spawn: getpgid(500) is the server's group.
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 500,
        getpgid,
        serverPid,
      }),
    ).resolves.toBeNull();
  });

  it("never persists the server's own group even when the adapter reports it", async () => {
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 500,
        reported: serverPid,
        getpgid,
        serverPid,
      }),
    ).resolves.toBeNull();
  });

  it("records null when the child's group cannot be read", async () => {
    // 600 is not in the table, so getpgid(600) throws ESRCH.
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 600,
        getpgid,
        serverPid,
      }),
    ).resolves.toBeNull();
  });

  it("records null when the server's own group cannot be read, even with a reported group", async () => {
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 4242,
        reported: 4242,
        getpgid: () => {
          throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        },
        serverPid,
      }),
    ).resolves.toBeNull();
  });

  it("does not run the pid fallback for a remote pid", async () => {
    // 777 exists locally and would read back its own group, but it is a
    // pid from another host: falling back would name an unrelated process.
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 777,
        reported: null,
        allowPidFallback: false,
        getpgid: (pid) => (pid === serverPid ? serverPid : 777),
        serverPid,
      }),
    ).resolves.toBeNull();
  });

  it("still records a valid reported group for a remote pid", async () => {
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 777,
        reported: 777,
        allowPidFallback: false,
        getpgid: (pid) => (pid === serverPid ? serverPid : 777),
        serverPid,
      }),
    ).resolves.toBe(777);
  });

  it("treats a malformed reported group as omitted", async () => {
    await expect(
      resolveRecordableRunProcessGroupId({
        pid: 4242,
        reported: 0,
        getpgid,
        serverPid,
      }),
    ).resolves.toBe(4242);
  });

  async function waitForProc(pid: number): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < 2000) {
      try {
        await fs.access(`/proc/${pid}/stat`);
        return true;
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    return false;
  }

  it("reads a real detached child's own group from /proc when no reader is injected", async () => {
    if (process.platform !== "linux") return;
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    child.unref();
    const pid = child.pid;
    if (pid === undefined) return;
    expect(await waitForProc(pid)).toBe(true);
    try {
      // A detached child is its group's leader: the group is its own pid.
      await expect(resolveRecordableRunProcessGroupId({ pid })).resolves.toBe(pid);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("never persists the server's own group for a real non-detached child", async () => {
    if (process.platform !== "linux") return;
    // No `detached`: the child joins the test runner's process group, which
    // is exactly the ACP lane's shape. Persisting that group would hand the
    // reaper the server's own address.
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    child.unref();
    const pid = child.pid;
    if (pid === undefined) return;
    expect(await waitForProc(pid)).toBe(true);
    try {
      await expect(resolveRecordableRunProcessGroupId({ pid })).resolves.toBeNull();
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("cwd-matched run scratch termination (SUP-13966)", () => {
  const dir = "/tmp/paperclip-run-x";
  const noopSleep = async () => undefined;

  it("terminates nothing and reports success when no process sits inside the directory", async () => {
    const kill = vi.fn();

    const result = await terminateProcessesWithCwdUnderDir({
      dir,
      listProcessIds: () => [11, 22],
      readProcessCwd: () => "/elsewhere",
      kill,
      sleep: noopSleep,
    });

    expect(result).toEqual({ terminated: true, matchedPids: [], escalatedToKill: false });
    expect(kill).not.toHaveBeenCalled();
  });

  it("SIGTERMs only the processes whose cwd resolves under the directory", async () => {
    const kill = vi.fn();
    const live = new Set([21, 22]);

    const result = await terminateProcessesWithCwdUnderDir({
      dir,
      listProcessIds: () => [21, 22, 33, 999, 44],
      readProcessCwd: (pid) =>
        pid === 21
          ? dir
          : pid === 22
            ? path.join(dir, "tool-cache")
            : pid === 33
              ? "/tmp/paperclip-run-x-other"
              : pid === 44
                ? "/tmp"
                : null,
      isProcessAlive: (pid) => live.has(pid),
      kill: (pid, signal) => {
        kill(pid, signal);
        if (signal === "SIGTERM") live.delete(pid);
      },
      sleep: noopSleep,
    });

    // 33 is a sibling prefix, not a descendant; 44's cwd is an ancestor;
    // 999's cwd cannot be read.
    expect(result).toEqual({ terminated: true, matchedPids: [21, 22], escalatedToKill: false });
    expect(kill.mock.calls).toEqual([
      [21, "SIGTERM"],
      [22, "SIGTERM"],
    ]);
  });

  it("escalates to SIGKILL when a matched process ignores SIGTERM", async () => {
    const kill = vi.fn();
    const live = new Set([21]);

    const result = await terminateProcessesWithCwdUnderDir({
      dir,
      listProcessIds: () => [21],
      readProcessCwd: () => dir,
      isProcessAlive: (pid) => live.has(pid),
      kill: (pid, signal) => {
        kill(pid, signal);
        if (signal === "SIGKILL") live.delete(pid);
      },
      sleep: noopSleep,
    });

    expect(result).toEqual({ terminated: true, matchedPids: [21], escalatedToKill: true });
    expect(kill.mock.calls).toEqual([
      [21, "SIGTERM"],
      [21, "SIGKILL"],
    ]);
  });

  it("reports survivors and refuses removal when SIGKILL does not clear", async () => {
    const result = await terminateProcessesWithCwdUnderDir({
      dir,
      listProcessIds: () => [21],
      readProcessCwd: () => dir,
      isProcessAlive: () => true,
      kill: vi.fn(),
      sleep: noopSleep,
    });

    expect(result).toEqual({
      terminated: false,
      matchedPids: [21],
      survivors: [21],
      escalatedToKill: true,
    });
  });

  it("never signals the server's own pid, even when its cwd is inside the directory", async () => {
    const kill = vi.fn();

    const result = await terminateProcessesWithCwdUnderDir({
      dir,
      serverPid: 77,
      listProcessIds: () => [77, 21],
      readProcessCwd: () => dir,
      isProcessAlive: () => false,
      kill,
      sleep: noopSleep,
    });

    expect(result).toEqual({ terminated: true, matchedPids: [21], escalatedToKill: false });
    expect(kill.mock.calls).toEqual([[21, "SIGTERM"]]);
  });

  it("does not SIGKILL a pid the kernel recycled during the grace window", async () => {
    const kill = vi.fn();
    let cwd = dir;

    const result = await terminateProcessesWithCwdUnderDir({
      dir,
      listProcessIds: () => [21],
      // The pid matched, exited under SIGTERM, and the kernel handed the same
      // number to an unrelated process whose cwd is somewhere else entirely.
      readProcessCwd: () => cwd,
      isProcessAlive: () => true,
      kill,
      sleep: async () => {
        cwd = "/some/other/place";
      },
    });

    expect(result).toEqual({ terminated: true, matchedPids: [21], escalatedToKill: false });
    expect(kill.mock.calls).toEqual([[21, "SIGTERM"]]);
  });

  it("matches a real process whose cwd was deleted out from under it", async () => {
    if (process.platform !== "linux") return;
    const victimRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-run-cwd-deleted-"));
    const victimDir = path.join(victimRoot, "work");
    await fs.mkdir(victimDir);
    const child = spawn("sleep", ["30"], { cwd: victimDir, stdio: "ignore" });
    const pid = child.pid;
    if (pid === undefined) {
      await fs.rm(victimRoot, { recursive: true, force: true });
      return;
    }
    try {
      // The directory is gone but the process lives: /proc/<pid>/cwd now reads
      // back with the kernel's " (deleted)" suffix, and realpath fails.
      await fs.rm(victimDir, { recursive: true, force: true });

      const result = await terminateProcessesWithCwdUnderDir({
        dir: victimDir,
        listProcessIds: () => [pid],
        graceMs: 50,
      });

      expect(result.matchedPids).toEqual([pid]);
      expect(result.terminated).toBe(true);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
      await fs.rm(victimRoot, { recursive: true, force: true });
    }
  });
});

describe("orphaned run scratch sweep", () => {
  async function makeRoot() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-sweep-test-"));
    cleanupDirs.add(root);
    return root;
  }
  async function leave(root: string, runId: string, createdAt = new Date().toISOString()) {
    const dir = await fs.mkdtemp(path.join(root, `paperclip-run-x-${runId}-`));
    await fs.writeFile(
      path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER),
      JSON.stringify({ version: 1, companyId: "c", agentId: "a", runId, issueId: null, issueIdentifier: null, createdAt }),
    );
    return dir;
  }
  const exists = (p: string) => fs.stat(p).then(() => true, () => false);
  const states = (m: Record<string, RunScratchSweepRunState>) => async (ids: string[]) =>
    new Map(ids.map((id) => [id, m[id] ?? "missing"] as const));

  it("removes leftover attempt dirs of a terminal run, keeps active and unmarked dirs", async () => {
    const root = await makeRoot();
    const killedA = await leave(root, "run-done");
    const killedB = await leave(root, "run-done");
    const active = await leave(root, "run-live");
    const unmarked = await fs.mkdtemp(path.join(root, "paperclip-run-x-nomarker-"));
    const foreign = await fs.mkdtemp(path.join(root, "other-"));

    const result = await sweepOrphanedRunScratch({
      tmpRoot: root,
      resolveRunStates: states({ "run-done": "terminal", "run-live": "active" }),
    });

    expect(result.removed.sort()).toEqual([killedA, killedB].sort());
    expect(await exists(killedA)).toBe(false);
    expect(await exists(killedB)).toBe(false);
    expect(await exists(active)).toBe(true);
    expect(await exists(unmarked)).toBe(true);
    expect(await exists(foreign)).toBe(true);
  });

  it("limits a per-run sweep to that run", async () => {
    const root = await makeRoot();
    const a = await leave(root, "run-a");
    const b = await leave(root, "run-b");
    await sweepOrphanedRunScratch({
      tmpRoot: root,
      runId: "run-a",
      resolveRunStates: states({ "run-a": "terminal", "run-b": "terminal" }),
    });
    expect(await exists(a)).toBe(false);
    expect(await exists(b)).toBe(true);
  });

  it("keeps dirs whose run this instance cannot see, however old", async () => {
    const root = await makeRoot();
    const foreignRun = await leave(root, "run-other-instance", new Date(Date.now() - 48 * 3600_000).toISOString());
    await sweepOrphanedRunScratch({ tmpRoot: root, resolveRunStates: states({}) });
    expect(await exists(foreignRun)).toBe(true);
  });

  it("reaches orphans past the scan limit on repeated sweeps", async () => {
    const root = await makeRoot();
    const kept = [await leave(root, "run-keep1"), await leave(root, "run-keep2")];
    const orphan = await leave(root, "run-zzorphan");
    const resolveRunStates = states({ "run-keep1": "active", "run-keep2": "active", "run-zzorphan": "terminal" });
    for (let i = 0; i < 3 && (await exists(orphan)); i += 1) {
      await sweepOrphanedRunScratch({ tmpRoot: root, maxScan: 2, resolveRunStates });
    }
    expect(await exists(orphan)).toBe(false);
    expect(await exists(kept[0]!)).toBe(true);
    expect(await exists(kept[1]!)).toBe(true);
  });

  it("finds a run's dirs for a per-run sweep regardless of unrelated entries", async () => {
    const root = await makeRoot();
    for (let i = 0; i < 4; i += 1) await leave(root, `run-other${i}`);
    const target = await leave(root, "run-target");
    await sweepOrphanedRunScratch({
      tmpRoot: root,
      runId: "run-target",
      maxScan: 1,
      resolveRunStates: states({ "run-target": "terminal" }),
    });
    expect(await exists(target)).toBe(false);
  });

  it("does not follow symlinks and bounds removals per sweep", async () => {
    const root = await makeRoot();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-sweep-outside-"));
    cleanupDirs.add(outside);
    await fs.writeFile(
      path.join(outside, HEARTBEAT_RUN_SCRATCH_MARKER),
      JSON.stringify({ version: 1, companyId: "c", agentId: "a", runId: "run-t", createdAt: new Date().toISOString() }),
    );
    await fs.symlink(outside, path.join(root, "paperclip-run-x-link"));
    const dirs = [await leave(root, "run-t"), await leave(root, "run-t"), await leave(root, "run-t")];

    const result = await sweepOrphanedRunScratch({
      tmpRoot: root,
      maxRemove: 2,
      resolveRunStates: states({ "run-t": "terminal" }),
    });

    expect(await exists(outside)).toBe(true);
    expect(result.removed).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect((await Promise.all(dirs.map(exists))).filter(Boolean)).toHaveLength(1);
  });
});
