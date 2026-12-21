import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BatchDecisionLocks } from '../batchDecisionLock.ts';

/** P1-06: ownership-safe per-batch decision serialization (real production class). */

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

test('P1-06: tasks for the same batch key are serialized in order', async () => {
  const locks = new BatchDecisionLocks();
  const order: string[] = [];
  const gate = deferred();
  const a = locks.run('k', async () => {
    order.push('A-start');
    await gate.promise;
    order.push('A-end');
  });
  const b = locks.run('k', async () => { order.push('B'); });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(order, ['A-start']); // B must wait for A
  gate.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['A-start', 'A-end', 'B']);
  assert.equal(locks.size, 0); // both locks cleaned up after settlement
});

test('P1-06: finishing request A never deletes queued request B\'s lock (owner check)', async () => {
  const locks = new BatchDecisionLocks();
  const gateA = deferred();
  const gateB = deferred();
  const order: string[] = [];

  const a = locks.run('batch-1', async () => {
    order.push('A-start');
    await gateA.promise;
    order.push('A-end');
  });
  // B queues behind A and registers its own lock before A finishes.
  const b = locks.run('batch-1', async () => {
    order.push('B-start');
    await gateB.promise;
    order.push('B-end');
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(locks.has('batch-1'), true);

  gateA.resolve();
  await a;
  // A is done; B is now running and STILL holds the lock. A's finally must not have deleted it.
  assert.equal(locks.has('batch-1'), true);

  // C arrives while B is in flight: it must queue behind B, not run concurrently.
  const c = locks.run('batch-1', async () => { order.push('C'); });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(order, ['A-start', 'A-end', 'B-start']);

  gateB.resolve();
  await Promise.all([b, c]);
  assert.deepEqual(order, ['A-start', 'A-end', 'B-start', 'B-end', 'C']);
  assert.equal(locks.size, 0);
});

test('P1-06: different batch keys do not block each other', async () => {
  const locks = new BatchDecisionLocks();
  const order: string[] = [];
  const gate = deferred();
  const a = locks.run('batch-1', async () => { await gate.promise; order.push('A'); });
  const b = locks.run('batch-2', async () => { order.push('B'); });
  await b; // B completes even though A is still blocked
  assert.deepEqual(order, ['B']);
  gate.resolve();
  await a;
  assert.deepEqual(order, ['B', 'A']);
});

test('P1-06: a throwing task releases the lock so the next decision can proceed', async () => {
  const locks = new BatchDecisionLocks();
  await assert.rejects(locks.run('k', async () => { throw new Error('B0400'); }));
  assert.equal(locks.size, 0);
  const result = await locks.run('k', async () => 'ok');
  assert.equal(result, 'ok');
});
