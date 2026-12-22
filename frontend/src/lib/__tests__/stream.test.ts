import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyStream, mergeMessages, reduceStreamEvent } from '../stream.ts';
import type { ChatMessage, StreamState, SuspensionBatch, SuspensionItem } from '../../types.ts';

function pendingSuspensionItem(overrides: Partial<SuspensionItem> = {}): SuspensionItem {
  return {
    itemId: 'item-1',
    callIndex: 0,
    intentId: 'intent-1',
    kind: 'APPROVAL',
    state: 'PENDING',
    approval: {
      toolCallId: 'tc-1',
      toolName: 'refund_order',
      argumentSummary: { orderId: 'ORD-1', amount: 128 },
      reason: '此操作将向用户原支付账户发起退款。',
    },
    ...overrides,
  };
}

function makeSuspensionBatch(items: SuspensionItem[], revision = 1, state = 'OPEN'): SuspensionBatch {
  return {
    batchId: 'batch-1',
    runId: 'run-1',
    revision,
    state,
    createdAt: '2026-12-21T10:00:00Z',
    readyAt: null,
    serverTime: '2026-12-21T10:00:00Z',
    items,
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

test('suspension.opened stores the batch and marks matching tool cards awaiting approval', () => {
  const suspension = makeSuspensionBatch([pendingSuspensionItem()]);
  const next = reduceStreamEvent(stateWithTools(), 'suspension.opened', {
    type: 'suspension.opened',
    sequence: 1,
    streamEpoch: 'epoch-1',
    sessionId: 'sess-1',
    runId: 'run-1',
    suspension,
  });
  assert.equal(next.suspension?.batchId, 'batch-1');
  assert.equal(next.suspension?.items.length, 1);
  assert.equal(next.suspended, true);
  assert.equal(next.messages[0].toolCalls?.[0].status, 'awaiting_approval');
  assert.equal(next.messages[0].toolCalls?.[0].intentId, 'intent-1');
  assert.equal(next.messages[0].toolCalls?.[0].batchId, 'batch-1');
  assert.equal(next.messages[0].toolCalls?.[1].status, 'success');
  assert.equal(next.streamEpoch, 'epoch-1');
  assert.equal(next.lastSequence, 1);
});

test('suspension.item_resolved updates the matching item revision and tool status', () => {
  let state = reduceStreamEvent(stateWithTools(), 'suspension.opened', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch([pendingSuspensionItem()], 1),
  });
  state = reduceStreamEvent(state, 'suspension.item_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch([pendingSuspensionItem({ state: 'DENIED' })], 2),
  });
  assert.equal(state.suspension?.revision, 2);
  assert.equal(state.suspension?.items[0].state, 'DENIED');
  assert.equal(state.messages[0].toolCalls?.[0].status, 'denied');
});

test('run.suspended pauses without becoming terminal and keeps the suspension batch', () => {
  const suspension = makeSuspensionBatch([pendingSuspensionItem()]);
  let state = reduceStreamEvent(stateWithTools(), 'suspension.opened', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    suspension,
  });
  state = reduceStreamEvent(state, 'run.suspended', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    batchId: 'batch-1',
    turnIndex: 0,
  });
  assert.equal(state.suspended, true);
  assert.equal(state.connection, 'closed');
  assert.equal(state.terminal, false);
  assert.equal(state.suspension?.batchId, 'batch-1');
});

test('run.resumed clears suspension and starts only approved tools', () => {
  const items = [
    pendingSuspensionItem(),
    pendingSuspensionItem({
      itemId: 'item-2',
      callIndex: 1,
      intentId: 'intent-2',
      approval: {
        toolCallId: 'tc-2',
        toolName: 'query_orders',
        argumentSummary: {},
      },
    }),
  ];
  let state = reduceStreamEvent(stateWithTools(), 'suspension.opened', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch(items, 1),
  });
  state = reduceStreamEvent(state, 'suspension.item_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch([
      { ...items[0], state: 'APPROVED' },
      { ...items[1], state: 'DENIED' },
    ], 2),
  });
  assert.equal(state.messages[0].toolCalls?.[0].status, 'pending');
  assert.equal(state.messages[0].toolCalls?.[1].status, 'denied');

  state = reduceStreamEvent(state, 'run.suspended', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    batchId: 'batch-1',
    turnIndex: 0,
  });
  state = reduceStreamEvent(state, 'run.resumed', {
    sequence: 4,
    streamEpoch: 'epoch-1',
    batchId: 'batch-1',
    turnIndex: 0,
  });
  assert.equal(state.suspended, false);
  assert.equal(state.suspension, null);
  assert.equal(state.pendingApproval, null);
  assert.equal(state.connection, 'connected');
  assert.equal(state.messages[0].toolCalls?.[0].status, 'running');
  assert.equal(state.messages[0].toolCalls?.[1].status, 'denied');
});

test('output.correction_requested sets status and run.completed clears it', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'output.correction_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 2,
    strategy: 'auto',
    reason: 'schema mismatch',
  });
  assert.equal(state.correctionStatus, '正在校验并重新生成结构化结果（第 2 次）');
  state = reduceStreamEvent(state, 'model.call_started', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 3,
    provider: 'demo',
    api: 'openai-completions',
    model: 'demo-sim',
  });
  state = reduceStreamEvent(state, 'model.call_ended', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 3,
    usage: { input: 10, output: 5 },
    durationMs: 12,
    outcome: 'success',
  });
  state = reduceStreamEvent(state, 'sub_run.ended', {
    sequence: 4,
    streamEpoch: 'epoch-1',
    childSessionId: 'child-session',
    childRunId: 'child-run',
    outcome: 'completed',
  });
  assert.equal(state.messages.length, 0);
  assert.equal(state.correctionStatus, '正在校验并重新生成结构化结果（第 2 次）');
  state = reduceStreamEvent(state, 'run.completed', {
    sequence: 5,
    streamEpoch: 'epoch-1',
    state: 'COMPLETED',
  });
  assert.equal(state.terminal, true);
  assert.equal(state.connection, 'closed');
  assert.equal(state.correctionStatus, null);
  assert.equal(state.suspended, false);
});

test('run.failed clears correctionStatus and records the error', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'output.correction_requested', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    turnIndex: 1,
    attempt: 1,
  });
  state = reduceStreamEvent(state, 'run.failed', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    error: '纠正次数已耗尽',
  });
  assert.equal(state.correctionStatus, null);
  assert.equal(state.error, '纠正次数已耗尽');
  assert.equal(state.terminal, true);
});

test('stale suspension snapshots never regress the stream batch', () => {
  const state = reduceStreamEvent(stateWithTools(), 'suspension.opened', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch([pendingSuspensionItem()], 5),
  });
  const stale = reduceStreamEvent(state, 'suspension.updated', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch([pendingSuspensionItem({ state: 'APPROVED' })], 4),
  });
  assert.equal(stale.suspension?.revision, 5);
  assert.equal(stale.suspension?.items[0].state, 'PENDING');
  assert.equal(stale.messages[0].toolCalls?.[0].status, 'awaiting_approval');
});

test('equal-revision suspension snapshots cannot clear a locked OUTCOME_UNKNOWN batch', () => {
  const state = reduceStreamEvent(stateWithTools(), 'suspension.opened', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch([pendingSuspensionItem()], 2, 'OUTCOME_UNKNOWN'),
  });
  assert.equal(state.suspension?.state, 'OUTCOME_UNKNOWN');

  const stale = reduceStreamEvent(state, 'suspension.item_resolved', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    suspension: makeSuspensionBatch([pendingSuspensionItem({ state: 'APPROVED' })], 2, 'OPEN'),
  });
  assert.equal(stale.suspension?.state, 'OUTCOME_UNKNOWN');
  assert.equal(stale.suspension?.items[0].state, 'PENDING');
});

test('duplicate sequences in the same epoch are ignored idempotently', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'message.start', {
    type: 'message.start',
    sequence: 1,
    streamEpoch: 'epoch-1',
    messageType: 'assistant',
    timestamp: '2026-12-21T10:00:00Z',
  });
  state = reduceStreamEvent(state, 'message.delta', {
    type: 'message.delta',
    sequence: 2,
    streamEpoch: 'epoch-1',
    deltaType: 'text_delta',
    delta: 'hello',
  });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].text, 'hello');

  const duplicate = reduceStreamEvent(state, 'message.delta', {
    type: 'message.delta',
    sequence: 2,
    streamEpoch: 'epoch-1',
    deltaType: 'text_delta',
    delta: ' world',
  });
  assert.equal(duplicate, state);
  assert.equal(duplicate.messages[0].text, 'hello');

  const suspension = makeSuspensionBatch([pendingSuspensionItem()]);
  const suspendedState = reduceStreamEvent(state, 'suspension.opened', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    suspension,
  });
  const duplicatedSuspension = reduceStreamEvent(suspendedState, 'suspension.opened', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    suspension: { ...suspension, revision: 99 },
  });
  assert.equal(duplicatedSuspension, suspendedState);
  assert.equal(duplicatedSuspension.suspension?.revision, 1);

  const newEpoch = reduceStreamEvent(suspendedState, 'output.correction_requested', {
    sequence: 1,
    streamEpoch: 'epoch-2',
    attempt: 1,
  });
  assert.equal(newEpoch.streamEpoch, 'epoch-2');
  assert.equal(newEpoch.lastSequence, 1);
  assert.equal(newEpoch.correctionStatus, '正在校验并重新生成结构化结果（第 1 次）');
});

test('context.usage_updated updates live context usage while preserving server flags', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'context.usage_updated', {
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
  state = reduceStreamEvent(state, 'context.compaction_started', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    trigger: 'auto',
    tokensBefore: 85000,
  });
  assert.equal(state.isCompacting, true);
  assert.equal(state.compactingTrigger, 'auto');
  assert.equal(state.compactingTokensBefore, 85000);

  state = reduceStreamEvent(state, 'context.compacted', {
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

  state = reduceStreamEvent(state, 'context.compaction_started', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    trigger: 'overflow',
    tokensBefore: 98000,
  });
  assert.equal(state.isCompacting, true);

  state = reduceStreamEvent(state, 'context.compaction_failed', {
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

test('P1-I: consecutive journal replay frames with dual cursor and liveSequence 0 are all accepted', () => {
  let state = emptyStream('sess-1', 'run-1');

  state = reduceStreamEvent(state, 'turn.started', {
    cursor: '10:100:0',
    journalCursor: 10,
    streamEpoch: '100',
    liveSequence: 0,
    sequence: 0,
    turnIndex: 1,
  });
  assert.equal(state.activeTurn, 1);
  assert.equal(state.lastCursor, '10:100:0');

  state = reduceStreamEvent(state, 'message.start', {
    cursor: '11:100:0',
    journalCursor: 11,
    streamEpoch: '100',
    liveSequence: 0,
    sequence: 0,
    messageType: 'assistant',
    text: 'first',
  });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].text, 'first');
  assert.equal(state.lastCursor, '11:100:0');

  state = reduceStreamEvent(state, 'message.end', {
    cursor: '12:100:0',
    journalCursor: 12,
    streamEpoch: '100',
    liveSequence: 0,
    sequence: 0,
    text: 'first complete',
  });
  assert.equal(state.messages[0].text, 'first complete');
  assert.equal(state.lastCursor, '12:100:0');

  state = reduceStreamEvent(state, 'turn.started', {
    cursor: '13:100:0',
    journalCursor: 13,
    streamEpoch: '100',
    liveSequence: 0,
    sequence: 0,
    turnIndex: 2,
  });
  assert.equal(state.activeTurn, 2);
  assert.equal(state.lastCursor, '13:100:0');

  // Re-delivery of an earlier journal cursor is ignored idempotently.
  const duplicate = reduceStreamEvent(state, 'turn.started', {
    cursor: '12:100:0',
    journalCursor: 12,
    streamEpoch: '100',
    liveSequence: 0,
    sequence: 0,
    turnIndex: 99,
  });
  assert.equal(duplicate, state);
  assert.equal(duplicate.activeTurn, 2);

  // Real-time-to-replay transition: older live frame at same journal cursor is dropped, newer journal cursor advances.
  const liveState = reduceStreamEvent(state, 'message.delta', {
    cursor: '13:100:5',
    journalCursor: 13,
    streamEpoch: '100',
    liveSequence: 5,
    sequence: 5,
    deltaType: 'text_delta',
    delta: ' live',
  });
  assert.equal(liveState.lastCursor, '13:100:5');
  assert.equal(liveState.lastSequence, 5);
  const staleReplay = reduceStreamEvent(liveState, 'turn.started', {
    cursor: '13:100:0',
    journalCursor: 13,
    streamEpoch: '100',
    liveSequence: 0,
    turnIndex: 99,
  });
  assert.equal(staleReplay, liveState);
  const nextJournal = reduceStreamEvent(liveState, 'turn.started', {
    cursor: '14:100:0',
    journalCursor: 14,
    streamEpoch: '100',
    liveSequence: 0,
    turnIndex: 3,
  });
  assert.equal(nextJournal.activeTurn, 3);
  assert.equal(nextJournal.lastCursor, '14:100:0');
  assert.equal(nextJournal.lastSequence, 5);
});

test('P2-E: all 4 CompactionStatus outcomes clear isCompacting and only APPLIED emits a compaction card', () => {
  for (const status of ['SKIPPED', 'FAILED', 'CANCELLED'] as const) {
    let state = emptyStream('sess-1', 'run-1');
    state = reduceStreamEvent(state, 'context.compaction_started', {
      sequence: 1,
      streamEpoch: 'epoch-1',
      trigger: 'auto',
      tokensBefore: 80000,
    });
    assert.equal(state.isCompacting, true);

    state = reduceStreamEvent(state, 'context.compaction_ended', {
      sequence: 2,
      streamEpoch: 'epoch-1',
      outcome: status,
      reason: `status=${status}`,
    });
    assert.equal(state.isCompacting, false, `${status} via compaction_ended must clear isCompacting`);
    assert.equal(state.messages.length, 0, `${status} must not emit a compaction card`);

    // Normalized event names also clear isCompacting without adding a card.
    const normalizedName = `context.compaction_${status.toLowerCase()}`;
    state = reduceStreamEvent(state, 'context.compaction_started', {
      sequence: 3,
      streamEpoch: 'epoch-1',
      trigger: 'manual',
    });
    assert.equal(state.isCompacting, true);
    state = reduceStreamEvent(state, normalizedName, {
      sequence: 4,
      streamEpoch: 'epoch-1',
      outcome: status,
    });
    assert.equal(state.isCompacting, false, `${normalizedName} must clear isCompacting`);
    assert.equal(state.messages.length, 0);
  }

  let applied = reduceStreamEvent(emptyStream('sess-1', 'run-1'), 'context.compaction_started', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    trigger: 'auto',
  });
  applied = reduceStreamEvent(applied, 'context.compaction_ended', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    outcome: 'APPLIED',
    firstKeptEntryId: 'entry-k',
    summary: 'summary',
    tokensBefore: 90000,
    tokensAfter: 30000,
  });
  assert.equal(applied.isCompacting, false);
  assert.equal(applied.messages.length, 1);
  assert.equal(applied.messages[0].role, 'compaction');
});

test('suspension.opened for INPUT patches existing ask_user tool call in place without duplicating', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'message.start', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    messageType: 'assistant',
  });
  state = reduceStreamEvent(state, 'tool.started', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    toolCallId: 'demo-2-ask_user',
    toolName: 'ask_user',
  });
  state = reduceStreamEvent(state, 'suspension.opened', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    suspension: {
      batchId: 'batch-1',
      runId: 'run-1',
      revision: 0,
      state: 'OPEN',
      createdAt: '2026-12-22T00:00:00Z',
      serverTime: '2026-12-22T00:00:00Z',
      items: [
        {
          itemId: 'batch-1:s0',
          callIndex: 0,
          intentId: 'batch-1:0',
          kind: 'INPUT',
          state: 'PENDING',
          expiresAt: '2026-12-23T00:00:00Z',
          input: { title: '待补充退款信息', description: '请填写', schema: {} },
        },
      ],
    },
  });
  const calls = state.messages[0]?.toolCalls ?? [];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'demo-2-ask_user');
  assert.equal(calls[0].status, 'awaiting_input');
  assert.equal(calls[0].progress, '待补充退款信息');
  assert.equal(calls[0].intentId, 'batch-1:0');
});

test('suspension.opened for multiple INPUT items binds distinct ask_user calls without overwriting', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'message.start', {
    sequence: 1,
    streamEpoch: 'epoch-1',
    messageType: 'assistant',
  });
  state = reduceStreamEvent(state, 'tool.started', {
    sequence: 2,
    streamEpoch: 'epoch-1',
    toolCallId: 'real0',
    toolName: 'ask_user',
  });
  state = reduceStreamEvent(state, 'tool.started', {
    sequence: 3,
    streamEpoch: 'epoch-1',
    toolCallId: 'real1',
    toolName: 'ask_user',
  });
  state = reduceStreamEvent(state, 'suspension.opened', {
    sequence: 4,
    streamEpoch: 'epoch-1',
    suspension: {
      batchId: 'b',
      runId: 'run-1',
      revision: 0,
      state: 'OPEN',
      createdAt: '2026-12-22T00:00:00Z',
      serverTime: '2026-12-22T00:00:00Z',
      items: [
        {
          itemId: 'b:s0',
          callIndex: 0,
          intentId: 'b:0',
          kind: 'INPUT',
          state: 'PENDING',
          expiresAt: '2026-12-23T00:00:00Z',
          input: { title: 'Input 0', description: 'first', schema: {} },
        },
        {
          itemId: 'b:s1',
          callIndex: 1,
          intentId: 'b:1',
          kind: 'INPUT',
          state: 'PENDING',
          expiresAt: '2026-12-23T00:00:00Z',
          input: { title: 'Input 1', description: 'second', schema: {} },
        },
      ],
    },
  });
  const calls = state.messages[0]?.toolCalls ?? [];
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, 'real0');
  assert.equal(calls[0].intentId, 'b:0');
  assert.equal(calls[0].progress, 'Input 0');
  assert.equal(calls[0].status, 'awaiting_input');
  assert.equal(calls[1].id, 'real1');
  assert.equal(calls[1].intentId, 'b:1');
  assert.equal(calls[1].progress, 'Input 1');
  assert.equal(calls[1].status, 'awaiting_input');
});

test('mergeMessages preserves legitimate repeated draft prompt after an assistant reply', () => {
  const persisted: ChatMessage[] = [
    {
      entryId: 'old',
      parentId: null,
      type: 'message',
      role: 'user',
      text: '订单退款分析 ORD-20261221-1024',
      createdAt: '2026-12-22T00:00:00Z',
    },
    {
      entryId: 'reply',
      parentId: 'old',
      type: 'message',
      role: 'assistant',
      text: '上次分析已完成',
      createdAt: '2026-12-22T00:00:01Z',
    },
  ];
  const drafts: ChatMessage[] = [
    {
      entryId: 'local-new',
      parentId: null,
      type: 'message',
      role: 'user',
      text: '订单退款分析 ORD-20261221-1024',
      createdAt: '2026-12-22T00:00:05Z',
      pending: true,
    },
  ];
  const merged = mergeMessages(persisted, drafts, []);
  assert.deepEqual(merged.map((m) => m.entryId), ['old', 'reply', 'local-new']);
});

test('mergeMessages deduplicates stale local user message in streamed when persisted run has matching user and assistant turns', () => {
  const persisted: ChatMessage[] = [
    {
      entryId: 'ent-u1',
      parentId: null,
      type: 'message',
      role: 'user',
      text: '订单退款分析 ORD-20261221-1024',
      createdAt: '2026-12-22T00:00:00Z',
    },
    {
      entryId: 'ent-a1',
      parentId: 'ent-u1',
      type: 'message',
      role: 'assistant',
      text: '正在分析',
      createdAt: '2026-12-22T00:00:01Z',
    },
  ];
  const streamed: ChatMessage[] = [
    {
      entryId: 'local-1797939877',
      parentId: null,
      type: 'message',
      role: 'user',
      text: '订单退款分析 ORD-20261221-1024',
      createdAt: '2026-12-22T00:00:00Z',
      pending: true,
    },
    {
      entryId: 'stream-run-1-assistant-1',
      parentId: null,
      type: 'message',
      role: 'assistant',
      text: '继续输出',
      createdAt: '2026-12-22T00:00:02Z',
    },
  ];
  const merged = mergeMessages(persisted, [], streamed);
  assert.deepEqual(merged.map((m) => m.entryId), ['ent-u1', 'ent-a1', 'stream-run-1-assistant-1']);
});

test('REPLAY run.suspended and tool.outcome_unknown keep connection open through resolution to completion', () => {
  let state = emptyStream('sess-1', 'run-1', 'connected');
  state = reduceStreamEvent(state, 'run.suspended', {
    deliveryMode: 'REPLAY',
    cursor: '10:ep-1:0',
    journalCursor: 10,
    liveSequence: 0,
    streamEpoch: 'ep-1',
    batchId: 'sb-1',
  });
  assert.equal(state.connection, 'connected');
  assert.equal(state.suspended, true);

  state = reduceStreamEvent(state, 'run.resumed', {
    deliveryMode: 'REPLAY',
    cursor: '11:ep-1:0',
    journalCursor: 11,
    liveSequence: 0,
    streamEpoch: 'ep-1',
  });
  assert.equal(state.suspended, false);
  assert.equal(state.connection, 'connected');

  state = reduceStreamEvent(state, 'tool.outcome_unknown', {
    deliveryMode: 'REPLAY',
    cursor: '12:ep-1:0',
    journalCursor: 12,
    liveSequence: 0,
    streamEpoch: 'ep-1',
    toolCallId: 'tc-refund',
    toolName: 'refund_order',
    unknownOutcome: {
      intentId: 'intent-1',
      batchId: 'sb-1',
      callIndex: 0,
      toolCallId: 'tc-refund',
      toolName: 'refund_order',
      executionKey: 'ek-1',
      state: 'OUTCOME_UNKNOWN',
      revision: 1,
      attempt: 1,
    },
  });
  assert.equal(state.connection, 'connected');
  assert.notEqual(state.phase, 'OUTCOME_UNKNOWN');
  assert.equal(state.unknownOutcomes?.length, 1);
  assert.equal(state.messages.flatMap((m) => m.toolCalls).find((c) => c?.id === 'tc-refund')?.status, 'outcome_unknown');

  state = reduceStreamEvent(state, 'run.outcome_unknown', {
    deliveryMode: 'REPLAY',
    cursor: '12:ep-1:1',
    journalCursor: 12,
    liveSequence: 1,
    streamEpoch: 'ep-1',
    batchId: 'sb-1',
    toolCallIds: ['tc-refund'],
    errorMessage: 'awaiting reconciliation',
  });
  assert.equal(state.phase, 'OUTCOME_UNKNOWN');
  assert.equal(state.error, 'awaiting reconciliation');

  state = reduceStreamEvent(state, 'tool.outcome_resolved', {
    deliveryMode: 'REPLAY',
    cursor: '13:ep-1:0',
    journalCursor: 13,
    liveSequence: 0,
    streamEpoch: 'ep-1',
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-refund',
    disposition: 'CONFIRM_SUCCEEDED',
  });
  assert.equal(state.unknownOutcomes?.length, 0);
  assert.equal(state.phase, 'OUTCOME_RESOLVED');

  state = reduceStreamEvent(state, 'run.completed', {
    deliveryMode: 'REPLAY',
    cursor: '14:ep-1:0',
    journalCursor: 14,
    liveSequence: 0,
    streamEpoch: 'ep-1',
    state: 'COMPLETED',
  });
  assert.equal(state.terminal, true);
  assert.equal(state.connection, 'closed');
});

test('idempotent tool.execution_end REPLAY after live event preserves result without duplicating tool cards', () => {
  let state = emptyStream('sess-1', 'run-1', 'connected');
  state = reduceStreamEvent(state, 'tool.execution_start', {
    deliveryMode: 'LIVE',
    cursor: '0:ep-1:1',
    journalCursor: 0,
    liveSequence: 1,
    sequence: 1,
    streamEpoch: 'ep-1',
    toolCallId: 'tc-1',
    toolName: 'query_orders',
    executionKey: 'ek-order-1',
  });
  state = reduceStreamEvent(state, 'tool.execution_end', {
    deliveryMode: 'LIVE',
    cursor: '0:ep-1:2',
    journalCursor: 0,
    liveSequence: 2,
    sequence: 2,
    streamEpoch: 'ep-1',
    toolCallId: 'tc-1',
    toolName: 'query_orders',
    executionKey: 'ek-order-1',
    details: { orderId: 'ORD-1' },
    isError: false,
    durationMillis: 42,
  });
  assert.equal(state.messages[0].toolCalls?.length, 1);
  assert.deepEqual(state.messages[0].toolCalls?.[0].result, { orderId: 'ORD-1' });
  assert.equal(state.messages[0].toolCalls?.[0].durationMillis, 42);

  // Later journal gap-fill REPLAY advances cursor with sparser payload; must be a no-op for the tool card.
  state = reduceStreamEvent(state, 'tool.execution_end', {
    deliveryMode: 'REPLAY',
    cursor: '5:ep-1:0',
    journalCursor: 5,
    liveSequence: 0,
    streamEpoch: 'ep-1',
    toolCallId: 'tc-1',
    toolName: 'query_orders',
    executionKey: 'ek-order-1',
    isError: false,
  });
  assert.equal(state.lastCursor, '5:ep-1:0');
  assert.equal(state.messages[0].toolCalls?.length, 1);
  assert.deepEqual(state.messages[0].toolCalls?.[0].result, { orderId: 'ORD-1' });
  assert.equal(state.messages[0].toolCalls?.[0].durationMillis, 42);
  assert.equal(state.messages[0].toolCalls?.[0].executionKey, 'ek-order-1');
});
