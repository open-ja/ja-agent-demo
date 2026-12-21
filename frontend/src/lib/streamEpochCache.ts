/**
 * Bounded module-level stream-epoch cache shared by lib/sse.ts and store/runStreamManager.ts.
 *
 * Kept in a dependency-free module so the stream manager can invoke cleanup synchronously
 * without statically importing the SSE transport (which pulls in fetch-event-source and
 * extensionless browser-only imports that node --test cannot resolve). P2-10.
 */

/** Maximum number of run epochs remembered before LRU eviction (P2-10). */
export const MAX_TRACKED_STREAM_EPOCHS = 100;

/** Insertion-ordered map doubles as the LRU list: re-inserting a key marks it most-recent. */
const lastKnownEpoch = new Map<string, string>();

/** Remembers an epoch for a run, touching LRU order and evicting the oldest beyond the cap. */
export function rememberRunStreamEpoch(runId: string, epoch: string): void {
  lastKnownEpoch.delete(runId);
  lastKnownEpoch.set(runId, epoch);
  while (lastKnownEpoch.size > MAX_TRACKED_STREAM_EPOCHS) {
    const oldest = lastKnownEpoch.keys().next().value;
    if (oldest === undefined) break;
    lastKnownEpoch.delete(oldest);
  }
}

/** Returns the remembered epoch and marks the entry as most-recently used. */
export function getRunStreamEpoch(runId: string): string | null {
  const epoch = lastKnownEpoch.get(runId);
  if (epoch === undefined) return null;
  lastKnownEpoch.delete(runId);
  lastKnownEpoch.set(runId, epoch);
  return epoch;
}

/**
 * Drops cached epoch state when a run terminates, is abandoned or its cursor is evicted.
 * Invoked by RunStreamManager on cursor eviction, abortSession and abortAll (P2-10).
 */
export function forgetRunStreamEpoch(runId: string): void {
  lastKnownEpoch.delete(runId);
}

/** Diagnostics/test hook: current number of cached run epochs. */
export function trackedRunStreamEpochCount(): number {
  return lastKnownEpoch.size;
}
