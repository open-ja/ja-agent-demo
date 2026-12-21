import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalBatch, SessionDetail, SessionSummary } from '../../types.ts';

/**
 * Tests for the pure logic extracted from useSessionCatalog.ts and StudioProvider.tsx.
 * These verify the generation-guard and null-clearing semantics without mounting React.
 */

/** Mirrors mergeDetailIntoSummary from useSessionCatalog.ts (P2-02 fix). */
function mergeDetailIntoSummary(summary: SessionSummary, detail: SessionDetail): SessionSummary {
  const next: SessionSummary = {
    ...summary,
    title: detail.title ?? summary.title,
    version: typeof detail.version === 'number' ? detail.version : summary.version,
    tipEntryId: detail.tipEntryId ?? summary.tipEntryId,
    activeRunId: detail.activeRunId ?? null,
    // P2-02: explicit `suspendedRunId: null` in detail is a CLEARING instruction.
    suspendedRunId: 'suspendedRunId' in detail ? detail.suspendedRunId ?? null : summary.suspendedRunId ?? null,
    runState: detail.runState ?? summary.runState ?? null,
  };
  return next;
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: 'sess-1',
    title: 'Test',
    version: 1,
    tipEntryId: null,
    messageCount: 0,
    activeRunId: null,
    suspendedRunId: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeDetail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    sessionId: 'sess-1',
    title: 'Test',
    version: 1,
    tipEntryId: null,
    activeRunId: null,
    messages: [],
    ...overrides,
  };
}

test('P2-02: explicit suspendedRunId:null in detail CLEARS the summary value', () => {
  const summary = makeSummary({ suspendedRunId: 'run-old' });
  const detail = makeDetail({ suspendedRunId: null });
  const merged = mergeDetailIntoSummary(summary, detail);
  assert.equal(merged.suspendedRunId, null);
});

test('P2-02: absent suspendedRunId in detail preserves the summary value', () => {
  const summary = makeSummary({ suspendedRunId: 'run-old' });
  const detail = makeDetail({});
  // Delete the key entirely to simulate a backend that omits the field.
  delete (detail as unknown as Record<string, unknown>).suspendedRunId;
  const merged = mergeDetailIntoSummary(summary, detail);
  assert.equal(merged.suspendedRunId, 'run-old');
});

test('P2-02: non-null suspendedRunId in detail overrides the summary value', () => {
  const summary = makeSummary({ suspendedRunId: 'run-old' });
  const detail = makeDetail({ suspendedRunId: 'run-new' });
  const merged = mergeDetailIntoSummary(summary, detail);
  assert.equal(merged.suspendedRunId, 'run-new');
});

test('P2-02: the old ?? pattern would have been WRONG (regression guard)', () => {
  const summary = makeSummary({ suspendedRunId: 'run-old' });
  const detail = makeDetail({ suspendedRunId: null });
  // Old buggy pattern: detail.suspendedRunId ?? summary.suspendedRunId
  const buggy = detail.suspendedRunId ?? summary.suspendedRunId ?? null;
  assert.equal(buggy, 'run-old'); // WRONG — null should clear, not fall back
  // Fixed pattern:
  const fixed = 'suspendedRunId' in detail ? detail.suspendedRunId ?? null : summary.suspendedRunId ?? null;
  assert.equal(fixed, null); // CORRECT
});

/** Mirrors the catalogSeqRef guard from useSessionCatalog.ts (P1-06). */
class CatalogSeqGuard {
  private seq = 0;
  beginLoad(): number {
    return ++this.seq;
  }
  isStale(seq: number): boolean {
    return seq !== this.seq;
  }
  invalidate(): void {
    this.seq += 1;
  }
}

test('P1-06: stale catalog loadSessions() responses are dropped', () => {
  const guard = new CatalogSeqGuard();
  const seq1 = guard.beginLoad(); // first load starts
  const seq2 = guard.beginLoad(); // second load starts (newer)
  assert.equal(guard.isStale(seq1), true); // first is now stale
  assert.equal(guard.isStale(seq2), false); // second is current
});

test('P1-06: mutation invalidates outstanding catalog reads', () => {
  const guard = new CatalogSeqGuard();
  const seq1 = guard.beginLoad();
  guard.invalidate(); // e.g. createSession/deleteSession
  assert.equal(guard.isStale(seq1), true);
});

/** Mirrors the approvalSeqRef guard from StudioProvider.tsx (P1-06). */
class ApprovalSeqGuard {
  private seqs: Record<string, number> = {};
  beginFetch(sessionId: string): number {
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

test('P1-06: stale refreshSessionApprovals() responses are dropped per-session', () => {
  const guard = new ApprovalSeqGuard();
  const seq1 = guard.beginFetch('sess-1');
  const seq2 = guard.beginFetch('sess-1');
  assert.equal(guard.isStale('sess-1', seq1), true);
  assert.equal(guard.isStale('sess-1', seq2), false);
  // Other sessions are unaffected.
  const otherSeq = guard.beginFetch('sess-2');
  assert.equal(guard.isStale('sess-2', otherSeq), false);
  assert.equal(guard.isStale('sess-1', seq2), false);
});

test('P1-06: decision mutation invalidates outstanding approval reads', () => {
  const guard = new ApprovalSeqGuard();
  const seq1 = guard.beginFetch('sess-1');
  guard.invalidate('sess-1'); // submitApprovalDecision succeeded
  assert.equal(guard.isStale('sess-1', seq1), true);
});

/**
 * Mirrors the batchVersion guard in applyAuthoritativeApproval (P1-06):
 * compare batchVersion ONLY when runId AND batchId match.
 */
function shouldApplyBatch(
  currentBatch: ApprovalBatch | null,
  incomingBatch: ApprovalBatch | null,
): boolean {
  if (!incomingBatch) return true; // clearing is always allowed
  if (!currentBatch) return true;
  // Only compare versions within the SAME batch (matching runId AND batchId).
  if (
    currentBatch.runId === incomingBatch.runId
    && currentBatch.batchId === incomingBatch.batchId
    && currentBatch.batchVersion > incomingBatch.batchVersion
  ) {
    return false; // stale — drop
  }
  return true;
}

function makeBatch(overrides: Partial<ApprovalBatch> = {}): ApprovalBatch {
  return {
    batchId: 'batch-1',
    runId: 'run-1',
    batchVersion: 1,
    expectedSessionVersion: 1,
    serverTime: '2026-01-01T00:00:00Z',
    approvals: [],
    ...overrides,
  };
}

test('P1-06: older batchVersion is dropped only when runId AND batchId match', () => {
  const current = makeBatch({ batchVersion: 5 });
  const staleSame = makeBatch({ batchVersion: 3 });
  assert.equal(shouldApplyBatch(current, staleSame), false);

  // Different batchId — version comparison must NOT apply.
  const differentBatch = makeBatch({ batchId: 'batch-2', batchVersion: 1 });
  assert.equal(shouldApplyBatch(current, differentBatch), true);

  // Different runId — version comparison must NOT apply.
  const differentRun = makeBatch({ runId: 'run-2', batchVersion: 1 });
  assert.equal(shouldApplyBatch(current, differentRun), true);
});

test('P1-06: newer or equal batchVersion is always applied', () => {
  const current = makeBatch({ batchVersion: 3 });
  assert.equal(shouldApplyBatch(current, makeBatch({ batchVersion: 5 })), true);
  assert.equal(shouldApplyBatch(current, makeBatch({ batchVersion: 3 })), true);
});

test('P1-06: clearing (null batch) is always applied', () => {
  const current = makeBatch({ batchVersion: 5 });
  assert.equal(shouldApplyBatch(current, null), true);
  assert.equal(shouldApplyBatch(null, null), true);
});

/**
 * Mirrors the operation-key recovery logic from StudioProvider.submit (P1-08):
 * ONLY adopt a run when the server confirms the exact operationKey was accepted.
 */
interface OperationLookupResult {
  operationKey: string;
  runId: string;
  state: string;
}

function shouldAdoptRun(
  pendingOperationKey: string,
  lookupResult: OperationLookupResult | null,
  detailActiveOperationKey: string | null | undefined,
  detailActiveRunId: string | null | undefined,
): { adopt: boolean; runId: string | null } {
  // Confirmed via the operations endpoint.
  if (lookupResult && lookupResult.operationKey === pendingOperationKey) {
    return { adopt: true, runId: lookupResult.runId };
  }
  // Confirmed via session detail's activeOperationKey matching.
  if (detailActiveOperationKey === pendingOperationKey && detailActiveRunId) {
    return { adopt: true, runId: detailActiveRunId };
  }
  // NOT confirmed — do NOT adopt an unrelated active run.
  return { adopt: false, runId: null };
}

test('P1-08: confirmed operationKey recovery adopts the matching run', () => {
  const result = shouldAdoptRun(
    'op-123',
    { operationKey: 'op-123', runId: 'run-abc', state: 'RUNNING' },
    null,
    null,
  );
  assert.deepEqual(result, { adopt: true, runId: 'run-abc' });
});

test('P1-08: unrelated active run is NOT adopted (the core P1-08 fix)', () => {
  // lookupOperation returns null (404 — our operationKey was NOT accepted),
  // but the session detail shows an active run from a DIFFERENT operation.
  const result = shouldAdoptRun(
    'op-123',
    null, // our operation was not found
    'op-999', // a DIFFERENT operation is active
    'run-xyz', // its runId
  );
  assert.deepEqual(result, { adopt: false, runId: null });
});

test('P1-08: detail.activeOperationKey match confirms recovery', () => {
  const result = shouldAdoptRun(
    'op-123',
    null,
    'op-123', // matches our pending key
    'run-abc',
  );
  assert.deepEqual(result, { adopt: true, runId: 'run-abc' });
});

test('P1-08: no confirmation means preserve draft for safe retry', () => {
  const result = shouldAdoptRun('op-123', null, null, 'run-unrelated');
  assert.deepEqual(result, { adopt: false, runId: null });
});

test('P1-08: lookup returning a DIFFERENT operationKey does not confirm', () => {
  const result = shouldAdoptRun(
    'op-123',
    { operationKey: 'op-456', runId: 'run-xyz', state: 'RUNNING' },
    null,
    null,
  );
  assert.deepEqual(result, { adopt: false, runId: null });
});
