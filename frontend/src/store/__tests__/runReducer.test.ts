import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAcceptedRunSnapshot, reduceRunEvent } from '../runReducer.ts';
import {
  classifyRunAdoption,
  isTerminalRunState,
  shouldApplyAuthoritativeSnapshot,
} from '../snapshotReconciliation.ts';
import type { LoopGuardNotice, RunBudgetView, SuspensionBatch, UnknownOutcome } from '../../types.ts';

function makeBudget(overrides: Partial<RunBudgetView> = {}): RunBudgetView {
  return {
    maxModelCalls: 12,
    maxToolCalls: 20,
    maxTotalTokens: 100000,
    maxWallTimeSeconds: 180,
    maxCostAmount: 2.5,
    maxCostCurrency: 'USD',
    usedModelCalls: 2,
    usedToolCalls: 3,
    usedInputTokens: 4000,
    usedOutputTokens: 1500,
    usedTotalTokens: 5500,
    elapsedMillis: 4200,
    estimatedCostAmount: 0.04,
    estimatedCostCurrency: 'USD',
    unknownUsagePresent: false,
    exhausted: false,
    ...overrides,
  };
}

function makeSuspension(revision = 1): SuspensionBatch {
  return {
    batchId: 'sb-1',
    runId: 'run-1',
    revision,
    state: 'OPEN',
    createdAt: '2026-12-22T08:00:00Z',
    readyAt: null,
    serverTime: '2026-12-22T08:00:01Z',
    items: [
      {
        itemId: 'item-1',
        callIndex: 0,
        intentId: 'intent-1',
        kind: 'APPROVAL',
        state: 'PENDING',
        approval: {
          toolCallId: 'tc-1',
          toolName: 'refund_order',
          argumentSummary: { orderId: 'ORD-1024', amount: '128.00' },
          reason: 'Refund requires human confirmation',
        },
      },
    ],
  };
}

test('createAcceptedRunSnapshot keeps run in ACCEPTED state without fabricating completion', () => {
  const snap = createAcceptedRunSnapshot({
    sessionId: 'sess-1',
    runId: 'run-1',
    streamEpoch: 'ep-1',
    cursor: '1:ep-1:0',
    profileId: 'support_agent',
  });
  assert.equal(snap.state, 'ACCEPTED');
  assert.equal(snap.completedAt, null);
  assert.equal(snap.profileId, 'support_agent');
  assert.equal(snap.lastCursor, '1:ep-1:0');
});

test('createAcceptedRunSnapshot and reduceRunEvent construct dual cursors from numeric wire cursors', () => {
  let snap = createAcceptedRunSnapshot({
    sessionId: 'sess-1',
    runId: 'run-1',
    streamEpoch: 'ep-1',
    cursor: 3,
  });
  assert.equal(snap.lastCursor, '3:ep-1:0');

  const dup = reduceRunEvent(snap, { type: 'run.started', state: 'RUNNING', cursor: 3, streamEpoch: 'ep-1', revision: 1 });
  assert.equal(dup, snap);

  snap = reduceRunEvent(snap, { type: 'run.started', state: 'RUNNING', cursor: 4, streamEpoch: 'ep-1', revision: 1 });
  assert.equal(snap.lastCursor, '4:ep-1:0');
  assert.equal(snap.state, 'RUNNING');

  const withoutEpoch = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-2', cursor: 5 });
  assert.equal(withoutEpoch.lastCursor, null);
});

test('reduceRunEvent handles run lifecycle, turn, model, message, and draft.reset events', () => {
  let snap = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1' });
  snap = reduceRunEvent(snap, { type: 'run.started', state: 'RUNNING', cursor: '1:ep-1:1', revision: 1 });
  assert.equal(snap.state, 'RUNNING');
  assert.equal(snap.revision, 1);

  snap = reduceRunEvent(snap, { type: 'turn.started', turnIndex: 0, cursor: '2:ep-1:2', revision: 2 });
  assert.equal(snap.activeTurn, 0);
  assert.equal(snap.turnCount, 1);

  snap = reduceRunEvent(snap, { type: 'model.started', model: 'gemini-2.5-flash', cursor: '3:ep-1:3', revision: 3 });
  assert.equal(snap.model, 'gemini-2.5-flash');
  assert.equal(snap.phase, 'MODEL_STREAMING');

  snap = reduceRunEvent(snap, { type: 'draft.reset', cursor: '4:ep-1:4', revision: 4 });
  assert.equal(snap.phase, 'DRAFT_RESET');

  snap = reduceRunEvent(snap, { type: 'run.completed', state: 'COMPLETED', cursor: '5:ep-1:5', revision: 5 });
  assert.equal(snap.state, 'COMPLETED');
  assert.ok(snap.completedAt);
});

test('reduceRunEvent guards duplicate dual cursors and stale revisions', () => {
  let snap = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1' });
  snap = reduceRunEvent(snap, { type: 'run.started', state: 'RUNNING', cursor: '5:ep-1:10', revision: 5 });
  const duplicate = reduceRunEvent(snap, { type: 'run.failed', state: 'FAILED', cursor: '5:ep-1:10', revision: 6 });
  assert.equal(duplicate, snap);

  const staleRevision = reduceRunEvent(snap, { type: 'run.failed', state: 'FAILED', cursor: '6:ep-1:11', revision: 4 });
  assert.equal(staleRevision, snap);
});

test('reduceRunEvent updates budget, loop_guard notices, suspension, tool outcome_unknown, and stream.gap', () => {
  let snap = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1' });
  const budget = makeBudget({ usedModelCalls: 4, usedTotalTokens: 12000 });
  snap = reduceRunEvent(snap, { type: 'budget.updated', budget, cursor: '1:ep-1:1', revision: 1 });
  assert.equal(snap.budget?.usedModelCalls, 4);
  assert.equal(snap.budget?.usedTotalTokens, 12000);

  const notice: LoopGuardNotice = {
    turnIndex: 1,
    kind: 'REPEATED_TOOL_CALL',
    reason: '同一工具参数连续重复 3 次',
    action: '已注入提醒并限制重试',
    at: '2026-12-22T08:01:00Z',
  };
  snap = reduceRunEvent(snap, { type: 'loop_guard.triggered', notice, cursor: '2:ep-1:2', revision: 2 });
  assert.equal(snap.loopGuardNotices.length, 1);
  // Deduplicates identical notice
  snap = reduceRunEvent(snap, { type: 'loop_guard.triggered', notice, cursor: '3:ep-1:3', revision: 3 });
  assert.equal(snap.loopGuardNotices.length, 1);

  const batch1 = makeSuspension(2);
  snap = reduceRunEvent(snap, { type: 'suspension.opened', suspension: batch1, cursor: '4:ep-1:4', revision: 4 });
  assert.equal(snap.state, 'SUSPENDED');
  assert.equal(snap.suspension?.revision, 2);

  // Stale suspension revision must not regress
  const staleBatch = makeSuspension(1);
  snap = reduceRunEvent(snap, { type: 'suspension.updated', suspension: staleBatch, cursor: '5:ep-1:5', revision: 5 });
  assert.equal(snap.suspension?.revision, 2);

  const outcome: UnknownOutcome = {
    intentId: 'intent-9',
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-9',
    toolName: 'refund_order',
    executionKey: 'exec-9',
    state: 'OUTCOME_UNKNOWN',
    revision: 1,
    attempt: 1,
  };
  snap = reduceRunEvent(snap, { type: 'tool.outcome_unknown', unknownOutcome: outcome, cursor: '6:ep-1:6', revision: 6 });
  assert.equal(snap.state, 'SUSPENDED');
  assert.equal(snap.unknownOutcomes.length, 1);

  snap = reduceRunEvent(snap, {
    type: 'run.outcome_unknown',
    batchId: 'sb-1',
    toolCallIds: ['tc-9'],
    errorMessage: 'awaiting manual reconciliation',
    cursor: '7:ep-1:7',
    revision: 7,
  });
  assert.equal(snap.state, 'OUTCOME_UNKNOWN');
  assert.equal(snap.phase, 'OUTCOME_UNKNOWN');
  assert.equal(snap.errorMessage, 'awaiting manual reconciliation');
  assert.equal(snap.unknownOutcomes.length, 1);

  snap = reduceRunEvent(snap, { type: 'stream.gap', cursor: '10:ep-1:1', revision: 8 });
  assert.equal(snap.phase, 'RESYNC_REQUIRED');
});

test('reduceRunEvent keeps RUNNING state/phase on tool.outcome_unknown until run.outcome_unknown arrives', () => {
  let snap = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1' });
  snap = reduceRunEvent(snap, { type: 'run.started', state: 'RUNNING', cursor: '1:ep-1:1', revision: 1 });
  assert.equal(snap.state, 'RUNNING');
  assert.equal(snap.phase, 'RUNNING');

  const outcome: UnknownOutcome = {
    intentId: 'intent-1',
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-1',
    toolName: 'refund_order',
    executionKey: 'exec-1',
    state: 'OUTCOME_UNKNOWN',
    revision: 1,
    attempt: 1,
  };
  snap = reduceRunEvent(snap, { type: 'tool.outcome_unknown', unknownOutcome: outcome, cursor: '2:ep-1:2', revision: 2 });
  assert.equal(snap.state, 'RUNNING');
  assert.equal(snap.phase, 'RUNNING');
  assert.equal(snap.unknownOutcomes.length, 1);

  snap = reduceRunEvent(snap, {
    type: 'run.outcome_unknown',
    batchId: 'sb-1',
    toolCallIds: ['tc-1'],
    cursor: '3:ep-1:3',
    revision: 3,
  });
  assert.equal(snap.state, 'OUTCOME_UNKNOWN');
  assert.equal(snap.phase, 'OUTCOME_UNKNOWN');
  assert.equal(snap.unknownOutcomes.length, 1);
});

test('reduceRunEvent handles tool.outcome_resolved, wire budget decimal strings, and single-item suspension.item_resolved', () => {
  let snap = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1' });
  snap = reduceRunEvent(snap, {
    type: 'budget.updated',
    budget: makeBudget({ estimatedCostAmount: '0.085', maxCostAmount: '2.50', turnCount: 3 }),
    cursor: '1:ep-1:1',
    revision: 1,
  });
  assert.equal(snap.budget?.estimatedCostAmount, '0.085');
  assert.equal(snap.budget?.maxCostAmount, '2.50');
  assert.equal(snap.budget?.turnCount, 3);

  snap = reduceRunEvent(snap, {
    type: 'suspension.opened',
    suspension: makeSuspension(1),
    cursor: '2:ep-1:2',
    revision: 2,
  });
  snap = reduceRunEvent(snap, {
    type: 'suspension.item_resolved',
    batchId: 'sb-1',
    batchRevision: 2,
    suspensionItem: {
      itemId: 'item-1',
      callIndex: 0,
      intentId: 'intent-1',
      kind: 'APPROVAL',
      state: 'ANSWERED',
      answer: { kind: 'APPROVAL', approved: true },
    },
    cursor: '3:ep-1:3',
    revision: 3,
  });
  assert.equal(snap.suspension?.revision, 2);
  assert.equal(snap.suspension?.items[0].state, 'ANSWERED');

  const outcome: UnknownOutcome = {
    intentId: 'intent-9',
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-9',
    toolName: 'refund_order',
    executionKey: 'exec-9',
    state: 'OUTCOME_UNKNOWN',
    revision: 1,
    attempt: 1,
  };
  snap = reduceRunEvent(snap, { type: 'tool.outcome_unknown', unknownOutcome: outcome, cursor: '4:ep-1:4', revision: 4 });
  assert.equal(snap.unknownOutcomes.length, 1);

  snap = reduceRunEvent(snap, {
    type: 'tool.outcome_resolved',
    batchId: 'sb-1',
    callIndex: 0,
    toolCallId: 'tc-9',
    disposition: 'CONFIRM_SUCCEEDED',
    cursor: '5:ep-1:5',
    revision: 5,
  });
  assert.equal(snap.unknownOutcomes.length, 0);
  assert.equal(snap.phase, 'OUTCOME_RESOLVED');
});

test('reduceRunEvent handles CANCEL_REQUESTED as non-terminal before CANCELLED and guards terminal replay regressions', () => {
  let snap = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1' });
  snap = reduceRunEvent(snap, { type: 'run.started', state: 'RUNNING', cursor: '1:ep-1:1', revision: 1 });
  snap = reduceRunEvent(snap, {
    type: 'run.cancel_requested',
    state: 'CANCEL_REQUESTED',
    reason: 'operator requested cancel',
    cursor: '2:ep-1:2',
    revision: 2,
  });
  assert.equal(snap.state, 'CANCEL_REQUESTED');
  assert.equal(snap.phase, 'CANCEL_REQUESTED');
  assert.equal(snap.completedAt, null);

  snap = reduceRunEvent(snap, {
    type: 'run.cancelled',
    state: 'CANCELLED',
    reason: 'cleanup finished',
    cursor: '3:ep-1:3',
    revision: 3,
    timestamp: '2026-12-22T12:00:00Z',
  });
  assert.equal(snap.state, 'CANCELLED');
  assert.equal(snap.completedAt, '2026-12-22T12:00:00Z');

  // Late REPLAY wait milestone must never regress terminal state.
  const replayed = reduceRunEvent(snap, {
    type: 'run.suspended',
    deliveryMode: 'REPLAY',
    state: 'SUSPENDED',
    cursor: '4:ep-1:0',
    revision: 4,
  });
  assert.equal(replayed.state, 'CANCELLED');
  assert.equal(replayed.phase, 'CANCELLED');
});

test('CANCEL_REQUESTED remains distinct from RUNNING and CANCELLED during snapshot reconciliation', () => {
  let snapshot = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1', streamEpoch: 'epoch-1' });
  snapshot = reduceRunEvent(snapshot, {
    type: 'run.started',
    state: 'RUNNING',
    cursor: '1:epoch-1:1',
    revision: 1,
  });
  assert.equal(classifyRunAdoption(snapshot.state), 'subscribe');

  snapshot = reduceRunEvent(snapshot, {
    type: 'run.cancel_requested',
    state: 'CANCEL_REQUESTED',
    cursor: '2:epoch-1:2',
    revision: 2,
  });
  assert.equal(snapshot.state, 'CANCEL_REQUESTED');
  assert.equal(snapshot.completedAt, null);
  assert.equal(isTerminalRunState(snapshot.state), false);
  assert.equal(classifyRunAdoption(snapshot.state), 'subscribe_cancel_pending');

  const staleRunning = { ...snapshot, state: 'RUNNING', phase: 'RUNNING', revision: 1 };
  assert.equal(shouldApplyAuthoritativeSnapshot(snapshot, staleRunning, { force: true }), false);

  snapshot = reduceRunEvent(snapshot, {
    type: 'run.cancelled',
    state: 'CANCELLED',
    cursor: '3:epoch-1:3',
    revision: 3,
    timestamp: '2026-12-22T12:01:00Z',
  });
  assert.equal(snapshot.state, 'CANCELLED');
  assert.notEqual(snapshot.completedAt, null);
  assert.equal(isTerminalRunState(snapshot.state), true);
  assert.equal(classifyRunAdoption(snapshot.state), 'finish_terminal');
});

test('reduceRunEvent handles run.paused, run.resumed, guardrailNotices dedupe, and forwardedSubRunEvents dedupe + 100 cap', () => {
  let snap = createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-1', streamEpoch: 'ep-1' });
  snap = reduceRunEvent(snap, { type: 'run.started', state: 'RUNNING', cursor: '1:ep-1:1', revision: 1 });
  snap = reduceRunEvent(snap, { type: 'run.paused', reason: 'manual pause', cursor: '2:ep-1:2', revision: 2 });
  assert.equal(snap.state, 'PAUSED');
  assert.equal(snap.phase, 'PAUSED');

  snap = reduceRunEvent(snap, { type: 'run.resumed', state: 'RUNNING', cursor: '3:ep-1:3', revision: 3 });
  assert.equal(snap.state, 'RUNNING');
  assert.equal(snap.phase, 'RUNNING');

  const notice = {
    stage: 'INPUT',
    guardrailName: 'secret_guard',
    action: 'BLOCK',
    reason: 'contains API key',
    excerpt: 'sk-***',
    at: '2026-12-29T09:00:00Z',
  };
  snap = reduceRunEvent(snap, { type: 'guardrail.triggered', guardrailNotice: notice, cursor: '4:ep-1:4', revision: 4 });
  snap = reduceRunEvent(snap, { type: 'guardrail.triggered', guardrailNotice: notice, cursor: '5:ep-1:5', revision: 5 });
  assert.equal(snap.guardrailNotices?.length, 1);
  assert.deepEqual(snap.guardrailNotices?.[0], notice);

  const subEvent = {
    childSessionId: 'cs-1',
    childRunId: 'cr-1',
    eventType: 'turn.started',
    summary: 'turn 0',
    at: '2026-12-29T09:00:01Z',
  };
  snap = reduceRunEvent(snap, { type: 'sub_run.event_forwarded', subRunLiveEvent: subEvent, cursor: '6:ep-1:6', revision: 6 });
  snap = reduceRunEvent(snap, { type: 'sub_run.event_forwarded', subRunLiveEvent: subEvent, cursor: '7:ep-1:7', revision: 7 });
  assert.equal(snap.forwardedSubRunEvents?.length, 1);

  for (let i = 0; i < 110; i += 1) {
    snap = reduceRunEvent(snap, {
      type: 'sub_run.event_forwarded',
      subRunLiveEvent: {
        childSessionId: 'cs-1',
        childRunId: 'cr-1',
        eventType: 'message.delta',
        summary: `event-${i}`,
        at: `2026-12-29T09:01:${String(i).padStart(2, '0')}Z`,
      },
      cursor: `${8 + i}:ep-1:${8 + i}`,
      revision: 8 + i,
    });
  }
  assert.equal(snap.forwardedSubRunEvents?.length, 100);
  assert.equal(snap.forwardedSubRunEvents?.[0].summary, 'event-10');
  assert.equal(snap.forwardedSubRunEvents?.[99].summary, 'event-109');
});
