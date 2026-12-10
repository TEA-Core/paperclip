import { setImmediate as immediate } from "node:timers/promises";
import { expect } from "vitest";

export function createManualWorkScheduler() {
  const tasks = new Map<string, { at: number; run: () => void }>();
  let stopped = false;
  let completed = Promise.withResolvers<void>();
  return {
    scheduler: {
      schedule(key: string, at: number, run: () => void) { if (!stopped) tasks.set(key, { at, run }); },
      cancel(key: string) { tasks.delete(key); },
      nextWakeAt() {
        let next: number | null = null;
        for (const task of tasks.values()) if (next === null || task.at < next) next = task.at;
        return next;
      },
      stop() { stopped = true; tasks.clear(); },
    },
    afterPass() { completed.resolve(); },
    hasDue(now: number) {
      for (const task of tasks.values()) if (task.at <= now) return true;
      return false;
    },
    async runDue(now: number) {
      const due: Array<[string, { at: number; run: () => void }]> = [];
      for (const entry of tasks) if (entry[1].at <= now) due.push(entry);
      expect(due).toHaveLength(1);
      completed = Promise.withResolvers<void>();
      for (const [key, task] of due) { tasks.delete(key); task.run(); }
      await completed.promise;
      await immediate();
    },
  };
}
