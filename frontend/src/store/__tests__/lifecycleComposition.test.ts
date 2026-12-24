/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../lib/api.ts';
import { submissionFingerprint } from '../../lib/attachmentFingerprint.ts';
import { emptyStream, reduceStreamEvent } from '../../lib/stream.ts';
import { resolveEffectiveBatchRevision } from '../../lib/suspensionDecision.ts';
import type { ConsumeOptions, RunStreamOutcome } from '../../lib/sse.ts';
import type { PendingAdmissionRecovery, RunSnapshot, StreamState, SuspensionBatch } from '../../types.ts';
import { BatchDecisionLocks } from '../batchDecisionLock.ts';
import { bumpDraftRevision, shouldClearDraftText } from '../draftRevisions.ts';
import {
  bumpSuspensionBatchRevision,
  isGapRecoveryRunOwned,
  mergeSubscribableStream,
  pickLatestSuspensionBatch,
  resolveAdoptRunAllowResume,
  retireRunSnapshotForRun,
  retireStreamForRun,
  runSequentialGapRecovery,
  shouldAdoptIncomingSnapshot,
  shouldAdvanceGapRecovery,
  suspensionBatchKey,
} from '../lifecycleTransitions.ts';
import { RunStreamManager } from '../runStreamManager.ts';
import {
  getSessionOutputSelection,
  resolveSessionOutputMode,
  setSessionOutputSelection,
  transferSessionOutputSelection,
} from '../sessionOutputContract.ts';
import type { SessionOutputSelections } from '../sessionOutputContract.ts';
import {
  PENDING_ADMISSION_RECOVERIES_KEY,
  isAdmissionOwner,
  readPendingAdmissionRecoveries,
  reconstructPendingAdmissionRecoveries,
  settleableAttachmentIds,
  shouldClearPendingOnDismiss,
  shouldSettleDraftText,
  writePendingAdmissionRecoveries,
} from '../submissionOwnership.ts';
import type { PendingSubmission, PendingSubmissions } from '../submissionOwnership.ts';

async function flush(times = 12): Promise<void> {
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
    revision: 7,
    profileId: 'order-assistant',
    model: 'demo-1',
    streamEpoch: 'epoch-1',
    lastCursor: '7:epoch-1:4',
    activeTurn: 2,
    turnCount: 2,
    createdAt: '2026-12-23T00:00:00Z',
    updatedAt: '2026-12-23T00:00:05Z',
    completedAt: null,
    errorCode: null,
    errorMessage: null,
    budget: {
      maxModelCalls: 10,
      maxToolCalls: 10,
      maxTotalTokens: 10000,
      maxWallTimeSeconds: 60,
      maxCostAmount: null,
      maxCostCurrency: null,
      usedModelCalls: 2,
      usedToolCalls: 1,
      usedInputTokens: 200,
      usedOutputTokens: 120,
      usedTotalTokens: 320,
      elapsedMillis: 1500,
      estimatedCostAmount: null,
      estimatedCostCurrency: null,
      turnCount: 2,
      unknownUsagePresent: false,
      exhausted: false,
    },
    contextUsage: null,
    suspension: null,
    children: [],
    unknownOutcomes: [],
    output: null,
    loopGuardNotices: [],
    ...overrides,
  };
}

function installMemorySessionStorage(): () => void {
  const data = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
    removeItem: (key: string) => { data.delete(key); },
    clear: () => { data.clear(); },
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    get length() { return data.size; },
  };
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', { value: mockStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { ...(originalWindow && typeof originalWindow === 'object' ? originalWindow : {}), sessionStorage: mockStorage },
    configurable: true,
    writable: true,
  });
  return () => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
    }
    if (originalStorage === undefined) {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', { value: originalStorage, configurable: true, writable: true });
    }
  };
}

// --- P1 #2/#3: Exhausted stream must NOT reopen on active-session detail refresh ---

test('P1 #2/#3: handleUnrecoverable detail refresh with active run does NOT reopen exhausted stream', async () => {
  let connectAttempts = 0;
  let unrecoverableCalls = 0;

  const manager = new RunStreamManager(
    {
      onConnection: () => undefined,
      onEvent: () => undefined,
      onTerminal: () => undefined,
      onDisconnect: () => undefined,
      onReconnected: () => undefined,
      onUnrecoverable: (_info, _error) => {
        unrecoverableCalls += 1;
        // Simulate StudioProvider.onActiveRun triggered by handleUnrecoverable()'s loadSession().
        const exhausted = manager.isTransportExhausted('run-exhausted');
        const allowResume = resolveAdoptRunAllowResume(!exhausted, exhausted);
        assert.equal(allowResume, false);
        manager.ensure('sess-1', 'run-exhausted', { streamEpoch: 'epoch-1', allowResume });
      },
    },
    {
      consumeRunEvents: () => {
        connectAttempts += 1;
        return Promise.reject(new ApiError('Bad Gateway', 502));
      },
      waitForReconnect: async () => true,
    },
  );

  manager.ensure('sess-1', 'run-exhausted', { streamEpoch: 'epoch-1' });
  await flush(30);

  assert.equal(unrecoverableCalls, 1);
  assert.equal(manager.isTransportExhausted('run-exhausted'), true);
  const attemptsAfterExhaustion = connectAttempts;

  // Additional detail refreshes passing allowResume: false (or omitted when exhausted) must stay blocked.
  manager.ensure('sess-1', 'run-exhausted', {
    streamEpoch: 'epoch-1',
    allowResume: resolveAdoptRunAllowResume(undefined, manager.isTransportExhausted('run-exhausted')),
  });
  await flush(10);
  assert.equal(connectAttempts, attemptsAfterExhaustion);
  assert.equal(manager.isTransportExhausted('run-exhausted'), true);

  // Explicit manualResync() clears exhaustion and opens a fresh connection.
  assert.equal(resolveAdoptRunAllowResume(true, manager.isTransportExhausted('run-exhausted')), true);
  manager.resume('sess-1', 'run-exhausted', 'epoch-1', '5:epoch-1:1');
  await flush(4);
  assert.equal(connectAttempts > attemptsAfterExhaustion, true);
  manager.abortAll();
});

// --- P1 #4/#5: Active-session detail refresh must NOT clobber live stream or snapshot ---

test('P1 #4/#5: active-session detail refresh preserves live stream text, thinking, toolCalls, budget, and cursor', () => {
  const liveSnapshot = makeSnapshot({ revision: 7, lastCursor: '7:epoch-1:4' });
  const staleSnapshot = makeSnapshot({ revision: 3, lastCursor: '3:epoch-1:1' });

  // Absent (synthetic rev-0) incoming snapshot must preserve existing live snapshot.
  const absentDecision = shouldAdoptIncomingSnapshot(liveSnapshot, null, 'run-1', 'subscribe');
  assert.equal(absentDecision.acceptIncoming, false);
  assert.equal(absentDecision.preserveExisting, true);

  // Stale HTTP snapshot must also preserve existing live snapshot.
  const staleDecision = shouldAdoptIncomingSnapshot(liveSnapshot, staleSnapshot, 'run-1', 'subscribe');
  assert.equal(staleDecision.acceptIncoming, false);
  assert.equal(staleDecision.preserveExisting, true);

  // Build rich live stream with text, thinking, tool call, budget, and cursor.
  let liveStream: StreamState = emptyStream('sess-1', 'run-1', 'connected');
  liveStream = reduceStreamEvent(liveStream, 'message.start', {
    sequence: 1,
    cursor: '5:epoch-1:1',
    streamEpoch: 'epoch-1',
    messageType: 'assistant',
    text: '正在分析订单',
  });
  liveStream = reduceStreamEvent(liveStream, 'message.delta', {
    sequence: 2,
    cursor: '5:epoch-1:2',
    streamEpoch: 'epoch-1',
    deltaType: 'thinking_delta',
    delta: '先检查库存再决定退款风险',
  });
  liveStream = reduceStreamEvent(liveStream, 'tool.execution_start', {
    sequence: 3,
    cursor: '5:epoch-1:3',
    streamEpoch: 'epoch-1',
    toolCallId: 'tc-1',
    toolName: 'query_order',
  });
  liveStream = {
    ...liveStream,
    streamEpoch: 'epoch-1',
    lastCursor: '5:epoch-1:3',
    transportCursor: '7:epoch-1:4',
    budget: liveSnapshot.budget,
    revision: 7,
    transportExhausted: true,
    connection: 'error',
    error: 'network drop',
  };

  const merged = mergeSubscribableStream(liveStream, {
    sessionId: 'sess-1',
    runId: 'run-1',
    streamEpoch: 'epoch-1',
    transportCursor: '4:epoch-1:1', // older cursor from REST detail
    initialMessages: [],
  });

  // Live content, budget, cursors, and exhaustion metadata must ALL survive untouched.
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.messages[0].text, '正在分析订单');
  assert.equal(merged.messages[0].thinking, '先检查库存再决定退款风险');
  assert.equal(merged.messages[0].toolCalls?.[0]?.name, 'query_order');
  assert.deepEqual(merged.budget, liveSnapshot.budget);
  assert.equal(merged.lastCursor, '5:epoch-1:3');
  assert.equal(merged.transportCursor, '7:epoch-1:4');
  assert.equal(merged.revision, 7);
  assert.equal(merged.transportExhausted, true);
  assert.equal(merged.connection, 'error');
  assert.equal(merged.error, 'network drop');
});

// --- P1 #2: Gap recovery must NOT clear messages or advance cursor when history refresh fails ---

test('P1 #2: gap recovery with failed history refresh keeps streamed messages and replay cursor intact', async () => {
  assert.equal(shouldAdvanceGapRecovery(true, false), false);
  assert.equal(shouldAdvanceGapRecovery(false, true), false);
  assert.equal(shouldAdvanceGapRecovery(false, false), false);
  assert.equal(shouldAdvanceGapRecovery(true, true), true);

  let streamedMessages = [{ id: 'msg-1', text: 'partial streamed answer' }];
  let projectedCursor = '5:epoch-1:2';
  const seenCursors: Array<string | null | undefined> = [];
  const streams: Array<{ options: ConsumeOptions; resolve: (v: RunStreamOutcome) => void }> = [];

  const manager = new RunStreamManager(
    {
      onConnection: () => undefined,
      onEvent: () => undefined,
      onTerminal: () => undefined,
      onDisconnect: () => undefined,
      onReconnected: () => undefined,
      onUnrecoverable: () => undefined,
      onGapRecover: async () => {
        const snapshotOk = true;
        const historyOk = false; // Simulate loadSession() returning false on transient error.
        if (!shouldAdvanceGapRecovery(snapshotOk, historyOk)) {
          throw new Error('回放缺口同步失败');
        }
        streamedMessages = [];
        projectedCursor = '12:epoch-1:0';
        return { action: 'reconnect', streamEpoch: 'epoch-1', afterCursor: '12:epoch-1:0', afterSequence: 0 };
      },
    },
    {
      consumeRunEvents: (options) => new Promise<RunStreamOutcome>((resolve) => {
        seenCursors.push(options.afterCursor);
        options.onOpen();
        streams.push({ options, resolve });
      }),
      waitForReconnect: async () => true,
    },
  );

  manager.ensure('sess-1', 'run-gap-hist', { streamEpoch: 'epoch-1', afterCursor: '5:epoch-1:2' });
  await flush();
  streams[0].options.onGap?.({ type: 'stream.gap' });
  streams[0].resolve('gap');
  await flush(16);

  // Messages and projected/replay cursors MUST stay untouched when history refresh failed.
  assert.equal(streamedMessages.length, 1);
  assert.equal(projectedCursor, '5:epoch-1:2');
  assert.equal(seenCursors[0], '5:epoch-1:2');
  assert.equal(seenCursors[1], '5:epoch-1:2');
  manager.abortAll();
});

// --- P1 #1: Admission recovery persists banner and settles draft with exact submittedRevision ---

test('P1 #1: reload reconstructs pendingAdmissionRecovery and reconciles with exact submittedRevision', () => {
  const restore = installMemorySessionStorage();
  try {
    const persistedBanner: Record<string, PendingAdmissionRecovery> = {
      'sess-a': {
        sessionId: 'sess-a',
        operationKey: 'op-a',
        text: 'refund ORD-1',
        source: 'composer',
        errorMessage: '提交结果待确认，请核对原操作状态',
        lastCheckedAt: '2026-12-23T00:00:00Z',
        status: 'CHECKING', // frozen mid-request before reload
        submittedRevision: 3,
        submittedAttachmentIds: ['att-1'],
        fingerprint: 'fp-a',
        contractId: 'order_analysis_v1',
      },
    };
    writePendingAdmissionRecoveries(persistedBanner);
    assert.ok(globalThis.sessionStorage.getItem(PENDING_ADMISSION_RECOVERIES_KEY));

    const pendingSlots: PendingSubmissions = {
      'sess-b:shortcut': {
        operationKey: 'op-b-short',
        text: 'shortcut prompt',
        source: 'shortcut',
        submittedRevision: 1,
      },
      'sess-b:composer': {
        operationKey: 'op-b-comp',
        text: 'user draft prompt',
        source: 'composer',
        submittedRevision: 4,
        submittedAttachmentIds: ['att-2'],
        fingerprint: 'fp-b',
      },
    };

    const reconstructed = reconstructPendingAdmissionRecoveries(
      pendingSlots,
      readPendingAdmissionRecoveries(),
    );

    // Persisted recovery is restored with CHECKING normalized to PENDING_CHECK and exact revision preserved.
    assert.equal(reconstructed['sess-a'].status, 'PENDING_CHECK');
    assert.equal(reconstructed['sess-a'].operationKey, 'op-a');
    assert.equal(reconstructed['sess-a'].submittedRevision, 3);
    assert.deepEqual(reconstructed['sess-a'].submittedAttachmentIds, ['att-1']);
    assert.equal(reconstructed['sess-a'].contractId, 'order_analysis_v1');

    // Orphaned pending slot reconstructs a banner and prefers composer over shortcut.
    assert.equal(reconstructed['sess-b'].status, 'PENDING_CHECK');
    assert.equal(reconstructed['sess-b'].source, 'composer');
    assert.equal(reconstructed['sess-b'].operationKey, 'op-b-comp');
    assert.equal(reconstructed['sess-b'].submittedRevision, 4);

    // Seeded draft revision clears unchanged draft after reload, but preserves post-reload edits.
    const revisions: Record<string, number> = {
      'sess-a': reconstructed['sess-a'].submittedRevision!,
      'sess-b': reconstructed['sess-b'].submittedRevision!,
    };
    assert.equal(
      shouldSettleDraftText('composer', shouldClearDraftText(revisions, 'sess-a', reconstructed['sess-a'].submittedRevision!)),
      true,
    );
    assert.deepEqual(settleableAttachmentIds('composer', reconstructed['sess-a'].submittedAttachmentIds!), ['att-1']);

    // Editing draft after reload bumps revision so reconciliation preserves the new draft text.
    bumpDraftRevision(revisions, 'sess-b');
    assert.equal(
      shouldSettleDraftText('composer', shouldClearDraftText(revisions, 'sess-b', reconstructed['sess-b'].submittedRevision!)),
      false,
    );
  } finally {
    restore();
  }
});

// --- P1 #7: Serialized batch approvals when runSnapshot is initially null ---

test('P1 #7: serialized batch approvals advance revision via batch cache when runSnapshot is null', async () => {
  const locks = new BatchDecisionLocks();
  const batchCache = new Map<string, SuspensionBatch>();
  const initialDetailBatch: SuspensionBatch = {
    batchId: 'batch-restored',
    runId: 'run-restored',
    revision: 1,
    state: 'OPEN',
    createdAt: '2026-12-23T00:00:00Z',
    serverTime: '2026-12-23T00:00:00Z',
    items: [],
  };
  // runSnapshot is intentionally null (restored UI renders from detail.suspension).
  const runSnapshot = null as RunSnapshot | null;
  let detailSuspension: SuspensionBatch | null = initialDetailBatch;
  const submittedRevisions: number[] = [];

  const submitQueued = (expectedRevision: number, mode: 'batch' | 'revisionOnly') => {
    const lockKey = suspensionBatchKey('sess-1', 'run-restored', 'batch-restored');
    return locks.run(lockKey, async () => {
      const latestBatch = pickLatestSuspensionBatch(
        'batch-restored',
        batchCache.get(lockKey),
        runSnapshot?.suspension,
        detailSuspension,
      );
      const effectiveRev = resolveEffectiveBatchRevision(expectedRevision, latestBatch, 'batch-restored');
      submittedRevisions.push(effectiveRev);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      if (mode === 'batch') {
        const nextBatch: SuspensionBatch = { ...initialDetailBatch, revision: effectiveRev + 1 };
        batchCache.set(lockKey, nextBatch);
        detailSuspension = nextBatch;
      } else {
        const nextRev = effectiveRev + 1;
        const bumped = bumpSuspensionBatchRevision(batchCache.get(lockKey) ?? detailSuspension, 'batch-restored', nextRev);
        if (bumped) {
          batchCache.set(lockKey, bumped);
          detailSuspension = bumped;
        }
      }
    });
  };

  await Promise.all([
    submitQueued(1, 'batch'),
    submitQueued(1, 'revisionOnly'),
    submitQueued(1, 'batch'),
  ]);

  assert.deepEqual(submittedRevisions, [1, 2, 3]);
  assert.equal(detailSuspension?.revision, 4);
});

// --- P2: Output policy mode preservation & retry fingerprint ---

test('P2: free-text NONE mode survives session creation, PROFILE_DEFAULT preserves strategy, and fingerprint distinguishes mode/strategy', async () => {
  let selections: SessionOutputSelections = {};
  // User picks explicit free-text mode before the first session exists.
  selections = setSessionOutputSelection(selections, null, null, 'AUTO', 'NONE');
  assert.equal(resolveSessionOutputMode(getSessionOutputSelection(selections, null)), 'NONE');

  // First submit creates session `sess-new` and transfers selection atomically.
  selections = transferSessionOutputSelection(selections, null, 'sess-new');
  assert.equal(resolveSessionOutputMode(getSessionOutputSelection(selections, null)), 'PROFILE_DEFAULT');
  assert.equal(resolveSessionOutputMode(getSessionOutputSelection(selections, 'sess-new')), 'NONE');

  // Switching to PROFILE_DEFAULT with explicit strategy override preserves strategy.
  selections = setSessionOutputSelection(selections, 'sess-new', null, 'TOOL_FALLBACK', 'PROFILE_DEFAULT');
  assert.equal(resolveSessionOutputMode(getSessionOutputSelection(selections, 'sess-new')), 'PROFILE_DEFAULT');
  assert.equal(getSessionOutputSelection(selections, 'sess-new').strategy, 'TOOL_FALLBACK');

  // Fingerprints distinguish outputMode and outputStrategy so retries generate fresh operationKeys.
  const fpNone = await submissionFingerprint('hello', [], null, undefined, 'order-assistant', false, 'NONE');
  const fpDefault = await submissionFingerprint('hello', [], null, undefined, 'order-assistant', false, 'PROFILE_DEFAULT');
  const fpDefaultTool = await submissionFingerprint('hello', [], null, 'TOOL_FALLBACK', 'order-assistant', false, 'PROFILE_DEFAULT');
  const fpContract = await submissionFingerprint('hello', [], 'order_analysis_v1', 'AUTO', 'order-assistant', false, 'CONTRACT');
  const fpContractNative = await submissionFingerprint('hello', [], 'order_analysis_v1', 'NATIVE_JSON_SCHEMA', 'order-assistant', false, 'CONTRACT');

  assert.equal(new Set([fpNone, fpDefault, fpDefaultTool, fpContract, fpContractNative]).size, 5);
});

// --- P1-D1: Stale adoption cannot reactivate a settled or parked run ---

test('P1-D1: stale RUNNING adoption ignores terminal and parked snapshots without downgrading state', () => {
  const completedSnapshot = makeSnapshot({ state: 'COMPLETED', phase: 'COMPLETED', revision: 7 });
  const suspendedSnapshot = makeSnapshot({ state: 'SUSPENDED', phase: 'SUSPENDED', revision: 7 });
  const unknownSnapshot = makeSnapshot({ state: 'OUTCOME_UNKNOWN', phase: 'OUTCOME_UNKNOWN', revision: 7 });
  const staleRunning = makeSnapshot({ state: 'RUNNING', phase: 'RUNNING', revision: 6 });
  const equalRevRunning = makeSnapshot({ state: 'RUNNING', phase: 'RUNNING', revision: 7 });
  const higherRevRunning = makeSnapshot({ state: 'RUNNING', phase: 'RUNNING', revision: 8 });
  const nextEpochRunning = makeSnapshot({ state: 'RUNNING', phase: 'RUNNING', revision: 1, streamEpoch: 'epoch-2' });

  // COMPLETED cannot be reactivated by older, equal, newer, or absent RUNNING adoption.
  for (const incoming of [staleRunning, equalRevRunning, higherRevRunning, null]) {
    const decision = shouldAdoptIncomingSnapshot(completedSnapshot, incoming, 'run-1', 'subscribe');
    assert.equal(decision.acceptIncoming, false);
    assert.equal(decision.force, false);
    assert.equal(decision.preserveExisting, true);
    assert.equal(decision.ignoreStale, true);
  }

  // SUSPENDED and OUTCOME_UNKNOWN cannot be reactivated at equal or lower revision without allowResume.
  for (const parked of [suspendedSnapshot, unknownSnapshot]) {
    for (const incoming of [staleRunning, equalRevRunning, null]) {
      const blocked = shouldAdoptIncomingSnapshot(parked, incoming, 'run-1', 'subscribe');
      assert.equal(blocked.acceptIncoming, false);
      assert.equal(blocked.force, false);
      assert.equal(blocked.preserveExisting, true);
      assert.equal(blocked.ignoreStale, true);
    }
    const cancelBlocked = shouldAdoptIncomingSnapshot(parked, equalRevRunning, 'run-1', 'subscribe_cancel_pending');
    assert.equal(cancelBlocked.ignoreStale, true);

    // Explicit resume, newer revision, or new epoch may advance a parked run.
    const resumed = shouldAdoptIncomingSnapshot(parked, equalRevRunning, 'run-1', 'subscribe', true);
    assert.equal(resumed.acceptIncoming, true);
    assert.equal(resumed.force, false);
    assert.equal(resumed.ignoreStale, false);

    const advanced = shouldAdoptIncomingSnapshot(parked, higherRevRunning, 'run-1', 'subscribe');
    assert.equal(advanced.acceptIncoming, true);
    assert.equal(advanced.force, false);
    assert.equal(advanced.ignoreStale, false);

    const epochReset = shouldAdoptIncomingSnapshot(parked, nextEpochRunning, 'run-1', 'subscribe');
    assert.equal(epochReset.acceptIncoming, true);
    assert.equal(epochReset.ignoreStale, false);
  }

  // Stale SUSPENDED snapshot cannot overwrite a newer RUNNING snapshot (never force non-terminal).
  const runningRev9 = makeSnapshot({ state: 'RUNNING', phase: 'RUNNING', revision: 9 });
  const stalePark = shouldAdoptIncomingSnapshot(runningRev9, suspendedSnapshot, 'run-1', 'park_suspended');
  assert.equal(stalePark.acceptIncoming, false);
  assert.equal(stalePark.force, false);
  assert.equal(stalePark.ignoreStale, true);

  // Terminal transition may still force-overwrite an active run snapshot.
  const finish = shouldAdoptIncomingSnapshot(runningRev9, completedSnapshot, 'run-1', 'finish_terminal');
  assert.equal(finish.acceptIncoming, true);
  assert.equal(finish.force, true);
  assert.equal(finish.ignoreStale, false);
});

// --- P1-D2: Sequential gap recovery eliminates snapshot/history race ---

test('P1-D2: runSequentialGapRecovery fetches snapshot strictly before history and fails on either error', async () => {
  const order: string[] = [];
  const terminal = makeSnapshot({ state: 'COMPLETED', phase: 'COMPLETED', revision: 12 });
  let releaseSnapshot!: () => void;
  const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });

  const recoveryPromise = runSequentialGapRecovery({
    fetchSnapshot: async () => {
      order.push('snapshot:start');
      await snapshotGate;
      order.push('snapshot:done');
      return terminal;
    },
    fetchHistory: async () => {
      order.push('history:start');
      order.push('history:done');
      return true;
    },
  });

  await flush(4);
  // History MUST NOT start while snapshot fetch is still pending.
  assert.deepEqual(order, ['snapshot:start']);
  releaseSnapshot();
  const result = await recoveryPromise;
  assert.equal(result, terminal);
  assert.deepEqual(order, ['snapshot:start', 'snapshot:done', 'history:start', 'history:done']);

  // Null or rejected snapshot must throw without calling fetchHistory.
  let historyCalled = false;
  await assert.rejects(
    () => runSequentialGapRecovery({
      fetchSnapshot: async () => null,
      fetchHistory: async () => { historyCalled = true; return true; },
    }),
    /回放缺口同步失败/,
  );
  assert.equal(historyCalled, false);

  await assert.rejects(
    () => runSequentialGapRecovery({
      fetchSnapshot: async () => { throw new Error('network down'); },
      fetchHistory: async () => { historyCalled = true; return true; },
    }),
    /回放缺口同步失败/,
  );
  assert.equal(historyCalled, false);

  // False or rejected history must throw after snapshot resolved.
  await assert.rejects(
    () => runSequentialGapRecovery({
      fetchSnapshot: async () => terminal,
      fetchHistory: async () => false,
    }),
    /回放缺口同步失败/,
  );
  await assert.rejects(
    () => runSequentialGapRecovery({
      fetchSnapshot: async () => terminal,
      fetchHistory: async () => { throw new Error('history 500'); },
    }),
    /回放缺口同步失败/,
  );
});

// --- P1-D3: Admission operation-key ownership guards ---

test('P1-D3: delayed reconciliation for operation A cannot overwrite or clear operation B', () => {
  const recoveryB: PendingAdmissionRecovery = {
    sessionId: 'sess-1',
    operationKey: 'op-B',
    text: 'new prompt',
    source: 'composer',
    errorMessage: 'pending',
    lastCheckedAt: '2026-12-23T00:00:00Z',
    status: 'PENDING_CHECK',
  };
  const pendingA: PendingSubmission = {
    operationKey: 'op-A',
    text: 'old prompt',
    source: 'composer',
  };
  const pendingB: PendingSubmission = {
    operationKey: 'op-B',
    text: 'new prompt',
    source: 'composer',
  };

  // Recovery banner is authoritative: op-A loses ownership once op-B owns recovery even if pending still holds op-A.
  assert.equal(isAdmissionOwner(recoveryB, pendingA, 'op-A'), false);
  assert.equal(isAdmissionOwner(recoveryB, pendingB, 'op-A'), false);
  assert.equal(isAdmissionOwner(recoveryB, pendingB, 'op-B'), true);

  // After dismiss (both recovery and pending cleared), op-A no longer owns the session.
  assert.equal(isAdmissionOwner(null, undefined, 'op-A'), false);
  assert.equal(isAdmissionOwner(undefined, undefined, ''), false);

  // When no recovery banner exists yet, pending slot determines ownership.
  assert.equal(isAdmissionOwner(null, pendingA, 'op-A'), true);
  assert.equal(isAdmissionOwner(null, pendingB, 'op-A'), false);

  // Simulate delayed settlement/reconciliation for A after B took over.
  let recovery: PendingAdmissionRecovery | null = recoveryB;
  let pending: PendingSubmission | null = pendingB;
  let draftsCleared = false;
  const settleWithGuard = (expectedKey: string): void => {
    if (!isAdmissionOwner(recovery, pending, expectedKey)) return;
    if (pending?.operationKey === expectedKey) pending = null;
    if (recovery?.operationKey === expectedKey) recovery = null;
    draftsCleared = true;
  };
  settleWithGuard('op-A');
  assert.equal(recovery?.operationKey, 'op-B');
  assert.equal(pending?.operationKey, 'op-B');
  assert.equal(draftsCleared, false);

  // B's own settlement clears cleanly.
  settleWithGuard('op-B');
  assert.equal(recovery, null);
  assert.equal(pending, null);
  assert.equal(draftsCleared, true);
});

// --- P1-D4: Parked-run resume without snapshot payload exits SUSPENDED into subscribe ---

test('P1-D4: existingParked with null incoming snapshot exits SUSPENDED only when allowResume is true', () => {
  const suspendedSnapshot = makeSnapshot({ state: 'SUSPENDED', phase: 'SUSPENDED', revision: 7 });
  const unknownSnapshot = makeSnapshot({ state: 'OUTCOME_UNKNOWN', phase: 'OUTCOME_UNKNOWN', revision: 9 });

  for (const parked of [suspendedSnapshot, unknownSnapshot]) {
    // Omitted or false allowResume must stay blocked and preserve the parked snapshot.
    for (const allowResume of [undefined, false] as const) {
      const blocked = shouldAdoptIncomingSnapshot(parked, null, 'run-1', 'subscribe', allowResume);
      assert.equal(blocked.acceptIncoming, false);
      assert.equal(blocked.force, false);
      assert.equal(blocked.preserveExisting, true);
      assert.equal(blocked.ignoreStale, true);
    }

    // Explicit allowResume=true must drop preserveExisting so adoptRun exits SUSPENDED into subscribe.
    const resumed = shouldAdoptIncomingSnapshot(parked, null, 'run-1', 'subscribe', true);
    assert.equal(resumed.acceptIncoming, false);
    assert.equal(resumed.force, false);
    assert.equal(resumed.preserveExisting, false);
    assert.equal(resumed.ignoreStale, false);

    const resumedCancelPending = shouldAdoptIncomingSnapshot(parked, null, 'run-1', 'subscribe_cancel_pending', true);
    assert.equal(resumedCancelPending.acceptIncoming, false);
    assert.equal(resumedCancelPending.force, false);
    assert.equal(resumedCancelPending.preserveExisting, false);
    assert.equal(resumedCancelPending.ignoreStale, false);
  }

  // Non-parked same-run subscribable adoption with null incoming snapshot still preserves live snapshot.
  const runningSnapshot = makeSnapshot({ state: 'RUNNING', phase: 'RUNNING', revision: 7 });
  const keepRunning = shouldAdoptIncomingSnapshot(runningSnapshot, null, 'run-1', 'subscribe', true);
  assert.equal(keepRunning.acceptIncoming, false);
  assert.equal(keepRunning.preserveExisting, true);
  assert.equal(keepRunning.ignoreStale, false);
});

// --- P1-D5: Gap recovery run-ownership guards ---

test('P1-D5: isGapRecoveryRunOwned rejects cross-run stream, snapshot, activeRunId, suspendedRunId, or latestRunId ownership', () => {
  // All matching or absent/empty tracked IDs remain owned by run-A.
  assert.equal(isGapRecoveryRunOwned('run-A', 'run-A', 'run-A', 'run-A', 'run-A', 'run-A'), true);
  assert.equal(isGapRecoveryRunOwned(null, null, null, 'run-A', null, null), true);
  assert.equal(isGapRecoveryRunOwned(undefined, '', '  ', 'run-A', undefined, ''), true);
  assert.equal(isGapRecoveryRunOwned('run-A', null, 'run-A', 'run-A', null, 'run-A'), true);

  // Any mismatching non-empty run ID means run-B has taken over and run-A must abort cleanup/writes.
  assert.equal(isGapRecoveryRunOwned('run-B', 'run-A', 'run-A', 'run-A'), false);
  assert.equal(isGapRecoveryRunOwned('run-A', 'run-B', 'run-A', 'run-A'), false);
  assert.equal(isGapRecoveryRunOwned('run-A', 'run-A', 'run-B', 'run-A'), false);
  assert.equal(isGapRecoveryRunOwned(null, null, 'run-B', 'run-A'), false);
  assert.equal(isGapRecoveryRunOwned('run-B', null, null, 'run-A'), false);
  assert.equal(isGapRecoveryRunOwned(null, 'run-B', null, 'run-A'), false);

  // Backend projects activeRunId = null for SUSPENDED/OUTCOME_UNKNOWN runs; newer parked run B
  // surfaced via suspendedRunId or latestRunId must still block run A from overwriting state.
  assert.equal(isGapRecoveryRunOwned('run-A', 'run-A', null, 'run-A', 'run-B', 'run-A'), false);
  assert.equal(isGapRecoveryRunOwned('run-A', 'run-A', null, 'run-A', null, 'run-B'), false);
  assert.equal(isGapRecoveryRunOwned('run-A', 'run-A', null, 'run-A', 'run-B', 'run-B'), false);

  // Empty target run ID never owns recovery.
  assert.equal(isGapRecoveryRunOwned(null, null, null, ''), false);
});

// --- P1-05: Dismissing admission recovery banner preserves durable pending ownership ---

test('P1-05: shouldClearPendingOnDismiss never discards durable pending operationKey ownership', () => {
  const recoveryA: PendingAdmissionRecovery = {
    sessionId: 'sess-1',
    operationKey: 'op-A',
    text: 'old prompt',
    source: 'composer',
    errorMessage: 'pending',
    lastCheckedAt: '2026-12-23T00:00:00Z',
    status: 'PENDING_CHECK',
  };
  const pendingA: PendingSubmission = {
    operationKey: 'op-A',
    text: 'old prompt',
    source: 'composer',
  };
  const pendingB: PendingSubmission = {
    operationKey: 'op-B',
    text: 'new prompt',
    source: 'composer',
  };

  assert.equal(shouldClearPendingOnDismiss(recoveryA, pendingA), false);
  assert.equal(shouldClearPendingOnDismiss(recoveryA, pendingB), false);
  assert.equal(shouldClearPendingOnDismiss(recoveryA, undefined), false);
  assert.equal(shouldClearPendingOnDismiss(recoveryA, null), false);
  assert.equal(shouldClearPendingOnDismiss(null, pendingA), false);
  assert.equal(shouldClearPendingOnDismiss(undefined, pendingA), false);
});

// --- Wave 19: Conditional retirement of superseded run stream and snapshot ---

test('Wave 19: retireStreamForRun and retireRunSnapshotForRun remove stale run A while preserving run B', () => {
  const streamA: StreamState = {
    ...emptyStream('sess-1', 'run-A', 'error'),
    error: 'gap recovery aborted',
  };
  const streamB: StreamState = {
    ...emptyStream('sess-1', 'run-B', 'connected'),
  };
  const snapshotA = makeSnapshot({ runId: 'run-A', state: 'RUNNING', revision: 4 });
  const snapshotB = makeSnapshot({ runId: 'run-B', state: 'OUTCOME_UNKNOWN', phase: 'OUTCOME_UNKNOWN', revision: 9 });

  const streamsWithA: Record<string, StreamState> = { 'sess-1': streamA };
  const retiredStreams = retireStreamForRun(streamsWithA, 'sess-1', 'run-A');
  assert.equal('sess-1' in retiredStreams, false);

  const streamsWithB: Record<string, StreamState> = { 'sess-1': streamB };
  assert.equal(retireStreamForRun(streamsWithB, 'sess-1', 'run-A'), streamsWithB);

  const snapshotsWithA: Record<string, RunSnapshot> = { 'sess-1': snapshotA };
  const retiredSnapshots = retireRunSnapshotForRun(snapshotsWithA, 'sess-1', 'run-A');
  assert.equal('sess-1' in retiredSnapshots, false);

  const snapshotsWithB: Record<string, RunSnapshot> = { 'sess-1': snapshotB };
  assert.equal(retireRunSnapshotForRun(snapshotsWithB, 'sess-1', 'run-A'), snapshotsWithB);
});
