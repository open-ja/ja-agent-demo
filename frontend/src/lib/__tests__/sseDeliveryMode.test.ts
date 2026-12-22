import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consumeRunEvents } from '../sse.ts';
import { forgetRunStreamEpoch, getRunStreamEpoch } from '../streamEpochCache.ts';

const RUN_KEY = { tenantId: 't1', userId: 'u1', sessionId: 'sess-1', runId: 'run-delivery' };

function sseFrame(
  event: string,
  payload: Record<string, unknown>,
  opts: { journalCursor: number; streamEpoch?: number; liveSequence?: number; deliveryMode: 'REPLAY' | 'LIVE' },
): string {
  const epoch = opts.streamEpoch ?? 1;
  const ls = opts.liveSequence ?? (opts.deliveryMode === 'REPLAY' ? 0 : 1);
  const id = `${opts.journalCursor}:${epoch}:${ls}`;
  const data = JSON.stringify({
    event,
    id,
    deliveryMode: opts.deliveryMode,
    journalCursor: opts.journalCursor,
    streamEpoch: epoch,
    liveSequence: ls,
    runKey: RUN_KEY,
    milestone: opts.deliveryMode === 'REPLAY',
    payload,
  });
  return `id: ${id}\nevent: ${event}\ndata: ${data}\n\n`;
}

async function withMockSse(body: string, fn: () => Promise<void>): Promise<void> {
  const runtime = globalThis as { window?: unknown; document?: unknown; fetch?: unknown };
  const previous = { window: runtime.window, document: runtime.document, fetch: runtime.fetch };
  runtime.window = globalThis;
  runtime.document = { addEventListener: () => undefined, removeEventListener: () => undefined, hidden: false };
  runtime.fetch = async () => new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'X-Ja-Stream-Epoch': '1' },
  });
  try {
    await fn();
  } finally {
    if (previous.window === undefined) delete runtime.window; else runtime.window = previous.window;
    if (previous.document === undefined) delete runtime.document; else runtime.document = previous.document;
    if (previous.fetch === undefined) delete runtime.fetch; else runtime.fetch = previous.fetch;
  }
}

test('REPLAY run.suspended and tool.outcome_unknown do not abort stream before run.completed', async () => {
  const runId = 'run-replay-continue';
  const body = [
    sseFrame('run.suspended', { batchId: 'sb-1', turnIndex: 0 }, { journalCursor: 1, deliveryMode: 'REPLAY' }),
    sseFrame('run.resumed', { reason: 'approved', turnIndex: 0 }, { journalCursor: 2, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_unknown', { batchId: 'sb-2', callIndex: 0, toolCallId: 'tc-1', toolName: 'refund_order', executionKey: 'ek-1', reason: 'timeout' }, { journalCursor: 3, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_resolved', { batchId: 'sb-2', callIndex: 0, toolCallId: 'tc-1', disposition: 'CONFIRM_SUCCEEDED', actor: 'ops', reason: 'verified' }, { journalCursor: 4, deliveryMode: 'REPLAY' }),
    sseFrame('run.completed', { result: { state: 'COMPLETED' } }, { journalCursor: 5, deliveryMode: 'REPLAY' }),
  ].join('');
  const seen: string[] = [];
  let suspendedCalls = 0;
  let unknownCalls = 0;

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onSuspended: () => { suspendedCalls += 1; },
      onOutcomeUnknown: () => { unknownCalls += 1; },
      onEvent: (eventName) => {
        seen.push(eventName);
        if (eventName === 'run.completed') return false;
        return true;
      },
    });
    assert.equal(outcome, 'terminal');
    assert.equal(suspendedCalls, 0);
    assert.equal(unknownCalls, 0);
    assert.deepEqual(seen, [
      'run.suspended',
      'run.resumed',
      'tool.outcome_unknown',
      'tool.outcome_resolved',
      'run.completed',
    ]);
    forgetRunStreamEpoch(runId);
  });
});

test('REPLAY run.suspended followed immediately by server EOF parks cleanly', async () => {
  const runId = 'run-replay-eof-suspended';
  const body = sseFrame('run.suspended', { batchId: 'sb-1', turnIndex: 0 }, { journalCursor: 1, deliveryMode: 'REPLAY' });
  let suspendedCalls = 0;

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onSuspended: () => { suspendedCalls += 1; },
      onEvent: () => true,
    });
    assert.equal(outcome, 'suspended');
    assert.equal(suspendedCalls, 1);
    forgetRunStreamEpoch(runId);
  });
});

test('REPLAY parallel batch with authoritative run.outcome_unknown and partial resolution still parks on EOF', async () => {
  const runId = 'run-replay-partial-unknown';
  const body = [
    sseFrame('tool.outcome_unknown', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-1', toolName: 'refund_order', executionKey: 'ek-1', reason: 'timeout' }, { journalCursor: 1, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_unknown', { batchId: 'sb-1', callIndex: 1, toolCallId: 'tc-2', toolName: 'charge_card', executionKey: 'ek-2', reason: 'timeout' }, { journalCursor: 2, deliveryMode: 'REPLAY' }),
    sseFrame('run.outcome_unknown', { batchId: 'sb-1', toolCallIds: ['tc-1', 'tc-2'], reason: 'awaiting reconciliation' }, { journalCursor: 3, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_resolved', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-1', disposition: 'CONFIRM_SUCCEEDED', actor: 'ops', reason: 'verified' }, { journalCursor: 4, deliveryMode: 'REPLAY' }),
  ].join('');
  let unknownCalls = 0;

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onOutcomeUnknown: () => { unknownCalls += 1; },
      onEvent: () => true,
    });
    assert.equal(outcome, 'outcome-unknown');
    assert.equal(unknownCalls, 1);
    forgetRunStreamEpoch(runId);
  });
});

test('LIVE run.suspended aborts and parks immediately without waiting for EOF', async () => {
  const runId = 'run-live-suspended';
  const body = [
    sseFrame('run.suspended', { batchId: 'sb-1', turnIndex: 0 }, { journalCursor: 1, liveSequence: 5, deliveryMode: 'LIVE' }),
    sseFrame('run.completed', { result: { state: 'COMPLETED' } }, { journalCursor: 2, liveSequence: 6, deliveryMode: 'LIVE' }),
  ].join('');
  const seen: string[] = [];
  let suspendedCalls = 0;

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onSuspended: () => { suspendedCalls += 1; },
      onEvent: (eventName) => {
        seen.push(eventName);
        if (eventName === 'run.completed') return false;
        return true;
      },
    });
    assert.equal(outcome, 'suspended');
    assert.equal(suspendedCalls, 1);
    assert.deepEqual(seen, ['run.suspended']);
    forgetRunStreamEpoch(runId);
  });
});

test('REPLAY run.cancelled closes stream as terminal, clears prior wait, and forgets epoch', async () => {
  const runId = 'run-replay-cancelled';
  const body = [
    sseFrame('run.suspended', { batchId: 'sb-1', turnIndex: 0 }, { journalCursor: 1, deliveryMode: 'REPLAY' }),
    sseFrame('run.cancelled', { state: 'CANCELLED', reason: 'operator cancelled' }, { journalCursor: 2, deliveryMode: 'REPLAY' }),
    sseFrame('run.completed', { result: { state: 'COMPLETED' } }, { journalCursor: 3, deliveryMode: 'REPLAY' }),
  ].join('');
  const seen: string[] = [];
  let suspendedCalls = 0;

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onSuspended: () => { suspendedCalls += 1; },
      onEvent: (eventName) => {
        seen.push(eventName);
        // Deliberately return true to verify sse.ts recognizes run.cancelled as terminal itself.
        return true;
      },
    });
    assert.equal(outcome, 'terminal');
    assert.equal(suspendedCalls, 0);
    assert.deepEqual(seen, ['run.suspended', 'run.cancelled']);
    assert.equal(getRunStreamEpoch(runId), null);
  });
});

test('LIVE run.cancelled closes stream as terminal and forgets epoch', async () => {
  const runId = 'run-live-cancelled';
  const body = [
    sseFrame('run.cancelled', { state: 'CANCELLED', reason: 'operator cancelled' }, { journalCursor: 2, liveSequence: 4, deliveryMode: 'LIVE' }),
    sseFrame('message.delta', { deltaType: 'text_delta', delta: 'late' }, { journalCursor: 3, liveSequence: 5, deliveryMode: 'LIVE' }),
  ].join('');
  const seen: string[] = [];

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onEvent: (eventName) => {
        seen.push(eventName);
        return true;
      },
    });
    assert.equal(outcome, 'terminal');
    assert.deepEqual(seen, ['run.cancelled']);
    assert.equal(getRunStreamEpoch(runId), null);
  });
});

test('LIVE tool.outcome_unknown stays open past sibling tool.execution_end and parks only on run.outcome_unknown', async () => {
  const runId = 'run-live-authoritative-unknown';
  const body = [
    sseFrame('tool.outcome_unknown', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-a', toolName: 'refund_order', executionKey: 'ek-a', reason: 'timeout' }, { journalCursor: 1, liveSequence: 1, deliveryMode: 'LIVE' }),
    sseFrame('tool.execution_end', { toolCallId: 'tc-b', toolName: 'notify_ops', executionKey: 'ek-b', result: { content: [{ type: 'text', text: 'sent' }], isError: false, durationMs: 25 } }, { journalCursor: 2, liveSequence: 2, deliveryMode: 'LIVE' }),
    sseFrame('run.outcome_unknown', { batchId: 'sb-1', toolCallIds: ['tc-a'], reason: 'awaiting reconciliation' }, { journalCursor: 3, liveSequence: 3, deliveryMode: 'LIVE' }),
    sseFrame('run.completed', { result: { state: 'COMPLETED' } }, { journalCursor: 4, liveSequence: 4, deliveryMode: 'LIVE' }),
  ].join('');
  const seen: string[] = [];
  const unknownPayloads: Array<Record<string, unknown>> = [];

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onOutcomeUnknown: (event) => { unknownPayloads.push(event); },
      onEvent: (eventName) => {
        seen.push(eventName);
        return true;
      },
    });
    assert.equal(outcome, 'outcome-unknown');
    assert.deepEqual(seen, ['tool.outcome_unknown', 'tool.execution_end', 'run.outcome_unknown']);
    assert.equal(unknownPayloads.length, 1);
    assert.equal(unknownPayloads[0].type, 'run.outcome_unknown');
    assert.equal(unknownPayloads[0].state, 'OUTCOME_UNKNOWN');
    assert.equal(unknownPayloads[0].batchId, 'sb-1');
    assert.deepEqual(unknownPayloads[0].toolCallIds, ['tc-a']);
    forgetRunStreamEpoch(runId);
  });
});

test('REPLAY tool.outcome_unknown followed by sibling tool.execution_end and EOF returns eof without parking', async () => {
  const runId = 'run-replay-unknown-sibling-end';
  const body = [
    sseFrame('tool.outcome_unknown', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-a', toolName: 'refund_order', executionKey: 'ek-a', reason: 'timeout' }, { journalCursor: 1, deliveryMode: 'REPLAY' }),
    sseFrame('tool.execution_end', { toolCallId: 'tc-b', toolName: 'notify_ops', executionKey: 'ek-b', result: { content: [{ type: 'text', text: 'sent' }], isError: false, durationMs: 25 } }, { journalCursor: 2, deliveryMode: 'REPLAY' }),
  ].join('');
  const seen: string[] = [];
  let unknownCalls = 0;

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onOutcomeUnknown: () => { unknownCalls += 1; },
      onEvent: (eventName) => {
        seen.push(eventName);
        return true;
      },
    });
    assert.equal(outcome, 'eof');
    assert.equal(unknownCalls, 0);
    assert.deepEqual(seen, ['tool.outcome_unknown', 'tool.execution_end']);
    forgetRunStreamEpoch(runId);
  });
});

test('REPLAY tool.outcome_unknown followed immediately by EOF without run.outcome_unknown returns eof', async () => {
  const runId = 'run-replay-unknown-only-eof';
  const body = sseFrame(
    'tool.outcome_unknown',
    { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-only', toolName: 'refund_order', executionKey: 'ek-only', reason: 'timeout' },
    { journalCursor: 1, deliveryMode: 'REPLAY' },
  );
  let unknownCalls = 0;

  await withMockSse(body, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onOutcomeUnknown: () => { unknownCalls += 1; },
      onEvent: () => true,
    });
    assert.equal(outcome, 'eof');
    assert.equal(unknownCalls, 0);
    forgetRunStreamEpoch(runId);
  });
});

test('REPLAY run.outcome_unknown tracks toolCallIds so partial resolution keeps outcome-unknown wait until all resolve', async () => {
  const partialRunId = 'run-replay-run-unknown-partial';
  const partialBody = [
    sseFrame('run.outcome_unknown', { batchId: 'sb-1', toolCallIds: ['tc-1', 'tc-2'], reason: 'awaiting reconciliation' }, { journalCursor: 10, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_resolved', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-1', disposition: 'CONFIRM_SUCCEEDED', actor: 'ops', reason: 'verified' }, { journalCursor: 11, deliveryMode: 'REPLAY' }),
  ].join('');
  let partialUnknownCalls = 0;

  await withMockSse(partialBody, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId: partialRunId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onOutcomeUnknown: () => { partialUnknownCalls += 1; },
      onEvent: () => true,
    });
    assert.equal(outcome, 'outcome-unknown');
    assert.equal(partialUnknownCalls, 1);
    forgetRunStreamEpoch(partialRunId);
  });

  const resolvedRunId = 'run-replay-run-unknown-all-resolved';
  const resolvedBody = [
    sseFrame('run.outcome_unknown', { batchId: 'sb-1', toolCallIds: ['tc-1', 'tc-2'], reason: 'awaiting reconciliation' }, { journalCursor: 10, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_resolved', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-1', disposition: 'CONFIRM_SUCCEEDED', actor: 'ops', reason: 'verified' }, { journalCursor: 11, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_resolved', { batchId: 'sb-1', callIndex: 1, toolCallId: 'tc-2', disposition: 'CONFIRM_FAILED', actor: 'ops', reason: 'confirmed absent' }, { journalCursor: 12, deliveryMode: 'REPLAY' }),
  ].join('');
  let resolvedUnknownCalls = 0;

  await withMockSse(resolvedBody, async () => {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId: resolvedRunId,
      afterSequence: 0,
      streamEpoch: '1',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: () => undefined,
      onOutcomeUnknown: () => { resolvedUnknownCalls += 1; },
      onEvent: () => true,
    });
    assert.equal(outcome, 'eof');
    assert.equal(resolvedUnknownCalls, 0);
    forgetRunStreamEpoch(resolvedRunId);
  });
});
