import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consumeRunEvents } from '../sse.ts';
import { forgetRunStreamEpoch } from '../streamEpochCache.ts';

/**
 * P1-03: exercises the REAL fetch-event-source payload handler. The mismatched frame carries
 * sequence 6; after the epoch callback zeroes the cursor, that frame must not call onSequence
 * (which would write 6 back) or onEvent before the manager reconnects from zero.
 */
test('P1-03: payload epoch mismatch returns before the same frame can overwrite the zeroed cursor', async () => {
  const runtime = globalThis as { window?: unknown; document?: unknown; fetch?: unknown };
  const previous = { window: runtime.window, document: runtime.document, fetch: runtime.fetch };
  const runId = 'run-payload-epoch-reset';
  const sequences: number[] = [];
  const events: string[] = [];
  let cursor = 5;

  runtime.window = globalThis;
  runtime.document = { addEventListener: () => undefined, removeEventListener: () => undefined, hidden: false };
  runtime.fetch = async () => new Response(
    'data: {"sequence":6,"streamEpoch":"epoch-new","type":"message.delta","deltaType":"text_delta","delta":"stale"}\n\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );

  try {
    const outcome = await consumeRunEvents({
      sessionId: 'sess-1',
      runId,
      afterSequence: 5,
      streamEpoch: 'epoch-old',
      signal: new AbortController().signal,
      onOpen: () => undefined,
      onSequence: (sequence) => {
        sequences.push(sequence);
        cursor = sequence;
      },
      onEvent: (eventName) => {
        events.push(eventName);
      },
      onEpochChange: (newEpoch) => {
        assert.equal(newEpoch, 'epoch-new');
        cursor = 0;
      },
      onEpochDiscovered: () => {
        cursor = 0;
      },
    });

    assert.equal(outcome, 'epoch-reset');
    assert.deepEqual(sequences, [], 'the mismatching frame must not reach onSequence');
    assert.deepEqual(events, [], 'the mismatching frame must not reach onEvent');
    assert.equal(cursor, 0, 'the zeroed reconnect cursor must remain zero');
  } finally {
    forgetRunStreamEpoch(runId);
    if (previous.window === undefined) delete runtime.window; else runtime.window = previous.window;
    if (previous.document === undefined) delete runtime.document; else runtime.document = previous.document;
    if (previous.fetch === undefined) delete runtime.fetch; else runtime.fetch = previous.fetch;
  }
});
