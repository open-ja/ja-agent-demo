/* SPDX-License-Identifier: Apache-2.0 */

/** Tracks per-session lifecycle changes so delayed reads can be discarded after a run transition.
 *
 * @author kongweiguang
 */
export class SessionLifecycleGeneration {
  private readonly generations = new Map<string, number>();

  /** Returns the current generation for a session, starting at zero. */
  current(sessionId: string): number {
    return this.generations.get(sessionId) ?? 0;
  }

  /** Advances one session after an accepted run transition or deletion. */
  advance(sessionId: string): number {
    const next = this.current(sessionId) + 1;
    this.generations.set(sessionId, next);
    return next;
  }

  /** Reports whether an async response still belongs to the generation it captured. */
  isCurrent(sessionId: string, generation: number): boolean {
    return this.current(sessionId) === generation;
  }
}
