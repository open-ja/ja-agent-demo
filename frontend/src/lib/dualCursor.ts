/**
 * Pure dual-cursor helpers for Ja 1.0.0 SSE replay (`journalCursor:epoch:liveSeq`).
 * Kept free of DOM/React dependencies so Node 24's native TypeScript test runner imports it directly.
 *
 * @author kongweiguang
 */

export interface DualCursor {
  journalCursor: number;
  epoch: string;
  liveSeq: number;
  raw: string;
}

/**
 * Parses a dual-cursor `Last-Event-ID` token formatted as `journalCursor:epoch:liveSeq`.
 * Returns null when the token is empty, numeric-only (legacy sequence), or malformed.
 */
export function parseDualCursor(token: string | null | undefined): DualCursor | null {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon <= 0 || lastColon <= firstColon) return null;

  const journalPart = trimmed.slice(0, firstColon);
  const epochPart = trimmed.slice(firstColon + 1, lastColon).trim();
  const livePart = trimmed.slice(lastColon + 1);
  if (!epochPart) return null;
  if (!/^\d+$/.test(journalPart) || !/^\d+$/.test(livePart)) return null;

  const journalCursor = Number(journalPart);
  const liveSeq = Number(livePart);
  if (!Number.isInteger(journalCursor) || journalCursor < 0) return null;
  if (!Number.isInteger(liveSeq) || liveSeq < 0) return null;

  return {
    journalCursor,
    epoch: epochPart,
    liveSeq,
    raw: `${journalCursor}:${epochPart}:${liveSeq}`,
  };
}

/** Formats a dual-cursor tuple into the canonical `journalCursor:epoch:liveSeq` wire token. */
export function formatDualCursor(journalCursor: number, epoch: string, liveSeq: number): string {
  const safeJournal = Number.isFinite(journalCursor) && journalCursor > 0 ? Math.floor(journalCursor) : 0;
  const safeLive = Number.isFinite(liveSeq) && liveSeq > 0 ? Math.floor(liveSeq) : 0;
  const safeEpoch = epoch.trim() || '0';
  return `${safeJournal}:${safeEpoch}:${safeLive}`;
}

/**
 * Normalizes a string or numeric wire cursor into a canonical `journalCursor:epoch:liveSeq` token.
 * Backend `RunAccepted.cursor` and `RunSnapshot.lastCursor` arrive as numeric journal cursors
 * alongside `streamEpoch`, which map to `journalCursor:epoch:0`.
 */
export function normalizeDualCursor(
  cursor: string | number | null | undefined,
  streamEpoch?: string | null,
): string | null {
  const epoch = typeof streamEpoch === 'string' && streamEpoch.trim() ? streamEpoch.trim() : null;
  if (typeof cursor === 'number') {
    if (!Number.isFinite(cursor) || cursor < 0 || !epoch) return null;
    return formatDualCursor(Math.floor(cursor), epoch, 0);
  }
  if (typeof cursor !== 'string') return null;
  const trimmed = cursor.trim();
  if (!trimmed) return null;
  const parsed = parseDualCursor(trimmed);
  if (parsed) return parsed.raw;
  if (/^\d+$/.test(trimmed) && epoch) {
    return formatDualCursor(Number(trimmed), epoch, 0);
  }
  return null;
}

/**
 * Compares an incoming cursor against the last applied cursor.
 * - Returns `'epoch-changed'` when epochs differ (caller must reset replay and resync snapshot).
 * - Returns `'duplicate'` when same epoch and neither journal nor live cursor advanced.
 * - Returns `'advance'` when the frame moves forward.
 */
export function compareDualCursor(
  currentRaw: string | null | undefined,
  incomingRaw: string | null | undefined,
): 'advance' | 'duplicate' | 'epoch-changed' {
  const incoming = parseDualCursor(incomingRaw);
  if (!incoming) return 'advance';
  const current = parseDualCursor(currentRaw);
  if (!current) return 'advance';
  if (current.epoch !== incoming.epoch) return 'epoch-changed';
  if (incoming.journalCursor < current.journalCursor) return 'duplicate';
  if (incoming.journalCursor === current.journalCursor && incoming.liveSeq <= current.liveSeq) {
    return 'duplicate';
  }
  return 'advance';
}

/** True when an SSE event name signals a dropped replay window requiring authoritative resync. */
export function isStreamGapEvent(eventName: string | null | undefined): boolean {
  if (!eventName) return false;
  return eventName.trim().toLowerCase() === 'stream.gap';
}

/**
 * Chooses the best `Last-Event-ID` header value for a reconnect request.
 * Prefers the canonical dual cursor; falls back to a plain sequence number only for legacy streams.
 */
export function resolveLastEventId(
  cursor: string | null | undefined,
  epoch: string | null | undefined,
  afterSequence: number,
): string {
  const parsed = parseDualCursor(cursor);
  if (parsed) return parsed.raw;
  if (typeof cursor === 'string' && cursor.trim()) return cursor.trim();
  if (typeof epoch === 'string' && epoch.trim()) {
    return formatDualCursor(0, epoch.trim(), afterSequence);
  }
  return String(Math.max(0, Math.floor(afterSequence)));
}
