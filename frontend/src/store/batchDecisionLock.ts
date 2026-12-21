/**
 * Ownership-safe per-batch decision serialization (P1-06).
 *
 * Rapid multi-click approvals chain onto the previous request for the same batch. Each caller
 * registers its own promise and removes the map entry in `finally` ONLY when it is still the
 * registered owner — a finished request A can never delete a queued request B's lock, which
 * would otherwise let request C execute concurrently with B.
 */
export class BatchDecisionLocks {
  private readonly locks = new Map<string, Promise<unknown>>();

  /** Diagnostics/test hook: number of batches with a registered (queued or running) lock. */
  get size(): number {
    return this.locks.size;
  }

  has(key: string): boolean {
    return this.locks.has(key);
  }

  /** Runs `task` after any previously queued task for the same key has fully settled. */
  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const next = previous.then(() => current);
    this.locks.set(key, next);
    await previous;
    try {
      return await task();
    } finally {
      release();
      // Owner check: only delete when no newer request has chained onto this key (P1-06).
      if (this.locks.get(key) === next) this.locks.delete(key);
    }
  }
}
