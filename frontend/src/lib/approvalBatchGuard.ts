import type { ApprovalBatch, ApprovalItem } from '../types.ts';

/** Minimal identity/version snapshot used to compare approval batches across projections. */
export interface ApprovalSnapshotRef {
  runId?: string | null;
  batchId?: string | null;
  batchVersion?: number | null;
  state?: string | null;
}

/**
 * P1-06/P1-07 monotonicity guard shared by StudioProvider and the SSE reducer.
 *
 * Returns true when the incoming snapshot is STALE and must be rejected BEFORE any projection
 * (detail, summary or stream) is mutated:
 * - a lower `batchVersion` for the same (`runId`, `batchId`) is always stale;
 * - an `OUTCOME_UNKNOWN` lock is fail-safe sticky: an equal-version snapshot that does not
 *   itself carry `OUTCOME_UNKNOWN` can never silently re-enable retry controls (B0400).
 *
 * A different `runId`/`batchId` is a different batch, never "stale".
 */
export function isStaleApprovalSnapshot(
  current: ApprovalBatch | null | undefined,
  incoming: ApprovalSnapshotRef | null | undefined,
): boolean {
  const existing = current ?? null;
  if (!existing || !incoming) return false;
  if (incoming.runId && incoming.runId !== existing.runId) return false;
  if (incoming.batchId && incoming.batchId !== existing.batchId) return false;
  const version = incoming.batchVersion;
  if (typeof version !== 'number' || !Number.isFinite(version)) return false;
  if (version < existing.batchVersion) return true;
  if (
    version === existing.batchVersion
    && existing.state === 'OUTCOME_UNKNOWN'
    && incoming.state !== 'OUTCOME_UNKNOWN'
  ) return true;
  return false;
}

/**
 * P1-06: identity guard for `approval_resolved` frames. A resolution that names another
 * batch, or an approvalId that is not a member of the current batch, is rejected BEFORE the
 * reducer can advance batchVersion or mutate tool calls. Version-only frames remain valid.
 */
export function isApprovalResolutionForCurrentBatch(
  current: ApprovalBatch | null | undefined,
  eventBatchId: string | null | undefined,
  approval: ApprovalItem | null | undefined,
): boolean {
  const existing = current ?? null;
  if (!existing) return true;
  if (eventBatchId && eventBatchId !== existing.batchId) return false;
  if (!approval) return true;
  if (approval.batchId && approval.batchId !== existing.batchId) return false;
  return existing.approvals.some((item) => item.approvalId === approval.approvalId);
}

/** True when an authoritative batch may replace the current one in any projection. */
export function shouldApplyApprovalBatch(
  current: ApprovalBatch | null | undefined,
  incoming: ApprovalBatch | null | undefined,
): boolean {
  if (!incoming) return true; // explicit clear is always authoritative
  return !isStaleApprovalSnapshot(current, incoming);
}

/**
 * P1-04/P1-07: returns a copy of the batch locked into `OUTCOME_UNKNOWN` so every
 * Approve/Deny/Resume control disables immediately when a B0400 response arrives.
 */
export function lockBatchOutcomeUnknown(batch: ApprovalBatch): ApprovalBatch {
  if (batch.state === 'OUTCOME_UNKNOWN') return batch;
  return { ...batch, state: 'OUTCOME_UNKNOWN' };
}
