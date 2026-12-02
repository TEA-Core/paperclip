import { describe, expect, it, vi } from "vitest";
import { throttledSingleFlight } from "../services/throttled-single-flight.js";

describe("throttledSingleFlight", () => {
  it("skips a call while the previous call is still in flight", async () => {
    let release!: () => void;
    const work = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(
        () => new Promise<string>((resolve) => { release = () => resolve("done"); }),
      )
      .mockResolvedValueOnce("next");
    const run = throttledSingleFlight(work, { minIntervalMs: 0 });

    const first = run();
    await expect(run()).resolves.toBeNull();
    expect(work).toHaveBeenCalledTimes(1);

    release();
    await expect(first).resolves.toBe("done");
    await expect(run()).resolves.toBe("next");
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("starts at most once per throttle window, measured from the previous start", async () => {
    let now = 1_000;
    const work = vi.fn(async () => "swept");
    const run = throttledSingleFlight(work, { minIntervalMs: 300_000, now: () => now });

    await expect(run()).resolves.toBe("swept");
    now += 299_999;
    await expect(run()).resolves.toBeNull();
    now += 1;
    await expect(run()).resolves.toBe("swept");
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("releases the in-flight slot when the work fails", async () => {
    const work = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("feed build failed"))
      .mockResolvedValueOnce("recovered");
    const run = throttledSingleFlight(work, { minIntervalMs: 0 });

    await expect(run()).rejects.toThrow("feed build failed");
    await expect(run()).resolves.toBe("recovered");
  });
});
