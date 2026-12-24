/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../lib/api.ts';
import type { RunSnapshot, SessionDetail, StreamState } from '../../types.ts';
import { emptyStream } from '../../lib/stream.ts';
import { createAcceptedRunSnapshot } from '../runReducer.ts';
import { SessionLifecycleGeneration } from '../sessionLifecycleGeneration.ts';
import {
  clearRunCommandKey,
  getOrCreateRunCommandKey,
  runCommandKeySlot,
} from '../runCommandKeys.ts';
import {
  isGapRecoveryRunOwned,
  isGapRecoverySnapshotStale,
  replacementRunIdForDetail,
  resolveGapRecoveryReplacement,
  retireStreamForRun,
  runSequentialGapRecovery,
} from '../lifecycleTransitions.ts';
import { classifyRunAdoption, shouldApplyAuthoritativeSnapshot } from '../snapshotReconciliation.ts';

/** Builds a complete run snapshot fixture with a stable stream epoch. */
function makeSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    ...createAcceptedRunSnapshot({ sessionId: 'sess-1', runId: 'run-A', streamEpoch: 'epoch-1' }),
    ...overrides,
  };
}

/** Builds the smallest session detail needed to compose lifecycle recovery decisions. */
function makeDetail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    sessionId: 'sess-1',
    title: 'Session',
    version: 1,
    tipEntryId: null,
    activeRunId: null,
    messages: [],
    children: [],
    streamEpoch: 'epoch-1',
    ...overrides,
  };
}

test('gap recovery rejects a suspended snapshot when approval resume lands before history returns', async () => {
  let detail = makeDetail({ suspendedRunId: 'run-A', latestRunId: 'run-A', runState: 'SUSPENDED' });
  const parked = makeSnapshot({ state: 'SUSPENDED', phase: 'SUSPENDED', revision: 7, lastCursor: '7:epoch-1:3' });
  const running = makeSnapshot({ state: 'RUNNING', phase: 'RUNNING', revision: 7, lastCursor: '7:epoch-1:2' });

  const recovered = await runSequentialGapRecovery({
    fetchSnapshot: async () => parked,
    fetchHistory: async () => {
      detail = makeDetail({ activeRunId: 'run-A', latestRunId: 'run-A', runState: 'RUNNING' });
      return true;
    },
  });

  assert.equal(classifyRunAdoption(detail.runState), 'subscribe');
  assert.equal(isGapRecoverySnapshotStale(recovered, detail, 'run-A', 'epoch-1'), true);
  assert.equal(shouldApplyAuthoritativeSnapshot(running, recovered, { force: true }), false);
});

test('Run A terminal cleanup preserves Run B stream installed while history was loading', async () => {
  let detail = makeDetail({ latestRunId: 'run-A', runState: 'COMPLETED' });
  let streams: Record<string, StreamState> = { 'sess-1': emptyStream('sess-1', 'run-A') };
  let releaseHistory!: () => void;
  const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
  const terminalCleanup = (async () => {
    await historyGate;
    assert.equal(replacementRunIdForDetail(detail, 'run-A'), 'run-B');
    streams = retireStreamForRun(streams, 'sess-1', 'run-A');
  })();

  detail = makeDetail({ activeRunId: 'run-B', latestRunId: 'run-B', runState: 'RUNNING' });
  streams = { 'sess-1': emptyStream('sess-1', 'run-B') };
  releaseHistory();
  await terminalCleanup;

  assert.equal(streams['sess-1'].runId, 'run-B');
});

test('delayed Run A session history is discarded after Run B acceptance advances the generation', async () => {
  const generations = new SessionLifecycleGeneration();
  let visibleRunId = 'run-A';
  let resolveHistory!: (runId: string) => void;
  const historyResponse = new Promise<string>((resolve) => { resolveHistory = resolve; });
  const loadSession = (async () => {
    const startedAt = generations.current('sess-1');
    const responseRunId = await historyResponse;
    if (!generations.isCurrent('sess-1', startedAt)) return false;
    visibleRunId = responseRunId;
    return true;
  })();

  visibleRunId = 'run-B';
  generations.advance('sess-1');
  resolveHistory('run-A');

  assert.equal(await loadSession, false);
  assert.equal(visibleRunId, 'run-B');
});

test('manual resync leaves cursor and transport exhaustion unchanged when history fails', async () => {
  const originalStream = {
    ...emptyStream('sess-1', 'run-A', 'error'),
    lastCursor: '5:epoch-1:2',
    transportCursor: '6:epoch-1:3',
    streamGap: true,
    transportExhausted: true,
  };
  let stream: StreamState = originalStream;
  let applied = false;

  try {
    const snapshot = await runSequentialGapRecovery({
      fetchSnapshot: async () => makeSnapshot({ lastCursor: '12:epoch-1:0' }),
      fetchHistory: async () => false,
    });
    stream = {
      ...stream,
      lastCursor: typeof snapshot.lastCursor === 'string' ? snapshot.lastCursor : null,
      transportExhausted: false,
      streamGap: false,
    };
    applied = true;
  } catch {
    // manualResync only rebuilds cursors after the sequential recovery helper succeeds.
  }

  assert.equal(applied, false);
  assert.equal(stream, originalStream);
  assert.equal(stream.lastCursor, '5:epoch-1:2');
  assert.equal(stream.transportCursor, '6:epoch-1:3');
  assert.equal(stream.transportExhausted, true);
  assert.equal(stream.streamGap, true);
});

test('ambiguous steer retry reuses its payload key and a definitive response clears it', async () => {
  const pendingKeys = new Map<string, string>();
  const sentKeys: string[] = [];
  const slot = runCommandKeySlot('sess-1', 'run-A', 'steer', 'continue the review');
  let nextKey = 0;
  const dispatch = async (respond: () => Promise<{ accepted: boolean }>): Promise<string> => {
    const operationKey = getOrCreateRunCommandKey(pendingKeys, slot, () => `command-${++nextKey}`);
    sentKeys.push(operationKey);
    await respond();
    clearRunCommandKey(pendingKeys, slot);
    return operationKey;
  };

  await assert.rejects(
    () => dispatch(async () => { throw new ApiError('network lost', 0, { retryable: true }); }),
    (error: unknown) => error instanceof ApiError && error.status === 0,
  );
  const retriedKey = await dispatch(async () => ({ accepted: true }));

  assert.equal(sentKeys[0], sentKeys[1]);
  assert.equal(retriedKey, sentKeys[0]);
  assert.equal(pendingKeys.has(slot), false);
  assert.notEqual(getOrCreateRunCommandKey(pendingKeys, slot, () => `command-${++nextKey}`), retriedKey);
});

test('gap recovery explicitly hydrates active and parked Run B replacements', async () => {
  const replacements = [
    {
      detail: makeDetail({ activeRunId: 'run-B', latestRunId: 'run-B', runState: 'RUNNING' }),
      allowResume: true,
    },
    {
      detail: makeDetail({ suspendedRunId: 'run-B', latestRunId: 'run-B', runState: 'SUSPENDED' }),
      allowResume: false,
    },
  ];

  for (const replacementCase of replacements) {
    let detail = makeDetail({ activeRunId: 'run-A', latestRunId: 'run-A', runState: 'RUNNING' });
    const snapshot = await runSequentialGapRecovery({
      fetchSnapshot: async () => makeSnapshot(),
      fetchHistory: async () => {
        detail = replacementCase.detail;
        return true;
      },
    });
    assert.equal(snapshot.runId, 'run-A');

    const runOwned = isGapRecoveryRunOwned(
      'run-A',
      'run-A',
      detail.activeRunId,
      'run-A',
      detail.suspendedRunId,
      detail.latestRunId,
    );
    assert.equal(runOwned, false);
    const replacement = resolveGapRecoveryReplacement(detail, 'run-A');
    assert.ok(replacement);
    assert.equal(replacement.runId, 'run-B');
    assert.equal(replacement.allowResume, replacementCase.allowResume);
    assert.equal(replacement.hydrateSnapshot, true);
    assert.equal(replacement.silent, true);
    assert.deepEqual(
      { state: replacement.state, streamEpoch: replacement.streamEpoch },
      { state: replacementCase.detail.runState ?? null, streamEpoch: 'epoch-1' },
    );
  }
});
