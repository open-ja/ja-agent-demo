import { titleFromText } from '../lib/utils.ts';

/**
 * 10.4: Optimistic session title for pre-created "New session" workflows.
 *
 * Clicking sidebar "新建会话" creates & selects a "New session" BEFORE the user submits. The
 * old code only applied the optimistic title inside `if (!targetSessionId)`, so the pre-created
 * session bypassed title replacement entirely. These helpers centralize the decision so it is
 * testable and applied uniformly for both newly-created and pre-selected sessions.
 */

/**
 * Default/placeholder session titles that may be optimistically replaced on first submit.
 *
 * DEMO-FRONTEND-R3 Fix 2: aligned with the backend's actual defaults ('New session' / '新的会话').
 * 'Untitled' is intentionally NOT included — a user manually naming a session 'Untitled' must
 * be preserved, not overwritten by an optimistic title.
 */
const DEFAULT_SESSION_TITLES: ReadonlySet<string> = new Set(['', 'New session', '新的会话', '新会话']);

/** Returns true when the title is empty or a well-known default placeholder. */
export function isDefaultSessionTitle(title: string | null | undefined): boolean {
  const trimmed = (title ?? '').trim();
  return DEFAULT_SESSION_TITLES.has(trimmed);
}

/**
 * Computes the optimistic title for a submission.
 *
 * Returns the prompt-derived title when the current title is empty/default; returns null when
 * the session has a manually-renamed (non-default) title that must NEVER be overwritten, or
 * when there is no prompt text to derive a title from.
 */
export function applyOptimisticSessionTitle(
  currentTitle: string | null | undefined,
  prompt: string,
): string | null {
  const trimmedPrompt = prompt.trim();
  if (!trimmedPrompt) return null;
  if (!isDefaultSessionTitle(currentTitle)) return null;
  return titleFromText(trimmedPrompt);
}

/**
 * Result of applying an optimistic title, including the previous title so it can be restored
 * if the submission fails before a run is adopted.
 */
export interface OptimisticTitleChange {
  previousTitle: string;
  nextTitle: string;
}

/**
 * Computes an optimistic title change for a session, or null when no change is warranted
 * (manually-renamed title, or empty prompt). The caller applies `nextTitle` to both the
 * session detail and the sidebar catalog, and restores `previousTitle` on pre-run failure.
 */
export function planOptimisticTitleChange(
  currentTitle: string | null | undefined,
  prompt: string,
): OptimisticTitleChange | null {
  const nextTitle = applyOptimisticSessionTitle(currentTitle, prompt);
  if (nextTitle === null) return null;
  return { previousTitle: currentTitle ?? '', nextTitle };
}

/**
 * DEMO-FRONTEND-R3 Fix 2: revision-guarded optimistic title rollback decision.
 *
 * Returns true ONLY when the session's title revision still matches the revision captured when
 * the optimistic title was applied AND the current title still equals the optimistic title.
 * If the user manually renamed the session while the request was in flight (revision advanced)
 * or the title changed externally, rollback must be skipped to avoid clobbering the user's edit.
 */
export function canRollbackOptimisticTitle(
  currentTitle: string | null | undefined,
  currentRevision: number,
  planned: { optimisticTitle: string; appliedRevision: number },
): boolean {
  return currentRevision === planned.appliedRevision && currentTitle === planned.optimisticTitle;
}

/**
 * DEMO-FRONTEND-R3 Fix 2: resolves the title to restore on submission failure.
 *
 * Returns `previousTitle` ONLY when `currentRevision === planned.appliedRevision` AND
 * `currentTitle === planned.optimisticTitle` — i.e. nothing has changed the title since the
 * optimistic assignment. Otherwise returns null, meaning DO NOT overwrite (the user manually
 * renamed the session during flight, or the title changed externally).
 */
export function resolveRollbackTitle(
  currentTitle: string | null | undefined,
  currentRevision: number,
  planned: { previousTitle: string; optimisticTitle: string; appliedRevision: number },
): string | null {
  if (!canRollbackOptimisticTitle(currentTitle, currentRevision, planned)) return null;
  return planned.previousTitle;
}
