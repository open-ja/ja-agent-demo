/**
 * P2 + 10.8: Session-scoped output-contract selection bucket.
 *
 * The selected outputContractId and outputStrategy are stored PER SESSION (keyed by sessionId,
 * using `__new__` for the empty pre-session state). Switching sessions must preserve each
 * session's own template without leaking across sessions. Shortcut submissions may override
 * the contract per-submission but never persist it to the session bucket.
 */

export interface SessionOutputSelection {
  contractId: string | null;
  strategy: string;
}

export const DEFAULT_OUTPUT_SELECTION: SessionOutputSelection = { contractId: null, strategy: 'AUTO' };

/** Storage bucket key for session-scoped state; `__new__` covers the pre-session empty state. */
export function sessionBucketKey(sessionId: string | null | undefined): string {
  return sessionId ?? '__new__';
}

export type SessionOutputSelections = Record<string, SessionOutputSelection>;

/** Reads the output-contract selection for a specific session bucket. */
export function getSessionOutputSelection(
  selections: SessionOutputSelections,
  sessionId: string | null | undefined,
): SessionOutputSelection {
  return selections[sessionBucketKey(sessionId)] ?? DEFAULT_OUTPUT_SELECTION;
}

/**
 * Sets the output-contract selection for one session bucket. Normalizes the contractId
 * (trimmed, empty → null) and strategy (trimmed uppercase, empty → 'AUTO').
 */
export function setSessionOutputSelection(
  selections: SessionOutputSelections,
  sessionId: string | null | undefined,
  contractId: string | null,
  strategy?: string,
): SessionOutputSelections {
  const key = sessionBucketKey(sessionId);
  const normalizedId = contractId && contractId.trim() ? contractId.trim() : null;
  const current = selections[key];
  const normalizedStrategy = strategy !== undefined
    ? (strategy.trim() ? strategy.trim().toUpperCase() : 'AUTO')
    : normalizedId === null
      ? 'AUTO'
      : (current?.strategy ?? 'AUTO');
  return {
    ...selections,
    [key]: { contractId: normalizedId, strategy: normalizedStrategy },
  };
}

/**
 * Moves the output-contract selection when the first submission creates its session
 * (mirrors draft/attachment transfer). No-op when the buckets are identical or the source
 * has no selection.
 */
export function transferSessionOutputSelection(
  selections: SessionOutputSelections,
  fromSessionId: string | null | undefined,
  toSessionId: string,
): SessionOutputSelections {
  const fromKey = sessionBucketKey(fromSessionId);
  const toKey = sessionBucketKey(toSessionId);
  if (fromKey === toKey) return selections;
  const selection = selections[fromKey];
  if (!selection) return selections;
  const next = { ...selections, [toKey]: selection };
  delete next[fromKey];
  return next;
}

/** Removes the output-contract selection for a deleted session bucket. */
export function removeSessionOutputSelection(
  selections: SessionOutputSelections,
  sessionId: string | null | undefined,
): SessionOutputSelections {
  const key = sessionBucketKey(sessionId);
  if (!(key in selections)) return selections;
  const next = { ...selections };
  delete next[key];
  return next;
}
