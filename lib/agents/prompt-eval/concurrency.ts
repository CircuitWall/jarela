/**
 * Bounded concurrency for the live tier: a few scenarios at a time stay within
 * rate limits and cut wall time to about a third.
 */

/** Default fan-out: enough to collapse the wait, low enough for provider rate limits. */
export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 6;

/** Reads the operator override and clamps it to a sane fan-out. */
export function resolveConcurrency(raw: string | undefined, fallback = DEFAULT_CONCURRENCY): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, MAX_CONCURRENCY);
}

/**
 * Runs `worker` over `items` with at most `limit` in flight, passing each
 * catalogue index for deterministic ordering. One rejection rejects the pool.
 */
export async function mapPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const fanOut = Math.min(Math.max(1, Math.floor(limit)), items.length);
  let next = 0;
  const run = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: fanOut }, run));
}
