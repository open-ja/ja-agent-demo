import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canMutateSessionState,
  deriveRunInteractionState,
  isSubscribableRunState,
} from '../runInteractionState.ts';
import type { SuspensionBatch, UnknownOutcome } from '../../types.ts';

function makeBatch(items: SuspensionBatch['items']): SuspensionBatch {
  return {
    batchId: 'sb-1',
    runId: 'run-1',
    revision: 1,
    state: 'OPEN',
    createdAt: '2026-12-22T10:00:00Z',
    serverTime: '2026-12-22T10:00:00Z',
    items,
  };
}

const SAMPLE_OUTCOME: UnknownOutcome = {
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

test('deriveRunInteractionState maps INPUT, APPROVAL, CHILD_WAIT, and OUTCOME_UNKNOWN with exact copy', () => {
  const inputState = deriveRunInteractionState({
    suspendedRunId: 'run-1',
    suspension: makeBatch([{
      itemId: 'i1', callIndex: 0, kind: 'INPUT', state: 'PENDING',
      input: { title: '补充信息', schema: {} },
    }]),
  });
  assert.equal(inputState.kind, 'awaiting_input');
  assert.equal(inputState.headerLabel, '等待补充信息');
  assert.equal(inputState.sidebarLabel, '待填写');
  assert.equal(inputState.composerBanner, '请填写上方表单，提交后将继续执行');
  assert.equal(inputState.isBlocked, true);

  const approvalState = deriveRunInteractionState({
    suspendedRunId: 'run-1',
    suspension: makeBatch([{
      itemId: 'a1', callIndex: 0, kind: 'APPROVAL', state: 'PENDING',
      approval: { toolCallId: 'tc-1', toolName: 'refund_order', argumentSummary: {} },
    }]),
  });
  assert.equal(approvalState.kind, 'awaiting_approval');
  assert.equal(approvalState.headerLabel, '等待审批');
  assert.equal(approvalState.sidebarLabel, '待审批');
  assert.equal(approvalState.composerBanner, '请确认上方操作是否允许执行');

  const childWaitState = deriveRunInteractionState({
    suspendedRunId: 'run-1',
    suspension: makeBatch([{
      itemId: 'w1', callIndex: 0, kind: 'CHILD_WAIT', state: 'WAITING',
      childWait: { childRunIds: ['c1'], requireAll: true, timeoutSeconds: 30 },
    }]),
  });
  assert.equal(childWaitState.kind, 'waiting_children');
  assert.equal(childWaitState.headerLabel, '等待子任务');
  assert.equal(childWaitState.sidebarLabel, '审核中');
  assert.equal(childWaitState.composerBanner, '正在等待子任务返回结果');

  const unknownState = deriveRunInteractionState({
    suspendedRunId: 'run-1',
    runState: 'OUTCOME_UNKNOWN',
    unknownOutcomes: [SAMPLE_OUTCOME],
    suspension: makeBatch([{
      itemId: 'a1', callIndex: 0, kind: 'APPROVAL', state: 'PENDING',
      approval: { toolCallId: 'tc-1', toolName: 'refund_order', argumentSummary: {} },
    }]),
  });
  assert.equal(unknownState.kind, 'awaiting_reconciliation');
  assert.equal(unknownState.headerLabel, '需要核对执行结果');
  assert.equal(unknownState.sidebarLabel, '待核对');
  assert.equal(unknownState.composerBanner, '请先核对工具执行结果，避免重复操作');
  assert.equal(unknownState.tone, 'danger');
  assert.equal(unknownState.hasPendingOutcomeWarning, false);
  assert.equal(unknownState.pendingOutcomeCount, 0);
});

test('deriveRunInteractionState labels mixed suspension batches cleanly', () => {
  const mixed = deriveRunInteractionState({
    suspendedRunId: 'run-1',
    suspension: makeBatch([
      {
        itemId: 'a1', callIndex: 0, kind: 'APPROVAL', state: 'PENDING',
        approval: { toolCallId: 'tc-1', toolName: 'refund_order', argumentSummary: {} },
      },
      {
        itemId: 'i1', callIndex: 1, kind: 'INPUT', state: 'PENDING',
        input: { title: '补充信息', schema: {} },
      },
    ]),
  });
  assert.equal(mixed.headerLabel, '等待处理 · 2 项');
  assert.equal(mixed.pendingCount, 2);
  assert.equal(mixed.isBlocked, true);
  assert.equal(mixed.tone, 'warning');
});

test('deriveRunInteractionState distinguishes idle, running, and terminal states', () => {
  assert.equal(deriveRunInteractionState({}).kind, 'idle');
  assert.equal(deriveRunInteractionState({ activeRunId: 'run-1', isRunning: true }).kind, 'running');
  assert.equal(deriveRunInteractionState({ runState: 'COMPLETED' }).kind, 'completed');
  assert.equal(deriveRunInteractionState({ runState: 'FAILED' }).kind, 'failed');
  assert.equal(deriveRunInteractionState({ runState: 'CANCELLED' }).kind, 'cancelled');
});

test('P1-J: isSubscribableRunState only allows active stream states', () => {
  assert.equal(isSubscribableRunState('ACCEPTED'), true);
  assert.equal(isSubscribableRunState('RUNNING'), true);
  assert.equal(isSubscribableRunState('RESUME_REQUESTED'), true);
  assert.equal(isSubscribableRunState('CANCEL_REQUESTED'), true);
  assert.equal(isSubscribableRunState('running'), true);

  assert.equal(isSubscribableRunState('OUTCOME_UNKNOWN'), false);
  assert.equal(isSubscribableRunState('SUSPENDED'), false);
  assert.equal(isSubscribableRunState('COMPLETED'), false);
  assert.equal(isSubscribableRunState('FAILED'), false);
  assert.equal(isSubscribableRunState('CANCELLED'), false);
  assert.equal(isSubscribableRunState('IDLE'), false);
  assert.equal(isSubscribableRunState(null), false);
  assert.equal(isSubscribableRunState(undefined), false);
});

test('P2-F: awaiting_reconciliation (OUTCOME_UNKNOWN) exposes canCancel false', () => {
  const fromOutcome = deriveRunInteractionState({
    activeRunId: 'run-1',
    suspendedRunId: 'run-1',
    runState: 'OUTCOME_UNKNOWN',
    unknownOutcomes: [SAMPLE_OUTCOME],
  });
  assert.equal(fromOutcome.kind, 'awaiting_reconciliation');
  assert.equal(fromOutcome.canCancel, false);
  assert.equal(fromOutcome.blocksComposer, true);

  const fromRunStateOnly = deriveRunInteractionState({
    suspendedRunId: 'run-1',
    runState: 'OUTCOME_UNKNOWN',
  });
  assert.equal(fromRunStateOnly.kind, 'awaiting_reconciliation');
  assert.equal(fromRunStateOnly.canCancel, false);
});

test('CANCEL_REQUESTED displays non-terminal pending cancel state and transitions cleanly to CANCELLED', () => {
  const pending = deriveRunInteractionState({
    activeRunId: 'run-1',
    runState: 'CANCEL_REQUESTED',
    isRunning: true,
  });
  assert.equal(pending.kind, 'cancel_requested');
  assert.equal(pending.canCancel, false);
  assert.equal(pending.blocksComposer, true);
  assert.equal(pending.headerLabel, '正在取消…');
  assert.equal(pending.sidebarLabel, '取消中');
  assert.equal(pending.tone, 'warning');
  assert.equal(isSubscribableRunState('CANCEL_REQUESTED'), true);

  const cancelled = deriveRunInteractionState({
    activeRunId: null,
    runState: 'CANCELLED',
    isRunning: false,
  });
  assert.equal(cancelled.kind, 'cancelled');
  assert.equal(cancelled.canCancel, false);
  assert.equal(cancelled.blocksComposer, false);
  assert.equal(cancelled.headerLabel, '已取消');
  assert.equal(isSubscribableRunState('CANCELLED'), false);
});

test('Codex P2-14: unknownOutcomes during RUNNING or CANCEL_REQUESTED emit warning without awaiting_reconciliation', () => {
  const running = deriveRunInteractionState({
    activeRunId: 'run-1',
    runState: 'RUNNING',
    isRunning: true,
    unknownOutcomes: [SAMPLE_OUTCOME],
  });
  assert.equal(running.kind, 'running');
  assert.equal(running.isBlocked, false);
  assert.equal(running.canCancel, true);
  assert.equal(running.hasPendingOutcomeWarning, true);
  assert.equal(running.pendingOutcomeCount, 1);

  const cancelling = deriveRunInteractionState({
    activeRunId: 'run-1',
    runState: 'CANCEL_REQUESTED',
    isRunning: true,
    unknownOutcomes: [SAMPLE_OUTCOME, { ...SAMPLE_OUTCOME, intentId: 'intent-2' }],
  });
  assert.equal(cancelling.kind, 'cancel_requested');
  assert.equal(cancelling.isBlocked, false);
  assert.equal(cancelling.hasPendingOutcomeWarning, true);
  assert.equal(cancelling.pendingOutcomeCount, 2);

  const authoritative = deriveRunInteractionState({
    activeRunId: 'run-1',
    runState: 'OUTCOME_UNKNOWN',
    unknownOutcomes: [SAMPLE_OUTCOME],
  });
  assert.equal(authoritative.kind, 'awaiting_reconciliation');
  assert.equal(authoritative.isBlocked, true);
  assert.equal(authoritative.canCancel, false);
  assert.equal(authoritative.hasPendingOutcomeWarning, false);
  assert.equal(authoritative.pendingOutcomeCount, 0);
});

test('PAUSED and EXTERNAL_CALL interaction states expose accurate controls and copy', () => {
  const running = deriveRunInteractionState({
    activeRunId: 'run-1',
    runState: 'RUNNING',
    isRunning: true,
  });
  assert.equal(running.canPause, true);
  assert.equal(running.canResume, false);
  assert.equal(running.canCancel, true);

  const paused = deriveRunInteractionState({
    activeRunId: 'run-1',
    runState: 'PAUSED',
    isRunning: false,
  });
  assert.equal(paused.kind, 'paused');
  assert.equal(paused.canPause, false);
  assert.equal(paused.canResume, true);
  assert.equal(paused.canCancel, true);
  assert.equal(paused.blocksComposer, true);
  assert.equal(paused.headerLabel, '已暂停');
  assert.equal(paused.tone, 'warning');
  assert.equal(isSubscribableRunState('PAUSED'), false);

  const externalCall = deriveRunInteractionState({
    suspendedRunId: 'run-1',
    runState: 'SUSPENDED',
    suspension: makeBatch([
      {
        itemId: 'ext-1',
        callIndex: 0,
        kind: 'EXTERNAL_CALL',
        state: 'PENDING',
        externalCall: {
          toolCallId: 'tc-ext-1',
          toolName: 'browser_capture_context',
          arguments: {},
          executionTarget: 'browser',
        },
      },
    ]),
  });
  assert.equal(externalCall.kind, 'awaiting_input');
  assert.equal(externalCall.headerLabel, '等待客户端工具');
  assert.equal(externalCall.sidebarLabel, '待回传');
  assert.equal(externalCall.canCancel, true);
  assert.equal(externalCall.blocksComposer, true);
  assert.equal(externalCall.isBlocked, true);
});

test('canMutateSessionState blocks running, paused, waiting, compacting, and cancel_requested', () => {
  assert.equal(canMutateSessionState({
    isRunning: false, isPaused: false, isWaitingApproval: false, isCompacting: false, interactionKind: 'idle',
  }), true);
  assert.equal(canMutateSessionState({
    isRunning: false, isPaused: false, isWaitingApproval: false, isCompacting: false, interactionKind: 'completed',
  }), true);
  assert.equal(canMutateSessionState({
    isRunning: true, isPaused: false, isWaitingApproval: false, isCompacting: false, interactionKind: 'running',
  }), false);
  assert.equal(canMutateSessionState({
    isRunning: false, isPaused: true, isWaitingApproval: false, isCompacting: false, interactionKind: 'paused',
  }), false);
  assert.equal(canMutateSessionState({
    isRunning: false, isPaused: false, isWaitingApproval: true, isCompacting: false, interactionKind: 'awaiting_approval',
  }), false);
  assert.equal(canMutateSessionState({
    isRunning: false, isPaused: false, isWaitingApproval: false, isCompacting: true, interactionKind: 'idle',
  }), false);
  assert.equal(canMutateSessionState({
    isRunning: false, isPaused: false, isWaitingApproval: false, isCompacting: false, interactionKind: 'cancel_requested',
  }), false);
});
