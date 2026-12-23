/* SPDX-License-Identifier: Apache-2.0 */
import type { RunSnapshot } from '../types.ts';
import { compareDualCursor, normalizeDualCursor } from '../lib/dualCursor.ts';

/**
 * Pure monotonic snapshot reconciliation & run-adoption classification helpers.
 *
 * Ensures slower/stale HTTP snapshots never overwrite newer SSE revisions or regress terminal
 * states back into active ones, and gives every adoption entry point (HTTP 202 acceptance,
 * idempotent duplicate acceptance, operation lookup, page restore) one shared dispatch table.
 *
 * Kept free of DOM/React imports so Node's native TS test runner executes tests directly.
 *
 * @author kongweiguang
 */

export type RunAdoptionAction =
  | 'subscribe'
  | 'subscribe_cancel_pending'
  | 'park_suspended'
  | 'park_outcome_unknown'
  | 'finish_terminal';

const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

/** Returns true when `state` is an authoritative business terminal run state. */
export function isTerminalRunState(state: string | null | undefined): boolean {
  if (typeof state !== 'string') return false;
  return TERMINAL_RUN_STATES.has(state.trim().toUpperCase());
}

/**
 * Single state-dispatch table for adopting any run regardless of origin:
 * - `ACCEPTED`, `RUNNING`, `RESUME_REQUESTED` -> subscribe
 * - `CANCEL_REQUESTED` -> subscribe + disable new commands
 * - `SUSPENDED` -> park + load suspension
 * - `OUTCOME_UNKNOWN` -> park + load reconciliation records
 * - `COMPLETED`, `FAILED`, `CANCELLED` -> load history + clear active state + finish
 */
export function classifyRunAdoption(state: string | null | undefined): RunAdoptionAction {
  const upper = (state ?? '').trim().toUpperCase();
  if (upper === 'COMPLETED' || upper === 'FAILED' || upper === 'CANCELLED') {
    return 'finish_terminal';
  }
  if (upper === 'OUTCOME_UNKNOWN') {
    return 'park_outcome_unknown';
  }
  if (upper === 'SUSPENDED') {
    return 'park_suspended';
  }
  if (upper === 'CANCEL_REQUESTED') {
    return 'subscribe_cancel_pending';
  }
  return 'subscribe';
}

export interface SnapshotReconciliationOptions {
  /** Force accepting an authoritative snapshot even at equal revision (e.g. post-mutation refresh). */
  force?: boolean;
}

/**
 * Guards `applyAuthoritativeSnapshot` by `(runId, epoch, revision, cursor)` so a slower in-flight
 * HTTP snapshot never overwrites a newer SSE-reduced snapshot for the same run and epoch.
 */
export function shouldApplyAuthoritativeSnapshot(
  current: RunSnapshot | null | undefined,
  incoming: RunSnapshot,
  options?: SnapshotReconciliationOptions,
): boolean {
  if (!current) return true;
  if (current.runId !== incoming.runId) return true;
  if (options?.force) return true;

  const currentEpoch = typeof current.streamEpoch === 'string' && current.streamEpoch.trim()
    ? current.streamEpoch.trim()
    : null;
  const incomingEpoch = typeof incoming.streamEpoch === 'string' && incoming.streamEpoch.trim()
    ? incoming.streamEpoch.trim()
    : null;

  // A new server epoch resets revision and cursor spaces cleanly.
  if (currentEpoch && incomingEpoch && currentEpoch !== incomingEpoch) {
    return true;
  }

  const currentRev = typeof current.revision === 'number' && Number.isFinite(current.revision)
    ? current.revision
    : 0;
  const incomingRev = typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)
    ? incoming.revision
    : 0;

  if (incomingRev < currentRev) return false;

  const currentTerminal = isTerminalRunState(current.state);
  const incomingTerminal = isTerminalRunState(incoming.state);

  if (incomingRev === currentRev) {
    // Never regress an already-confirmed terminal run back to active/waiting at equal revision.
    if (currentTerminal && !incomingTerminal) return false;

    const currentCursor = normalizeDualCursor(current.lastCursor, currentEpoch);
    const incomingCursor = normalizeDualCursor(incoming.lastCursor, incomingEpoch ?? currentEpoch);
    if (currentCursor && incomingCursor && currentCursor !== incomingCursor) {
      const cmp = compareDualCursor(currentCursor, incomingCursor);
      if (cmp === 'duplicate') return false;
    }
  }

  return true;
}

/**
 * Computes whether a refreshed snapshot's cursor should advance the stream's *transport* cursor
 * without blindly advancing the *projected message* cursor (which could skip live SSE frames).
 */
export function pickNewerCursor(
  currentCursor: string | null | undefined,
  incomingCursor: string | null | undefined,
  epoch?: string | null,
): string | null {
  const normCurrent = normalizeDualCursor(currentCursor, epoch);
  const normIncoming = normalizeDualCursor(incomingCursor, epoch);
  if (!normIncoming) return normCurrent;
  if (!normCurrent) return normIncoming;
  const cmp = compareDualCursor(normCurrent, normIncoming);
  if (cmp === 'advance' || cmp === 'epoch-changed') return normIncoming;
  return normCurrent;
}
