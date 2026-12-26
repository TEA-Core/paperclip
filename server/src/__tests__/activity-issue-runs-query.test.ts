import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { environmentLeases, heartbeatRuns } from "@paperclipai/db";
import * as executionProjectionModule from "../services/execution-projection.js";
import { activityService } from "../services/activity.js";

const COMPANY_ID = "10000000-0000-4000-8000-000000000001";
const ISSUE_ID_A = "20000000-0000-4000-8000-000000000001";
const RUN_ID_1 = "30000000-0000-4000-8000-000000000001";

afterEach(() => {
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOverlapMockDb(primaryDeferred: ReturnType<typeof deferred<unknown[]>>, leaseDeferred: ReturnType<typeof deferred<unknown[]>>) {
  let leaseStarted = false;
  let primaryStarted = false;
  const db = {
    select: () => ({
      from: (table: unknown) => {
        if (table === environmentLeases) {
          const builder = {
            innerJoin: () => builder,
            where: () => builder,
            orderBy: () => builder,
            then: (onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) => {
              leaseStarted = true;
              return leaseDeferred.promise.then(onFulfilled, onRejected);
            },
          };
          return builder;
        }
        if (table === heartbeatRuns) {
          const builder = {
            innerJoin: () => builder,
            where: () => builder,
            orderBy: () => {
              primaryStarted = true;
              return primaryDeferred.promise;
            },
          };
          return builder;
        }
        throw new Error("Unexpected table select");
      },
    }),
  } as unknown as Db;
  return {
    db,
    isLeaseStarted: () => leaseStarted,
    isPrimaryStarted: () => primaryStarted,
  };
}

describe("runsForIssue selectedRunIds eager overlap and rejection safety", () => {
  it("eagerly starts environment_leases query while primary heartbeat_runs read is still pending", async () => {
    const primary = deferred<unknown[]>();
    const lease = deferred<unknown[]>();
    const projection = deferred<Map<string, never>>();
    vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockReturnValue(projection.promise);
    const { db, isLeaseStarted, isPrimaryStarted } = makeOverlapMockDb(primary, lease);

    const pending = activityService(db).runsForIssue(
      COMPANY_ID,
      ISSUE_ID_A,
      null,
      undefined,
      [RUN_ID_1],
      { skipLivenessBackfill: true },
    );

    expect(isPrimaryStarted()).toBe(true);
    await Promise.resolve();
    expect(isLeaseStarted()).toBe(true);

    primary.resolve([]);
    expect(await pending).toEqual([]);

    lease.resolve([]);
    projection.resolve(new Map<string, never>());
  });

  it("rethrows primary heartbeat_runs errors immediately without waiting on pending projection or lease reads", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const primary = deferred<unknown[]>();
      const lease = deferred<unknown[]>();
      const projection = deferred<Map<string, never>>();
      vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockReturnValue(projection.promise);
      const { db } = makeOverlapMockDb(primary, lease);

      const pending = activityService(db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        undefined,
        [RUN_ID_1],
        { skipLivenessBackfill: true },
      );

      primary.reject(new Error("primary boom"));
      await expect(pending).rejects.toThrow("primary boom");

      projection.reject(new Error("late projection boom"));
      lease.reject(new Error("late lease boom"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("handles projection and lease rejections while primary read is still pending without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const primaryEmpty = deferred<unknown[]>();
      const leaseFail1 = deferred<unknown[]>();
      const projFail1 = deferred<Map<string, never>>();
      const spy = vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockReturnValueOnce(projFail1.promise);
      const mock1 = makeOverlapMockDb(primaryEmpty, leaseFail1);

      const pendingEmpty = activityService(mock1.db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        undefined,
        [RUN_ID_1],
        { skipLivenessBackfill: true },
      );

      projFail1.reject(new Error("projection boom"));
      leaseFail1.reject(new Error("lease boom"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);

      primaryEmpty.resolve([]);
      expect(await pendingEmpty).toEqual([]);

      const primaryRow = deferred<unknown[]>();
      const leaseOk = deferred<unknown[]>();
      const projFail2 = deferred<Map<string, never>>();
      spy.mockReturnValueOnce(projFail2.promise);
      const mock2 = makeOverlapMockDb(primaryRow, leaseOk);

      const pendingRow = activityService(mock2.db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        undefined,
        [RUN_ID_1],
        { skipLivenessBackfill: true },
      );

      projFail2.reject(new Error("projection boom 2"));
      leaseOk.resolve([]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);

      primaryRow.resolve([{
        runId: RUN_ID_1,
        status: "succeeded",
        resultJson: null,
        failureCause: null,
        retryOfRunId: null,
        taskRetryRequestId: null,
        wakeupRequestId: null,
        invocationSource: "on_demand",
      }]);
      await expect(pendingRow).rejects.toThrow("projection boom 2");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("attaches a rejection handler to skipped live-only precomputedExecutionProjections for settled runs", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const primaryRow = deferred<unknown[]>();
      const leaseOk = deferred<unknown[]>();
      const precomputedFail = deferred<Map<string, never>>();
      const spy = vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockResolvedValueOnce(new Map());
      const { db } = makeOverlapMockDb(primaryRow, leaseOk);

      const pending = activityService(db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        2,
        undefined,
        {
          skipLivenessBackfill: true,
          precomputedExecutionProjections: precomputedFail.promise,
          precomputedExecutionProjectionsLiveOnly: true,
        },
      );

      primaryRow.resolve([{
        runId: RUN_ID_1,
        status: "succeeded",
        runtimeMode: "legacy",
        agentId: "00000000-0000-4000-8000-000000000099",
        retryOfRunId: null,
        wakeupRequestId: null,
        invocationSource: "on_demand",
        _resultBundle: null,
        _ctxBundle: null,
        _driverKind: null,
        _executionControlDeadlineAt: null,
        _lastOutputAt: null,
        _nativeIssueId: null,
        _processPid: null,
      }]);
      leaseOk.resolve([]);

      const result = await pending;
      expect(result).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(1);

      precomputedFail.reject(new Error("presence failed after settled run read"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
