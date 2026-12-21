import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyStream, reduceStreamEvent } from '../stream.ts';
import type { ApprovalBatch, ApprovalItem, ChatMessage, StreamState } from '../../types.ts';

function pendingApproval(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    approvalId: 'ap-1',
    batchId: 'batch-1',
    toolCallId: 'tc-1',
    toolName: 'refund_order',
    reason: '此操作将向用户原支付账户发起退款。',
    argumentSummary: { orderId: 'ORD-1', amount: 128 },
    status: 'PENDING',
    createdAt: '2026-12-21T10:00:00Z',
    expiresAt: '2026-12-21T10:02:00Z',
    resolution: null,
    ...overrides,
  };
}

function makeBatch(approvals: ApprovalItem[], batchVersion = 1): ApprovalBatch {
  return {
    batchId: 'batch-1',
    runId: 'run-1',
    batchVersion,
    expectedSessionVersion: 7,
    serverTime: '2026-12-21T10:00:00Z',
    approvals,
  };
}

function assistantWithTools(): ChatMessage {
  return {
    entryId: 'm-1',
    parentId: null,
    type: 'message',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-21T09:59:59Z',
    toolCalls: [
      { id: 'tc-1', name: 'refund_order', status: 'pending' },
      { id: 'tc-2', name: 'query_orders', status: 'success' },
    ],
  };
}

function stateWithTools(): StreamState {
  return { ...emptyStream('sess-1', 'run-1'), messages: [assistantWithTools()] };
}

test('approval_requested stores the batch and marks matching tool cards awaiting approval', () => {
  const batch = makeBatch([pendingApproval()]);
  const next = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    type: 'approval_requested',
    sequence: 1,
    streamEpoch: 'epoch-1',
    sessionId: 'sess-1',
    runId: 'run-1',
    batch,
  });
  assert.equal(next.pendingApproval?.batchId, 'batch-1');
  assert.equal(next.pendingApproval?.approvals.length, 1);
  assert.equal(next.messages[0].toolCalls?.[0].status, 'awaiting_approval');
  assert.equal(next.messages[0].toolCalls?.[0].approvalId, 'ap-1');
  assert.equal(next.messages[0].toolCalls?.[0].approvalStatus, 'PENDING');
  assert.equal(next.messages[0].toolCalls?.[1].status, 'success');
  assert.equal(next.streamEpoch, 'epoch-1');
  assert.equal(next.lastSequence, 1);
});

test('approval_resolved updates the matching item, batchVersion and tool status', () => {
  const batch = makeBatch([pendingApproval()]);
  let state = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    batch,
  });
  const resolved: ApprovalItem = pendingApproval({
    status: 'DENIED',
    resolution: {
      approvalId: 'ap-1',
      decision: 'DENY',
      decidedBy: 'user',
      reason: '金额有误',
      decidedAt: '2026-12-21T10:00:20Z',
    },
  });
  state = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    approval: resolved,
    batchVersion: 2,
  });
  assert.equal(state.pendingApproval?.batchVersion, 2);
  assert.equal(state.pendingApproval?.approvals[0].status, 'DENIED');
  assert.equal(state.pendingApproval?.approvals[0].resolution?.decision, 'DENY');
  assert.equal(state.pendingApproval?.approvals[0].resolution?.reason, '金额有误');
  assert.equal(state.messages[0].toolCalls?.[0].status, 'denied');
  assert.equal(state.messages[0].toolCalls?.[0].approvalStatus, 'DENIED');
});

test('P1-06: approval_resolved rejects a foreign batchId or approvalId BEFORE batchVersion mutation', () => {
  const batch = makeBatch([pendingApproval()], 1);
  const state = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    batch,
  });

  const foreignBatch = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    batchId: 'batch-2',
    approval: pendingApproval({ batchId: 'batch-2', status: 'APPROVED' }),
    batchVersion: 99,
  });
  assert.equal(foreignBatch.pendingApproval?.batchVersion, 1);
  assert.equal(foreignBatch.pendingApproval?.approvals[0].status, 'PENDING');
  assert.equal(foreignBatch.messages[0].toolCalls?.[0].status, 'awaiting_approval');

  const foreignApproval = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    batchId: 'batch-1',
    approval: pendingApproval({ approvalId: 'ap-2', toolCallId: 'tc-2', status: 'APPROVED' }),
    batchVersion: 99,
  });
  assert.equal(foreignApproval.pendingApproval?.batchVersion, 1);
  assert.equal(foreignApproval.pendingApproval?.approvals.length, 1);
  assert.equal(foreignApproval.pendingApproval?.approvals[0].status, 'PENDING');
  assert.equal(foreignApproval.messages[0].toolCalls?.[1].status, 'success');
});

test('run_suspended pauses without becoming terminal and keeps the approval batch', () => {
  const batch = makeBatch([pendingApproval()]);
  let state = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    batch,
  });
  state = reduceStreamEvent(state, 'run_suspended', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    batchId: 'batch-1',
    turnIndex: 0,
  });
  assert.equal(state.suspended, true);
  assert.equal(state.connection, 'closed');
  assert.equal(state.terminal, false);
  assert.equal(state.pendingApproval?.batchId, 'batch-1');
});

test('run_resumed clears pendingApproval and starts only approved tools', () => {
  const approvals = [
    pendingApproval(),
    pendingApproval({ approvalId: 'ap-2', toolCallId: 'tc-2', toolName: 'query_orders' }),
  ];
  let state = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    batch: makeBatch(approvals),
  });
  state = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    batchVersion: 2,
    approval: {
      ...approvals[0],
      status: 'APPROVED',
      resolution: {
        approvalId: 'ap-1',
        decision: 'APPROVE',
        decidedBy: 'user',
        decidedAt: '2026-12-21T10:00:30Z',
      },
    },
  });
  assert.equal(state.messages[0].toolCalls?.[0].status, 'pending');
  state = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    batchVersion: 3,
    approval: {
      ...approvals[1],
      status: 'DENIED',
      resolution: {
        approvalId: 'ap-2',
        decision: 'DENY',
        decidedBy: 'user',
        decidedAt: '2026-12-21T10:00:40Z',
      },
    },
  });
  state = reduceStreamEvent(state, 'run_suspended', {
    sequence: 4,
    streamEpoch: 'epoch-1',
    batchId: 'batch-1',
    turnIndex: 0,
  });
  state = reduceStreamEvent(state, 'run_resumed', {
    sequence: 5,
    streamEpoch: 'epoch-1',
    batchId: 'batch-1',
    turnIndex: 0,
  });
  assert.equal(state.suspended, false);
  assert.equal(state.pendingApproval, null);
  assert.equal(state.connection, 'connected');
  assert.equal(state.messages[0].toolCalls?.[0].status, 'running');
  assert.equal(state.messages[0].toolCalls?.[1].status, 'denied');
});

test('output_correction_requested sets status and run_completed clears it', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'output_correction_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 2,
    strategy: 'auto',
    reason: 'schema mismatch',
  });
  assert.equal(state.correctionStatus, '正在校验并重新生成结构化结果（第 2 次）');
  state = reduceStreamEvent(state, 'model_call_started', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 3,
    provider: 'demo',
    api: 'openai-completions',
    model: 'demo-sim',
  });
  state = reduceStreamEvent(state, 'model_call_ended', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 3,
    usage: { input: 10, output: 5 },
    durationMs: 12,
    outcome: 'success',
  });
  state = reduceStreamEvent(state, 'sub_run_ended', {
    sequence: 4,
    streamEpoch: 'epoch-1',
    childSessionId: 'child-session',
    childRunId: 'child-run',
    outcome: 'completed',
  });
  assert.equal(state.messages.length, 0);
  assert.equal(state.correctionStatus, '正在校验并重新生成结构化结果（第 2 次）');
  state = reduceStreamEvent(state, 'run_completed', {
    sequence: 5,
    streamEpoch: 'epoch-1',
    state: 'COMPLETED',
  });
  assert.equal(state.terminal, true);
  assert.equal(state.connection, 'closed');
  assert.equal(state.correctionStatus, null);
  assert.equal(state.suspended, false);
});

test('run_failed clears correctionStatus and records the error', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'output_correction_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 1,
  });
  state = reduceStreamEvent(state, 'run_failed', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    error: '纠正次数已耗尽',
  });
  assert.equal(state.correctionStatus, null);
  assert.equal(state.error, '纠正次数已耗尽');
  assert.equal(state.terminal, true);
});

test('P1-06: stale approval_requested snapshots never regress the stream batch', () => {
  const batch = makeBatch([pendingApproval()], 5);
  const state = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    batch,
  });
  const stale = reduceStreamEvent(state, 'approval_requested', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    batch: makeBatch([pendingApproval({ status: 'APPROVED' })], 4),
  });
  assert.equal(stale.pendingApproval?.batchVersion, 5);
  assert.equal(stale.pendingApproval?.approvals[0].status, 'PENDING');
  assert.equal(stale.messages[0].toolCalls?.[0].status, 'awaiting_approval');
});

test('P1-06: stale approval_resolved versions are rejected before any mutation', () => {
  const batch = makeBatch([pendingApproval()], 5);
  const state = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    batch,
  });
  const stale = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    approval: pendingApproval({ status: 'DENIED' }),
    batchId: 'batch-1',
    batchVersion: 4,
  });
  assert.equal(stale.pendingApproval?.batchVersion, 5);
  assert.equal(stale.pendingApproval?.approvals[0].status, 'PENDING');
  assert.equal(stale.messages[0].toolCalls?.[0].status, 'awaiting_approval');

  // A newer version is still applied normally.
  const fresh = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    approval: pendingApproval({ status: 'DENIED' }),
    batchId: 'batch-1',
    batchVersion: 6,
  });
  assert.equal(fresh.pendingApproval?.batchVersion, 6);
  assert.equal(fresh.pendingApproval?.approvals[0].status, 'DENIED');
});

test('P1-07: equal-version snapshots cannot clear a locked OUTCOME_UNKNOWN batch', () => {
  const locked: ApprovalBatch = { ...makeBatch([pendingApproval()], 2), state: 'OUTCOME_UNKNOWN' };
  const state = reduceStreamEvent(stateWithTools(), 'approval_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    batch: locked,
  });
  assert.equal(state.pendingApproval?.state, 'OUTCOME_UNKNOWN');

  const stale = reduceStreamEvent(state, 'approval_requested', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    batch: makeBatch([pendingApproval()], 2),
  });
  assert.equal(stale.pendingApproval?.state, 'OUTCOME_UNKNOWN');

  const staleResolution = reduceStreamEvent(state, 'approval_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    approval: pendingApproval({ status: 'APPROVED' }),
    batchId: 'batch-1',
    batchVersion: 2,
  });
  assert.equal(staleResolution.pendingApproval?.state, 'OUTCOME_UNKNOWN');
  assert.equal(staleResolution.pendingApproval?.approvals[0].status, 'PENDING');
});

test('duplicate sequences in the same epoch are ignored idempotently', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'message_start', {
    type: 'message_start',
    sequence: 1,
    streamEpoch: 'epoch-1',
    messageType: 'assistant',
    timestamp: '2026-12-21T10:00:00Z',
  });
  state = reduceStreamEvent(state, 'message_delta', {
    type: 'message_delta',
    sequence: 2,
    streamEpoch: 'epoch-1',
    deltaType: 'text_delta',
    delta: 'hello',
  });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].text, 'hello');

  const duplicate = reduceStreamEvent(state, 'message_delta', {
    type: 'message_delta',
    sequence: 2,
    streamEpoch: 'epoch-1',
    deltaType: 'text_delta',
    delta: ' world',
  });
  assert.equal(duplicate, state);
  assert.equal(duplicate.messages[0].text, 'hello');

  const batch = makeBatch([pendingApproval()]);
  const approvalState = reduceStreamEvent(state, 'approval_requested', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    batch,
  });
  const duplicatedApproval = reduceStreamEvent(approvalState, 'approval_requested', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    batch: { ...batch, batchVersion: 99 },
  });
  assert.equal(duplicatedApproval, approvalState);
  assert.equal(duplicatedApproval.pendingApproval?.batchVersion, 1);

  const newEpoch = reduceStreamEvent(approvalState, 'output_correction_requested', {
    sequence: 1,
    streamEpoch: 'epoch-2',
    attempt: 1,
  });
  assert.equal(newEpoch.streamEpoch, 'epoch-2');
  assert.equal(newEpoch.lastSequence, 1);
  assert.equal(newEpoch.correctionStatus, '正在校验并重新生成结构化结果（第 1 次）');
});
