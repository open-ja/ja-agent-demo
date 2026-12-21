/**
 * Monotonic per-session draft revisions (P1-05).
 *
 * Every draft text edit bumps the session's revision. A submission captures the revision
 * BEFORE awaiting the network request and clears the draft on acceptance ONLY when the
 * revision is still current — text typed while the request was in flight is never lost.
 */

/** Drafts created before the first session exists share one isolated bucket. */
export const NEW_SESSION_DRAFT_KEY = '__new__';

export function draftStorageKey(sessionId: string | null | undefined): string {
  return sessionId ?? NEW_SESSION_DRAFT_KEY;
}

/** Increments and returns the revision for one session's draft. Mutates the ref-owned record. */
export function bumpDraftRevision(revisions: Record<string, number>, sessionId: string | null): number {
  const key = draftStorageKey(sessionId);
  const next = (revisions[key] ?? 0) + 1;
  revisions[key] = next;
  return next;
}

/** Returns the current revision (0 when the session has never been edited). */
export function currentDraftRevision(revisions: Record<string, number>, sessionId: string | null): number {
  return revisions[draftStorageKey(sessionId)] ?? 0;
}

/**
 * Moves the CURRENT source revision to a newly created session and removes the source entry.
 * The submission keeps the revision captured before `createSession()` was awaited; therefore
 * an edit made during that await maps to a NEWER target revision and fails the settlement
 * guard instead of being cleared. Returns the mapped target revision.
 */
export function transferDraftRevision(
  revisions: Record<string, number>,
  fromSessionId: string | null,
  toSessionId: string,
): number {
  const fromKey = draftStorageKey(fromSessionId);
  const toKey = draftStorageKey(toSessionId);
  if (fromKey === toKey) return currentDraftRevision(revisions, toSessionId);
  const mappedRevision = currentDraftRevision(revisions, fromSessionId);
  revisions[toKey] = mappedRevision;
  delete revisions[fromKey];
  return mappedRevision;
}

/**
 * Settlement guard: true only when no newer edit happened since `submittedRevision` was
 * captured, so accepting an older submission cannot wipe text typed in the meantime.
 */
export function shouldClearDraftText(
  revisions: Record<string, number>,
  sessionId: string | null,
  submittedRevision: number,
): boolean {
  return currentDraftRevision(revisions, sessionId) === submittedRevision;
}
