import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchOperationKey } from '../operationRecovery.ts';
import type { OperationInfo } from '../../types.ts';

/** P1-08: production recovery must verify returned operationKey equality (real helper). */

function operation(operationKey: string): OperationInfo {
  return { operationKey, runId: 'run-1', state: 'RUNNING', streamEpoch: 'epoch-1' };
}

test('P1-08: adopts the operation when the returned key equals the submitted key', () => {
  const matched = matchOperationKey(operation('op-123'), 'op-123');
  assert.ok(matched);
  assert.equal(matched.runId, 'run-1');
});

test('P1-08: rejects a non-null operation whose key differs from the submitted key', () => {
  assert.equal(matchOperationKey(operation('op-OTHER'), 'op-123'), null);
});

test('P1-08: rejects null/undefined lookups (operation not accepted)', () => {
  assert.equal(matchOperationKey(null, 'op-123'), null);
  assert.equal(matchOperationKey(undefined, 'op-123'), null);
});

test('P1-08: key comparison is exact (case and whitespace sensitive)', () => {
  assert.equal(matchOperationKey(operation('OP-123'), 'op-123'), null);
  assert.equal(matchOperationKey(operation('op-123 '), 'op-123'), null);
});
