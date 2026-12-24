import type { SessionDetail } from '../types.ts';

/**
 * 10.5/P1-04: Manual delegation parent-run resolution.
 *
 * The backend-provided `eligibleParentRunId` is the ONLY authoritative source for the parent
 * run of a manual delegation. Never infer it from `children[last]` — that can attach to a
 * stale historical parent after later conversations or cancellations.
 */

/** Run states accepted by Ja 1.0.0 as a delegation parent. */
const ELIGIBLE_PARENT_RUN_STATES: ReadonlySet<string> = new Set([
  'COMPLETED',
  'SUSPENDED',
  'RUNNING',
  'ACCEPTED',
  'RESUME_REQUESTED',
]);

/** Run states that are strictly active/suspended — safe for optimistic assignment. */
const ACTIVE_OPTIMISTIC_RUN_STATES: ReadonlySet<string> = new Set([
  'ACCEPTED',
  'RUNNING',
  'RESUME_REQUESTED',
  'SUSPENDED',
]);

/**
 * Returns true only for the Ja 1.0.0 delegation-parent states. FAILED, CANCELLED,
 * CANCEL_REQUESTED, interrupted, and unknown/missing states are rejected.
 *
 * Used to guard optimistic `eligibleParentRunId` assignment so a durable run already in
 * CANCEL_REQUESTED/CANCELLED is never adopted as a delegation parent.
 */
export function isEligibleParentRunState(state: string | null | undefined): boolean {
  if (typeof state !== 'string') return false;
  return ELIGIBLE_PARENT_RUN_STATES.has(state.trim().toUpperCase());
}

/**
 * Resolves the optimistic `eligibleParentRunId` for a candidate run without overwriting
 * authoritative backend state.
 *
 * Returns `candidateRunId` ONLY when it is non-blank AND `candidateState` is strictly an
 * active/suspended eligible state (ACCEPTED, RUNNING, SUSPENDED). For CANCEL_REQUESTED,
 * CANCELLED, terminal states (COMPLETED/FAILED/INTERRUPTED), or unknown states, preserves
 * `currentEligible ?? null` — leaving the authoritative backend `SessionDetail` untouched.
 *
 * This prevents the recovery/direct-acceptance paths from clobbering an older eligible parent
 * (or null) with a run that the operation lookup already reports as cancelled.
 */
export function resolveOptimisticEligibleParentRunId(
  currentEligible: string | null | undefined,
  candidateRunId: string | null | undefined,
  candidateState: string | null | undefined,
): string | null {
  const trimmedCandidate = typeof candidateRunId === 'string' ? candidateRunId.trim() : '';
  if (!trimmedCandidate) return currentEligible ?? null;
  const normalizedState = typeof candidateState === 'string' ? candidateState.trim().toUpperCase() : '';
  if (!ACTIVE_OPTIMISTIC_RUN_STATES.has(normalizedState)) return currentEligible ?? null;
  return trimmedCandidate;
}

export function hasAuthoritativeEligibleParentRunId(detail: SessionDetail | null | undefined): boolean {
  return Boolean(detail && Object.prototype.hasOwnProperty.call(detail, 'eligibleParentRunId'));
}

/** Preserves a server-selected parent value when the same run is being adopted again. */
export function resolveEligibleParentForDetailUpdate(
  detail: SessionDetail,
  candidateRunId: string | null | undefined,
  candidateState: string | null | undefined,
): string | null {
  const detailReferencesCandidate = Boolean(candidateRunId && (
    detail.activeRunId === candidateRunId
    || detail.suspendedRunId === candidateRunId
    || detail.latestRunId === candidateRunId
  ));
  if (hasAuthoritativeEligibleParentRunId(detail) && detailReferencesCandidate) {
    return detail.eligibleParentRunId ?? null;
  }
  return resolveOptimisticEligibleParentRunId(
    detail.eligibleParentRunId,
    candidateRunId,
    candidateState,
  );
}

/**
 * Returns the backend-provided eligible parent run ID, trimmed, or null when absent/blank.
 * Never guesses from `children[last]`.
 */
export function resolveDelegationParentRunId(detail: SessionDetail | null | undefined): string | null {
  const raw = detail?.eligibleParentRunId;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/** Uses the client snapshot only when the server has not supplied its eligible-parent field. */
export function resolveDelegationParentOrSnapshot(
  detail: SessionDetail | null | undefined,
  snapshotRunId: string | null | undefined,
): string | null {
  return resolveDelegationParentRunId(detail)
    ?? (hasAuthoritativeEligibleParentRunId(detail) ? null : snapshotRunId ?? null);
}

/**
 * Returns the user-facing reason delegation is disabled, or null when delegation is eligible.
 *
 * Uses the authoritative `hasRuns` flag (not message/node counts) to distinguish "all runs
 * were cancelled" from "never started a conversation" — an immediately-cancelled run with zero
 * messages must still show the cancelled-run explanation, not the misleading empty-session one.
 */
export function delegationDisabledReason(detail: SessionDetail | null | undefined): string | null {
  if (resolveDelegationParentRunId(detail)) return null;
  if (detail?.hasRuns === true) {
    return '当前会话没有可委派的有效运行（失败或已取消的运行不可作为父任务）';
  }
  return '请先发起至少一次对话后再委派子任务';
}
