import { sessionStorageGet } from '../lib/utils.ts';

/**
 * P1-04 + 10.4: Submission ownership & pending-recovery logic.
 *
 * Pending submissions are tracked per `(sessionId, channel)` so a Welcome `shortcut`
 * submission can NEVER overwrite an unresolved `composer` pending submission (and its
 * `operationKey`). On reload, ONLY `source === 'composer'` pending submissions seed the
 * composer draft — a pending shortcut must never resurrect shortcut text as a user draft.
 */

export type SubmissionSource = 'composer' | 'shortcut';

export interface PendingSubmission {
  operationKey: string;
  text: string;
  fingerprint?: string;
  /** IDs of the staged attachments captured at submission time (P1-05). */
  submittedAttachmentIds?: string[];
  /** P1-04: shortcut submissions never settle the composer's draft/attachments. */
  source?: SubmissionSource;
}

/**
 * Pending submissions keyed by `${sessionId}:${channel}` where channel is 'composer' or
 * 'shortcut'. The two channels are fully isolated — a shortcut never overwrites a composer
 * pending operation and vice versa.
 */
export type PendingSubmissions = Record<string, PendingSubmission>;

export const PENDING_SUBMISSIONS_KEY = 'ja-studio-pending-submits';

/** Builds the storage key for one (sessionId, channel) pending slot. */
export function pendingSlotKey(sessionId: string, channel: SubmissionSource): string {
  return `${sessionId}:${channel}`;
}

/** Parses a pending-slot key back into `{ sessionId, channel }`. */
export function parsePendingSlotKey(key: string): { sessionId: string; channel: SubmissionSource } | null {
  const idx = key.lastIndexOf(':');
  if (idx <= 0) return null;
  const sessionId = key.slice(0, idx);
  const channel = key.slice(idx + 1);
  if (channel !== 'composer' && channel !== 'shortcut') return null;
  return { sessionId, channel };
}

/** Reads and validates persisted pending submissions from sessionStorage. */
export function readPendingSubmissions(): PendingSubmissions {
  const raw = sessionStorageGet(PENDING_SUBMISSIONS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const next: PendingSubmissions = {};
    for (const [slotKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const candidate = value as {
        operationKey?: unknown;
        text?: unknown;
        fingerprint?: unknown;
        submittedAttachmentIds?: unknown;
        source?: unknown;
      };
      if (typeof candidate.operationKey === 'string' && candidate.operationKey && typeof candidate.text === 'string') {
        next[slotKey] = {
          operationKey: candidate.operationKey,
          text: candidate.text,
          ...(typeof candidate.fingerprint === 'string' ? { fingerprint: candidate.fingerprint } : {}),
          ...(Array.isArray(candidate.submittedAttachmentIds)
            ? { submittedAttachmentIds: candidate.submittedAttachmentIds.filter((id): id is string => typeof id === 'string') }
            : {}),
          ...(candidate.source === 'shortcut' ? { source: 'shortcut' as const } : { source: 'composer' as const }),
        };
      }
    }
    return next;
  } catch {
    return {};
  }
}

/**
 * Returns the pending submission for a specific (sessionId, channel) slot, or undefined.
 * Composer and shortcut slots are looked up independently.
 */
export function getPendingSubmission(
  pending: PendingSubmissions,
  sessionId: string,
  channel: SubmissionSource,
): PendingSubmission | undefined {
  return pending[pendingSlotKey(sessionId, channel)];
}

/**
 * Sets (or clears when `submission` is null) the pending submission for one (sessionId,
 * channel) slot WITHOUT touching the other channel's slot.
 */
export function setPendingSubmission(
  pending: PendingSubmissions,
  sessionId: string,
  channel: SubmissionSource,
  submission: PendingSubmission | null,
): PendingSubmissions {
  const key = pendingSlotKey(sessionId, channel);
  const next = { ...pending };
  if (submission) next[key] = submission;
  else delete next[key];
  return next;
}

/**
 * Removes ALL pending slots for a session (both composer and shortcut channels).
 * Used when the session is deleted.
 */
export function clearPendingSubmissionsForSession(
  pending: PendingSubmissions,
  sessionId: string,
): PendingSubmissions {
  const next = { ...pending };
  delete next[pendingSlotKey(sessionId, 'composer')];
  delete next[pendingSlotKey(sessionId, 'shortcut')];
  // Also clean up any legacy sessionId-only keys.
  delete next[sessionId];
  return next;
}

/**
 * P1-05 + P1-04: restores session-scoped composer draft text from persisted pending
 * submissions ONCE at mount (reload recovery).
 *
 * CRITICAL: ONLY pending submissions with `source === 'composer'` (or absent source, treated
 * as composer for backward compatibility) seed the composer draft. A pending `shortcut`
 * submission must NEVER resurrect shortcut text as the user's composer draft after reload.
 *
 * Returns a map of `draftStorageKey(sessionId) -> text` for composer-channel pendings only.
 */
export function initialDraftTexts(
  pending: PendingSubmissions,
  draftKeyFor: (sessionId: string) => string,
): Record<string, string> {
  const initial: Record<string, string> = {};
  for (const [slotKey, submission] of Object.entries(pending)) {
    const parsed = parsePendingSlotKey(slotKey);
    // Legacy keys (bare sessionId, no channel) are treated as composer for backward compat.
    const sessionId = parsed ? parsed.sessionId : slotKey;
    const channel = parsed ? parsed.channel : 'composer';
    const source = submission.source ?? 'composer';
    // Strictly ignore shortcut pendings — they must never seed the composer draft.
    if (channel !== 'composer' || source === 'shortcut') continue;
    initial[draftKeyFor(sessionId)] = submission.text;
  }
  return initial;
}

/**
 * P1-04: decides which files a submission sends based on its source channel.
 * Shortcuts ONLY send explicitly-passed files — never the composer's staged drafts.
 */
export function selectSubmissionFiles(
  source: SubmissionSource,
  explicitFiles: File[] | undefined,
  stagedFiles: File[],
  hasActiveRun: boolean,
): File[] {
  if (source === 'shortcut') return explicitFiles ?? [];
  return explicitFiles ?? (hasActiveRun ? [] : stagedFiles);
}

/**
 * P1-04 + P1-05: decides whether a submission acceptance may clear the composer draft text.
 * Shortcuts NEVER clear the composer's draft, regardless of revision state.
 */
export function shouldSettleDraftText(source: SubmissionSource, revisionMatches: boolean): boolean {
  if (source === 'shortcut') return false;
  return revisionMatches;
}

/**
 * P1-04: decides which staged attachment IDs a submission acceptance may remove.
 * Shortcuts never remove the composer's staged attachments.
 */
export function settleableAttachmentIds(source: SubmissionSource, submittedIds: string[]): string[] {
  if (source === 'shortcut') return [];
  return submittedIds;
}

/**
 * P1-04: computes whether the composer's staged attachments were actually consumed by this
 * submission. Shortcuts never claim staged attachments even when explicit files match.
 */
export function computeUsedStagedAttachments(
  source: SubmissionSource,
  explicitFiles: File[] | undefined,
  stagedFiles: File[],
): boolean {
  if (source === 'shortcut') return false;
  return explicitFiles === undefined
    || (stagedFiles.length > 0
      && explicitFiles.length === stagedFiles.length
      && explicitFiles.every((file, index) => file === stagedFiles[index]));
}
