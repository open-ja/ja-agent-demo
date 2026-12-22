import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OUTCOME_DISPOSITIONS,
  applyOutcomeConflict,
  buildOutcomeDispositionRequest,
  clearOutcomeConflict,
  createOutcomeDraft,
} from '../outcomeRecovery.ts';
import type { UnknownOutcome } from '../../types.ts';

const SAMPLE_OUTCOME: UnknownOutcome = {
  intentId: 'intent-42',
  batchId: 'batch-7',
  callIndex: 1,
  toolCallId: 'tc-42',
  toolName: 'refund_order',
  executionKey: 'exec-refund-1024',
  state: 'OUTCOME_UNKNOWN',
  revision: 3,
  attempt: 1,
  ledgerRecord: {
    refundId: 'REF-1024',
    orderId: 'ORD-1024',
    amount: '128.00',
    executionKey: 'exec-refund-1024',
    refundedAt: '2026-12-22T07:45:00Z',
  },
};

test('OUTCOME_DISPOSITIONS exposes all 4 explicit Ja 1.0.0 dispositions', () => {
  assert.deepEqual(
    OUTCOME_DISPOSITIONS.map((item) => item.value),
    ['CONFIRM_SUCCEEDED', 'CONFIRM_FAILED', 'AUTHORIZE_RETRY', 'TERMINATE_RUN'],
  );
});

test('applyOutcomeConflict preserves operator draft fields across 409 resync', () => {
  const draft = {
    ...createOutcomeDraft('CONFIRM_SUCCEEDED'),
    reason: '已核对 DemoRefundLedger 凭证 REF-1024',
    confirmedResultText: '退款已成功落账',
  };
  const conflicted = applyOutcomeConflict(draft, 'revision conflict');
  assert.equal(conflicted.disposition, 'CONFIRM_SUCCEEDED');
  assert.equal(conflicted.reason, draft.reason);
  assert.equal(conflicted.confirmedResultText, draft.confirmedResultText);
  assert.ok(conflicted.conflictMessage?.includes('已保留'));

  const cleared = clearOutcomeConflict(conflicted);
  assert.equal(cleared.conflictMessage, null);
});

test('buildOutcomeDispositionRequest requires non-empty reason and attaches confirmedResultText only for CONFIRM_SUCCEEDED', () => {
  const missingReason = buildOutcomeDispositionRequest(SAMPLE_OUTCOME, createOutcomeDraft(), 'op-1');
  assert.equal(missingReason.ok, false);

  const succeeded = buildOutcomeDispositionRequest(
    SAMPLE_OUTCOME,
    {
      disposition: 'CONFIRM_SUCCEEDED',
      reason: '凭证匹配',
      confirmedResultText: 'REF-1024 OK',
      conflictMessage: null,
    },
    'op-2',
  );
  assert.equal(succeeded.ok, true);
  if (succeeded.ok) {
    assert.equal(succeeded.request.expectedRevision, 3);
    assert.equal(succeeded.request.confirmedResultText, 'REF-1024 OK');
  }

  const retry = buildOutcomeDispositionRequest(
    SAMPLE_OUTCOME,
    {
      disposition: 'AUTHORIZE_RETRY',
      reason: '账本未查到记录，确认幂等重试',
      confirmedResultText: 'should be omitted',
      conflictMessage: null,
    },
    'op-3',
  );
  assert.equal(retry.ok, true);
  if (retry.ok) {
    assert.equal(retry.request.confirmedResultText, undefined);
  }
});
