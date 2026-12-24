/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  delegationDisabledReason,
  hasAuthoritativeEligibleParentRunId,
  isEligibleParentRunState,
  resolveDelegationParentOrSnapshot,
  resolveDelegationParentRunId,
  resolveEligibleParentForDetailUpdate,
  resolveOptimisticEligibleParentRunId,
} from '../eligibleParentRun.ts';
import type { ChildRun, SessionDetail } from '../../types.ts';

/**
 * 10.5/P1-04 + DEMO-FRONTEND-R3 Fix 1: Manual delegation parent-run resolution tests.
 *
 * These import DIRECTLY from the production module `eligibleParentRun.ts` — zero duplicated
 * logic. The backend-provided `eligibleParentRunId` is the ONLY authoritative source; never
 * infer from `children[last]`.
 *
 * @author kongweiguang
 */

function makeDetail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    sessionId: 'sess-1',
    title: 'Test',
    version: 1,
    tipEntryId: null,
    activeRunId: null,
    messages: [],
    children: [],
    ...overrides,
  };
}

function makeChild(overrides: Partial<ChildRun> = {}): ChildRun {
  return {
    childSessionId: 'child-sess',
    childRunId: 'child-run',
    parentSessionId: 'sess-1',
    parentRunId: 'run-old',
    title: 'child',
    state: 'COMPLETED',
    turns: 1,
    durationMillis: 0,
    createdAt: '2026-12-21T10:00:00Z',
    ...overrides,
  };
}

function makeMessage(overrides: Partial<SessionDetail['messages'][number]> = {}): SessionDetail['messages'][number] {
  return {
    entryId: 'm-1',
    parentId: null,
    type: 'message',
    role: 'user',
    text: 'hello',
    createdAt: '2026-12-21T10:00:00Z',
    ...overrides,
  };
}

// --- isEligibleParentRunState ---

test('Fix1: isEligibleParentRunState accepts only Ja 1.0.0 eligible parent states', () => {
  assert.equal(isEligibleParentRunState('COMPLETED'), true);
  assert.equal(isEligibleParentRunState('SUSPENDED'), true);
  assert.equal(isEligibleParentRunState('RUNNING'), true);
  assert.equal(isEligibleParentRunState('ACCEPTED'), true);
  assert.equal(isEligibleParentRunState('RESUME_REQUESTED'), true);
});

test('Fix1: isEligibleParentRunState rejects failed, cancellation, and unknown states', () => {
  assert.equal(isEligibleParentRunState('FAILED'), false);
  assert.equal(isEligibleParentRunState('INTERRUPTED'), false);
  assert.equal(isEligibleParentRunState('CANCELLED'), false);
  assert.equal(isEligibleParentRunState('CANCEL_REQUESTED'), false);
  assert.equal(isEligibleParentRunState('UNKNOWN_STATE'), false);
  assert.equal(isEligibleParentRunState(''), false);
  assert.equal(isEligibleParentRunState(null), false);
  assert.equal(isEligibleParentRunState(undefined), false);
});

// --- resolveOptimisticEligibleParentRunId ---

test('Fix1: resolveOptimisticEligibleParentRunId adopts candidate for active/suspended states', () => {
  assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-new', 'ACCEPTED'), 'run-new');
  assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-new', 'RUNNING'), 'run-new');
  assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-new', 'SUSPENDED'), 'run-new');
  // Replaces an older eligible parent with a newer active run.
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', 'run-new', 'RUNNING'), 'run-new');
});

test('Fix1: resolveOptimisticEligibleParentRunId preserves currentEligible for CANCEL_REQUESTED', () => {
  // The operation lookup returned a durable run already in CANCEL_REQUESTED — must NOT clobber
  // the authoritative eligibleParentRunId (which may be an older eligible parent or null).
  assert.equal(resolveOptimisticEligibleParentRunId('run-old-eligible', 'run-cancelling', 'CANCEL_REQUESTED'), 'run-old-eligible');
  assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-cancelling', 'CANCEL_REQUESTED'), null);
});

test('Fix1: resolveOptimisticEligibleParentRunId preserves currentEligible for CANCELLED', () => {
  assert.equal(resolveOptimisticEligibleParentRunId('run-old-eligible', 'run-cancelled', 'CANCELLED'), 'run-old-eligible');
  assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-cancelled', 'CANCELLED'), null);
});

test('Fix1: resolveOptimisticEligibleParentRunId preserves currentEligible for terminal states', () => {
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', 'run-done', 'COMPLETED'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', 'run-failed', 'FAILED'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', 'run-int', 'INTERRUPTED'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-done', 'COMPLETED'), null);
});

test('Fix1: resolveOptimisticEligibleParentRunId preserves currentEligible for unknown/missing state', () => {
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', 'run-new', 'SOME_FUTURE_STATE'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', 'run-new', null), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', 'run-new', undefined), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-new', ''), null);
});

test('Fix1: resolveOptimisticEligibleParentRunId handles blank candidateRunId', () => {
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', '', 'RUNNING'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', '   ', 'RUNNING'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', null, 'RUNNING'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId('run-old', undefined, 'RUNNING'), 'run-old');
  assert.equal(resolveOptimisticEligibleParentRunId(null, null, 'RUNNING'), null);
});

// --- resolveDelegationParentRunId / delegationDisabledReason (existing 10.5 tests) ---

test('Ja 1.0.0: explicit eligibleParentRunId null blocks stale snapshot fallback', () => {
  const detail = makeDetail({ eligibleParentRunId: null });
  assert.equal(hasAuthoritativeEligibleParentRunId(detail), true);
  assert.equal(resolveDelegationParentOrSnapshot(detail, 'run-stale'), null);
  assert.equal(resolveDelegationParentOrSnapshot(makeDetail(), 'run-snapshot'), 'run-snapshot');
});

test('10.5: uses eligibleParentRunId when present (after ANY completed chat)', () => {
  const detail = makeDetail({ eligibleParentRunId: 'run-latest' });
  assert.equal(resolveDelegationParentRunId(detail), 'run-latest');
  assert.equal(delegationDisabledReason(detail), null);
});

test('10.5: trims whitespace-only eligibleParentRunId to null', () => {
  const detail = makeDetail({ eligibleParentRunId: '   ' });
  assert.equal(resolveDelegationParentRunId(detail), null);
});

test('10.5: NEVER infers parent from children[last] when eligibleParentRunId is absent', () => {
  const detail = makeDetail({
    eligibleParentRunId: null,
    children: [
      makeChild({ childRunId: 'c1', parentRunId: 'run-stale-1' }),
      makeChild({ childRunId: 'c2', parentRunId: 'run-stale-2' }),
    ],
  });
  assert.equal(resolveDelegationParentRunId(detail), null);
});

test('10.5: eligibleParentRunId takes priority over children[last].parentRunId', () => {
  const detail = makeDetail({
    eligibleParentRunId: 'run-new',
    children: [makeChild({ childRunId: 'c1', parentRunId: 'run-old' })],
  });
  assert.equal(resolveDelegationParentRunId(detail), 'run-new');
});

test('10.5: session with zero runs and zero messages → "请先发起至少一次对话"', () => {
  const detail = makeDetail({ eligibleParentRunId: null, children: [], messages: [], hasRuns: false });
  assert.equal(resolveDelegationParentRunId(detail), null);
  assert.equal(delegationDisabledReason(detail), '请先发起至少一次对话后再委派子任务');
});

test('10.5: undefined detail → "请先发起至少一次对话"', () => {
  assert.equal(resolveDelegationParentRunId(undefined), null);
  assert.equal(delegationDisabledReason(undefined), '请先发起至少一次对话后再委派子任务');
  assert.equal(delegationDisabledReason(null), '请先发起至少一次对话后再委派子任务');
});

test('Fix1: hasRuns:true with 0 messages → cancelled-run tooltip (NOT empty-session)', () => {
  // An immediately-cancelled run with zero messages must show the cancelled-run explanation,
  // not the misleading "please start a conversation first" message.
  const detail = makeDetail({
    eligibleParentRunId: null,
    messages: [],
    children: [],
    nodeCount: 0,
    hasRuns: true,
  });
  assert.equal(resolveDelegationParentRunId(detail), null);
  assert.equal(
    delegationDisabledReason(detail),
    '当前会话没有可委派的有效运行（失败或已取消的运行不可作为父任务）',
  );
});

test('Fix1: hasRuns:false with messages → empty-session tooltip (hasRuns is authoritative)', () => {
  // hasRuns is the authoritative signal; message count must NOT override it.
  const detail = makeDetail({
    eligibleParentRunId: null,
    messages: [makeMessage()],
    hasRuns: false,
  });
  assert.equal(delegationDisabledReason(detail), '请先发起至少一次对话后再委派子任务');
});

test('Fix1: hasRuns:true with messages → cancelled-run tooltip', () => {
  const detail = makeDetail({
    eligibleParentRunId: null,
    messages: [makeMessage()],
    children: [],
    hasRuns: true,
  });
  assert.equal(resolveDelegationParentRunId(detail), null);
  assert.equal(
    delegationDisabledReason(detail),
    '当前会话没有可委派的有效运行（失败或已取消的运行不可作为父任务）',
  );
});

test('Fix1: hasRuns absent (undefined) with messages → empty-session tooltip (backward compat)', () => {
  // Older backends that don't send hasRuns fall back to the empty-session message.
  const detail = makeDetail({
    eligibleParentRunId: null,
    messages: [makeMessage()],
    children: [],
  });
  assert.equal(delegationDisabledReason(detail), '请先发起至少一次对话后再委派子任务');
});

test('10.5: session with nodeCount > 0 but no messages → cancelled-run tooltip (hasRuns:true)', () => {
  const detail = makeDetail({
    eligibleParentRunId: null,
    messages: [],
    nodeCount: 3,
    hasRuns: true,
  });
  assert.equal(
    delegationDisabledReason(detail),
    '当前会话没有可委派的有效运行（失败或已取消的运行不可作为父任务）',
  );
});

test('10.5: eligibleParentRunId works after ordinary chat with NO children', () => {
  const detail = makeDetail({
    eligibleParentRunId: 'run-completed',
    activeRunId: null,
    suspendedRunId: null,
    children: [],
  });
  assert.equal(resolveDelegationParentRunId(detail), 'run-completed');
  assert.equal(delegationDisabledReason(detail), null);
});

test('10.5: eligibleParentRunId works while a run is suspended (SUSPENDED)', () => {
  const detail = makeDetail({
    eligibleParentRunId: 'run-suspended',
    activeRunId: null,
    suspendedRunId: 'run-suspended',
    runState: 'SUSPENDED',
  });
  assert.equal(resolveDelegationParentRunId(detail), 'run-suspended');
  assert.equal(delegationDisabledReason(detail), null);
});

test('operation recovery rejects failed and cancellation states without overriding an explicit server null', () => {
  for (const state of ['FAILED', 'CANCELLED', 'CANCEL_REQUESTED']) {
    assert.equal(resolveOptimisticEligibleParentRunId(null, 'run-recovered', state), null);
    assert.equal(resolveOptimisticEligibleParentRunId('run-previous', 'run-recovered', state), 'run-previous');
  }

  const detail = makeDetail({ eligibleParentRunId: null, hasRuns: true });
  assert.equal(resolveDelegationParentOrSnapshot(detail, 'run-stale-snapshot'), null);
});

test('same-run adoption preserves authoritative eligibleParentRunId null', () => {
  const detail = makeDetail({
    activeRunId: 'run-same',
    latestRunId: 'run-same',
    eligibleParentRunId: null,
  });
  assert.equal(resolveEligibleParentForDetailUpdate(detail, 'run-same', 'RUNNING'), null);
});

test('a different run may receive an optimistic eligible parent after authoritative null', () => {
  const detail = makeDetail({ eligibleParentRunId: null });
  assert.equal(resolveEligibleParentForDetailUpdate(detail, 'run-new', 'RUNNING'), 'run-new');
});
