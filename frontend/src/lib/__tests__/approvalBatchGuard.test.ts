import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isStaleApprovalSnapshot,
  lockBatchOutcomeUnknown,
  shouldApplyApprovalBatch,
} from '../approvalBatchGuard.ts';
import type { ApprovalBatch } from '../../types.ts';

/** P1-06/P1-07: batch monotonicity guard and B0400 OUTCOME_UNKNOWN lock (real helpers). */

function makeBatch(overrides: Partial<ApprovalBatch> = {}): ApprovalBatch {
  return {
    batchId: 'batch-1',
    runId: 'run-1',
    batchVersion: 3,
    expectedSessionVersion: 7,
    serverTime: '2026-12-21T10:00:00Z',
    approvals: [],
    state: 'WAITING',
    ...overrides,
  };
}

test('P1-06: a lower batchVersion for the same runId+batchId is stale', () => {
  const current = makeBatch({ batchVersion: 5 });
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchVersion: 4 })), false);
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchVersion: 5 })), true);
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchVersion: 6 })), true);
});

test('P1-06: a different runId or batchId is a different batch, never stale', () => {
  const current = makeBatch({ batchVersion: 5 });
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ runId: 'run-2', batchVersion: 1 })), true);
  assert.equal(shouldApplyApprovalBatch(current, makeBatch({ batchId: 'batch-2', batchVersion: 1 })), true);
});

test('P1-06: explicit null clears are always authoritative', () => {
  assert.equal(shouldApplyApprovalBatch(makeBatch(), null), true);
  assert.equal(shouldApplyApprovalBatch(null, makeBatch()), true);
});

test('P1-06: snapshot guard rejects stale approval_resolved versions before mutation', () => {
  const current = makeBatch({ batchVersion: 5 });
  assert.equal(isStaleApprovalSnapshot(current, { batchId: 'batch-1', batchVersion: 4 }), true);
  assert.equal(isStaleApprovalSnapshot(current, { batchId: 'batch-1', batchVersion: 6 }), false);
  assert.equal(isStaleApprovalSnapshot(current, { batchId: 'batch-9', batchVersion: 1 }), false);
  assert.equal(isStaleApprovalSnapshot(current, { runId: 'run-9', batchVersion: 1 }), false);
  assert.equal(isStaleApprovalSnapshot(current, { batchVersion: undefined }), false);
});

test('P1-04/P1-07: lockBatchOutcomeUnknown transitions the batch into the locked state', () => {
  const ready = makeBatch({ state: 'READY', batchVersion: 2 });
  const locked = lockBatchOutcomeUnknown(ready);
  assert.equal(locked.state, 'OUTCOME_UNKNOWN');
  assert.equal(locked.batchVersion, 2);
  assert.equal(locked.batchId, 'batch-1');
  // Original object is not mutated.
  assert.equal(ready.state, 'READY');
  // Idempotent on an already-locked batch.
  assert.equal(lockBatchOutcomeUnknown(locked), locked);
});

test('P1-07: an OUTCOME_UNKNOWN lock is fail-safe sticky at the same version', () => {
  const locked = lockBatchOutcomeUnknown(makeBatch({ state: 'READY', batchVersion: 2 }));
  // A stale/equal-version authoritative response must NOT silently re-enable retry controls.
  assert.equal(shouldApplyApprovalBatch(locked, makeBatch({ state: 'READY', batchVersion: 2 })), false);
  assert.equal(shouldApplyApprovalBatch(locked, makeBatch({ state: 'WAITING', batchVersion: 1 })), false);
  assert.equal(isStaleApprovalSnapshot(locked, { batchId: 'batch-1', batchVersion: 2 }), true);
  // A genuinely newer version may still supersede the lock.
  assert.equal(shouldApplyApprovalBatch(locked, makeBatch({ state: 'EXECUTING', batchVersion: 3 })), true);
  // An equal-version snapshot that itself carries OUTCOME_UNKNOWN is consistent.
  assert.equal(shouldApplyApprovalBatch(locked, makeBatch({ state: 'OUTCOME_UNKNOWN', batchVersion: 2 })), true);
});
