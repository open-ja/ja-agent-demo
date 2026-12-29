/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../lib/api.ts';
import {
  isAdmissionOutcomeUnknownError,
  isApprovalExpiredError,
  isOutcomeUnknownError,
} from '../../lib/errorCodes.ts';
import {
  mergeChildRuns,
  listNonTerminalParentRunIds,
  replaceParentChildren,
  resolveWaitChildrenTarget,
} from '../../lib/childRuns.ts';
import { matchOperationKey } from '../../lib/operationRecovery.ts';
import { emptyStream, mergeMessages, reduceStreamEvent } from '../../lib/stream.ts';
import {
  DecisionOperationKeyCache,
  resolveEffectiveBatchRevision,
} from '../../lib/suspensionDecision.ts';
import {
  describeCancelOutcome,
  normalizeChildOutcome,
  normalizeCompactionResult,
  normalizeSessionDetail,
  normalizeSessionSummary,
} from '../../lib/wireNormalizers.ts';
import type {
  ChatMessage,
  ChildRun,
  ConnectionState,
  RunSnapshot,
  SuspensionBatch,
} from '../../types.ts';
import { BatchDecisionLocks } from '../batchDecisionLock.ts';
import { RunStreamManager } from '../runStreamManager.ts';
import type { GapRecoveryResult, RunStreamCallbacks, RunStreamDependencies } from '../runStreamManager.ts';
import type { ConsumeOptions, RunStreamOutcome } from '../../lib/sse.ts';
import {
  classifyRunAdoption,
  pickNewerCursor,
  shouldApplyAuthoritativeSnapshot,
} from '../snapshotReconciliation.ts';
import { ForegroundLoadCounter, shouldRedirectMissingSelection } from '../catalogGuards.ts';

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function makeSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    sessionId: 'sess-1',
    runId: 'run-1',
    state: 'RUNNING',
    phase: 'RUNNING',
    revision: 1,
    profileId: null,
    model: null,
    streamEpoch: 'epoch-1',
    lastCursor: '1:epoch-1:1',
    activeTurn: 0,
    turnCount: 0,
    createdAt: '2026-12-22T00:00:00Z',
    updatedAt: '2026-12-22T00:00:00Z',
    completedAt: null,
    errorCode: null,
    errorMessage: null,
    budget: null,
    contextUsage: null,
    suspension: null,
    children: [],
    unknownOutcomes: [],
    output: null,
    loopGuardNotices: [],
    ...overrides,
  };
}

function makeChild(overrides: Partial<ChildRun> = {}): ChildRun {
  return {
    childSessionId: 'child-sess-1',
    childRunId: 'child-1',
    parentSessionId: 'sess-1',
    parentRunId: 'parent-1',
    title: 'Risk review',
    state: 'RUNNING',
    durationMillis: 0,
    createdAt: '2026-12-22T00:00:00Z',
    ...overrides,
  };
}

// --- P1 #1: C0409 admission recovery strictly separate from B0400 ---

test('P1 #1: C0409 is classified for admission recovery while B0400 stays tool outcome-unknown', () => {
  const c0409 = new ApiError('Admission uncertain', 409, { errorCode: 'C0409', status: 409 });
  const b0400 = new ApiError('Tool uncertain', 409, { errorCode: 'B0400', status: 409 });

  assert.equal(isAdmissionOutcomeUnknownError(c0409), true);
  assert.equal(isOutcomeUnknownError(c0409), false);
  assert.equal(c0409.retryable, false);

  assert.equal(isOutcomeUnknownError(b0400), true);
  assert.equal(isAdmissionOutcomeUnknownError(b0400), false);
  assert.equal(b0400.retryable, false);

  const matched = matchOperationKey(
    { operationKey: 'op-orig', runId: 'run-42', state: 'COMPLETED', streamEpoch: 'epoch-2' },
    'op-orig',
  );
  assert.ok(matched);
  assert.equal(classifyRunAdoption(matched.state), 'finish_terminal');
});

// --- P1 #2: Bounded awaited stream.gap recovery (no tight loop) ---

test('P1 #2: repeated stream.gap runs awaited single-flight recovery and stops at cap without poisoning terminalRuns', async () => {
  const streams: Array<{ options: ConsumeOptions; resolve: (v: RunStreamOutcome) => void }> = [];
  const onGapCalls: number[] = [];
  let recoverCalls = 0;
  let waitCalls = 0;
  const unrecoverable: unknown[] = [];
  const connections: ConnectionState[] = [];

  const callbacks: RunStreamCallbacks = {
    onConnection: (_s, _r, state) => connections.push(state),
    onEvent: () => undefined,
    onTerminal: () => undefined,
    onDisconnect: () => undefined,
    onReconnected: () => undefined,
    onUnrecoverable: (_info, error) => unrecoverable.push(error),
    onGap: () => onGapCalls.push(1),
    onGapRecover: async (): Promise<GapRecoveryResult> => {
      recoverCalls += 1;
      // Server keeps reporting same stale gap cursor.
      return {
        action: 'reconnect',
        streamEpoch: 'epoch-1',
        afterCursor: '10:epoch-1:0',
        afterSequence: 0,
      };
    },
  };
  const deps: RunStreamDependencies = {
    consumeRunEvents: (options) => new Promise<RunStreamOutcome>((resolve) => {
      options.onOpen();
      streams.push({ options, resolve });
    }),
    waitForReconnect: async () => {
      waitCalls += 1;
      return true;
    },
  };

  const manager = new RunStreamManager(callbacks, deps);
  manager.ensure('sess-1', 'run-gap', { streamEpoch: 'epoch-1' });
  await flush();

  // Trigger repeated gaps until the manager stops.
  for (let i = 0; i < 8; i += 1) {
    const active = streams[i];
    if (!active) break;
    active.options.onGap?.({ type: 'stream.gap' });
    active.resolve('gap');
    await flush(12);
  }

  // onGap must be deduplicated when onGapRecover owns recovery.
  assert.equal(onGapCalls.length, 0);
  // Gap recovery must be bounded (never an unbounded loop) and backed off.
  assert.ok(recoverCalls >= 4 && recoverCalls <= 5, `expected bounded gap recovery calls, got ${recoverCalls}`);
  assert.ok(waitCalls >= 3, `expected backoff wait calls, got ${waitCalls}`);
  assert.equal(unrecoverable.length, 1);
  assert.equal(manager.isTransportExhausted('run-gap'), true);
  assert.equal(connections.at(-1), 'error');

  // Recovered cursor was installed on the reconnect attempt.
  assert.equal(streams[1]?.options.afterCursor, '10:epoch-1:0');

  // Because transport exhaustion is NOT business terminal, manual resume recovers cleanly!
  manager.resume('sess-1', 'run-gap', 'epoch-1', '12:epoch-1:0');
  await flush();
  assert.equal(manager.isTransportExhausted('run-gap'), false);
  assert.equal(streams.at(-1)?.options.afterCursor, '12:epoch-1:0');
});

// --- P1 #3: Retry exhaustion keeps active run controllable ---

test('P1 #3: retry exhaustion marks transportExhausted instead of terminalRuns so manual retry works', async () => {
  let attempts = 0;
  let shouldSucceed = false;
  const unrecoverable: unknown[] = [];

  const manager = new RunStreamManager(
    {
      onConnection: () => undefined,
      onEvent: () => undefined,
      onTerminal: () => undefined,
      onDisconnect: () => undefined,
      onReconnected: () => undefined,
      onUnrecoverable: (_info, error) => unrecoverable.push(error),
    },
    {
      consumeRunEvents: (options) => {
        attempts += 1;
        if (!shouldSucceed) return Promise.reject(new ApiError('Gateway timeout', 504));
        options.onOpen();
        return new Promise<RunStreamOutcome>(() => undefined);
      },
      waitForReconnect: async () => true,
    },
  );

  manager.ensure('sess-1', 'run-still-alive', { streamEpoch: 'epoch-1' });
  await flush(30);

  assert.equal(unrecoverable.length, 1);
  assert.equal(manager.isTransportExhausted('run-still-alive'), true);
  const attemptsBeforeManual = attempts;

  // Manual resync / explicit allowResume MUST be permitted on an exhausted run.
  shouldSucceed = true;
  manager.resume('sess-1', 'run-still-alive', 'epoch-1', '5:epoch-1:2');
  await flush(8);
  assert.equal(manager.isTransportExhausted('run-still-alive'), false);
  assert.equal(attempts, attemptsBeforeManual + 1);
});

// --- P1 #4: Shared adoptRun state dispatch table ---

test('P1 #4: classifyRunAdoption dispatches duplicate/recovered states truthfully', () => {
  assert.equal(classifyRunAdoption('ACCEPTED'), 'subscribe');
  assert.equal(classifyRunAdoption('RUNNING'), 'subscribe');
  assert.equal(classifyRunAdoption('RESUME_REQUESTED'), 'subscribe');
  assert.equal(classifyRunAdoption('CANCEL_REQUESTED'), 'subscribe_cancel_pending');
  assert.equal(classifyRunAdoption('SUSPENDED'), 'park_suspended');
  assert.equal(classifyRunAdoption('PAUSED'), 'park_paused');
  assert.equal(classifyRunAdoption('OUTCOME_UNKNOWN'), 'park_outcome_unknown');
  assert.equal(classifyRunAdoption('COMPLETED'), 'finish_terminal');
  assert.equal(classifyRunAdoption('FAILED'), 'finish_terminal');
  assert.equal(classifyRunAdoption('CANCELLED'), 'finish_terminal');
});

// --- P1 #5: Monotonic snapshot reconciliation ---

test('P1 #5: stale HTTP snapshot cannot overwrite newer SSE revision or regress terminal run', () => {
  const sseSnapshot = makeSnapshot({ revision: 11, lastCursor: '11:epoch-1:5' });
  const staleHttp = makeSnapshot({ revision: 10, lastCursor: '10:epoch-1:4' });
  const newerHttp = makeSnapshot({ revision: 12, lastCursor: '12:epoch-1:0' });
  const sameRevStaleCursor = makeSnapshot({ revision: 11, lastCursor: '11:epoch-1:3' });

  assert.equal(shouldApplyAuthoritativeSnapshot(sseSnapshot, staleHttp), false);
  assert.equal(shouldApplyAuthoritativeSnapshot(sseSnapshot, sameRevStaleCursor), false);
  assert.equal(shouldApplyAuthoritativeSnapshot(sseSnapshot, newerHttp), true);

  const terminal = makeSnapshot({ state: 'COMPLETED', revision: 15, lastCursor: '15:epoch-1:0' });
  const staleActiveSameRev = makeSnapshot({ state: 'RUNNING', revision: 15, lastCursor: '15:epoch-1:0' });
  assert.equal(shouldApplyAuthoritativeSnapshot(terminal, staleActiveSameRev), false);

  // Epoch change resets ordering cleanly.
  const nextEpoch = makeSnapshot({ streamEpoch: 'epoch-2', revision: 0, lastCursor: '0:epoch-2:0' });
  assert.equal(shouldApplyAuthoritativeSnapshot(terminal, nextEpoch), true);

  // Transport cursor never regresses.
  assert.equal(pickNewerCursor('12:epoch-1:3', '11:epoch-1:9', 'epoch-1'), '12:epoch-1:3');
  assert.equal(pickNewerCursor('12:epoch-1:3', '13:epoch-1:0', 'epoch-1'), '13:epoch-1:0');
});

// --- P1 #7: Serialized batch approvals with bumped revision & payload-bound operationKey ---

test('P1 #7: rapid batch approvals execute serially with updated revision and payload-bound keys', async () => {
  const locks = new BatchDecisionLocks();
  const keyCache = new DecisionOperationKeyCache();
  let authoritativeBatch: SuspensionBatch = {
    batchId: 'batch-1',
    runId: 'run-1',
    revision: 1,
    state: 'OPEN',
    createdAt: '2026-12-22T00:00:00Z',
    serverTime: '2026-12-22T00:00:00Z',
    items: [],
  };
  const submittedRevisions: number[] = [];

  const submitSimulated = (itemId: string, requestedRev: number, decision: 'APPROVE' | 'DENY') =>
    locks.run('sess-1:run-1:batch-1', async () => {
      const effectiveRev = resolveEffectiveBatchRevision(requestedRev, authoritativeBatch, 'batch-1');
      submittedRevisions.push(effectiveRev);
      // Simulate server round-trip bumping batch revision.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      authoritativeBatch = { ...authoritativeBatch, revision: effectiveRev + 1 };
      return keyCache.resolve('sess-1', 'run-1', { batchId: 'batch-1', itemId, decision });
    });

  const [key1, key2] = await Promise.all([
    submitSimulated('item-1', 1, 'APPROVE'),
    submitSimulated('item-2', 1, 'APPROVE'),
  ]);

  assert.deepEqual(submittedRevisions, [1, 2]);
  assert.notEqual(key1, key2);

  // Identical retry reuses key; edited payload generates a fresh key.
  const retryKey = keyCache.resolve('sess-1', 'run-1', { batchId: 'batch-1', itemId: 'item-1', decision: 'APPROVE' });
  const editedKey = keyCache.resolve('sess-1', 'run-1', { batchId: 'batch-1', itemId: 'item-1', decision: 'DENY' });
  assert.equal(retryKey, key1);
  assert.notEqual(editedKey, key1);
});

// --- P2 #11 & #13: Session-wide child collection & explicit wait targeting ---

test('P2 #11 & #13: newer parent empty snapshot preserves earlier running child and wait targets it', () => {
  const runningChildA = makeChild({ parentRunId: 'run-a', childRunId: 'child-a', state: 'RUNNING' });
  const initial = mergeChildRuns([], [runningChildA]);
  // Starting run-b returns empty children list for run-b — must NOT hide child-a.
  const afterRunB = replaceParentChildren(initial, 'run-b', []);
  assert.equal(afterRunB.length, 1);
  assert.equal(afterRunB[0].childRunId, 'child-a');
  assert.deepEqual(listNonTerminalParentRunIds(afterRunB), ['run-a']);

  const waitTarget = resolveWaitChildrenTarget(afterRunB, {
    activeRunId: 'run-b',
    fallbackParentRunId: 'run-b',
  });
  assert.deepEqual(waitTarget, { parentRunId: 'run-a', childRunIds: ['child-a'] });

  const explicitTarget = resolveWaitChildrenTarget(afterRunB, {
    parentRunId: 'run-a',
    childRunIds: ['child-a'],
    activeRunId: 'run-b',
  });
  assert.deepEqual(explicitTarget, { parentRunId: 'run-a', childRunIds: ['child-a'] });
});

// --- P2 #12: Opened child session survives catalog refresh ---

test('P2 #12: opened child session is never redirected away during catalog refresh', () => {
  const catalog = [{ sessionId: 'parent-1' }, { sessionId: 'parent-2' }];
  const openedChild = {
    childSessionId: 'child-sess-hidden',
    parentSessionId: 'parent-1',
    parentRunId: 'run-1',
  };
  assert.equal(shouldRedirectMissingSelection('child-sess-hidden', catalog, openedChild), false);
  assert.equal(shouldRedirectMissingSelection('deleted-session', catalog, openedChild), true);
  assert.equal(shouldRedirectMissingSelection('parent-1', catalog, null), false);
});

// --- P2 #15: Truthful cancellation feedback ---

test('P2 #15: cancellation feedback reflects actual terminal state and newlyRequested flag', () => {
  const completedRace = describeCancelOutcome({ state: 'COMPLETED', terminal: true, newlyRequested: false }, 'run');
  assert.equal(completedRace.title, '运行已完成');

  const failedRace = describeCancelOutcome({ state: 'FAILED', terminal: true, newlyRequested: false }, 'run');
  assert.equal(failedRace.title, '运行已失败结束');

  const cancelled = describeCancelOutcome({ state: 'CANCELLED', terminal: true, newlyRequested: true }, 'run');
  assert.equal(cancelled.title, '已取消运行');

  const pendingNew = describeCancelOutcome({ state: 'CANCEL_REQUESTED', terminal: false, newlyRequested: true }, 'run');
  assert.equal(pendingNew.title, '正在取消…');

  const pendingDup = describeCancelOutcome({ state: 'CANCEL_REQUESTED', terminal: false, newlyRequested: false }, 'child');
  assert.equal(pendingDup.title, '取消请求处理中');
});

// --- P2 #17: CompactResponse status handling ---

test('P2 #17: CompactResponse preserves FAILED, CANCELLED, SKIPPED, and APPLIED independently', () => {
  const failed = normalizeCompactionResult({
    compacted: false,
    status: 'FAILED',
    summary: '',
    tokensBefore: 1000,
    tokensAfter: 1000,
    reason: 'Model error',
  });
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.compacted, false);

  const cancelled = normalizeCompactionResult({
    compacted: false,
    status: 'CANCELLED',
    summary: '',
    tokensBefore: 1000,
    tokensAfter: 1000,
  });
  assert.equal(cancelled.status, 'CANCELLED');

  const applied = normalizeCompactionResult({
    compacted: true,
    status: 'APPLIED',
    summary: 'summary',
    tokensBefore: 2000,
    tokensAfter: 800,
  });
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.compacted, true);
});

// --- P2 #20: v1 wire normalizers ---

test('P2 #20: wire normalizers align pendingSuspensionCount, suspension, and summaryText', () => {
  const summary = normalizeSessionSummary({
    sessionId: 's1',
    title: 'Demo',
    version: 1,
    tipEntryId: null,
    messageCount: 2,
    activeRunId: null,
    pendingSuspensionCount: 3,
    createdAt: '',
    updatedAt: '',
  });
  assert.equal(summary.pendingSuspensionCount, 3);
  assert.equal(summary.pendingApprovalCount, 3);

  const detail = normalizeSessionDetail({
    sessionId: 's1',
    title: 'Demo',
    version: 1,
    tipEntryId: null,
    activeRunId: null,
    messages: [],
    suspension: {
      batchId: 'b1',
      runId: 'r1',
      revision: 2,
      state: 'OPEN',
      createdAt: '',
      serverTime: '',
      items: [],
    },
  });
  assert.equal(detail.suspension?.batchId, 'b1');

  const outcome = normalizeChildOutcome({
    childRunId: 'c1',
    state: 'COMPLETED',
    summaryText: 'Review passed',
  });
  assert.equal(outcome.summaryText, 'Review passed');
  assert.equal(outcome.summary, 'Review passed');
});

// --- P2 #21: HTTP 410 expiry classification ---

test('P2 #21: HTTP 410 is non-retryable and classified as approval expired', () => {
  const gone = new ApiError('Approval expired', 410, { errorCode: 'A0410', status: 410 });
  assert.equal(isApprovalExpiredError(gone), true);
  assert.equal(gone.retryable, false);
});

// --- P2 #22: tool message.end isolation + indexed mergeMessages ---

test('P2 #22: tool-role message.end never overwrites assistant streaming text', () => {
  let state = emptyStream('sess-1', 'run-1');
  state = reduceStreamEvent(state, 'message.start', {
    sequence: 1,
    messageType: 'assistant',
    text: '正在为你查询订单状态',
  });
  state = reduceStreamEvent(state, 'tool.execution_start', {
    sequence: 2,
    toolCallId: 'tc-1',
    toolName: 'query_orders',
  });
  state = reduceStreamEvent(state, 'message.end', {
    sequence: 3,
    messageType: 'tool',
    toolCallId: 'tc-1',
    toolName: 'query_orders',
    text: '{"raw":"tool-payload"}',
    isError: false,
  });

  const assistant = state.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant?.text, '正在为你查询订单状态');
  assert.equal(assistant?.streaming, true);
  assert.equal(assistant?.toolCalls?.[0]?.result, '{"raw":"tool-payload"}');
  assert.equal(assistant?.toolCalls?.[0]?.status, 'success');
});

test('#4.4: indexed mergeMessages deduplicates compactions and collapses tool results accurately', () => {
  const persisted: ChatMessage[] = [
    { entryId: 'u-1', parentId: null, type: 'message', role: 'user', text: 'hi', createdAt: '' },
    {
      entryId: 'a-1',
      parentId: 'u-1',
      type: 'message',
      role: 'assistant',
      text: 'calling',
      toolCalls: [{ id: 'tc-1', name: 'lookup' }],
      createdAt: '',
    },
    {
      entryId: 't-1',
      parentId: 'a-1',
      type: 'tool',
      role: 'tool',
      text: 'ok',
      toolCallId: 'tc-1',
      isError: false,
      createdAt: '',
    },
    {
      entryId: 'c-1',
      parentId: 't-1',
      type: 'compaction',
      role: 'compaction',
      text: '',
      compaction: { summary: 'persisted-summary', firstKeptEntryId: 'u-1', tokensBefore: 500, tokensAfter: 120 },
      createdAt: '',
    },
  ];
  const streamed: ChatMessage[] = [
    {
      entryId: 'stream-r1-system-9',
      parentId: null,
      type: 'compaction',
      role: 'compaction',
      text: '',
      compaction: { summary: '', firstKeptEntryId: 'u-1', tokensBefore: 500, tokensAfter: 120 },
      createdAt: '',
    },
  ];
  const merged = mergeMessages(persisted, [], streamed);
  assert.equal(merged.length, 3);
  assert.equal(merged[1].toolCalls?.[0]?.result, 'ok');
  assert.equal(merged[2].entryId, 'c-1');
  assert.equal(merged[2].compaction?.summary, 'persisted-summary');
});

// --- P2 #24: Foreground loading counter ---

test('P2 #24: ForegroundLoadCounter releases loading even when superseded by background refresh', () => {
  const counter = new ForegroundLoadCounter();
  const release1 = counter.begin('sess-1');
  assert.equal(counter.isLoading('sess-1'), true);
  const release2 = counter.begin('sess-1');
  assert.equal(counter.isLoading('sess-1'), true);
  assert.equal(release1(), true);
  assert.equal(release2(), false);
  // Idempotent double release never drops below zero.
  assert.equal(release2(), false);
  assert.equal(counter.isLoading('sess-1'), false);
});
