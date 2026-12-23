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
  mergeSubscribableStream,
  pickLatestSuspensionBatch,
  resolveAdoptRunAllowResume,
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
  readPendingAdmissionRecoveries,
  reconstructPendingAdmissionRecoveries,
  settleableAttachmentIds,
  shouldSettleDraftText,
  writePendingAdmissionRecoveries,
} from '../submissionOwnership.ts';
import type { PendingSubmissions } from '../submissionOwnership.ts';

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
