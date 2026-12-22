import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyStream, mergeMessages, reduceStreamEvent } from '../stream.ts';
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

test('context_usage_updated updates live context usage while preserving server flags', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'context_usage_updated', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    systemTokens: 1200,
    toolSchemaTokens: 600,
    responseSchemaTokens: 0,
    conversationTokens: 8000,
    toolObservationTokens: 2000,
    attachmentTokens: 0,
    effectiveInputTokens: 11800,
    inputLimitTokens: 100000,
    triggerTokens: 80000,
    targetTokens: 50000,
    contextWindowTokens: 128000,
    outputReserveTokens: 28000,
    utilizationRatio: 0.118,
    estimateSource: 'PROVIDER_PLUS_DELTA',
    latestCompactionEntryId: 'cmp-1',
    compactionCount: 1,
  });
  assert.equal(state.contextUsage?.effectiveInputTokens, 11800);
  assert.equal(state.contextUsage?.estimateSource, 'PROVIDER_PLUS_DELTA');
  assert.equal(state.contextUsage?.compactionCount, 1);
  assert.equal(state.contextUsage?.latestCompactionEntryId, 'cmp-1');
});

test('context compaction lifecycle toggles isCompacting and captures compaction metadata', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'context_compaction_started', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    trigger: 'auto',
    tokensBefore: 85000,
  });
  assert.equal(state.isCompacting, true);
  assert.equal(state.compactingTrigger, 'auto');
  assert.equal(state.compactingTokensBefore, 85000);

  state = reduceStreamEvent(state, 'context_compacted', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    firstKeptEntryId: 'entry-keep',
    summary: '保留关键接口契约',
    tokensBefore: 85000,
    tokensAfter: 32000,
    details: {
      trigger: 'auto',
      strategy: 'model',
      splitTurn: true,
      removedMessages: 12,
      retainedMessages: 4,
      durationMillis: 1450,
    },
  });
  assert.equal(state.isCompacting, false);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].role, 'compaction');
  assert.equal(state.messages[0].compaction?.strategy, 'model');
  assert.equal(state.messages[0].compaction?.splitTurn, true);
  assert.equal(state.messages[0].compaction?.removedMessages, 12);
  assert.equal(state.messages[0].compaction?.durationMillis, 1450);

  state = reduceStreamEvent(state, 'context_compaction_started', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    trigger: 'overflow',
    tokensBefore: 98000,
  });
  assert.equal(state.isCompacting, true);

  state = reduceStreamEvent(state, 'context_compaction_failed', {
    sequence: 4,
    streamEpoch: 'epoch-1',
    trigger: 'overflow',
    reason: '摘要超时',
    recoverable: true,
  });
  assert.equal(state.isCompacting, false);
});

test('mergeMessages deduplicates ephemeral streamed compaction cards against persisted entries', () => {
  const persisted: ChatMessage[] = [
    {
      entryId: 'entry-u1',
      parentId: null,
      type: 'message',
      role: 'user',
      text: 'hello',
      createdAt: '2026-12-22T00:00:00Z',
    },
    {
      entryId: 'entry-compact-9',
      parentId: 'entry-u1',
      type: 'compaction',
      role: 'compaction',
      text: '',
      createdAt: '2026-12-22T00:01:00Z',
      compaction: {
        summary: '权威持久化摘要',
        firstKeptEntryId: 'entry-u2',
        tokensBefore: 72000,
        tokensAfter: 28000,
      },
    },
  ];
  const streamed: ChatMessage[] = [
    {
      entryId: 'stream-run-1-system-4',
      parentId: null,
      type: 'compaction',
      role: 'compaction',
      text: '',
      createdAt: '2026-12-22T00:01:00Z',
      compaction: {
        summary: '临时流式摘要',
        firstKeptEntryId: 'entry-u2',
        tokensBefore: 72000,
        tokensAfter: 28000,
        strategy: 'model',
        durationMillis: 1200,
      },
    },
    {
      entryId: 'stream-run-1-system-8',
      parentId: null,
      type: 'compaction',
      role: 'compaction',
      text: '',
      createdAt: '2026-12-22T00:05:00Z',
      compaction: {
        summary: '第二次独立压缩',
        firstKeptEntryId: 'entry-u9',
        tokensBefore: 90000,
        tokensAfter: 35000,
      },
    },
  ];

  const merged = mergeMessages(persisted, [], streamed);
  const compactions = merged.filter((item) => Boolean(item.compaction));
  assert.equal(compactions.length, 2);
  assert.equal(compactions[0].entryId, 'entry-compact-9');
  assert.equal(compactions[0].compaction?.summary, '权威持久化摘要');
  assert.equal(compactions[0].compaction?.strategy, 'model');
  assert.equal(compactions[0].compaction?.durationMillis, 1200);
  assert.equal(compactions[1].entryId, 'stream-run-1-system-8');
});
