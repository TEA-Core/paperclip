/**
 * Wraps periodic work so at most one call runs at a time and a new call
 * starts at most once per `minIntervalMs` (measured from the previous start).
 * A skipped call resolves to `null` without invoking `work`.
 */
export function throttledSingleFlight<T>(
  work: () => Promise<T>,
  options: { minIntervalMs: number; now?: () => number },
): () => Promise<T | null> {
  const now = options.now ?? Date.now;
  let inFlight = false;
  let lastStartedAt: number | null = null;
  return async () => {
    if (inFlight) return null;
    const startedAt = now();
    if (lastStartedAt !== null && startedAt - lastStartedAt < options.minIntervalMs) return null;
    inFlight = true;
    lastStartedAt = startedAt;
    try {
      return await work();
    } finally {
      inFlight = false;
    }
  };
}
