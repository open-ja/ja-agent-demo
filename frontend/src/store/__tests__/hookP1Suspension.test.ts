/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';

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
    if (!specifier.startsWith('.') || /(?:^|\/)[^/]+\.[^/]+$/.test(specifier)) {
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

// useSessionCatalog only needs the toast callback here; Node's type stripper cannot execute JSX.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/ToastProvider.tsx')) {
      return { format: 'module', source: 'export function useToast() { return { pushToast() {} }; }', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = await import('react');
const { api } = await import('../../lib/api.ts');
const { resolveEligibleParentForDetailUpdate } = await import('../../lib/eligibleParentRun.ts');
const { useSessionCatalog } = await import('../useSessionCatalog.ts');
const { shouldPollSuspendedRun, useSuspensionActions } = await import('../useSuspensionActions.ts');

/** Installs a temporary React 19 dispatcher for direct hook invocation and captures effects. */
function withHookDispatcher<T>(call: () => T, effects: Array<() => unknown> = []): T {
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } })
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previous = internals.H;
  internals.H = {
    useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => undefined],
    useRef: (current: unknown) => ({ current }),
    useEffect: (effect: () => unknown) => { effects.push(effect); },
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
  };
  try { return call(); } finally { internals.H = previous; }
}

test('P1-02 ignores delayed Run A suspension results after Run B takes ownership', async () => {
  const oldSubmit = api.submitSuspensionItem;
  const oldApprovals = api.getSuspension;
  let finishSubmit!: (value: unknown) => void;
  let finishApprovals!: (value: unknown) => void;
  const submitWait = new Promise<unknown>((resolve) => { finishSubmit = resolve; });
  const approvalsWait = new Promise<unknown>((resolve) => { finishApprovals = resolve; });
  Object.assign(api, { submitSuspensionItem: () => submitWait, getSuspension: () => approvalsWait });
  const sessionId = 'session-1';
  const runSnapshotsRef = { current: { [sessionId]: { runId: 'run-a', state: 'SUSPENDED' } } };
  const detailsRef: { current: Record<string, Record<string, unknown>> } = { current: { [sessionId]: { activeRunId: null, suspendedRunId: 'run-a', latestRunId: 'run-a' } } };
  let runs = { active: null as string | null, suspended: 'run-a' as string | null };
  const resumed: unknown[] = [];
  const toasts: unknown[] = [];
  const params = {
    mountedRef: { current: true }, selectedSessionId: sessionId, selectedSessionIdRef: { current: sessionId },
    suspendedRunId: 'run-a', suspension: null, interactionKind: 'waiting_children', detailsRef, runSnapshotsRef,
    getCurrentRunIds: () => runs,
    setDetails: (update: (current: typeof detailsRef.current) => typeof detailsRef.current) => { detailsRef.current = update(detailsRef.current); },
    commitRunSnapshots: (update: (current: typeof runSnapshotsRef.current) => typeof runSnapshotsRef.current) => { runSnapshotsRef.current = update(runSnapshotsRef.current); },
    runSnapshotGuardRef: { current: { begin: () => 0, isStale: () => false, invalidate: () => undefined } },
    markRunResumed: (...args: unknown[]) => resumed.push(args), pushToast: (toast: unknown) => toasts.push(toast),
    refreshSessionSnapshot: async () => undefined, clearParkedStreamMessages: () => undefined,
  } as any;
  try {
    const actions = withHookDispatcher(() => useSuspensionActions(params));
    const submitted = actions.submitSuspensionItem('item-a', { batchId: 'batch-a', expectedRevision: 1, operationKey: 'op-a', decision: 'APPROVE' } as any);
    const approvals = actions.refreshSessionApprovals(sessionId);
    const runB = { runId: 'run-b', state: 'RUNNING' };
    const detailB = { activeRunId: 'run-b', suspendedRunId: null, latestRunId: 'run-b', suspension: { batchId: 'batch-b' } };
    runs = { active: 'run-b', suspended: null };
    runSnapshotsRef.current = { [sessionId]: runB };
    detailsRef.current = { [sessionId]: detailB };
    finishSubmit({ resumed: true, becameReady: true, state: 'RUNNING' });
    finishApprovals({ batch: { batchId: 'batch-a', revision: 2, items: [] } });
    assert.equal((await submitted).ok, true);
    await approvals;
    assert.deepEqual(resumed, []);
    assert.deepEqual(toasts, []);
    assert.strictEqual(runSnapshotsRef.current[sessionId], runB);
    assert.strictEqual(detailsRef.current[sessionId], detailB);
  } finally {
    Object.assign(api, { submitSuspensionItem: oldSubmit, getSuspension: oldApprovals });
  }
});

test('P1-08 preserves explicit null eligibleParentRunId through catalog load and active-run adoption', async () => {
  const oldGetSession = api.getSession;
  const detail = { sessionId: 'session-null-parent', messages: [], activeRunId: 'run-null-parent', latestRunId: 'run-null-parent', runState: 'RUNNING', eligibleParentRunId: null };
  Object.assign(api, { getSession: async () => detail });
  let catalog: any;
  let adopted: string | null = 'not-called';
  try {
    assert.equal(resolveEligibleParentForDetailUpdate(detail as any, 'run-null-parent', 'RUNNING'), null);
    catalog = withHookDispatcher(() => useSessionCatalog({
      onActiveRun: (sessionId: string, runId: string, _epoch?: string | null, state?: string | null) => {
        adopted = resolveEligibleParentForDetailUpdate(catalog.detailsRef.current[sessionId], runId, state);
      },
      getActiveRun: () => null, onClearStream: () => undefined, onDeleteSession: () => undefined,
    }));
    assert.equal(await catalog.loadSession(detail.sessionId), true);
    assert.equal(adopted, null);
  } finally { Object.assign(api, { getSession: oldGetSession }); }
});

test('P2-01 polls to the exhaustion toast for empty suspension and repeated read failures', async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = globalThis;
  globalThis.setTimeout = ((callback: () => void) => { callback(); return 0; }) as typeof setTimeout;
  try {
    for (const fails of [false, true]) {
      let calls = 0;
      const toasts: Array<{ title: string }> = [];
      globalThis.fetch = (async () => {
        calls += 1;
        if (fails) throw new Error('offline');
        return new Response(JSON.stringify({ runId: 'run-p2', state: 'SUSPENDED', suspension: null }));
      }) as typeof fetch;
      const effects: Array<() => unknown> = [];
      const params = {
        mountedRef: { current: true }, selectedSessionId: 'session-p2', selectedSessionIdRef: { current: 'session-p2' },
        suspendedRunId: 'run-p2', suspension: null, interactionKind: 'waiting_children',
        detailsRef: { current: { 'session-p2': { suspendedRunId: 'run-p2', latestRunId: 'run-p2' } } },
        runSnapshotsRef: { current: { 'session-p2': { runId: 'run-p2', state: 'SUSPENDED', suspension: null } } },
        getCurrentRunIds: () => ({ active: null, suspended: 'run-p2' }),
        runSnapshotGuardRef: { current: { begin: () => 0, isStale: () => false, invalidate: () => undefined } },
        applyAuthoritativeSnapshot: () => undefined, refreshSessionSnapshot: async () => undefined,
        clearParkedStreamMessages: () => undefined, pushToast: (toast: { title: string }) => toasts.push(toast),
      } as any;
      withHookDispatcher(() => useSuspensionActions(params), effects);
      const cleanup = effects[0]();
      await new Promise<void>((resolve) => originalTimeout(resolve, 0));
      assert.equal(calls, 60);
      assert.ok(toasts.some((toast) => toast.title === '待办状态尚未更新'));
      if (typeof cleanup === 'function') cleanup();
    }
  } finally {
    globalThis.setTimeout = originalTimeout;
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});

/** Rejects mismatched HTTP identities before outcome resolution can mutate snapshots or subscriptions. */
test('P1-04 rejects a resolveUnknownOutcome response for a different run', async () => {
  const originalResolve = api.resolveUnknownOutcome;
  const sessionId = 'session-unknown-identity';
  const runA = { runId: 'run-a', state: 'OUTCOME_UNKNOWN' };
  const runSnapshotsRef = { current: { [sessionId]: runA } };
  const detailsRef = {
    current: { [sessionId]: { activeRunId: null, suspendedRunId: 'run-a', latestRunId: 'run-a', runState: 'OUTCOME_UNKNOWN' } },
  };
  let invalidations = 0;
  let applications = 0;
  let subscriptions = 0;
  Object.assign(api, { resolveUnknownOutcome: async () => ({ runId: 'WRONG', state: 'COMPLETED' }) });
  try {
    const actions = withHookDispatcher(() => useSuspensionActions({
      mountedRef: { current: true }, selectedSessionId: sessionId, selectedSessionIdRef: { current: sessionId },
      suspendedRunId: 'run-a', suspension: null, interactionKind: 'outcome_unknown', detailsRef,
      runSnapshotsRef, getCurrentRunIds: () => ({ active: null, suspended: 'run-a' }),
      setDetails: () => undefined, commitRunSnapshots: () => undefined,
      applyAuthoritativeSnapshot: () => { applications += 1; return runA as any; },
      clearParkedStreamMessages: () => undefined,
      markRunResumed: () => { subscriptions += 1; },
      refreshRunSnapshot: async () => null, refreshSessionSnapshot: async () => undefined,
      loadSession: async () => false, loadTree: async () => false, loadSessions: async () => undefined,
      runSnapshotGuardRef: { current: { begin: () => 0, isStale: () => false, invalidate: () => { invalidations += 1; } } },
      pushToast: () => undefined, notifyError: () => undefined,
    } as any));
    const result = await actions.resolveUnknownOutcome('intent-a', { disposition: 'RETRY' } as any);
    assert.equal(result.ok, false);
    assert.equal(invalidations, 0);
    assert.equal(applications, 0);
    assert.equal(subscriptions, 0);
    assert.strictEqual(runSnapshotsRef.current[sessionId], runA);
    assert.notEqual(runSnapshotsRef.current[sessionId]?.runId, 'WRONG');
  } finally {
    Object.assign(api, { resolveUnknownOutcome: originalResolve });
  }
});

test('P1-04 ignores polling getRun responses for a different run', async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = globalThis.setTimeout;
  const originalWindow = (globalThis as any).window;
  const scheduled: Array<() => void> = [];
  let cleanup: (() => void) | undefined;
  let calls = 0;
  let applications = 0;
  let refreshes = 0;
  const sessionId = 'session-poll-identity';
  const runA = { runId: 'run-a', state: 'SUSPENDED', suspension: null };
  const detailA = { suspendedRunId: 'run-a', latestRunId: 'run-a', runState: 'SUSPENDED' };
  const runSnapshotsRef = { current: { [sessionId]: runA } };
  const detailsRef = { current: { [sessionId]: detailA } };
  try {
    (globalThis as any).window = globalThis;
    globalThis.setTimeout = ((callback: () => void) => {
      scheduled.push(callback);
      return scheduled.length;
    }) as typeof setTimeout;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ runId: 'WRONG', state: 'COMPLETED', suspension: null }), { status: 200 });
    }) as typeof fetch;
    const effects: Array<() => unknown> = [];
    const params = {
      mountedRef: { current: true }, selectedSessionId: sessionId, selectedSessionIdRef: { current: sessionId },
      suspendedRunId: 'run-a', suspension: null, interactionKind: 'waiting_children', detailsRef, runSnapshotsRef,
      getCurrentRunIds: () => ({ active: null, suspended: 'run-a' }),
      runSnapshotGuardRef: { current: { begin: () => 0, isStale: () => false, invalidate: () => undefined } },
      applyAuthoritativeSnapshot: () => { applications += 1; return runA as any; },
      refreshSessionSnapshot: async () => { refreshes += 1; },
      clearParkedStreamMessages: () => undefined,
    } as any;
    withHookDispatcher(() => useSuspensionActions(params), effects);
    cleanup = effects[0]() as (() => void);
    const poll = scheduled.shift();
    assert.ok(poll);
    poll();
    await new Promise<void>((resolve) => originalTimeout(resolve, 0));
    cleanup();
    cleanup = undefined;
    assert.ok(calls >= 1);
    assert.equal(applications, 0);
    assert.equal(refreshes, 0);
    assert.strictEqual(runSnapshotsRef.current[sessionId], runA);
    assert.strictEqual(detailsRef.current[sessionId], detailA);
  } finally {
    cleanup?.();
    globalThis.setTimeout = originalTimeout;
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});

test('PAUSED runs never trigger suspension polling even if a stale suspendedRunId is passed', () => {
  assert.equal(shouldPollSuspendedRun({
    selectedSessionId: 'session-1',
    suspendedRunId: 'run-paused',
    interactionKind: 'paused',
    suspension: null,
    batchExpired: false,
  }), false);

  assert.equal(shouldPollSuspendedRun({
    selectedSessionId: 'session-1',
    suspendedRunId: 'run-paused',
    interactionKind: 'paused',
    suspension: null,
    batchExpired: true,
  }), false);

  assert.equal(shouldPollSuspendedRun({
    selectedSessionId: 'session-1',
    suspendedRunId: 'run-susp',
    interactionKind: 'waiting_children',
    suspension: null,
    batchExpired: false,
  }), true);

  assert.equal(shouldPollSuspendedRun({
    selectedSessionId: 'session-1',
    suspendedRunId: 'run-susp',
    interactionKind: 'awaiting_reconciliation',
    suspension: null,
    batchExpired: false,
  }), true);

  assert.equal(shouldPollSuspendedRun({
    selectedSessionId: 'session-1',
    suspendedRunId: null,
    interactionKind: 'waiting_children',
    suspension: null,
    batchExpired: false,
  }), false);
});
