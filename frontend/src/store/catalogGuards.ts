import type { ApprovalBatch, SessionDetail, SessionSummary } from '../types.ts';

/**
 * P2-02 + P1-06: Pure catalog guard helpers extracted from useSessionCatalog.ts and
 * StudioProvider.tsx so they can be unit-tested directly (zero shadow tests).
 */

/** Counts unresolved items so a batch with already-resolved cards stops blocking the composer. */
export function pendingApprovalCount(batch: ApprovalBatch | null | undefined): number {
  if (!batch || !Array.isArray(batch.approvals)) return 0;
  return batch.approvals.filter((item) => item.status === 'PENDING').length;
}

/**
 * Keeps the sidebar summary in lockstep with authoritative session detail.
 *
 * P2-02: explicit `suspendedRunId: null` in detail is a CLEARING instruction, not a
 * "fall back to summary" hint. Use `'suspendedRunId' in detail` to distinguish.
 */
export function mergeDetailIntoSummary(summary: SessionSummary, detail: SessionDetail): SessionSummary {
  const next: SessionSummary = {
    ...summary,
    title: detail.title ?? summary.title,
    version: typeof detail.version === 'number' ? detail.version : summary.version,
    tipEntryId: detail.tipEntryId ?? summary.tipEntryId,
    activeRunId: detail.activeRunId ?? null,
    suspendedRunId: 'suspendedRunId' in detail ? detail.suspendedRunId ?? null : summary.suspendedRunId ?? null,
    runState: detail.runState ?? summary.runState ?? null,
  };
  if (detail.pendingApproval !== undefined) {
    next.pendingApprovalCount = pendingApprovalCount(detail.pendingApproval);
  }
  return next;
}

/**
 * P1-06: monotonic generation guard for async catalog/approval fetches. Stale responses
 * (arriving after a newer fetch began or after a mutation invalidated the generation) are
 * dropped. Extracted so the guard logic is unit-testable without mounting React.
 */
export class GenerationGuard {
  private seq = 0;

  /** Starts a new generation and returns its sequence number. */
  begin(): number {
    this.seq += 1;
    return this.seq;
  }

  /** Returns true when `seq` is no longer the current generation (stale response). */
  isStale(seq: number): boolean {
    return seq !== this.seq;
  }

  /** Invalidates all outstanding reads (e.g. after a mutation). */
  invalidate(): void {
    this.seq += 1;
  }
}

/**
 * P1-06: per-session generation guard for approval fetches. Each session has its own
 * independent sequence so a stale response for session A never affects session B.
 */
export class SessionGenerationGuard {
  private seqs: Record<string, number> = {};

  begin(sessionId: string): number {
    const seq = (this.seqs[sessionId] ?? 0) + 1;
    this.seqs[sessionId] = seq;
    return seq;
  }

  isStale(sessionId: string, seq: number): boolean {
    return seq !== this.seqs[sessionId];
  }

  invalidate(sessionId: string): void {
    this.seqs[sessionId] = (this.seqs[sessionId] ?? 0) + 1;
  }
}
