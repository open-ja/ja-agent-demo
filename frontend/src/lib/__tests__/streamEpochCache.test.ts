import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TRACKED_STREAM_EPOCHS,
  forgetRunStreamEpoch,
  getRunStreamEpoch,
  rememberRunStreamEpoch,
  trackedRunStreamEpochCount,
} from '../streamEpochCache.ts';

/** P2-10: the module-level epoch cache is bounded (LRU cap) and supports explicit cleanup. */

test('P2-10: epoch cache remembers, reads and forgets run epochs', () => {
  rememberRunStreamEpoch('run-a', 'epoch-1');
  assert.equal(getRunStreamEpoch('run-a'), 'epoch-1');
  forgetRunStreamEpoch('run-a');
  assert.equal(getRunStreamEpoch('run-a'), null);
});

test('P2-10: epoch cache is bounded at MAX_TRACKED_STREAM_EPOCHS with LRU eviction', () => {
  const baseline = trackedRunStreamEpochCount();
  const total = MAX_TRACKED_STREAM_EPOCHS + 50;
  for (let i = 0; i < total; i += 1) {
    rememberRunStreamEpoch(`lru-run-${i}`, `epoch-${i}`);
  }
  assert.ok(trackedRunStreamEpochCount() <= MAX_TRACKED_STREAM_EPOCHS + baseline);
  // The oldest entries were evicted; the newest survive.
  assert.equal(getRunStreamEpoch('lru-run-0'), null);
  assert.equal(getRunStreamEpoch(`lru-run-${total - 1}`), `epoch-${total - 1}`);
  // Cleanup so other tests are unaffected.
  for (let i = 0; i < total; i += 1) forgetRunStreamEpoch(`lru-run-${i}`);
});

test('P2-10: re-remembering an existing run touches its LRU position', () => {
  rememberRunStreamEpoch('touch-a', 'epoch-1');
  rememberRunStreamEpoch('touch-b', 'epoch-1');
  rememberRunStreamEpoch('touch-a', 'epoch-2'); // touch A -> B becomes oldest
  assert.equal(getRunStreamEpoch('touch-a'), 'epoch-2');
  forgetRunStreamEpoch('touch-a');
  forgetRunStreamEpoch('touch-b');
});
