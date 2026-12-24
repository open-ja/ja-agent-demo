import { sessionStorageGet, sessionStorageRemove, sessionStorageSet } from '../lib/utils.ts';
import type { PendingAdmissionRecovery } from '../types.ts';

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
  /** Captured draft revision so post-reload reconciliation clears only unchanged drafts. */
  submittedRevision?: number;
  /** Optional output contract ID captured when this submission was dispatched. */
  contractId?: string | null;
  /** P1-04: shortcut submissions never settle the composer's draft/attachments. */
  source?: SubmissionSource;
  /** Opt-in flag allowing a multimodal shortcut card to consume staged composer attachments on accept. */
  consumeStagedAttachments?: boolean;
}

/**
 * Pending submissions keyed by `${sessionId}:${channel}` where channel is 'composer' or
 * 'shortcut'. The two channels are fully isolated — a shortcut never overwrites a composer
 * pending operation and vice versa.
 */
export type PendingSubmissions = Record<string, PendingSubmission>;

export const PENDING_SUBMISSIONS_KEY = 'ja-studio-pending-submits';
export const PENDING_ADMISSION_RECOVERIES_KEY = 'ja-studio-pending-admission-recoveries';
export const DEFAULT_ADMISSION_RECOVERY_MESSAGE = '提交结果待确认，请核对原操作状态';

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
        submittedRevision?: unknown;
        contractId?: unknown;
        source?: unknown;
        consumeStagedAttachments?: unknown;
      };
      if (typeof candidate.operationKey === 'string' && candidate.operationKey && typeof candidate.text === 'string') {
        next[slotKey] = {
          operationKey: candidate.operationKey,
          text: candidate.text,
          ...(typeof candidate.fingerprint === 'string' ? { fingerprint: candidate.fingerprint } : {}),
          ...(Array.isArray(candidate.submittedAttachmentIds)
            ? { submittedAttachmentIds: candidate.submittedAttachmentIds.filter((id): id is string => typeof id === 'string') }
            : {}),
          ...(typeof candidate.submittedRevision === 'number' && Number.isFinite(candidate.submittedRevision)
            ? { submittedRevision: candidate.submittedRevision }
            : {}),
          ...(typeof candidate.contractId === 'string' || candidate.contractId === null
            ? { contractId: candidate.contractId }
            : {}),
          ...(candidate.source === 'shortcut' ? { source: 'shortcut' as const } : { source: 'composer' as const }),
          ...(candidate.consumeStagedAttachments === true ? { consumeStagedAttachments: true } : {}),
        };
      }
    }
    return next;
  } catch {
    return {};
  }
}

/** Reads and validates persisted admission-recovery banners from sessionStorage. */
export function readPendingAdmissionRecoveries(): Record<string, PendingAdmissionRecovery> {
  const raw = sessionStorageGet(PENDING_ADMISSION_RECOVERIES_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const next: Record<string, PendingAdmissionRecovery> = {};
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const candidate = value as Partial<PendingAdmissionRecovery>;
      if (
        typeof candidate.operationKey !== 'string'
        || !candidate.operationKey
        || typeof candidate.text !== 'string'
      ) {
        continue;
      }
      const source: SubmissionSource = candidate.source === 'shortcut' ? 'shortcut' : 'composer';
      const status = candidate.status === 'NOT_FOUND_UNCERTAIN' ? 'NOT_FOUND_UNCERTAIN' : 'PENDING_CHECK';
      next[sessionId] = {
        sessionId: typeof candidate.sessionId === 'string' && candidate.sessionId ? candidate.sessionId : sessionId,
        operationKey: candidate.operationKey,
        text: candidate.text,
        source,
        errorMessage: typeof candidate.errorMessage === 'string' && candidate.errorMessage
          ? candidate.errorMessage
          : DEFAULT_ADMISSION_RECOVERY_MESSAGE,
        lastCheckedAt: typeof candidate.lastCheckedAt === 'string' ? candidate.lastCheckedAt : null,
        status,
        ...(typeof candidate.submittedRevision === 'number' && Number.isFinite(candidate.submittedRevision)
          ? { submittedRevision: candidate.submittedRevision }
          : {}),
        ...(Array.isArray(candidate.submittedAttachmentIds)
          ? { submittedAttachmentIds: candidate.submittedAttachmentIds.filter((id): id is string => typeof id === 'string') }
          : {}),
        ...(typeof candidate.fingerprint === 'string' ? { fingerprint: candidate.fingerprint } : {}),
        ...(typeof candidate.contractId === 'string' || candidate.contractId === null
          ? { contractId: candidate.contractId }
          : {}),
      };
    }
    return next;
  } catch {
    return {};
  }
}

/** Persists or clears admission-recovery banners in sessionStorage. */
export function writePendingAdmissionRecoveries(recoveries: Record<string, PendingAdmissionRecovery>): void {
  if (Object.keys(recoveries).length > 0) {
    sessionStorageSet(PENDING_ADMISSION_RECOVERIES_KEY, JSON.stringify(recoveries));
  } else {
    sessionStorageRemove(PENDING_ADMISSION_RECOVERIES_KEY);
  }
}

/**
 * Reconstructs reload-time admission recovery banners from both persisted recovery records
 * and orphaned `PendingSubmission` slots so a reload after `C0409`/network loss never hides
 * the "提交结果待确认" recovery bar.
 */
export function reconstructPendingAdmissionRecoveries(
  pending: PendingSubmissions,
  persisted: Record<string, PendingAdmissionRecovery> = {},
): Record<string, PendingAdmissionRecovery> {
  const next: Record<string, PendingAdmissionRecovery> = {};
  for (const [sessionId, recovery] of Object.entries(persisted)) {
    next[sessionId] = {
      ...recovery,
      // Never resurrect a frozen CHECKING spinner across a page reload.
      status: recovery.status === 'CHECKING' ? 'PENDING_CHECK' : recovery.status,
    };
  }
  for (const [slotKey, submission] of Object.entries(pending)) {
    const parsed = parsePendingSlotKey(slotKey);
    const sessionId = parsed ? parsed.sessionId : slotKey;
    const channel: SubmissionSource = parsed ? parsed.channel : 'composer';
    const source: SubmissionSource = submission.source ?? channel;
    const existing = next[sessionId];
    if (existing) {
      if (existing.operationKey === submission.operationKey) {
        next[sessionId] = {
          ...existing,
          ...(existing.submittedRevision === undefined && submission.submittedRevision !== undefined
            ? { submittedRevision: submission.submittedRevision }
            : {}),
          ...(existing.submittedAttachmentIds === undefined && submission.submittedAttachmentIds !== undefined
            ? { submittedAttachmentIds: submission.submittedAttachmentIds }
            : {}),
          ...(existing.fingerprint === undefined && submission.fingerprint !== undefined
            ? { fingerprint: submission.fingerprint }
            : {}),
          ...(existing.contractId === undefined && submission.contractId !== undefined
            ? { contractId: submission.contractId }
            : {}),
        };
      } else if (!persisted[sessionId] && existing.source === 'shortcut' && source === 'composer') {
        next[sessionId] = {
          sessionId,
          operationKey: submission.operationKey,
          text: submission.text,
          source,
          errorMessage: DEFAULT_ADMISSION_RECOVERY_MESSAGE,
          lastCheckedAt: null,
          status: 'PENDING_CHECK',
          ...(submission.submittedRevision !== undefined ? { submittedRevision: submission.submittedRevision } : {}),
          ...(submission.submittedAttachmentIds !== undefined
            ? { submittedAttachmentIds: submission.submittedAttachmentIds }
            : {}),
          ...(submission.fingerprint !== undefined ? { fingerprint: submission.fingerprint } : {}),
          ...(submission.contractId !== undefined ? { contractId: submission.contractId } : {}),
        };
      }
      continue;
    }
    // Prefer composer slot when both channels have orphaned entries for the same session.
    next[sessionId] = {
      sessionId,
      operationKey: submission.operationKey,
      text: submission.text,
      source,
      errorMessage: DEFAULT_ADMISSION_RECOVERY_MESSAGE,
      lastCheckedAt: null,
      status: 'PENDING_CHECK',
      ...(submission.submittedRevision !== undefined ? { submittedRevision: submission.submittedRevision } : {}),
      ...(submission.submittedAttachmentIds !== undefined
        ? { submittedAttachmentIds: submission.submittedAttachmentIds }
        : {}),
      ...(submission.fingerprint !== undefined ? { fingerprint: submission.fingerprint } : {}),
      ...(submission.contractId !== undefined ? { contractId: submission.contractId } : {}),
    };
  }
  return next;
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
 * Shortcuts only remove staged attachments when explicitly opted in (`consumeStagedAttachments`).
 */
export function settleableAttachmentIds(
  source: SubmissionSource,
  submittedIds: string[],
  consumeStagedAttachments = false,
): string[] {
  if (source === 'shortcut' && !consumeStagedAttachments) return [];
  return submittedIds;
}

/**
 * Verifies that `operationKey` still owns admission state for a session.
 *
 * When a `PendingAdmissionRecovery` exists, it is authoritative so a delayed reconciliation
 * for operation A loses ownership the moment operation B replaces the recovery banner — even
 * if an older pending slot still carries A. When no recovery exists yet, ownership falls back
 * to the pending submission slot.
 */
export function isAdmissionOwner(
  currentRecovery: PendingAdmissionRecovery | null | undefined,
  currentPending: PendingSubmission | null | undefined,
  operationKey: string,
): boolean {
  if (!operationKey) return false;
  if (currentRecovery) {
    return currentRecovery.operationKey === operationKey;
  }
  return Boolean(currentPending && currentPending.operationKey === operationKey);
}

/**
 * Decides whether the admission recovery banner should remain visible for a session.
 * Dismissing the banner hides it for that specific `operationKey` without discarding durable
 * `pendingSubmission` / recovery ownership so identical retries reuse the original key.
 */
export function isAdmissionBannerVisible(
  recovery: PendingAdmissionRecovery | null | undefined,
  dismissedOperationKey: string | null | undefined,
): boolean {
  if (!recovery) return false;
  return dismissedOperationKey !== recovery.operationKey;
}

/**
 * Dismissing the uncertain-admission notice must NEVER drop durable `operationKey` ownership;
 * clearing happens strictly on reconciliation, definitive rejection, or explicit abandon.
 */
export function shouldClearPendingOnDismiss(
  _recovery: PendingAdmissionRecovery | null | undefined,
  _currentPending: PendingSubmission | null | undefined,
): boolean {
  return false;
}

/**
 * P1-04: computes whether the composer's staged attachments were actually consumed by this
 * submission. Shortcuts only claim staged attachments when explicitly opted in via
 * `consumeStagedAttachments`.
 */
export function computeUsedStagedAttachments(
  source: SubmissionSource,
  explicitFiles: File[] | undefined,
  stagedFiles: File[],
  consumeStagedAttachments = false,
): boolean {
  if (source === 'shortcut' && !consumeStagedAttachments) return false;
  return explicitFiles === undefined
    || (stagedFiles.length > 0
      && explicitFiles.length === stagedFiles.length
      && explicitFiles.every((file, index) => file === stagedFiles[index]));
}
