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

test('REPLAY parallel batch with partial outcome resolution still parks on EOF', async () => {
  const runId = 'run-replay-partial-unknown';
  const body = [
    sseFrame('tool.outcome_unknown', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-1', toolName: 'refund_order', executionKey: 'ek-1', reason: 'timeout' }, { journalCursor: 1, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_unknown', { batchId: 'sb-1', callIndex: 1, toolCallId: 'tc-2', toolName: 'charge_card', executionKey: 'ek-2', reason: 'timeout' }, { journalCursor: 2, deliveryMode: 'REPLAY' }),
    sseFrame('tool.outcome_resolved', { batchId: 'sb-1', callIndex: 0, toolCallId: 'tc-1', disposition: 'CONFIRM_SUCCEEDED', actor: 'ops', reason: 'verified' }, { journalCursor: 3, deliveryMode: 'REPLAY' }),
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
