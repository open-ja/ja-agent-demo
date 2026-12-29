import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeWireEvent,
  normalizeWireBudget,
  normalizeWireSuspensionBatch,
  parseDecimalAmount,
} from '../wireDecoder.ts';

const RUN_KEY = { tenantId: 't1', userId: 'u1', sessionId: 'sess-1', runId: 'run-1' };

function wrapWire(event: string, payload: Record<string, unknown>, opts: {
  journalCursor?: number;
  streamEpoch?: number;
  liveSequence?: number;
  milestone?: boolean;
  entryId?: string;
} = {}) {
  const jc = opts.journalCursor ?? 4;
  const epoch = opts.streamEpoch ?? 2;
  const ls = opts.liveSequence ?? 7;
  return {
    event,
    id: `${jc}:${epoch}:${ls}`,
    journalCursor: jc,
    streamEpoch: epoch,
    liveSequence: ls,
    runKey: RUN_KEY,
    milestone: opts.milestone ?? false,
    ...(opts.entryId ? { entryId: opts.entryId } : {}),
    payload,
  };
}

test('parseDecimalAmount parses decimal strings and preserves real zero', () => {
  assert.equal(parseDecimalAmount('0'), 0);
  assert.equal(parseDecimalAmount('0.00'), 0);
  assert.equal(parseDecimalAmount('12.3450'), 12.345);
  assert.equal(parseDecimalAmount(0), 0);
  assert.equal(parseDecimalAmount(0.04), 0.04);
  assert.equal(parseDecimalAmount(null), null);
  assert.equal(parseDecimalAmount(undefined), null);
  assert.equal(parseDecimalAmount(''), null);
  assert.equal(parseDecimalAmount('not-a-number'), null);
  assert.equal(parseDecimalAmount(Infinity), null);
});

test('decodeWireEvent normalizes AgentEventWireCodec budget.updated with decimal strings and turnCount', () => {
  const frame = wrapWire('budget.updated', {
    accounting: {
      modelCalls: 5,
      toolCalls: 3,
      consumedUsage: {
        inputTokens: 12000,
        outputTokens: 3400,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
        reasoningTokens: 500,
        totalTokens: 15400,
      },
      reservedUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      unknownUsagePresent: true,
      turnCount: 2,
      activeDurationMs: 8450,
      estimatedCost: { amount: '0.1234', currency: 'USD' },
    },
    budget: {
      maxModelCalls: 12,
      maxToolCalls: 20,
      maxInputTokens: null,
      maxOutputTokens: null,
      maxTotalTokens: 100000,
      maxActiveDurationMs: 120000,
      deadline: null,
      maxCost: { amount: '2.50', currency: 'USD' },
    },
  });

  const { eventName, event } = decodeWireEvent(frame);
  assert.equal(eventName, 'budget.updated');
  assert.equal(event.cursor, '4:2:7');
  assert.equal(event.streamEpoch, '2');
  assert.equal(event.sequence, 7);
  assert.equal(event.sessionId, 'sess-1');
  assert.equal(event.runId, 'run-1');
  assert.equal(event.budget?.usedModelCalls, 5);
  assert.equal(event.budget?.usedToolCalls, 3);
  assert.equal(event.budget?.usedTotalTokens, 15400);
  assert.equal(event.budget?.turnCount, 2);
  assert.equal(event.budget?.elapsedMillis, 8450);
  assert.equal(event.budget?.maxWallTimeSeconds, 120);
  assert.equal(event.budget?.estimatedCostAmount, '0.1234');
  assert.equal(event.budget?.maxCostAmount, '2.50');
  assert.equal(event.budget?.unknownUsagePresent, true);
  assert.equal(event.budget?.exhausted, false);

  const normalizedZero = normalizeWireBudget({
    accounting: {
      modelCalls: 1,
      toolCalls: 0,
      consumedUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      unknownUsagePresent: false,
      turnCount: 1,
      activeDurationMs: 200,
      estimatedCost: { amount: '0.00', currency: 'CNY' },
    },
    budget: { maxCost: null },
  });
  assert.equal(normalizedZero?.estimatedCostAmount, '0.00');
  assert.equal(normalizedZero?.maxCostAmount, null);
});

test('decodeWireEvent translates wire suspension.opened (USER_INPUT + request.schema) to REST shape (INPUT + input.schema)', () => {
  const frame = wrapWire('suspension.opened', {
    batch: {
      batchId: 'sb-99',
      runKey: RUN_KEY,
      revision: 3,
      state: 'WAITING',
      createdAt: '2026-12-22T10:00:00Z',
      readyAt: null,
      items: [
        {
          itemId: 'item-input',
          ordinal: 0,
          kind: 'USER_INPUT',
          state: 'PENDING',
          intentId: null,
          expiresAt: null,
          actor: null,
          operationKey: null,
          decidedAt: null,
          request: {
            kind: 'USER_INPUT',
            title: '请确认退款备注',
            description: '填写核对单号',
            schema: { type: 'object', properties: { note: { type: 'string', title: '备注' } }, required: ['note'] },
          },
          answer: null,
        },
        {
          itemId: 'item-approval',
          ordinal: 1,
          kind: 'APPROVAL',
          state: 'PENDING',
          intentId: 'intent-7',
          expiresAt: '2026-12-22T10:05:00Z',
          request: {
            kind: 'APPROVAL',
            toolCallId: 'tc-7',
            toolName: 'refund_order',
            argumentSummary: { orderId: 'ORD-7', amount: '128.50' },
            reason: '需要财务确认',
          },
          answer: null,
        },
        {
          itemId: 'item-wait',
          ordinal: 2,
          kind: 'CHILD_WAIT',
          state: 'WAITING',
          request: {
            kind: 'CHILD_WAIT',
            childRuns: [{ tenantId: 't1', userId: 'u1', sessionId: 'sess-c1', runId: 'child-1' }],
            requireAll: true,
            waitUntil: '2026-12-22T10:01:00Z',
          },
          answer: null,
        },
      ],
    },
  });

  const { eventName, event } = decodeWireEvent(frame);
  assert.equal(eventName, 'suspension.opened');
  assert.equal(event.suspension?.batchId, 'sb-99');
  assert.equal(event.suspension?.runId, 'run-1');
  assert.equal(event.suspension?.revision, 3);
  assert.equal(event.suspension?.items.length, 3);

  const [inputItem, approvalItem, waitItem] = event.suspension!.items;
  assert.equal(inputItem.kind, 'INPUT');
  assert.equal(inputItem.callIndex, 0);
  assert.equal(inputItem.input?.title, '请确认退款备注');
  assert.deepEqual(inputItem.input?.schema.required, ['note']);

  assert.equal(approvalItem.kind, 'APPROVAL');
  assert.equal(approvalItem.intentId, 'intent-7');
  assert.equal(approvalItem.approval?.toolCallId, 'tc-7');
  assert.equal(approvalItem.approval?.toolName, 'refund_order');

  assert.equal(waitItem.kind, 'CHILD_WAIT');
  assert.deepEqual(waitItem.childWait?.childRunIds, ['child-1']);
  assert.equal(waitItem.childWait?.requireAll, true);
  assert.equal(waitItem.childWait?.timeoutSeconds, 60);
});

test('decodeWireEvent normalizes suspension.item_resolved and flags requiresSnapshotResync', () => {
  const frame = wrapWire('suspension.item_resolved', {
    batchId: 'sb-99',
    batchRevision: 4,
    item: {
      itemId: 'item-approval',
      ordinal: 1,
      kind: 'APPROVAL',
      state: 'ANSWERED',
      intentId: 'intent-7',
      actor: 'alice',
      decidedAt: '2026-12-22T10:02:00Z',
      request: {
        kind: 'APPROVAL',
        toolCallId: 'tc-7',
        toolName: 'refund_order',
        argumentSummary: {},
        reason: 'ok',
      },
      answer: { kind: 'APPROVAL', approved: true, reason: '核对无误' },
    },
  });

  const { eventName, event } = decodeWireEvent(frame);
  assert.equal(eventName, 'suspension.item_resolved');
  assert.equal(event.batchId, 'sb-99');
  assert.equal(event.batchRevision, 4);
  assert.equal(event.suspensionItem?.state, 'ANSWERED');
  assert.equal(event.suspensionItem?.answeredBy, 'alice');
  assert.equal(event.suspensionItem?.answer?.approved, true);
  assert.equal(event.requiresSnapshotResync, true);
});

test('decodeWireEvent handles tool.outcome_unknown, tool.outcome_resolved, sub_run.ended, and tool.execution_*', () => {
  const unknown = decodeWireEvent(wrapWire('tool.outcome_unknown', {
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-refund',
    toolName: 'refund_order',
    executionKey: 'exec-1',
    reason: 'gateway timeout',
  }));
  assert.equal(unknown.eventName, 'tool.outcome_unknown');
  assert.equal(unknown.event.toolCallId, 'tc-refund');
  assert.equal(unknown.event.executionKey, 'exec-1');
  assert.equal(unknown.event.requiresSnapshotResync, true);

  const resolved = decodeWireEvent(wrapWire('tool.outcome_resolved', {
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-refund',
    disposition: 'CONFIRM_SUCCEEDED',
    actor: 'ops-1',
    reason: 'ledger verified',
  }));
  assert.equal(resolved.eventName, 'tool.outcome_resolved');
  assert.equal(resolved.event.disposition, 'CONFIRM_SUCCEEDED');
  assert.equal(resolved.event.actor, 'ops-1');
  assert.equal(resolved.event.requiresSnapshotResync, true);

  const subEnded = decodeWireEvent(wrapWire('sub_run.ended', {
    childRunKey: { tenantId: 't1', userId: 'u1', sessionId: 'child-sess', runId: 'child-run' },
    terminalState: 'COMPLETED',
    errorCode: null,
  }));
  assert.equal(subEnded.eventName, 'sub_run.ended');
  assert.equal(subEnded.event.childSessionId, 'child-sess');
  assert.equal(subEnded.event.childRunId, 'child-run');
  assert.equal(subEnded.event.terminalState, 'COMPLETED');

  const toolEnd = decodeWireEvent(wrapWire('tool.execution_end', {
    toolCallId: 'tc-1',
    toolName: 'query_orders',
    executionKey: 'ek-1',
    result: {
      content: [{ type: 'text', text: 'order found' }],
      details: { orderId: 'ORD-1' },
      isError: false,
      terminate: false,
      durationMs: 42,
    },
  }));
  assert.equal(toolEnd.event.text, 'order found');
  assert.deepEqual(toolEnd.event.details, { orderId: 'ORD-1' });
  assert.equal(toolEnd.event.durationMillis, 42);
  assert.equal(toolEnd.event.isError, false);
});

test('decodeWireEvent handles message.delta, draft.reset, stream.gap, and sparse journal replay frames', () => {
  const textDelta = decodeWireEvent(wrapWire('message.delta', {
    attemptId: 'att-1',
    delta: { kind: 'text_delta', contentIndex: 0, delta: '你好' },
  }));
  assert.equal(textDelta.event.deltaType, 'text_delta');
  assert.equal(textDelta.event.delta, '你好');

  const thinkingDelta = decodeWireEvent(wrapWire('message.delta', {
    attemptId: 'att-1',
    delta: { kind: 'thinking_delta', contentIndex: 0, delta: '思考中' },
  }));
  assert.equal(thinkingDelta.event.deltaType, 'thinking_delta');
  assert.equal(thinkingDelta.event.delta, '思考中');

  const toolCallEnd = decodeWireEvent(wrapWire('message.delta', {
    attemptId: 'att-1',
    delta: {
      kind: 'tool_call_end',
      contentIndex: 1,
      toolCall: { type: 'tool_call', id: 'tc-5', name: 'refund_order', arguments: { orderId: 'ORD-5' } },
    },
  }));
  assert.equal(toolCallEnd.event.deltaType, 'tool_call_end');
  assert.equal(toolCallEnd.event.toolCallId, 'tc-5');
  assert.equal(toolCallEnd.event.toolName, 'refund_order');
  assert.deepEqual(toolCallEnd.event.arguments, { orderId: 'ORD-5' });

  const reset = decodeWireEvent(wrapWire('draft.reset', {
    oldAttemptId: 'att-1',
    newAttemptId: 'att-2',
    reason: 'provider retry',
  }));
  assert.equal(reset.eventName, 'draft.reset');
  assert.equal(reset.event.reason, 'provider retry');

  const gap = decodeWireEvent(wrapWire('stream.gap', {
    runKey: RUN_KEY,
    expectedJournalCursor: 2,
    highWatermark: 9,
    reason: 'gap_detected',
  }));
  assert.equal(gap.eventName, 'stream.gap');
  assert.equal(gap.event.requiresSnapshotResync, true);

  // ID-only journal replay frame (milestone=true, liveSequence=0) must trigger snapshot resync.
  const sparseReplay = decodeWireEvent(wrapWire('suspension.opened', { batchId: 'sb-1' }, {
    journalCursor: 10,
    liveSequence: 0,
    milestone: true,
  }));
  assert.equal(sparseReplay.event.requiresSnapshotResync, true);
  assert.equal(sparseReplay.event.batchId, 'sb-1');

  assert.equal(normalizeWireSuspensionBatch({ invalid: true }), null);
});

test('P1-I: decodeWireEvent omits numeric sequence on journal replay frames (liveSequence=0)', () => {
  const replay = decodeWireEvent(wrapWire('turn.started', { turnIndex: 2 }, {
    journalCursor: 10,
    streamEpoch: 100,
    liveSequence: 0,
    milestone: true,
  }));
  assert.equal(replay.event.cursor, '10:100:0');
  assert.equal(replay.event.journalCursor, 10);
  assert.equal(replay.event.liveSequence, 0);
  assert.equal(replay.event.sequence, undefined);
});

test('P2-D: decodeWireEvent reads both live and journal run.failed / CANCELLED error payloads', () => {
  const liveCancelled = decodeWireEvent(wrapWire('run.failed', {
    terminalState: 'CANCELLED',
    error: { errorCode: 'CANCELLED', message: 'live cancel reason' },
  }));
  assert.equal(liveCancelled.eventName, 'run.cancelled');
  assert.equal(liveCancelled.event.state, 'CANCELLED');
  assert.equal(liveCancelled.event.errorCode, 'CANCELLED');
  assert.equal(liveCancelled.event.errorMessage, 'live cancel reason');

  const journalCancelled = decodeWireEvent(wrapWire('run.failed', {
    state: 'CANCELLED',
    errorCode: 'OPERATOR_ABORT',
    errorMessage: 'journal cancel reason',
  }, { journalCursor: 15, liveSequence: 0, milestone: true }));
  assert.equal(journalCancelled.eventName, 'run.cancelled');
  assert.equal(journalCancelled.event.state, 'CANCELLED');
  assert.equal(journalCancelled.event.errorCode, 'OPERATOR_ABORT');
  assert.equal(journalCancelled.event.errorMessage, 'journal cancel reason');

  const journalFailed = decodeWireEvent(wrapWire('run.failed', {
    state: 'FAILED',
    errorCode: 'MODEL_TIMEOUT',
    errorMessage: 'gateway timed out',
  }, { journalCursor: 16, liveSequence: 0, milestone: true }));
  assert.equal(journalFailed.eventName, 'run.failed');
  assert.equal(journalFailed.event.state, 'FAILED');
  assert.equal(journalFailed.event.errorCode, 'MODEL_TIMEOUT');
  assert.equal(journalFailed.event.error, 'gateway timed out');
  assert.equal(journalFailed.event.errorMessage, 'gateway timed out');
});

test('P2-E: decodeWireEvent explicitly dispatches all 4 CompactionStatus values', () => {
  const applied = decodeWireEvent(wrapWire('context.compaction_ended', {
    trigger: 'auto',
    outcome: {
      status: 'APPLIED',
      payload: {
        summary: 'kept facts',
        firstKeptEntryId: 'entry-9',
        tokensBefore: 80000,
        tokensAfter: 25000,
      },
      durationMs: 320,
    },
  }));
  assert.equal(applied.eventName, 'context.compaction_ended');
  assert.equal(applied.event.outcome, 'APPLIED');
  assert.equal(applied.event.summary, 'kept facts');

  const skipped = decodeWireEvent(wrapWire('context.compaction_ended', {
    trigger: 'auto',
    outcome: { status: 'SKIPPED', reason: 'BELOW_THRESHOLD' },
  }));
  assert.equal(skipped.eventName, 'context.compaction_skipped');
  assert.equal(skipped.event.outcome, 'SKIPPED');
  assert.equal(skipped.event.reason, 'BELOW_THRESHOLD');

  const failed = decodeWireEvent(wrapWire('context.compaction_ended', {
    trigger: 'manual',
    outcome: { status: 'FAILED', reason: 'summarizer error' },
  }));
  assert.equal(failed.eventName, 'context.compaction_failed');
  assert.equal(failed.event.outcome, 'FAILED');
  assert.equal(failed.event.reason, 'summarizer error');

  const cancelled = decodeWireEvent(wrapWire('context.compaction_ended', {
    trigger: 'auto',
    outcome: { status: 'CANCELLED', reason: 'user aborted' },
  }));
  assert.equal(cancelled.eventName, 'context.compaction_cancelled');
  assert.equal(cancelled.event.outcome, 'CANCELLED');
  assert.equal(cancelled.event.reason, 'user aborted');
});

test('decodeWireEvent parses deliveryMode REPLAY/LIVE and defaults cleanly when absent', () => {
  const replay = decodeWireEvent({
    ...wrapWire('run.suspended', { batchId: 'sb-1', turnIndex: 0 }, {
      journalCursor: 10,
      streamEpoch: 1,
      liveSequence: 0,
      milestone: true,
    }),
    deliveryMode: 'REPLAY',
  });
  assert.equal(replay.event.deliveryMode, 'REPLAY');

  const live = decodeWireEvent({
    ...wrapWire('run.suspended', { batchId: 'sb-1', turnIndex: 0 }, {
      journalCursor: 10,
      streamEpoch: 1,
      liveSequence: 5,
      milestone: false,
    }),
    deliveryMode: 'LIVE',
  });
  assert.equal(live.event.deliveryMode, 'LIVE');

  const absent = decodeWireEvent(wrapWire('run.suspended', { batchId: 'sb-1', turnIndex: 0 }));
  assert.equal(absent.event.deliveryMode, 'LIVE');
});

test('decodeWireEvent handles run.paused, guardrail.triggered, sub_run.event_forwarded, and EXTERNAL_CALL', () => {
  const paused = decodeWireEvent(wrapWire('run.paused', { reason: 'user paused' }));
  assert.equal(paused.eventName, 'run.paused');
  assert.equal(paused.event.state, 'PAUSED');
  assert.equal(paused.event.reason, 'user paused');

  const guardrail = decodeWireEvent(wrapWire('guardrail.triggered', {
    stage: 'INPUT',
    guardrailName: 'pii_guard',
    action: 'REDACT',
    reason: 'detected API key',
    excerpt: 'sk-***',
    at: '2026-12-29T09:00:00Z',
  }));
  assert.equal(guardrail.eventName, 'guardrail.triggered');
  assert.deepEqual(guardrail.event.guardrailNotice, {
    stage: 'INPUT',
    guardrailName: 'pii_guard',
    action: 'REDACT',
    reason: 'detected API key',
    excerpt: 'sk-***',
    at: '2026-12-29T09:00:00Z',
  });

  const subLive = decodeWireEvent(wrapWire('sub_run.event_forwarded', {
    childSessionId: 'child-s1',
    childRunId: 'child-r1',
    eventType: 'tool.execution_end',
    summary: 'query_orders ok (12 rows)',
    at: '2026-12-29T09:01:00Z',
  }));
  assert.equal(subLive.eventName, 'sub_run.event_forwarded');
  assert.deepEqual(subLive.event.subRunLiveEvent, {
    childSessionId: 'child-s1',
    childRunId: 'child-r1',
    eventType: 'tool.execution_end',
    summary: 'query_orders ok (12 rows)',
    at: '2026-12-29T09:01:00Z',
  });

  // Wire shape (request) and REST shape (externalCall) both normalize cleanly.
  const extSuspension = decodeWireEvent(wrapWire('suspension.opened', {
    batch: {
      batchId: 'sb-ext',
      runKey: RUN_KEY,
      revision: 1,
      state: 'WAITING',
      createdAt: '2026-12-29T09:02:00Z',
      items: [
        {
          itemId: 'ext-wire',
          ordinal: 0,
          kind: 'EXTERNAL_CALL',
          state: 'PENDING',
          request: {
            kind: 'EXTERNAL_CALL',
            toolCallId: 'tc-ext-1',
            toolName: 'browser_capture_context',
            arguments: { includeViewport: true },
            executionTarget: 'browser',
          },
        },
        {
          itemId: 'ext-rest',
          callIndex: 1,
          kind: 'EXTERNAL_CALL',
          state: 'PENDING',
          externalCall: {
            toolCallId: 'tc-ext-2',
            toolName: 'custom_client_tool',
            arguments: { mode: 'fast' },
            executionTarget: 'client',
          },
        },
      ],
    },
  }));
  assert.equal(extSuspension.event.suspension?.items.length, 2);
  assert.equal(extSuspension.event.suspension?.items[0].kind, 'EXTERNAL_CALL');
  assert.deepEqual(extSuspension.event.suspension?.items[0].externalCall, {
    toolCallId: 'tc-ext-1',
    toolName: 'browser_capture_context',
    arguments: { includeViewport: true },
    executionTarget: 'browser',
  });
  assert.equal(extSuspension.event.suspension?.items[1].kind, 'EXTERNAL_CALL');
  assert.deepEqual(extSuspension.event.suspension?.items[1].externalCall, {
    toolCallId: 'tc-ext-2',
    toolName: 'custom_client_tool',
    arguments: { mode: 'fast' },
    executionTarget: 'client',
  });
});
