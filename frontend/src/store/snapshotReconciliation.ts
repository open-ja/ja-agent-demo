/* SPDX-License-Identifier: Apache-2.0 */
import type { RunSnapshot } from '../types.ts';
import { compareDualCursor, normalizeDualCursor, parseDualCursor } from '../lib/dualCursor.ts';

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
  | 'park_paused'
  | 'park_outcome_unknown'
  | 'finish_terminal';

const PRE_CANCEL_ACTIVE: ReadonlySet<string> = new Set(['ACCEPTED', 'RUNNING', 'RESUME_REQUESTED']);
const ACTIVE: ReadonlySet<string> = new Set([...PRE_CANCEL_ACTIVE, 'CANCEL_REQUESTED']);
const PARKED: ReadonlySet<string> = new Set(['SUSPENDED', 'PAUSED', 'OUTCOME_UNKNOWN']);
const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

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
 * - `PAUSED` -> park cleanly (no SSE reconnect loop) until operator resumes or cancels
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
  if (upper === 'PAUSED') {
    return 'park_paused';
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

  const currentEpoch = typeof current.streamEpoch === 'string' && current.streamEpoch.trim()
    ? current.streamEpoch.trim()
    : null;
  const incomingEpoch = typeof incoming.streamEpoch === 'string' && incoming.streamEpoch.trim()
    ? incoming.streamEpoch.trim()
    : null;

  // A new server epoch resets revision and cursor spaces cleanly, even for forced rebuilds.
  if (currentEpoch && incomingEpoch && currentEpoch !== incomingEpoch) {
    return true;
  }

  const currentRev = typeof current.revision === 'number' && Number.isFinite(current.revision)
    ? current.revision
    : 0;
  const incomingRev = typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)
    ? incoming.revision
    : 0;

  // Force may rebuild an equal-revision cursor, but must never bypass monotonic revisions.
  if (incomingRev < currentRev) return false;

  const currentTerminal = isTerminalRunState(current.state);
  const incomingTerminal = isTerminalRunState(incoming.state);
  const currentState = current.state.trim().toUpperCase();
  const incomingState = incoming.state.trim().toUpperCase();
  const currentActive = ACTIVE.has(currentState);
  const incomingParked = PARKED.has(incomingState);

  if (currentTerminal && !incomingTerminal) return false;

  if (incomingRev === currentRev) {
    if (currentState === 'CANCEL_REQUESTED' && PRE_CANCEL_ACTIVE.has(incomingState)) return false;
    if (currentActive && incomingParked) return false;

    const currentCursor = normalizeDualCursor(current.lastCursor, currentEpoch);
    const incomingCursor = normalizeDualCursor(incoming.lastCursor, incomingEpoch ?? currentEpoch);
    if (currentCursor && incomingCursor && currentCursor !== incomingCursor) {
      const cmp = compareDualCursor(currentCursor, incomingCursor);
      if (cmp === 'duplicate') {
        const parsedCurrent = parseDualCursor(currentCursor);
        const parsedIncoming = parseDualCursor(incomingCursor);
        const cursorRegressed = Boolean(
          parsedCurrent
          && parsedIncoming
          && parsedCurrent.epoch === parsedIncoming.epoch
          && (
            parsedIncoming.journalCursor < parsedCurrent.journalCursor
            || (
              parsedIncoming.journalCursor === parsedCurrent.journalCursor
              && parsedIncoming.liveSeq < parsedCurrent.liveSeq
            )
          ),
        );
        if (!(incomingTerminal && !currentTerminal) && (cursorRegressed || !options?.force)) return false;
      }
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
  const targetEpoch = typeof epoch === 'string' && epoch.trim() ? epoch.trim() : null;
  const matchesEpoch = (cursor: string | null): string | null => {
    if (!cursor || !targetEpoch) return cursor;
    const parsed = parseDualCursor(cursor);
    return parsed && parsed.epoch && parsed.epoch !== targetEpoch ? null : cursor;
  };
  const normCurrent = matchesEpoch(normalizeDualCursor(currentCursor, targetEpoch));
  const normIncoming = matchesEpoch(normalizeDualCursor(incomingCursor, targetEpoch));
  if (!normIncoming) return normCurrent;
  if (!normCurrent) return normIncoming;
  const cmp = compareDualCursor(normCurrent, normIncoming);
  if (cmp === 'advance' || cmp === 'epoch-changed') return normIncoming;
  return normCurrent;
}

/**
 * Reconciles authoritative business state from a verified recovery snapshot (`handleGapRecover`
 * or `manualResync`) against a retained same-run snapshot whose live cursor may sit ahead of the
 * REST snapshot cursor at the same revision.
 *
 * Never regresses `lastCursor` or terminal state, and never lets a retained `CANCEL_REQUESTED`
 * block authoritative `CANCELLED`/`OUTCOME_UNKNOWN` or let a retained `SUSPENDED` block
 * authoritative `RUNNING`/`CANCEL_REQUESTED`.
 */
export function reconcileRecoverySnapshot(
  retained: RunSnapshot,
  incoming: RunSnapshot,
): RunSnapshot {
  if (retained.runId !== incoming.runId) return retained;
  const retainedEpoch = typeof retained.streamEpoch === 'string' && retained.streamEpoch.trim()
    ? retained.streamEpoch.trim()
    : null;
  const incomingEpoch = typeof incoming.streamEpoch === 'string' && incoming.streamEpoch.trim()
    ? incoming.streamEpoch.trim()
    : null;
  if (retainedEpoch && incomingEpoch && retainedEpoch !== incomingEpoch) {
    return incoming;
  }

  const retainedState = (retained.state ?? '').trim().toUpperCase();
  const incomingState = (incoming.state ?? '').trim().toUpperCase();
  if (isTerminalRunState(retainedState)) return retained;

  const retainedRev = typeof retained.revision === 'number' && Number.isFinite(retained.revision)
    ? retained.revision
    : 0;
  const incomingRev = typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)
    ? incoming.revision
    : 0;
  if (incomingRev < retainedRev) return retained;

  const unknownOutcomesChanged = Array.isArray(incoming.unknownOutcomes)
    && JSON.stringify(incoming.unknownOutcomes) !== JSON.stringify(retained.unknownOutcomes ?? []);
  const incomingWins = isTerminalRunState(incomingState)
    || incomingState === 'OUTCOME_UNKNOWN'
    || incomingState === 'SUSPENDED'
    || incomingState === 'PAUSED'
    || (incomingState === 'CANCEL_REQUESTED' && PRE_CANCEL_ACTIVE.has(retainedState))
    || (PARKED.has(retainedState) && ACTIVE.has(incomingState))
    || (retainedState === incomingState && ACTIVE.has(incomingState) && unknownOutcomesChanged);

  if (!incomingWins) return retained;

  const targetEpoch = incomingEpoch ?? retainedEpoch;
  const normalizedRetainedCursor = normalizeDualCursor(retained.lastCursor, targetEpoch);
  const normalizedIncomingCursor = normalizeDualCursor(incoming.lastCursor, targetEpoch);
  const mergedCursor = pickNewerCursor(normalizedRetainedCursor, normalizedIncomingCursor, targetEpoch)
    ?? normalizedIncomingCursor
    ?? normalizedRetainedCursor;
  const clearsSuspension = isTerminalRunState(incomingState) || ACTIVE.has(incomingState);
  return {
    ...retained,
    ...incoming,
    isSynthetic: false,
    revision: Math.max(retainedRev, incomingRev),
    ...(targetEpoch ? { streamEpoch: targetEpoch } : {}),
    lastCursor: mergedCursor,
    unknownOutcomes: Array.isArray(incoming.unknownOutcomes) ? incoming.unknownOutcomes : retained.unknownOutcomes,
    loopGuardNotices: Array.isArray(incoming.loopGuardNotices) ? incoming.loopGuardNotices : retained.loopGuardNotices,
    children: Array.isArray(incoming.children) ? incoming.children : retained.children,
    ...(clearsSuspension ? { suspension: null } : {}),
  };
}

