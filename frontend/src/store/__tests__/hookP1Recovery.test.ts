/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RunSnapshot, SessionDetail } from '../../types.ts';

/** Resolves extensionless production imports only for Node's native TypeScript test runner. */
function isModuleNotFound(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && error.code === 'ERR_MODULE_NOT_FOUND',
  );
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      !specifier.startsWith('.')
      || context.parentURL?.includes('/node_modules/')
      || /(?:^|\/)[^/]+\.[^/]+$/.test(specifier)
    ) {
      return nextResolve(specifier, context);
    }
    for (const extension of ['.ts', '.tsx', '.js']) {
      try {
        return nextResolve(`${specifier}${extension}`, context);
      } catch (error) {
        if (!isModuleNotFound(error)) throw error;
      }
    }
    return nextResolve(specifier, context);
  },
});

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/components/ui/ToastProvider.tsx')) {
      return { format: 'module', shortCircuit: true, source: 'export function useToast() { return { pushToast() {} }; }' };
    }
    return nextLoad(url, context);
  },
});

const { useRunLifecycle } = await import('../useRunLifecycle.ts');
const { api } = await import('../../lib/api.ts');
const { useSessionCatalog } = await import('../useSessionCatalog.ts');
const {
  isGapRecoverySnapshotStale,
  isSnapshotStaleAgainstDetail,
  runSequentialGapRecovery,
} = await import('../lifecycleTransitions.ts');
const { shouldApplyAuthoritativeSnapshot } = await import('../snapshotReconciliation.ts');
import { pickNewerCursor } from '../snapshotReconciliation.ts';

const sessionId = 'session-p1';

/** Builds the complete wire snapshot shape used by the lifecycle hook. */
function snapshot(runId: string, state: string, revision = 7, lastCursor: string | number = 20): RunSnapshot {
  return {
    sessionId, runId, state, phase: null, revision, profileId: null, model: null,
    streamEpoch: 'epoch-1', lastCursor, activeTurn: 0, turnCount: 0,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    completedAt: null, errorCode: null, errorMessage: null, budget: null,
    contextUsage: null, suspension: null, children: [], unknownOutcomes: [],
    output: null, loopGuardNotices: [],
  };
}

/** Keeps only the session fields read by recovery and catalog paths. */
function detail(runState: string, runId: string): SessionDetail {
  return {
    sessionId, title: 'Recovery test', version: 1, tipEntryId: null,
    activeRunId: ['COMPLETED', 'FAILED', 'SUSPENDED', 'OUTCOME_UNKNOWN'].includes(runState) ? null : runId,
    suspendedRunId: ['SUSPENDED', 'OUTCOME_UNKNOWN'].includes(runState) ? runId : null,
    latestRunId: runId, runState, messages: [],
  } as unknown as SessionDetail;
}

/** Builds a direct hook harness with mutable detail state for lifecycle race regressions. */
function createLifecycleHarness(
  initialDetail: SessionDetail,
  loadSession: (...args: unknown[]) => Promise<boolean> = async () => true,
): { lifecycle: ReturnType<typeof useRunLifecycle>; detailsRef: { current: Record<string, SessionDetail> } } {
  const detailsRef = { current: { [sessionId]: initialDetail } };
  let generation = 0;
  const params = {
    mountedRef: { current: true }, selectedSessionIdRef: { current: sessionId },
    sessionsRef: { current: [] }, detailsRef,
    contextUsagesRef: { current: {} }, setSessions: () => undefined,
    setDetails: (update: (current: typeof detailsRef.current) => typeof detailsRef.current) => {
      detailsRef.current = update(detailsRef.current);
    },
    advanceLifecycleGeneration: () => ++generation,
    currentLifecycleGeneration: () => generation,
    isLifecycleGenerationCurrent: (_id: string, value: number) => value === generation,
    loadSession, loadSessions: async () => undefined, loadTree: async () => false,
    loadContextUsage: async () => undefined, applyContextUsageUpdate: () => undefined,
    syncChildrenFromSnapshotRef: { current: () => undefined },
    refreshSessionApprovalsRef: { current: async () => undefined }, pushToast: () => undefined,
  } as unknown as Parameters<typeof useRunLifecycle>[0];
  let lifecycle!: ReturnType<typeof useRunLifecycle>;
  function Harness(): null { lifecycle = useRunLifecycle(params); return null; }
  renderToStaticMarkup(createElement(Harness));
  return { lifecycle, detailsRef };
}

test('P1-01 retries stale replacement snapshots without replacing fresher lifecycle detail', async () => {
  const oldGetRun = api.getRun;
  const fetchedRunIds: string[] = [];
  Object.assign(api, {
    getRun: async (_id: string, runId: string) => {
      fetchedRunIds.push(runId);
      return snapshot(runId, 'RUNNING');
    },
  });
  try {
    for (const state of ['CANCEL_REQUESTED', 'SUSPENDED', 'COMPLETED']) {
      const latest = detail(state, 'run-b');
      const { lifecycle, detailsRef } = createLifecycleHarness(latest);
      lifecycle.commitStreams((current) => ({
        ...current,
        [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
      }));
      lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
      const manager = lifecycle.getRunManager() as unknown as {
        ensure: (sessionId: string, runId: string, options?: unknown) => void;
        callbacks: { onGapRecover: (info: { sessionId: string; runId: string }, event: unknown) => Promise<unknown> };
      };
      const ensured: string[] = [];
      const originalEnsure = manager.ensure.bind(manager);
      manager.ensure = (_sid: string, runId: string) => { ensured.push(runId); };
      try {
        const firstBFetch = fetchedRunIds.filter((runId) => runId === 'run-b').length;
        const result = await manager.callbacks.onGapRecover({ sessionId, runId: 'run-a' }, {});
        assert.deepEqual(result, { action: 'close' });
        assert.equal(fetchedRunIds.filter((runId) => runId === 'run-b').length - firstBFetch, 3);
        assert.strictEqual(detailsRef.current[sessionId], latest);
        assert.equal(lifecycle.runSnapshotsRef.current[sessionId], undefined);
        assert.deepEqual(ensured, state === 'CANCEL_REQUESTED' ? ['run-b'] : []);
      } finally {
        manager.ensure = originalEnsure;
      }
    }
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('P1-02 allows authoritative Run B refresh despite a cached completed Run A snapshot', async () => {
  const oldGetRun = api.getRun;
  let responseState = 'SUSPENDED';
  Object.assign(api, {
    getRun: async (_id: string, runId: string) => snapshot(runId, runId === 'run-b' ? responseState : 'COMPLETED'),
  });
  try {
    for (const state of ['SUSPENDED', 'OUTCOME_UNKNOWN', 'COMPLETED']) {
      responseState = state;
      const { lifecycle } = createLifecycleHarness(detail(state, 'run-b'));
      lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'COMPLETED') }));
      const refreshed = await lifecycle.refreshRunSnapshot(sessionId, 'run-b');
      assert.equal(refreshed?.runId, 'run-b');
      assert.equal(refreshed?.state, state);
      assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.runId, 'run-b');
    }
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('P1-04 manual resync stops Run A and drops its delayed completion event after Run B takes ownership', async () => {
  const oldGetRun = api.getRun;
  let historyReads = 0;
  const detailA = detail('RUNNING', 'run-a');
  const detailB = detail('SUSPENDED', 'run-b');
  const { lifecycle, detailsRef } = createLifecycleHarness(detailA, async () => {
    historyReads += 1;
    detailsRef.current = { ...detailsRef.current, [sessionId]: detailB };
    return true;
  });
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    connections: Map<string, { sessionId: string; runId: string; controller: AbortController; terminal: boolean }>;
    callbacks: { onEvent: (sessionId: string, runId: string, eventName: string, event: unknown) => void };
  };
  const oldController = new AbortController();
  manager.connections.set('run-a', {
    sessionId, runId: 'run-a', controller: oldController, terminal: false,
  });
  Object.assign(api, {
    getRun: async (_id: string, runId: string) => snapshot(runId, runId === 'run-a' ? 'RUNNING' : 'SUSPENDED'),
  });
  try {
    await lifecycle.manualResync();
    assert.equal(historyReads, 3);
    assert.equal(oldController.signal.aborted, true);
    assert.equal(manager.connections.has('run-a'), false);
    const runB = lifecycle.runSnapshotsRef.current[sessionId];
    const runBDetail = detailsRef.current[sessionId];
    assert.equal(runB?.runId, 'run-b');
    assert.equal(runB?.state, 'SUSPENDED');
    manager.callbacks.onEvent(sessionId, 'run-a', 'run.completed', { state: 'COMPLETED' });
    assert.strictEqual(lifecycle.runSnapshotsRef.current[sessionId], runB);
    assert.strictEqual(detailsRef.current[sessionId], runBDetail);
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('P1-01 rejects stale run state and cursor regressions even when forced', () => {
  const running = snapshot('run-a', 'RUNNING', 7, 19);
  assert.equal(isGapRecoverySnapshotStale(running, detail('COMPLETED', 'run-a'), 'run-a'), true);
  assert.equal(isGapRecoverySnapshotStale(running, detail('CANCEL_REQUESTED', 'run-a'), 'run-a'), true);
  assert.equal(
    shouldApplyAuthoritativeSnapshot(snapshot('run-a', 'CANCEL_REQUESTED', 7, 20), running, { force: true }),
    false,
  );
});

test('P1-03 ignores delayed Run B hydration after accepted Run C advances the generation', async () => {
  const originalFetch = globalThis.fetch;
  let generation = 0;
  let resolveRunB!: (response: Response) => void;
  let markRunBRequested!: () => void;
  const runBRequested = new Promise<void>((resolve) => { markRunBRequested = resolve; });
  const runBResponse = new Promise<Response>((resolve) => { resolveRunB = resolve; });
  const params = {
    mountedRef: { current: true }, selectedSessionIdRef: { current: sessionId },
    sessionsRef: { current: [] }, detailsRef: { current: { [sessionId]: detail('COMPLETED', 'run-c') } },
    contextUsagesRef: { current: {} }, setSessions: () => undefined, setDetails: () => undefined,
    advanceLifecycleGeneration: () => ++generation, currentLifecycleGeneration: () => generation,
    isLifecycleGenerationCurrent: (_id: string, value: number) => value === generation,
    loadSession: async () => false, loadSessions: async () => undefined, loadTree: async () => false,
    loadContextUsage: async () => undefined, applyContextUsageUpdate: () => undefined,
    syncChildrenFromSnapshotRef: { current: () => undefined },
    refreshSessionApprovalsRef: { current: async () => undefined }, pushToast: () => undefined,
  } as unknown as Parameters<typeof useRunLifecycle>[0];
  let lifecycle!: ReturnType<typeof useRunLifecycle>;
  function Harness(): null { lifecycle = useRunLifecycle(params); return null; }

  try {
    renderToStaticMarkup(createElement(Harness));
    globalThis.fetch = ((input: RequestInfo | URL) => {
      assert.match(String(input), /run-b/);
      markRunBRequested();
      return runBResponse;
    }) as typeof fetch;
    const delayedRunB = lifecycle.adoptRun(sessionId, { runId: 'run-b', state: 'RUNNING', accepted: true, hydrateSnapshot: true });
    await runBRequested;
    await lifecycle.adoptRun(sessionId, { runId: 'run-c', accepted: true, snapshot: snapshot('run-c', 'RUNNING', 8) });
    resolveRunB(new Response(JSON.stringify(snapshot('run-b', 'RUNNING', 7)), { status: 200 }));
    await delayedRunB;
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.runId, 'run-c');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('P1-04 preserves details on malformed session JSON and reloads history after each snapshot', async () => {
  const originalFetch = globalThis.fetch;
  let catalog!: ReturnType<typeof useSessionCatalog>;
  function Harness(): null { catalog = useSessionCatalog({} as Parameters<typeof useSessionCatalog>[0]); return null; }
  renderToStaticMarkup(createElement(Harness));
  const existing = detail('COMPLETED', 'run-existing');
  catalog.setDetails({ [sessionId]: existing });

  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      sessionId, title: 'Malformed replacement', version: 2, tipEntryId: null,
      activeRunId: null, suspendedRunId: null, runState: 'COMPLETED',
    }), { status: 200 });
    assert.equal(await catalog.loadSession(sessionId, false, true), false);
    assert.strictEqual(catalog.detailsRef.current[sessionId], existing);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const order: string[] = [];
  let historyState = 'RUNNING';
  await runSequentialGapRecovery({
    fetchSnapshot: async () => { order.push('snapshot:SUSPENDED'); return snapshot('run-a', 'SUSPENDED'); },
    fetchHistory: async () => { order.push(`history:${historyState}`); return true; },
  });
  historyState = 'COMPLETED';
  await runSequentialGapRecovery({
    fetchSnapshot: async () => { order.push('snapshot:COMPLETED'); return snapshot('run-a', 'COMPLETED'); },
    fetchHistory: async () => { order.push(`history:${historyState}`); return true; },
  });
  assert.deepEqual(order, [
    'snapshot:SUSPENDED', 'history:RUNNING', 'snapshot:COMPLETED', 'history:COMPLETED',
  ]);
});

test('refreshRunSnapshot rejects stale detail regressions while preserving parked snapshots from active detail', async () => {
  assert.equal(
    isSnapshotStaleAgainstDetail(snapshot('run-a', 'RUNNING'), detail('COMPLETED', 'run-a'), 'run-a'),
    true,
  );
  assert.equal(
    isSnapshotStaleAgainstDetail(snapshot('run-a', 'RUNNING'), detail('CANCEL_REQUESTED', 'run-a'), 'run-a'),
    true,
  );
  assert.equal(
    isSnapshotStaleAgainstDetail(snapshot('run-a', 'RUNNING'), detail('SUSPENDED', 'run-a'), 'run-a'),
    true,
  );
  assert.equal(
    isSnapshotStaleAgainstDetail(snapshot('run-a', 'SUSPENDED'), detail('RUNNING', 'run-a'), 'run-a'),
    false,
  );
  assert.equal(
    isSnapshotStaleAgainstDetail(snapshot('run-a', 'OUTCOME_UNKNOWN'), detail('RUNNING', 'run-a'), 'run-a'),
    false,
  );

  const oldGetRun = api.getRun;
  const { lifecycle, detailsRef } = createLifecycleHarness(detail('CANCEL_REQUESTED', 'run-a'));
  const existing = snapshot('run-a', 'RUNNING', 7);
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: existing }));
  let response = snapshot('run-a', 'RUNNING', 8);
  Object.assign(api, { getRun: async () => response });
  try {
    assert.strictEqual(await lifecycle.refreshRunSnapshot(sessionId, 'run-a'), null);
    assert.strictEqual(lifecycle.runSnapshotsRef.current[sessionId], existing);

    detailsRef.current[sessionId] = detail('RUNNING', 'run-a');
    response = snapshot('run-a', 'SUSPENDED', 9);
    const refreshed = await lifecycle.refreshRunSnapshot(sessionId, 'run-a');
    assert.equal(refreshed?.state, 'SUSPENDED');
    assert.strictEqual(lifecycle.runSnapshotsRef.current[sessionId], refreshed);
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('handleGapRecover retires Run A when retry history selects Run B', async () => {
  const oldGetRun = api.getRun;
  let historyReads = 0;
  let detailsRef!: { current: Record<string, SessionDetail> };
  const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
    historyReads += 1;
    const state = historyReads === 1 ? 'CANCEL_REQUESTED' : 'RUNNING';
    const runId = historyReads === 1 ? 'run-a' : 'run-b';
    detailsRef.current[sessionId] = detail(state, runId);
    return true;
  });
  const { lifecycle } = setup;
  detailsRef = setup.detailsRef;
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
  const manager = lifecycle.getRunManager() as unknown as {
    stopRun: (sessionId: string, runId: string) => void;
    callbacks: { onGapRecover: (info: { sessionId: string; runId: string }, event: unknown) => Promise<unknown> };
  };
  const stopRun = manager.stopRun.bind(manager);
  const stopCalls: Array<[string, string]> = [];
  manager.stopRun = (targetSessionId, runId) => {
    stopCalls.push([targetSessionId, runId]);
    stopRun(targetSessionId, runId);
  };
  Object.assign(api, { getRun: async (_id: string, runId: string) => snapshot(runId, 'RUNNING') });
  try {
    const result = await manager.callbacks.onGapRecover({ sessionId, runId: 'run-a' }, {});
    assert.deepEqual(result, { action: 'close' });
    assert.deepEqual(stopCalls, [[sessionId, 'run-a']]);
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.runId, 'run-b');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.runId, 'run-b');
  } finally {
    stopRun(sessionId, 'run-b');
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('manualResync retires Run A when retry history selects Run B', async () => {
  const oldGetRun = api.getRun;
  let historyReads = 0;
  let detailsRef!: { current: Record<string, SessionDetail> };
  const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
    historyReads += 1;
    const state = historyReads === 1 ? 'CANCEL_REQUESTED' : 'RUNNING';
    const runId = historyReads === 1 ? 'run-a' : 'run-b';
    detailsRef.current[sessionId] = detail(state, runId);
    return true;
  });
  const { lifecycle } = setup;
  detailsRef = setup.detailsRef;
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
  const manager = lifecycle.getRunManager() as unknown as {
    stopRun: (sessionId: string, runId: string) => void;
  };
  const stopRun = manager.stopRun.bind(manager);
  const stopCalls: Array<[string, string]> = [];
  manager.stopRun = (targetSessionId, runId) => {
    stopCalls.push([targetSessionId, runId]);
    stopRun(targetSessionId, runId);
  };
  Object.assign(api, { getRun: async (_id: string, runId: string) => snapshot(runId, 'RUNNING') });
  try {
    await lifecycle.manualResync();
    assert.equal(historyReads, 3);
    assert.deepEqual(stopCalls, [[sessionId, 'run-a']]);
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.runId, 'run-b');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.runId, 'run-b');
  } finally {
    stopRun(sessionId, 'run-b');
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('manualResync retires superseded Run B immediately before retrying when B history selects Run C', async () => {
  const oldGetRun = api.getRun;
  let historyReads = 0;
  let detailsRef!: { current: Record<string, SessionDetail> };
  const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
    historyReads += 1;
    const runId = historyReads === 1 ? 'run-b' : 'run-c';
    detailsRef.current[sessionId] = detail('RUNNING', runId);
    return true;
  });
  const { lifecycle } = setup;
  detailsRef = setup.detailsRef;
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
  const manager = lifecycle.getRunManager() as unknown as {
    stopRun: (sessionId: string, runId: string) => void;
  };
  const stopRun = manager.stopRun.bind(manager);
  const stopCalls: Array<[string, string]> = [];
  manager.stopRun = (targetSessionId, runId) => {
    stopCalls.push([targetSessionId, runId]);
    stopRun(targetSessionId, runId);
  };
  const fetchCalls: string[] = [];
  Object.assign(api, {
    getRun: async (_id: string, runId: string) => {
      fetchCalls.push(runId);
      if (runId === 'run-b' && fetchCalls.filter((id) => id === 'run-b').length >= 2) {
        throw new Error('should not retry superseded run-b');
      }
      return snapshot(runId, 'RUNNING');
    },
  });
  try {
    await lifecycle.manualResync();
    assert.equal(fetchCalls.filter((id) => id === 'run-b').length, 1);
    assert.deepEqual(stopCalls, [[sessionId, 'run-a'], [sessionId, 'run-b']]);
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.runId, 'run-c');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.runId, 'run-c');
  } finally {
    stopRun(sessionId, 'run-c');
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('retireAndAdoptReplacement adopts Run C even when B -> C advances lifecycleGeneration', async () => {
  const oldGetRun = api.getRun;
  let generation = 0;
  let loadCalls = 0;
  const detailsRef = { current: { [sessionId]: detail('RUNNING', 'run-a') } };
  const advanceLifecycleGeneration = (): number => ++generation;
  const loadSession = async (): Promise<boolean> => {
    loadCalls += 1;
    if (loadCalls === 1) {
      detailsRef.current[sessionId] = detail('RUNNING', 'run-b');
      advanceLifecycleGeneration();
    } else if (loadCalls === 2) {
      detailsRef.current[sessionId] = detail('RUNNING', 'run-c');
      advanceLifecycleGeneration();
    }
    return true;
  };
  const params = {
    mountedRef: { current: true }, selectedSessionIdRef: { current: sessionId },
    sessionsRef: { current: [] }, detailsRef,
    contextUsagesRef: { current: {} }, setSessions: () => undefined,
    setDetails: (update: (current: typeof detailsRef.current) => typeof detailsRef.current) => {
      detailsRef.current = update(detailsRef.current);
    },
    advanceLifecycleGeneration, currentLifecycleGeneration: () => generation,
    isLifecycleGenerationCurrent: (_id: string, value: number) => value === generation,
    loadSession, loadSessions: async () => undefined, loadTree: async () => false,
    loadContextUsage: async () => undefined, applyContextUsageUpdate: () => undefined,
    syncChildrenFromSnapshotRef: { current: () => undefined },
    refreshSessionApprovalsRef: { current: async () => undefined }, pushToast: () => undefined,
  } as unknown as Parameters<typeof useRunLifecycle>[0];
  let lifecycle!: ReturnType<typeof useRunLifecycle>;
  function Harness(): null { lifecycle = useRunLifecycle(params); return null; }
  renderToStaticMarkup(createElement(Harness));
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
    stopRun: (targetSessionId: string, runId: string) => void;
  };
  const ensure = manager.ensure.bind(manager);
  const stopRun = manager.stopRun.bind(manager);
  const ensured: string[] = [];
  const stopCalls: Array<[string, string]> = [];
  manager.ensure = (_targetSessionId, runId) => { ensured.push(runId); };
  manager.stopRun = (targetSessionId, runId) => {
    stopCalls.push([targetSessionId, runId]);
    stopRun(targetSessionId, runId);
  };
  Object.assign(api, { getRun: async (_id: string, runId: string) => snapshot(runId, 'RUNNING') });
  try {
    await lifecycle.manualResync();
    assert.ok(ensured.includes('run-c'));
    assert.deepEqual(stopCalls, [[sessionId, 'run-a'], [sessionId, 'run-b']]);
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.runId, 'run-c');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.runId, 'run-c');
  } finally {
    manager.ensure = ensure;
    manager.stopRun = stopRun;
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('adoptRun still opens SSE when ignoring a stale snapshot for a newer RUNNING run', async () => {
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-b'));
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-b', 'RUNNING', 12, 40) }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
  };
  const ensure = manager.ensure.bind(manager);
  const ensured: Array<{ runId: string; afterCursor?: string | null }> = [];
  manager.ensure = (_targetSessionId, runId, options) => {
    ensured.push({ runId, afterCursor: options?.afterCursor });
  };
  try {
    await lifecycle.adoptRun(sessionId, {
      runId: 'run-b', snapshot: snapshot('run-b', 'RUNNING', 5, 10),
      allowResume: true, hydrateSnapshot: false, silent: true,
    });
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.revision, 12);
    assert.ok(ensured.some((item) => item.runId === 'run-b'));
  } finally {
    manager.ensure = ensure;
  }
});

test('retireAndAdoptReplacement opens SSE for active Run B when replacement snapshot fetch fails transiently', async () => {
  const oldGetRun = api.getRun;
  let detailsRef!: { current: Record<string, SessionDetail> };
  const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
    detailsRef.current[sessionId] = detail('RUNNING', 'run-b');
    return true;
  });
  const { lifecycle } = setup;
  detailsRef = setup.detailsRef;
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
    stopRun: (targetSessionId: string, runId: string) => void;
  };
  const ensure = manager.ensure.bind(manager);
  const stopRun = manager.stopRun.bind(manager);
  const ensured: string[] = [];
  const stopCalls: Array<[string, string]> = [];
  manager.ensure = (_targetSessionId, runId) => { ensured.push(runId); };
  manager.stopRun = (targetSessionId, runId) => {
    stopCalls.push([targetSessionId, runId]);
    stopRun(targetSessionId, runId);
  };
  Object.assign(api, {
    getRun: async (_id: string, runId: string) => {
      if (runId === 'run-b') throw new Error('transient network error');
      return snapshot('run-a', 'RUNNING');
    },
  });
  try {
    await lifecycle.manualResync();
    assert.deepEqual(stopCalls, [[sessionId, 'run-a']]);
    assert.ok(ensured.includes('run-b'));
  } finally {
    manager.ensure = ensure;
    manager.stopRun = stopRun;
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('retireAndAdoptReplacement respects updated detail state on retry failure', async () => {
  const oldGetRun = api.getRun;
  try {
    for (const state of ['SUSPENDED', 'COMPLETED', 'CANCEL_REQUESTED']) {
      let historyReads = 0;
      let detailsRef!: { current: Record<string, SessionDetail> };
      const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
        historyReads += 1;
        detailsRef.current[sessionId] = detail(historyReads === 1 ? 'RUNNING' : state, 'run-b');
        return true;
      });
      const { lifecycle } = setup;
      detailsRef = setup.detailsRef;
      lifecycle.commitStreams((current) => ({
        ...current,
        [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
      }));
      lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
      const manager = lifecycle.getRunManager() as unknown as {
        ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
      };
      const ensure = manager.ensure.bind(manager);
      const ensured: Array<{ runId: string }> = [];
      manager.ensure = (_targetSessionId, runId) => { ensured.push({ runId }); };
      let runBAttempts = 0;
      Object.assign(api, {
        getRun: async (_id: string, runId: string) => {
          if (runId === 'run-b' && ++runBAttempts === 2) throw new Error('retry failed');
          return snapshot(runId, 'RUNNING');
        },
      });
      try {
        await lifecycle.manualResync();
        assert.equal(detailsRef.current[sessionId].runState, state);
        if (state === 'CANCEL_REQUESTED') {
          assert.equal(ensured.length, 1);
          assert.equal(ensured[0].runId, 'run-b');
        } else {
          assert.equal(ensured.length, 0);
        }
      } finally {
        manager.ensure = ensure;
      }
    }
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('retireAndAdoptReplacement connects CANCEL_REQUESTED replacement after exhausting stale retries', async () => {
  const oldGetRun = api.getRun;
  try {
    let detailsRef!: { current: Record<string, SessionDetail> };
    const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
      detailsRef.current[sessionId] = detail('CANCEL_REQUESTED', 'run-b');
      return true;
    });
    const { lifecycle } = setup;
    detailsRef = setup.detailsRef;
    lifecycle.commitStreams((current) => ({
      ...current,
      [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
    }));
    lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
    const manager = lifecycle.getRunManager() as unknown as {
      ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
    };
    const ensure = manager.ensure.bind(manager);
    const ensured: Array<{ runId: string }> = [];
    manager.ensure = (_targetSessionId, runId) => { ensured.push({ runId }); };
    Object.assign(api, { getRun: async (_id: string, runId: string) => snapshot(runId, 'RUNNING') });
    try {
      await lifecycle.manualResync();
      assert.ok(ensured.some((entry) => entry.runId === 'run-b'));
      assert.equal(detailsRef.current[sessionId].runState, 'CANCEL_REQUESTED');
      assert.equal(lifecycle.runSnapshotsRef.current[sessionId], undefined);
    } finally {
      manager.ensure = ensure;
    }
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('retireAndAdoptReplacement connects active Run E when A->B->C->D->E exceeds 3 hops', async () => {
  const oldGetRun = api.getRun;
  try {
    let historyReads = 0;
    let detailsRef!: { current: Record<string, SessionDetail> };
    const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
      historyReads += 1;
      const runId = historyReads === 1 ? 'run-b'
        : historyReads === 2 ? 'run-c'
          : historyReads === 3 ? 'run-d' : 'run-e';
      detailsRef.current[sessionId] = detail('RUNNING', runId);
      return true;
    });
    const { lifecycle } = setup;
    detailsRef = setup.detailsRef;
    lifecycle.commitStreams((current) => ({
      ...current,
      [sessionId]: { sessionId, runId: 'run-a', terminal: false } as any,
    }));
    lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-a', 'RUNNING') }));
    const manager = lifecycle.getRunManager() as unknown as {
      ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
      stopRun: (targetSessionId: string, runId: string) => void;
    };
    const ensure = manager.ensure.bind(manager);
    const stopRun = manager.stopRun.bind(manager);
    const ensured: Array<{ runId: string }> = [];
    const stopCalls: Array<[string, string]> = [];
    manager.ensure = (_targetSessionId, runId) => { ensured.push({ runId }); };
    manager.stopRun = (targetSessionId, runId) => {
      stopCalls.push([targetSessionId, runId]);
      stopRun(targetSessionId, runId);
    };
    Object.assign(api, { getRun: async (_id: string, runId: string) => snapshot(runId, 'RUNNING') });
    try {
      await lifecycle.manualResync();
      for (const runId of ['run-a', 'run-b', 'run-c', 'run-d']) {
        assert.ok(stopCalls.some(([targetSessionId, stoppedRunId]) => targetSessionId === sessionId && stoppedRunId === runId));
      }
      assert.ok(ensured.some((entry) => entry.runId === 'run-e'));
    } finally {
      manager.ensure = ensure;
      manager.stopRun = stopRun;
    }
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('adoptRun ignoreStale keeps newer snapshot cursor over older stream transportCursor', async () => {
  const oldGetRun = api.getRun;
  try {
    const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-b'));
    lifecycle.commitStreams((current) => ({
      ...current,
      [sessionId]: {
        sessionId, runId: 'run-b', terminal: false, streamEpoch: 'epoch-1',
        transportCursor: '20:epoch-1:0', lastCursor: '20:epoch-1:0',
      } as any,
    }));
    lifecycle.commitRunSnapshots((current) => ({
      ...current, [sessionId]: snapshot('run-b', 'RUNNING', 12, '40:epoch-1:0'),
    }));
    const manager = lifecycle.getRunManager() as unknown as {
      ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
    };
    const ensure = manager.ensure.bind(manager);
    const ensured: Array<{ runId: string; afterCursor?: string | null }> = [];
    manager.ensure = (_targetSessionId, runId, options) => {
      ensured.push({ runId, afterCursor: options?.afterCursor });
    };
    try {
      await lifecycle.adoptRun(sessionId, {
        runId: 'run-b', snapshot: snapshot('run-b', 'RUNNING', 5, '10:epoch-1:0'),
        allowResume: true, hydrateSnapshot: false, silent: true,
      });
      assert.equal(ensured.length, 1);
      assert.equal(ensured[0].runId, 'run-b');
      assert.equal(ensured[0].afterCursor, '40:epoch-1:0');
    } finally {
      manager.ensure = ensure;
    }
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('ensureStream allows active detail to override a stale cached SUSPENDED snapshot', () => {
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-b'));
  lifecycle.commitRunSnapshots((current) => ({ ...current, [sessionId]: snapshot('run-b', 'SUSPENDED', 7) }));
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-a', terminal: true } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (targetSessionId: string, runId: string, options?: unknown) => void;
  };
  const originalEnsure = manager.ensure.bind(manager);
  const ensured: string[] = [];
  manager.ensure = (_targetSessionId, runId) => { ensured.push(runId); };
  try {
    lifecycle.ensureStream(sessionId, 'run-b', { allowResume: true });
    assert.ok(ensured.includes('run-b'));
  } finally {
    manager.ensure = originalEnsure;
  }
});

test('applyStreamEvent preserves CANCEL_REQUESTED detail across replayed run.started and run.resumed', () => {
  const { lifecycle, detailsRef } = createLifecycleHarness(detail('CANCEL_REQUESTED', 'run-b'));
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-b', terminal: false, messages: [] } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    callbacks: { onEvent: (sessionId: string, runId: string, eventName: string, event: unknown) => void };
  };
  manager.callbacks.onEvent(sessionId, 'run-b', 'run.started', {
    runId: 'run-b', state: 'RUNNING', deliveryMode: 'REPLAY', streamEpoch: 'epoch-1', sequence: 1,
  });
  manager.callbacks.onEvent(sessionId, 'run-b', 'run.resumed', {
    runId: 'run-b', state: 'RUNNING', deliveryMode: 'REPLAY', streamEpoch: 'epoch-1', sequence: 2,
  });
  assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'CANCEL_REQUESTED');
  assert.equal(detailsRef.current[sessionId].runState, 'CANCEL_REQUESTED');
});

test('manualResync resumes exhausted transport when REST cursor trails cached live cursor at equal revision', async () => {
  const oldGetRun = api.getRun;
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'RUNNING', 7, '40:epoch-1:3'),
  }));
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, transportExhausted: true,
      streamEpoch: 'epoch-1', transportCursor: '40:epoch-1:3', lastCursor: '40:epoch-1:3',
    } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    resume: (...args: unknown[]) => void;
    ensure: (...args: unknown[]) => void;
  };
  const originalResume = manager.resume.bind(manager);
  const originalEnsure = manager.ensure.bind(manager);
  const resumed: string[] = [];
  const ensured: string[] = [];
  manager.resume = (_targetSessionId: unknown, runId: unknown) => { resumed.push(String(runId)); };
  manager.ensure = (_targetSessionId: unknown, runId: unknown) => { ensured.push(String(runId)); };
  Object.assign(api, {
    getRun: async (_id: string, runId: string) => snapshot(runId, 'RUNNING', 7, '40:epoch-1:0'),
  });
  try {
    await lifecycle.manualResync();
    assert.ok(resumed.includes('run-a') || ensured.includes('run-a'));
    assert.equal(lifecycle.streamsRef.current[sessionId]?.transportExhausted, false);
  } finally {
    manager.resume = originalResume;
    manager.ensure = originalEnsure;
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('same-run stale gap recovery keeps newer live stream cursor over older snapshot cursor', async () => {
  const oldGetRun = api.getRun;
  let detailsRef!: { current: Record<string, SessionDetail> };
  const setup = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => {
    detailsRef.current[sessionId] = detail('RUNNING', 'run-a');
    return true;
  });
  const { lifecycle } = setup;
  detailsRef = setup.detailsRef;
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'RUNNING', 7, '40:epoch-1:0'),
  }));
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
      transportCursor: '40:epoch-1:3', lastCursor: '40:epoch-1:3',
    } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    callbacks: {
      onGapRecover: (
        info: { sessionId: string; runId: string },
        event: unknown,
      ) => Promise<{ action: string; afterCursor?: string | null; afterSequence?: number }>;
    };
  };
  Object.assign(api, {
    getRun: async (_id: string, runId: string) => snapshot(runId, 'SUSPENDED', 7, '40:epoch-1:0'),
  });
  try {
    const result = await manager.callbacks.onGapRecover({ sessionId, runId: 'run-a' }, {});
    assert.equal(result.action, 'reconnect');
    assert.equal(result.afterCursor, '40:epoch-1:3');
    assert.equal(result.afterSequence, 3);
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('pickNewerCursor drops cursors from a different stream epoch', () => {
  assert.equal(pickNewerCursor('40:epoch-1:3', null, 'epoch-2'), null);
  assert.equal(pickNewerCursor('40:epoch-1:3', '10:epoch-2:0', 'epoch-2'), '10:epoch-2:0');
  assert.equal(pickNewerCursor('40:epoch-1:3', '40:epoch-1:0', 'epoch-1'), '40:epoch-1:3');
});

test('adoptRun ignoreStale opens SSE when detail is RUNNING despite cached SUSPENDED snapshot', async () => {
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-b'));
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-b', 'SUSPENDED', 7, '40:epoch-1:3'),
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (targetSessionId: string, runId: string, options?: { afterCursor?: string | null }) => void;
  };
  const originalEnsure = manager.ensure.bind(manager);
  const ensured: Array<{ runId: string; afterCursor?: string | null }> = [];
  manager.ensure = (_targetSessionId, runId, options) => {
    ensured.push({ runId, afterCursor: options?.afterCursor });
  };
  try {
    await lifecycle.adoptRun(sessionId, {
      runId: 'run-b',
      snapshot: snapshot('run-b', 'RUNNING', 7, '40:epoch-1:0'),
      allowResume: true,
      hydrateSnapshot: false,
      silent: true,
    });
    assert.ok(ensured.some((entry) => entry.runId === 'run-b' && entry.afterCursor === '40:epoch-1:3'));
  } finally {
    manager.ensure = originalEnsure;
  }
});

test('replayed run.suspended then run.resumed keeps CANCEL_REQUESTED while replayed run.cancelled settles it', () => {
  const { lifecycle } = createLifecycleHarness(detail('CANCEL_REQUESTED', 'run-b'));
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: { sessionId, runId: 'run-b', terminal: false, messages: [] } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    callbacks: { onEvent: (sessionId: string, runId: string, eventName: string, event: unknown) => void };
  };
  manager.callbacks.onEvent(sessionId, 'run-b', 'run.suspended', {
    runId: 'run-b', state: 'SUSPENDED', deliveryMode: 'REPLAY', streamEpoch: 'epoch-1', sequence: 1,
  });
  manager.callbacks.onEvent(sessionId, 'run-b', 'run.resumed', {
    runId: 'run-b', state: 'RUNNING', deliveryMode: 'REPLAY', streamEpoch: 'epoch-1', sequence: 2,
  });
  assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'CANCEL_REQUESTED');
  manager.callbacks.onEvent(sessionId, 'run-b', 'run.cancelled', {
    runId: 'run-b', state: 'CANCELLED', deliveryMode: 'REPLAY', streamEpoch: 'epoch-1', sequence: 3,
  });
  assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'CANCELLED');
});

test('manualResync clears streamGap and merges authoritative REST state over equal-revision live cursor', async () => {
  const oldGetRun = api.getRun;
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'SUSPENDED', 7, '40:epoch-1:3'),
  }));
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, streamGap: true, transportExhausted: true,
      streamEpoch: 'epoch-1', transportCursor: '40:epoch-1:3', lastCursor: '40:epoch-1:3',
    } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    resume: (...args: unknown[]) => void;
    ensure: (...args: unknown[]) => void;
  };
  const originalResume = manager.resume.bind(manager);
  const originalEnsure = manager.ensure.bind(manager);
  const resumed: string[] = [];
  const ensured: string[] = [];
  manager.resume = (_targetSessionId: unknown, runId: unknown) => { resumed.push(String(runId)); };
  manager.ensure = (_targetSessionId: unknown, runId: unknown) => { ensured.push(String(runId)); };
  Object.assign(api, {
    getRun: async () => snapshot('run-a', 'RUNNING', 7, '40:epoch-1:0'),
  });
  try {
    await lifecycle.manualResync();
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'RUNNING');
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.lastCursor, '40:epoch-1:3');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.streamGap, false);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.transportExhausted, false);
    assert.ok(resumed.includes('run-a') || ensured.includes('run-a'));
  } finally {
    manager.resume = originalResume;
    manager.ensure = originalEnsure;
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('decoded stream.gap does not fire an independent refreshRunSnapshot and non-stale gap reconnect keeps newer live cursor', async () => {
  const oldGetRun = api.getRun;
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
      messages: [],
      transportCursor: '40:epoch-1:3', lastCursor: '40:epoch-1:3',
    } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'RUNNING', 7, '40:epoch-1:0'),
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (...args: unknown[]) => void;
    stopRun: (sessionId: string, runId: string) => void;
    callbacks: {
      onEvent: (sessionId: string, runId: string, eventName: string, event: unknown) => void;
      onGapRecover: (
        info: { sessionId: string; runId: string },
        event: unknown,
      ) => Promise<{ action: string; afterCursor?: string | null; afterSequence?: number }>;
    };
  };
  const originalEnsure = manager.ensure.bind(manager);
  manager.ensure = () => undefined;
  let getRunCalls = 0;
  Object.assign(api, {
    getRun: async () => {
      getRunCalls += 1;
      return snapshot('run-a', 'RUNNING', 7, '40:epoch-1:0');
    },
  });
  try {
    manager.callbacks.onEvent(sessionId, 'run-a', 'stream.gap', {
      runId: 'run-a', requiresSnapshotResync: true, streamEpoch: 'epoch-1', sequence: 4,
    });
    assert.equal(getRunCalls, 0);
    const result = await manager.callbacks.onGapRecover({ sessionId, runId: 'run-a' }, {});
    assert.equal(result.action, 'reconnect');
    assert.equal(result.afterCursor, '40:epoch-1:3');
    assert.equal(result.afterSequence, 3);
  } finally {
    manager.stopRun(sessionId, 'run-a');
    manager.ensure = originalEnsure;
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('Wave 32: replayed suspension.opened -> run.suspended -> run.resumed preserves CANCEL_REQUESTED', async () => {
  const { reduceRunEvent } = await import('../runReducer.ts');
  let state = snapshot('run-a', 'CANCEL_REQUESTED', 7, '40:epoch-1:2');
  state = reduceRunEvent(state, {
    runId: 'run-a', deliveryMode: 'REPLAY', revision: 7, cursor: '40:epoch-1:2',
    suspension: { batchId: 'b1', revision: 1, items: [] },
  } as any, 'suspension.opened');
  state = reduceRunEvent(state, {
    runId: 'run-a', deliveryMode: 'REPLAY', revision: 7, cursor: '40:epoch-1:3',
  } as any, 'run.suspended');
  state = reduceRunEvent(state, {
    runId: 'run-a', deliveryMode: 'REPLAY', revision: 7, cursor: '40:epoch-1:4',
  } as any, 'run.resumed');
  assert.equal(state.state, 'CANCEL_REQUESTED');
});

test('Wave 32: cursor-bearing stream.gap does not advance stream or snapshot cursors before recovery', async () => {
  const { reduceStreamEvent } = await import('../../lib/stream.ts');
  const { reduceRunEvent } = await import('../runReducer.ts');
  const stream = reduceStreamEvent(
    {
      sessionId, runId: 'run-a', connection: 'connected', terminal: false,
      streamEpoch: 'epoch-1', lastCursor: '40:epoch-1:2', transportCursor: '40:epoch-1:2',
      lastSequence: 2, messages: [], streamGap: false,
    } as any,
    'stream.gap',
    {
      runId: 'run-a', streamEpoch: 'epoch-1', cursor: '40:epoch-1:9',
      liveSequence: 9, requiresSnapshotResync: true,
    } as any,
  );
  assert.equal(stream.streamGap, true);
  assert.equal(stream.lastCursor, '40:epoch-1:2');
  assert.equal(stream.transportCursor, '40:epoch-1:2');
  assert.equal(stream.lastSequence, 2);

  const snap = reduceRunEvent(
    snapshot('run-a', 'RUNNING', 7, '40:epoch-1:2'),
    { runId: 'run-a', streamEpoch: 'epoch-1', revision: 9, cursor: '40:epoch-1:9' } as any,
    'stream.gap',
  );
  assert.equal(snap.phase, 'RESYNC_REQUIRED');
  assert.equal(snap.lastCursor, '40:epoch-1:2');
  assert.equal(snap.revision, 7);
});

test('Wave 32: handleUnrecoverable keeps transportCursor unchanged when run remains active', async () => {
  const oldGetRun = api.getRun;
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => false);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
      messages: [], transportCursor: '40:epoch-1:2', lastCursor: '40:epoch-1:2',
    } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'RUNNING', 7, '40:epoch-1:2'),
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    callbacks: { onUnrecoverable: (info: { sessionId: string; runId: string }, error: unknown) => Promise<void> };
  };
  Object.assign(api, {
    getRun: async () => snapshot('run-a', 'RUNNING', 8, '45:epoch-1:0'),
  });
  try {
    await manager.callbacks.onUnrecoverable({ sessionId, runId: 'run-a' }, new Error('gap exhausted'));
    assert.equal(lifecycle.streamsRef.current[sessionId]?.transportCursor, '40:epoch-1:2');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.lastCursor, '40:epoch-1:2');
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('Wave 32: handleGapRecover reconciles equal-revision trailing REST snapshots', async () => {
  const oldGetRun = api.getRun;
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
      messages: [], transportCursor: '40:epoch-1:5', lastCursor: '40:epoch-1:5',
    } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'SUSPENDED', 7, '40:epoch-1:5'),
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    callbacks: {
      onGapRecover: (
        info: { sessionId: string; runId: string },
        event: unknown,
      ) => Promise<{ action: string }>;
    };
  };
  Object.assign(api, {
    getRun: async () => snapshot('run-a', 'RUNNING', 7, '40:epoch-1:1'),
  });
  try {
    const res1 = await manager.callbacks.onGapRecover({ sessionId, runId: 'run-a' }, {});
    assert.equal(res1.action, 'reconnect');
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'RUNNING');
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.lastCursor, '40:epoch-1:5');

    Object.assign(api, {
      getRun: async () => snapshot('run-a', 'CANCEL_REQUESTED', 7, '40:epoch-1:2'),
    });
    const res2 = await manager.callbacks.onGapRecover({ sessionId, runId: 'run-a' }, {});
    assert.equal(res2.action, 'reconnect');
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'CANCEL_REQUESTED');
  } finally {
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('Wave 32: manualResync lets CANCELLED and OUTCOME_UNKNOWN override CANCEL_REQUESTED and parks stream', async () => {
  const oldGetRun = api.getRun;
  const { lifecycle } = createLifecycleHarness(detail('OUTCOME_UNKNOWN', 'run-a'), async () => true);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
      messages: [], transportExhausted: true, suspended: false,
      transportCursor: '40:epoch-1:5', lastCursor: '40:epoch-1:5',
    } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'CANCEL_REQUESTED', 7, '40:epoch-1:5'),
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    parkRun: (s: string, r: string) => void;
    closeRun: (r: string) => void;
  };
  const origPark = manager.parkRun.bind(manager);
  const parked: string[] = [];
  manager.parkRun = (_s: string, r: string) => { parked.push(r); origPark(_s, r); };
  const unknownItem = { intentId: 'i1', revision: 1, status: 'UNKNOWN', summary: 'pending' };
  Object.assign(api, {
    getRun: async () => ({
      ...snapshot('run-a', 'OUTCOME_UNKNOWN', 7, '40:epoch-1:2'),
      unknownOutcomes: [unknownItem],
    }),
  });
  try {
    await lifecycle.manualResync();
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'OUTCOME_UNKNOWN');
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.unknownOutcomes.length, 1);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.suspended, true);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.transportExhausted, false);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.connection, 'closed');
    assert.ok(parked.includes('run-a'));

    Object.assign(api, {
      getRun: async () => snapshot('run-a', 'CANCELLED', 7, '40:epoch-1:2'),
    });
    lifecycle.commitRunSnapshots((current) => ({
      ...current, [sessionId]: snapshot('run-a', 'CANCEL_REQUESTED', 7, '40:epoch-1:5'),
    }));
    await lifecycle.manualResync();
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'CANCELLED');
  } finally {
    manager.parkRun = origPark;
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('Wave 32: cross-epoch mergeSubscribableStream/ensureStream drop old epoch cursor and adoptRun keeps newer live cursor', async () => {
  const { mergeSubscribableStream } = await import('../lifecycleTransitions.ts');
  const merged = mergeSubscribableStream(
    {
      sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
      messages: [], transportCursor: '40:epoch-1:3', lastCursor: '40:epoch-1:3',
    } as any,
    { sessionId, runId: 'run-a', streamEpoch: 'epoch-2', transportCursor: null },
  );
  assert.equal(merged.streamEpoch, 'epoch-2');
  assert.equal(merged.transportCursor, null);
  assert.equal(merged.lastCursor, null);

  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
      messages: [], transportCursor: '40:epoch-1:3', lastCursor: '40:epoch-1:3',
    } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (s: string, r: string, o?: { streamEpoch?: string | null; afterCursor?: string | null }) => void;
  };
  const origEnsure = manager.ensure.bind(manager);
  const calls: Array<{ streamEpoch?: string | null; afterCursor?: string | null }> = [];
  manager.ensure = (_s, _r, o) => { calls.push(o ?? {}); };
  try {
    lifecycle.ensureStream(sessionId, 'run-a', { streamEpoch: 'epoch-2', afterCursor: null, allowResume: true });
    assert.equal(calls.at(-1)?.streamEpoch, 'epoch-2');
    assert.equal(calls.at(-1)?.afterCursor, null);

    lifecycle.commitStreams((current) => ({
      ...current,
      [sessionId]: {
        sessionId, runId: 'run-a', terminal: false, streamEpoch: 'epoch-1',
        messages: [], transportCursor: '40:epoch-1:3', lastCursor: '40:epoch-1:3',
      } as any,
    }));
    await lifecycle.adoptRun(sessionId, {
      runId: 'run-a',
      snapshot: snapshot('run-a', 'RUNNING', 7, '40:epoch-1:0'),
      hydrateSnapshot: false,
      silent: true,
    });
    assert.equal(calls.at(-1)?.afterCursor, '40:epoch-1:3');
  } finally {
    manager.ensure = origEnsure;
  }
});

test('Wave 32: stale adoptRun reconciles cached SUSPENDED snapshot when detail is authoritatively RUNNING', async () => {
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'SUSPENDED', 7, '40:epoch-1:3'),
  }));
  const manager = lifecycle.getRunManager() as unknown as { ensure: (...args: unknown[]) => void };
  const origEnsure = manager.ensure.bind(manager);
  manager.ensure = () => undefined;
  try {
    const result = await lifecycle.adoptRun(sessionId, {
      runId: 'run-a',
      snapshot: snapshot('run-a', 'RUNNING', 6, '40:epoch-1:1'),
      hydrateSnapshot: false,
      silent: true,
    });
    assert.equal(result?.state, 'RUNNING');
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.state, 'RUNNING');
    assert.equal(lifecycle.runSnapshotsRef.current[sessionId]?.suspension, null);
  } finally {
    manager.ensure = origEnsure;
  }
});

test('Wave 33: reconcileRecoverySnapshot accepts equal-revision SUSPENDED and PARKED->ACTIVE transitions', async () => {
  const { reconcileRecoverySnapshot } = await import('../snapshotReconciliation.ts');
  const running = snapshot('run-a', 'RUNNING', 7, '40:epoch-1:5');
  const suspended = {
    ...snapshot('run-a', 'SUSPENDED', 7, '40:epoch-1:2'),
    suspension: { batchId: 'b-1', revision: 2, items: [] } as any,
  };
  const toSuspended = reconcileRecoverySnapshot(running, suspended);
  assert.equal(toSuspended.state, 'SUSPENDED');
  assert.equal(toSuspended.lastCursor, '40:epoch-1:5');
  assert.equal(toSuspended.suspension?.batchId, 'b-1');

  const unknown = {
    ...snapshot('run-a', 'OUTCOME_UNKNOWN', 7, '40:epoch-1:5'),
    unknownOutcomes: [{ intentId: 'i1', revision: 1, status: 'UNKNOWN', summary: 'pending' }] as any,
  };
  const toRunning = reconcileRecoverySnapshot(unknown, snapshot('run-a', 'RUNNING', 7, '40:epoch-1:1'));
  assert.equal(toRunning.state, 'RUNNING');
  assert.equal(toRunning.lastCursor, '40:epoch-1:5');
  assert.equal(toRunning.suspension, null);
});

test('Wave 33: finish_terminal retires active run even when history reload fails', async () => {
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => false);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, suspended: false,
      transportExhausted: true, connection: 'error', streamEpoch: 'epoch-1',
      messages: [], transportCursor: '40:epoch-1:5', lastCursor: '40:epoch-1:5',
    } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'RUNNING', 7, '40:epoch-1:5'),
  }));
  await lifecycle.adoptRun(sessionId, {
    runId: 'run-a',
    snapshot: snapshot('run-a', 'COMPLETED', 8, '45:epoch-1:0'),
    hydrateSnapshot: false,
    silent: true,
  });
  assert.equal(lifecycle.streamsRef.current[sessionId]?.terminal, true);
  assert.equal(lifecycle.currentRunIdsForSession(sessionId).active, null);
});

test('Wave 33: manualResync resumes active run with per-tool unknown outcomes and clears stale streamed messages', async () => {
  const oldGetRun = api.getRun;
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, suspended: false,
      transportExhausted: true, connection: 'error', streamGap: true,
      streamEpoch: 'epoch-1', currentMessageId: 'stream-msg-1',
      messages: [{ entryId: 'stream-msg-1', role: 'assistant', text: 'partial' }],
      transportCursor: '40:epoch-1:5', lastCursor: '40:epoch-1:5',
    } as any,
  }));
  lifecycle.commitRunSnapshots((current) => ({
    ...current, [sessionId]: snapshot('run-a', 'RUNNING', 7, '40:epoch-1:5'),
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    resume: (...args: unknown[]) => void;
    ensure: (...args: unknown[]) => void;
  };
  const origResume = manager.resume.bind(manager);
  const origEnsure = manager.ensure.bind(manager);
  const resumed: string[] = [];
  manager.resume = (_s: unknown, r: unknown) => { resumed.push(String(r)); };
  manager.ensure = (_s: unknown, r: unknown) => { resumed.push(String(r)); };
  Object.assign(api, {
    getRun: async () => ({
      ...snapshot('run-a', 'RUNNING', 8, '45:epoch-1:0'),
      unknownOutcomes: [{ intentId: 'i1', revision: 1, status: 'UNKNOWN', summary: 'pending' }],
    }),
  });
  try {
    await lifecycle.manualResync();
    assert.equal(lifecycle.streamsRef.current[sessionId]?.transportExhausted, false);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.streamGap, false);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.messages.length, 0);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.currentMessageId, null);
    assert.ok(resumed.includes('run-a'));
  } finally {
    manager.resume = origResume;
    manager.ensure = origEnsure;
    Object.assign(api, { getRun: oldGetRun });
  }
});

test('Wave 33: ensureStream persists active-stream epoch change locally and drops old cursors', async () => {
  const { lifecycle } = createLifecycleHarness(detail('RUNNING', 'run-a'), async () => true);
  lifecycle.commitStreams((current) => ({
    ...current,
    [sessionId]: {
      sessionId, runId: 'run-a', terminal: false, suspended: false,
      streamEpoch: 'epoch-1', lastSequence: 5,
      transportCursor: '40:epoch-1:5', lastCursor: '40:epoch-1:5', messages: [],
    } as any,
  }));
  const manager = lifecycle.getRunManager() as unknown as {
    ensure: (s: string, r: string, o?: { streamEpoch?: string | null; afterCursor?: string | null }) => void;
  };
  const origEnsure = manager.ensure.bind(manager);
  const calls: Array<{ streamEpoch?: string | null; afterCursor?: string | null }> = [];
  manager.ensure = (_s, _r, o) => { calls.push(o ?? {}); };
  try {
    lifecycle.ensureStream(sessionId, 'run-a', { streamEpoch: 'epoch-2', afterCursor: null, allowResume: true });
    lifecycle.ensureStream(sessionId, 'run-a');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.streamEpoch, 'epoch-2');
    assert.equal(lifecycle.streamsRef.current[sessionId]?.transportCursor, null);
    assert.equal(lifecycle.streamsRef.current[sessionId]?.lastCursor, null);
    assert.equal(calls.at(-1)?.streamEpoch, 'epoch-2');
    assert.equal(calls.at(-1)?.afterCursor, null);
  } finally {
    manager.ensure = origEnsure;
  }
});

test('Wave 33: replay suspension.opened preserves live suspended flag in stream reducer', async () => {
  const { reduceStreamEvent } = await import('../../lib/stream.ts');
  const next = reduceStreamEvent(
    {
      sessionId, runId: 'run-a', connection: 'connected', terminal: false,
      suspended: false, streamEpoch: 'epoch-1', lastCursor: '40:epoch-1:2',
      transportCursor: '40:epoch-1:2', lastSequence: 2, messages: [], streamGap: false,
    } as any,
    'suspension.opened',
    {
      runId: 'run-a', deliveryMode: 'REPLAY', streamEpoch: 'epoch-1',
      cursor: '40:epoch-1:3', liveSequence: 3,
      suspension: { batchId: 'b-1', revision: 1, items: [] },
    } as any,
  );
  assert.equal(next.suspended, false);
});

test('Wave 33: branchTo invalidates delayed pre-branch loadSession response', async () => {
  const oldGetSession = api.getSession;
  const oldBranchSession = api.branchSession;
  const oldGetTree = api.getTree;
  const oldGetSessions = api.getSessions;
  const oldGetSessionContext = api.getSessionContext;
  let releaseOldLoad!: (value: unknown) => void;
  const oldLoadPromise = new Promise((resolve) => { releaseOldLoad = resolve; });
  const baseDetail = {
    ...detail('COMPLETED', 'run-a'),
    tipEntryId: 'tip-A',
    messages: [{ entryId: 'm-a', role: 'assistant', text: 'from A' }],
  };
  Object.assign(api, {
    getSession: () => oldLoadPromise,
    branchSession: async () => ({
      ...baseDetail,
      tipEntryId: 'tip-B',
      messages: [{ entryId: 'm-b', role: 'assistant', text: 'from B' }],
    }),
    getTree: async () => ({ sessionId, entries: [], tipEntryId: 'tip-B' }),
    getSessions: async () => [],
    getSessionContext: async () => null,
  });
  let catalog!: ReturnType<typeof useSessionCatalog>;
  function Harness(): null {
    catalog = useSessionCatalog({
      mountedRef: { current: true },
      getActiveRun: () => null,
      onActiveRun: () => undefined,
      onClearStream: () => undefined,
      onDeleteSession: () => undefined,
      onSessionDetailLoaded: () => undefined,
      pushToast: () => undefined,
      notifyError: () => undefined,
    } as Parameters<typeof useSessionCatalog>[0]);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  catalog.selectedSessionIdRef.current = sessionId;
  catalog.setDetails({ [sessionId]: baseDetail as any });
  try {
    const delayedLoad = catalog.loadSession(sessionId, false, true);
    const ok = await catalog.branchTo('tip-B');
    assert.equal(ok, true);
    releaseOldLoad(baseDetail);
    await delayedLoad;
    assert.equal(catalog.detailsRef.current[sessionId]?.tipEntryId, 'tip-B');
  } finally {
    Object.assign(api, {
      getSession: oldGetSession,
      branchSession: oldBranchSession,
      getTree: oldGetTree,
      getSessions: oldGetSessions,
      getSessionContext: oldGetSessionContext,
    });
  }
});

test('Wave 33: consumeRunEvents triggers epoch-reset for cursor-only reconnects', async () => {
  const { consumeRunEvents } = await import('../../lib/sse.ts');
  const origFetch = globalThis.fetch;
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    fetch: async () => new Response(
      'event: message.delta\nid: 44:200:7\ndata: {"runId":"run-a","streamEpoch":"200","cursor":"44:200:7","text":"hi"}\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ),
  };
  (globalThis as { document?: unknown }).document = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    hidden: false,
  };
  globalThis.fetch = (globalThis as { window: { fetch: typeof fetch } }).window.fetch;
  const events: string[] = [];
  let epochChangedTo: string | null = null;
  try {
    const outcome = await consumeRunEvents({
      sessionId,
      runId: 'run-a',
      afterCursor: '40:100:5',
      afterSequence: 0,
      streamEpoch: '100',
      signal: new AbortController().signal,
      onSequence: () => undefined,
      onOpen: () => undefined,
      onEvent: (name: string) => { events.push(name); },
      onEpochChange: (epoch: string) => { epochChangedTo = epoch; },
    });
    assert.equal(outcome, 'epoch-reset');
    assert.equal(epochChangedTo, '200');
    assert.equal(events.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
  }
});


