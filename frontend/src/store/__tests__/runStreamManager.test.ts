import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RunStreamManager } from '../runStreamManager.ts';
import type { RunStreamCallbacks, RunStreamDependencies } from '../runStreamManager.ts';
import type { ConsumeOptions, RunStreamOutcome } from '../../lib/sse.ts';
import type { AgentStreamEvent, ConnectionState } from '../../types.ts';

interface PendingStream {
  options: ConsumeOptions;
  resolve: (outcome: RunStreamOutcome) => void;
  reject: (error: unknown) => void;
}

interface ConnectionRecord {
  sessionId: string;
  runId: string;
  state: ConnectionState;
}

interface Harness {
  manager: RunStreamManager;
  streams: PendingStream[];
  connections: ConnectionRecord[];
  events: Array<{ sessionId: string; runId: string; eventName: string }>;
  terminals: Array<{ sessionId: string; runId: string; eventName: string }>;
  suspended: Array<{ sessionId: string; runId: string }>;
  paused: Array<{ sessionId: string; runId: string }>;
  outcomeUnknowns: Array<{ sessionId: string; runId: string }>;
  epochChanges: Array<{ sessionId: string; runId: string; epoch: string }>;
  unrecoverable: unknown[];
  waitCalls: number;
}

function createHarness(): Harness {
  const streams: PendingStream[] = [];
  const connections: ConnectionRecord[] = [];
  const events: Harness['events'] = [];
  const terminals: Harness['terminals'] = [];
  const suspended: Harness['suspended'] = [];
  const paused: Harness['paused'] = [];
  const outcomeUnknowns: Harness['outcomeUnknowns'] = [];
  const epochChanges: Harness['epochChanges'] = [];
  const unrecoverable: unknown[] = [];
  const harness: Harness = {
    manager: null as unknown as RunStreamManager,
    streams,
    connections,
    events,
    terminals,
    suspended,
    paused,
    outcomeUnknowns,
    epochChanges,
    unrecoverable,
    waitCalls: 0,
  };

  const callbacks: RunStreamCallbacks = {
    onConnection: (sessionId, runId, state) => connections.push({ sessionId, runId, state }),
    onEvent: (sessionId, runId, eventName) => events.push({ sessionId, runId, eventName }),
    onTerminal: (info, eventName) => terminals.push({ sessionId: info.sessionId, runId: info.runId, eventName }),
    onDisconnect: () => undefined,
    onReconnected: () => undefined,
    onUnrecoverable: (_info, error) => unrecoverable.push(error),
    onSuspended: (sessionId, runId) => suspended.push({ sessionId, runId }),
    onPaused: (sessionId, runId) => paused.push({ sessionId, runId }),
    onOutcomeUnknown: (sessionId, runId) => outcomeUnknowns.push({ sessionId, runId }),
    onEpochChange: (info, epoch) => epochChanges.push({ sessionId: info.sessionId, runId: info.runId, epoch }),
  };
  const dependencies: RunStreamDependencies = {
    consumeRunEvents: (options) => new Promise<RunStreamOutcome>((resolve, reject) => {
      options.onOpen();
      streams.push({ options, resolve, reject });
    }),
    waitForReconnect: async () => {
      harness.waitCalls += 1;
      return true;
    },
  };
  harness.manager = new RunStreamManager(callbacks, dependencies);
  return harness;
}

async function flush(times = 5): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** Delivers one SSE frame in order and resolves terminal outcomes like the real consumer. */
function emit(
  stream: PendingStream,
  eventName: string,
  event: AgentStreamEvent,
): boolean | void {
  if (typeof event.sequence === 'number') stream.options.onSequence(event.sequence);
  const result = stream.options.onEvent(eventName, { type: eventName, ...event });
  if (result === false) stream.resolve('terminal');
  return result;
}

test('run.suspended closes SSE without reconnecting and keeps the cursor for same-epoch resume', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-1', { streamEpoch: 'epoch-1' });
  await flush();

  assert.equal(harness.streams.length, 1);
  const stream = harness.streams[0];
  assert.equal(stream.options.runId, 'run-1');
  assert.equal(stream.options.afterSequence, 0);
  assert.equal(stream.options.streamEpoch, 'epoch-1');

  emit(stream, 'suspension.opened', { sequence: 1, streamEpoch: 'epoch-1' });
  assert.equal(emit(stream, 'run.suspended', { sequence: 2, streamEpoch: 'epoch-1' }), true);
  stream.resolve('suspended');
  await flush(8);

  assert.deepEqual(harness.suspended, [{ sessionId: 'sess-1', runId: 'run-1' }]);
  assert.equal(harness.terminals.length, 0);
  assert.equal(harness.unrecoverable.length, 0);
  assert.equal(harness.streams.length, 1);
  assert.equal(harness.waitCalls, 0);
  assert.equal(harness.connections.at(-1)?.state, 'closed');
  assert.equal(harness.connections.some((item) => item.state === 'reconnecting'), false);

  // Auto-ensure while suspended must not reopen the paused stream and create a refresh loop.
  harness.manager.ensure('sess-1', 'run-1');
  await flush();
  assert.equal(harness.streams.length, 1);
  assert.equal(harness.suspended.length, 1);

  // Approval resume restarts SSE on the same runId from the persisted cursor in the same epoch.
  harness.manager.resume('sess-1', 'run-1', 'epoch-1');
  await flush();
  assert.equal(harness.streams.length, 2);
  const resumed = harness.streams[1];
  assert.equal(resumed.options.runId, 'run-1');
  assert.equal(resumed.options.afterSequence, 2);
  assert.equal(resumed.options.streamEpoch, 'epoch-1');
  assert.equal(harness.epochChanges.length, 0);
});

test('suspended outcome directly from consumeRunEvents closes and notifies exactly once', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-2', 'run-2', { streamEpoch: 'epoch-1' });
  await flush();

  harness.streams[0].resolve('suspended');
  await flush(8);

  assert.deepEqual(harness.suspended, [{ sessionId: 'sess-2', runId: 'run-2' }]);
  assert.equal(harness.terminals.length, 0);
  assert.equal(harness.waitCalls, 0);
  assert.equal(harness.streams.length, 1);
  assert.equal(harness.connections.at(-1)?.state, 'closed');
});

test('epoch change notifies the store and resets the cursor; a new epoch resumes from zero', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-1', { streamEpoch: 'epoch-1' });
  await flush();
  const first = harness.streams[0];

  emit(first, 'suspension.opened', { sequence: 5, streamEpoch: 'epoch-1' });
  assert.equal(harness.epochChanges.length, 0);

  // Server restarted: the epoch advances and sequences begin again from 1.
  first.options.onEpochChange?.('epoch-2');
  emit(first, 'message.start', { sequence: 1, streamEpoch: 'epoch-2', messageType: 'assistant' });
  assert.deepEqual(harness.epochChanges, [{ sessionId: 'sess-1', runId: 'run-1', epoch: 'epoch-2' }]);

  emit(first, 'run.suspended', { sequence: 2, streamEpoch: 'epoch-2' });
  first.resolve('suspended');
  await flush(8);
  assert.equal(harness.streams.length, 1);

  // Approval resume after another server epoch restarts the same runId with afterSequence=0.
  harness.manager.resume('sess-1', 'run-1', 'epoch-3');
  await flush();
  assert.equal(harness.streams.length, 2);
  const resumed = harness.streams[1];
  assert.equal(resumed.options.runId, 'run-1');
  assert.equal(resumed.options.streamEpoch, 'epoch-3');
  assert.equal(resumed.options.afterSequence, 0);
  assert.deepEqual(harness.epochChanges.at(-1), { sessionId: 'sess-1', runId: 'run-1', epoch: 'epoch-3' });
});

test('P1-03: epoch-reset outcome reconnects immediately from sequence 0 under the new epoch', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-1', { streamEpoch: 'epoch-1' });
  await flush();
  const first = harness.streams[0];
  first.options.onSequence(7); // cursor advanced under the old epoch

  // The SSE layer discovered the mismatch on a request opened with afterSequence=7: it
  // notifies the manager, aborts the stale request and resolves 'epoch-reset'.
  first.options.onEpochChange?.('epoch-2');
  first.options.onEpochDiscovered?.('epoch-2', 'epoch-1');
  first.resolve('epoch-reset');
  await flush(8);

  assert.equal(harness.streams.length, 2);
  const reconnected = harness.streams[1];
  assert.equal(reconnected.options.afterSequence, 0);
  assert.equal(reconnected.options.streamEpoch, 'epoch-2');
  assert.deepEqual(harness.epochChanges, [{ sessionId: 'sess-1', runId: 'run-1', epoch: 'epoch-2' }]);
  assert.equal(harness.waitCalls, 0); // no backoff before the from-zero reconnect
});

test('P1-03: ensure() with a mismatched epoch aborts the live request and recreates from zero', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-1', { streamEpoch: 'epoch-1' });
  await flush();
  harness.streams[0].options.onSequence(4);

  harness.manager.ensure('sess-1', 'run-1', { streamEpoch: 'epoch-2' });
  await flush(8);

  assert.equal(harness.streams.length, 2);
  assert.equal(harness.streams[1].options.afterSequence, 0);
  assert.equal(harness.streams[1].options.streamEpoch, 'epoch-2');
  assert.deepEqual(harness.epochChanges.at(-1), { sessionId: 'sess-1', runId: 'run-1', epoch: 'epoch-2' });
});

test('P2-10: cursor eviction removes persisted sessionStorage entries and stays bounded', async () => {
  // Minimal in-memory sessionStorage stub (node has no browser storage).
  const store = new Map<string, string>();
  const globalRef = globalThis as { sessionStorage?: unknown };
  const previous = globalRef.sessionStorage;
  globalRef.sessionStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  try {
    const harness = createHarness();
    for (let i = 0; i < 105; i += 1) {
      harness.manager.ensure(`sess-${i}`, `run-${i}`, { streamEpoch: 'epoch-1' });
      await flush(2);
      harness.streams[i]?.options.onSequence(1);
    }
    const cursorKeys = [...store.keys()].filter((key) => key.startsWith('ja-studio-cursor:'));
    assert.ok(cursorKeys.length <= 100, `expected bounded cursors, got ${cursorKeys.length}`);
    assert.equal(store.has('ja-studio-cursor:run-0'), false); // evicted LRU entry purged
    assert.equal(store.has('ja-studio-cursor:run-104'), true);
    harness.manager.abortAll();
    assert.equal([...store.keys()].filter((key) => key.startsWith('ja-studio-cursor:')).length, 0);
  } finally {
    if (previous === undefined) delete globalRef.sessionStorage;
    else globalRef.sessionStorage = previous;
  }
});

test('terminal event converges without reconnect and later ensure does not restart', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-1', { streamEpoch: 'epoch-1' });
  await flush();
  const stream = harness.streams[0];

  emit(stream, 'message.start', { sequence: 1, streamEpoch: 'epoch-1', messageType: 'assistant' });
  assert.equal(emit(stream, 'run.completed', { sequence: 2, streamEpoch: 'epoch-1', state: 'COMPLETED' }), false);
  await flush(8);

  assert.deepEqual(harness.terminals, [{ sessionId: 'sess-1', runId: 'run-1', eventName: 'run.completed' }]);
  assert.equal(harness.streams.length, 1);
  assert.equal(harness.waitCalls, 0);
  assert.equal(harness.unrecoverable.length, 0);
  assert.equal(harness.connections.at(-1)?.state, 'connected');
  assert.equal(harness.connections.some((item) => item.state === 'reconnecting'), false);

  harness.manager.ensure('sess-1', 'run-1');
  await flush();
  assert.equal(harness.streams.length, 1);
  assert.equal(harness.terminals.length, 1);
});

test('P1-17: live tool.outcome_unknown reconnects on disconnect and parks only on run.outcome_unknown', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-1', { streamEpoch: '1' });
  await flush();
  const firstStream = harness.streams[0];

  emit(firstStream, 'tool.outcome_unknown', {
    sequence: 1,
    streamEpoch: '1',
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-1',
  });
  firstStream.resolve('eof');
  await flush(8);

  // Per-tool unknown must NOT park the stream; disconnect schedules a normal reconnect.
  assert.deepEqual(harness.outcomeUnknowns, []);
  assert.equal(harness.waitCalls, 1);
  assert.equal(harness.streams.length, 2);
  assert.equal(harness.connections.some((item) => item.state === 'reconnecting'), true);

  const secondStream = harness.streams[1];
  emit(secondStream, 'run.outcome_unknown', {
    sequence: 2,
    streamEpoch: '1',
    batchId: 'sb-1',
    toolCallIds: ['tc-1'],
  });
  secondStream.resolve('outcome-unknown');
  await flush(8);

  assert.deepEqual(harness.outcomeUnknowns, [{ sessionId: 'sess-1', runId: 'run-1' }]);
  assert.equal(harness.waitCalls, 1);
  assert.equal(harness.streams.length, 2);
  assert.equal(harness.connections.at(-1)?.state, 'closed');
});

test('REPLAY run.suspended and tool.outcome_unknown do not park the stream before subsequent completion', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-replay-1', { streamEpoch: '1' });
  await flush();
  const stream = harness.streams[0];

  assert.equal(emit(stream, 'run.suspended', {
    deliveryMode: 'REPLAY',
    cursor: '1:1:0',
    journalCursor: 1,
    liveSequence: 0,
    streamEpoch: '1',
    batchId: 'sb-1',
  }), true);
  assert.equal(emit(stream, 'run.resumed', {
    deliveryMode: 'REPLAY',
    cursor: '2:1:0',
    journalCursor: 2,
    liveSequence: 0,
    streamEpoch: '1',
  }), true);
  assert.equal(emit(stream, 'tool.outcome_unknown', {
    deliveryMode: 'REPLAY',
    cursor: '3:1:0',
    journalCursor: 3,
    liveSequence: 0,
    streamEpoch: '1',
    batchId: 'sb-2',
    callIndex: 0,
    toolCallId: 'tc-1',
  }), true);
  assert.equal(emit(stream, 'tool.outcome_resolved', {
    deliveryMode: 'REPLAY',
    cursor: '4:1:0',
    journalCursor: 4,
    liveSequence: 0,
    streamEpoch: '1',
    batchId: 'sb-2',
    callIndex: 0,
    toolCallId: 'tc-1',
    disposition: 'CONFIRM_SUCCEEDED',
  }), true);
  assert.equal(emit(stream, 'run.completed', {
    deliveryMode: 'REPLAY',
    cursor: '5:1:0',
    journalCursor: 5,
    liveSequence: 0,
    streamEpoch: '1',
    state: 'COMPLETED',
  }), false);
  await flush(8);

  assert.equal(harness.suspended.length, 0);
  assert.equal(harness.outcomeUnknowns.length, 0);
  assert.deepEqual(harness.terminals, [{ sessionId: 'sess-1', runId: 'run-replay-1', eventName: 'run.completed' }]);
  assert.equal(harness.streams.length, 1);
});

test('LIVE run.suspended still parks the stream cleanly without reconnecting', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-live-1', { streamEpoch: '1' });
  await flush();
  const stream = harness.streams[0];

  assert.equal(emit(stream, 'run.suspended', {
    deliveryMode: 'LIVE',
    cursor: '2:1:5',
    journalCursor: 2,
    liveSequence: 5,
    sequence: 5,
    streamEpoch: '1',
    batchId: 'sb-live',
  }), true);
  stream.resolve('suspended');
  await flush(8);

  assert.deepEqual(harness.suspended, [{ sessionId: 'sess-1', runId: 'run-live-1' }]);
  assert.equal(harness.terminals.length, 0);
  assert.equal(harness.waitCalls, 0);
  assert.equal(harness.connections.at(-1)?.state, 'closed');
});

test('LIVE run.paused parks SSE without reconnecting and resumes from persisted cursor', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-pause-1', { streamEpoch: '1' });
  await flush();
  const stream = harness.streams[0];

  emit(stream, 'message.start', { sequence: 1, streamEpoch: '1', deliveryMode: 'LIVE' });
  assert.equal(emit(stream, 'run.paused', {
    deliveryMode: 'LIVE',
    cursor: '2:1:2',
    journalCursor: 2,
    liveSequence: 2,
    sequence: 2,
    streamEpoch: '1',
    reason: 'operator paused',
  }), true);
  stream.resolve('paused');
  await flush(8);

  assert.deepEqual(harness.paused, [{ sessionId: 'sess-1', runId: 'run-pause-1' }]);
  assert.equal(harness.suspended.length, 0);
  assert.equal(harness.terminals.length, 0);
  assert.equal(harness.waitCalls, 0);
  assert.equal(harness.connections.at(-1)?.state, 'closed');
  assert.equal(harness.connections.some((item) => item.state === 'reconnecting'), false);

  // ensure() while paused must not reopen SSE.
  harness.manager.ensure('sess-1', 'run-pause-1');
  await flush();
  assert.equal(harness.streams.length, 1);

  // resume() restarts SSE cleanly from persisted cursor.
  harness.manager.resume('sess-1', 'run-pause-1', '1');
  await flush();
  assert.equal(harness.streams.length, 2);
  assert.equal(harness.streams[1].options.afterSequence, 2);
  assert.equal(harness.streams[1].options.streamEpoch, '1');
});

test('REPLAY run.paused followed by run.resumed keeps reading through completion', async () => {
  const harness = createHarness();
  harness.manager.ensure('sess-1', 'run-replay-pause', { streamEpoch: '1' });
  await flush();
  const stream = harness.streams[0];

  assert.equal(emit(stream, 'run.paused', {
    deliveryMode: 'REPLAY',
    cursor: '1:1:0',
    journalCursor: 1,
    liveSequence: 0,
    streamEpoch: '1',
  }), true);
  assert.equal(emit(stream, 'run.resumed', {
    deliveryMode: 'REPLAY',
    cursor: '2:1:0',
    journalCursor: 2,
    liveSequence: 0,
    streamEpoch: '1',
  }), true);
  assert.equal(emit(stream, 'run.completed', {
    deliveryMode: 'REPLAY',
    cursor: '3:1:0',
    journalCursor: 3,
    liveSequence: 0,
    streamEpoch: '1',
    state: 'COMPLETED',
  }), false);
  await flush(8);

  assert.equal(harness.paused.length, 0);
  assert.deepEqual(harness.terminals, [{ sessionId: 'sess-1', runId: 'run-replay-pause', eventName: 'run.completed' }]);
  assert.equal(harness.streams.length, 1);
});
