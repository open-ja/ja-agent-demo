import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasNonTerminalChildRuns, isTerminalChildState, selectActiveParentRunId } from '../childRuns.ts';
import type { ChildRun } from '../../types.ts';

/** P2-06: active non-terminal parent selection for child-run polling (real helpers). */

function child(overrides: Partial<ChildRun> = {}): ChildRun {
  return {
    childSessionId: 'child-sess',
    childRunId: 'child-run',
    parentSessionId: 'sess-1',
    parentRunId: 'run-1',
    title: 'child',
    state: 'RUNNING',
    turns: 1,
    durationMillis: 0,
    createdAt: '2026-12-21T10:00:00Z',
    ...overrides,
  };
}

test('P2-06: terminal state detection covers all terminal spellings', () => {
  for (const state of ['COMPLETED', 'FAILED', 'CANCELLED', 'ABORTED', 'TERMINATED', 'completed']) {
    assert.equal(isTerminalChildState(state), true, state);
  }
  for (const state of ['RUNNING', 'WAITING_APPROVAL', 'PENDING', '', null, undefined]) {
    assert.equal(isTerminalChildState(state), false, String(state));
  }
});

test('P2-06: never selects children[0] when it belongs to a finished historical run', () => {
  const children = [
    child({ childRunId: 'old-child', parentRunId: 'run-old', state: 'COMPLETED' }),
    child({ childRunId: 'new-child', parentRunId: 'run-new', state: 'RUNNING' }),
  ];
  assert.equal(selectActiveParentRunId(children, null, null), 'run-new');
});

test('P2-06: prefers the suspended/active run when it owns non-terminal children', () => {
  const children = [
    child({ childRunId: 'c1', parentRunId: 'run-active', state: 'RUNNING' }),
    child({ childRunId: 'c2', parentRunId: 'run-other', state: 'RUNNING' }),
  ];
  assert.equal(selectActiveParentRunId(children, 'run-active', null), 'run-active');
  assert.equal(selectActiveParentRunId(children, 'run-active', 'run-other'), 'run-other');
});

test('P2-06: falls back to the latest run with non-terminal children', () => {
  const children = [
    child({ childRunId: 'c1', parentRunId: 'run-1', state: 'RUNNING' }),
    child({ childRunId: 'c2', parentRunId: 'run-2', state: 'WAITING_APPROVAL' }),
    child({ childRunId: 'c3', parentRunId: 'run-3', state: 'FAILED' }),
  ];
  assert.equal(selectActiveParentRunId(children, 'run-3', null), 'run-2');
});

test('P2-06: returns null when every child is terminal (polling stops)', () => {
  const children = [
    child({ parentRunId: 'run-1', state: 'COMPLETED' }),
    child({ parentRunId: 'run-2', state: 'FAILED' }),
  ];
  assert.equal(selectActiveParentRunId(children, 'run-1', null), null);
  assert.equal(hasNonTerminalChildRuns(children), false);
  assert.equal(hasNonTerminalChildRuns([child({ state: 'RUNNING' })]), true);
  assert.equal(hasNonTerminalChildRuns([]), false);
});
