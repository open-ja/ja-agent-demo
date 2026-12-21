import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GenerationGuard,
  SessionGenerationGuard,
  mergeDetailIntoSummary,
  pendingApprovalCount,
} from '../catalogGuards.ts';
import { shouldApplyApprovalBatch } from '../../lib/approvalBatchGuard.ts';
import { matchOperationKey } from '../../lib/operationRecovery.ts';
import type { ApprovalBatch, SessionDetail, SessionSummary } from '../../types.ts';

/**
 * P2-02 + P1-06 + P1-08: Catalog guard tests.
 *
 * These import DIRECTLY from production modules — zero duplicated logic:
 * - catalogGuards.ts (mergeDetailIntoSummary, GenerationGuard, SessionGenerationGuard)
 * - approvalBatchGuard.ts (shouldApplyApprovalBatch)
 * - operationRecovery.ts (matchOperationKey)
 */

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

// --- mergeDetailIntoSummary (P2-02) ---

test('P2-02: explicit suspendedRunId:null in detail CLEARS the summary value', () => {
  const summary = makeSummary({ suspendedRunId: 'run-old' });
  const detail = makeDetail({ suspendedRunId: null });
  const merged = mergeDetailIntoSummary(summary, detail);
  assert.equal(merged.suspendedRunId, null);
});

test('P2-02: absent suspendedRunId in detail preserves the summary value', () => {
  const summary = makeSummary({ suspendedRunId: 'run-old' });
  const detail = makeDetail({});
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

test('P2-02: detail title/version/tipEntryId override summary when present', () => {
  const summary = makeSummary({ title: 'Old', version: 1 });
  const detail = makeDetail({ title: 'New', version: 5, tipEntryId: 'entry-9' });
  const merged = mergeDetailIntoSummary(summary, detail);
  assert.equal(merged.title, 'New');
  assert.equal(merged.version, 5);
  assert.equal(merged.tipEntryId, 'entry-9');
});

test('P2-02: pendingApprovalCount is derived from detail.pendingApproval', () => {
  const batch = makeBatch({
    approvals: [
      { approvalId: 'a1', batchId: 'b1', toolCallId: 't1', toolName: 'x', argumentSummary: {}, status: 'PENDING', createdAt: '', expiresAt: '', resolution: null },
      { approvalId: 'a2', batchId: 'b1', toolCallId: 't2', toolName: 'x', argumentSummary: {}, status: 'APPROVED', createdAt: '', expiresAt: '', resolution: null },
    ],
  });
  const summary = makeSummary({ pendingApprovalCount: 0 });
  const detail = makeDetail({ pendingApproval: batch });
  const merged = mergeDetailIntoSummary(summary, detail);
  assert.equal(merged.pendingApprovalCount, 1);
});

test('P2-02: pendingApprovalCount helper counts only PENDING items', () => {
  assert.equal(pendingApprovalCount(null), 0);
  assert.equal(pendingApprovalCount(undefined), 0);
  assert.equal(pendingApprovalCount(makeBatch({ approvals: [] })), 0);
});

// --- GenerationGuard (P1-06) ---

test('P1-06: stale catalog loadSessions() responses are dropped', () => {
  const guard = new GenerationGuard();
  const seq1 = guard.begin();
  const seq2 = guard.begin();
  assert.equal(guard.isStale(seq1), true);
  assert.equal(guard.isStale(seq2), false);
});

test('P1-06: mutation invalidates outstanding catalog reads', () => {
  const guard = new GenerationGuard();
  const seq1 = guard.begin();
  guard.invalidate();
  assert.equal(guard.isStale(seq1), true);
});

// --- SessionGenerationGuard (P1-06) ---

test('P1-06: stale refreshSessionApprovals() responses are dropped per-session', () => {
  const guard = new SessionGenerationGuard();
  const seq1 = guard.begin('sess-1');
  const seq2 = guard.begin('sess-1');
  assert.equal(guard.isStale('sess-1', seq1), true);
  assert.equal(guard.isStale('sess-1', seq2), false);
  // Other sessions are unaffected.
  const otherSeq = guard.begin('sess-2');
  assert.equal(guard.isStale('sess-2', otherSeq), false);
  assert.equal(guard.isStale('sess-1', seq2), false);
});

test('P1-06: decision mutation invalidates outstanding approval reads', () => {
  const guard = new SessionGenerationGuard();
  const seq1 = guard.begin('sess-1');
  guard.invalidate('sess-1');
  assert.equal(guard.isStale('sess-1', seq1), true);
});

// --- shouldApplyApprovalBatch (P1-06) — imports from approvalBatchGuard.ts ---

test('P1-06: older batchVersion is dropped only when runId AND batchId match', () => {
  const current = makeBatch({ batchVersion: 5 });
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchVersion: 3 })), false);
  // Different batchId — version comparison must NOT apply.
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchId: 'batch-2', batchVersion: 1 })), true);
  // Different runId — version comparison must NOT apply.
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ runId: 'run-2', batchVersion: 1 })), true);
});

test('P1-06: newer or equal batchVersion is always applied', () => {
  const current = makeBatch({ batchVersion: 3 });
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchVersion: 5 })), true);
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchVersion: 3 })), true);
});

test('P1-06: clearing (null batch) is always applied', () => {
  assert.equal(shouldApplyApprovalBatch(makeBatch({ batchVersion: 5 }), null), true);
  assert.equal(shouldApplyApprovalBatch(null, null), true);
});

// --- matchOperationKey (P1-08) — imports from operationRecovery.ts ---

test('P1-08: confirmed operationKey recovery adopts the matching run', () => {
  const matched = matchOperationKey(
    { operationKey: 'op-123', runId: 'run-abc', state: 'RUNNING' },
    'op-123',
  );
  assert.ok(matched);
  assert.equal(matched.runId, 'run-abc');
});

test('P1-08: unrelated active run is NOT adopted (the core P1-08 fix)', () => {
  // lookupOperation returns null (404), but detail shows an active run from a DIFFERENT operation.
  assert.equal(matchOperationKey(null, 'op-123'), null);
  // A non-null response for a DIFFERENT operationKey must not confirm.
  assert.equal(
    matchOperationKey({ operationKey: 'op-999', runId: 'run-xyz', state: 'RUNNING' }, 'op-123'),
    null,
  );
});

test('P1-08: key comparison is exact (case and whitespace sensitive)', () => {
  assert.equal(
    matchOperationKey({ operationKey: 'OP-123', runId: 'r', state: 'RUNNING' }, 'op-123'),
    null,
  );
  assert.equal(
    matchOperationKey({ operationKey: 'op-123 ', runId: 'r', state: 'RUNNING' }, 'op-123'),
    null,
  );
});
