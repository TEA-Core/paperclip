import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "../middleware/logger.js";

const AGENT_START_LOCK_STALE_MS = 30_000;
const startLocksByAgent = new Map<string, { promise: Promise<void>; startedAtMs: number }>();

type StartLockHold = { agentId: string; active: boolean; parent: StartLockHold | undefined };
const startLockHolds = new AsyncLocalStorage<StartLockHold>();

function holdsAgentStartLock(agentId: string) {
  for (let hold = startLockHolds.getStore(); hold; hold = hold.parent) {
    if (hold.active && hold.agentId === agentId) return true;
  }
  return false;
}

async function waitForAgentStartLock(agentId: string, lock: { promise: Promise<void>; startedAtMs: number }) {
  const elapsedMs = Date.now() - lock.startedAtMs;
  const remainingMs = AGENT_START_LOCK_STALE_MS - elapsedMs;
  if (remainingMs <= 0) {
    logger.warn({ agentId, staleMs: elapsedMs }, "agent start lock stale; continuing queued-run start");
    return;
  }

  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    lock.promise,
    new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        timedOut = true;
        resolve();
      }, remainingMs);
    }),
  ]);
  if (timeout) clearTimeout(timeout);

  if (timedOut) {
    logger.warn({ agentId, staleMs: AGENT_START_LOCK_STALE_MS }, "agent start lock timed out; continuing queued-run start");
  }
}

export async function withAgentStartLock<T>(agentId: string, fn: () => Promise<T>) {
  // Work under the lock can cancel one of the agent's runs (a claim's budget
  // enforcement), and a cancel promotes the agent's next queued run through
  // this lock. Waiting there would wait on itself until the stale timeout.
  if (holdsAgentStartLock(agentId)) return fn();
  const previous = startLocksByAgent.get(agentId);
  const waitForPrevious = previous ? waitForAgentStartLock(agentId, previous) : Promise.resolve();
  const hold: StartLockHold = { agentId, active: true, parent: startLockHolds.getStore() };
  const run = waitForPrevious.then(() => startLockHolds.run(hold, fn));
  const marker = run.then(
    () => undefined,
    () => undefined,
  );
  startLocksByAgent.set(agentId, { promise: marker, startedAtMs: Date.now() });
  try {
    return await run;
  } finally {
    // Runs started under the lock inherit this context. Once it is released
    // they queue behind later holders like any other caller.
    hold.active = false;
    if (startLocksByAgent.get(agentId)?.promise === marker) {
      startLocksByAgent.delete(agentId);
    }
  }
}
