/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

const { ApiError, api } = await import('../../lib/api.ts');
const {
  PENDING_COMPACTIONS_KEY,
  normalizeCompactionInstructions,
  readPendingCompactions,
  resolveCompactionOperationKey,
  shouldRetainCompactionKeyOnError,
  useSessionCatalog,
  writePendingCompactions,
} = await import('../useSessionCatalog.ts');

function installMockSessionStorage(): Map<string, string> {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
  return store;
}

test('Codex P1-06: resolveCompactionOperationKey reuses key only for identical normalized instructions', () => {
  let seq = 0;
  const createKey = () => `compact-op-${++seq}`;
  assert.equal(normalizeCompactionInstructions('  keep SQL facts  '), 'keep SQL facts');

  const first = resolveCompactionOperationKey(undefined, 'keep SQL facts', createKey);
  assert.equal(first, 'compact-op-1');

  const retrySame = resolveCompactionOperationKey(
    { operationKey: first, instructions: 'keep SQL facts' },
    normalizeCompactionInstructions('  keep SQL facts '),
    createKey,
  );
  assert.equal(retrySame, first);

  const changed = resolveCompactionOperationKey(
    { operationKey: first, instructions: 'keep SQL facts' },
    'keep API contracts',
    createKey,
  );
  assert.equal(changed, 'compact-op-2');
});

test('Codex P1-06: shouldRetainCompactionKeyOnError retains ambiguous failures and clears definitive 4xx', () => {
  assert.equal(shouldRetainCompactionKeyOnError(new TypeError('Failed to fetch')), true);
  assert.equal(shouldRetainCompactionKeyOnError(new ApiError('Network down', 0)), true);
  assert.equal(shouldRetainCompactionKeyOnError(new ApiError('Timeout', 408)), true);
  assert.equal(shouldRetainCompactionKeyOnError(new ApiError('Rate limited', 429)), true);
  assert.equal(shouldRetainCompactionKeyOnError(new ApiError('Gateway error', 503)), true);
  assert.equal(
    shouldRetainCompactionKeyOnError(new ApiError('Admission unknown', 409, { errorCode: 'C0409', status: 409 })),
    true,
  );
  assert.equal(
    shouldRetainCompactionKeyOnError(new ApiError('Outcome unknown', 409, { errorCode: 'B0400', status: 409 })),
    true,
  );

  assert.equal(
    shouldRetainCompactionKeyOnError(new ApiError('Bad request', 400, { status: 400, retryable: false })),
    false,
  );
  assert.equal(
    shouldRetainCompactionKeyOnError(new ApiError('Not found', 404, { status: 404, retryable: false })),
    false,
  );
  assert.equal(
    shouldRetainCompactionKeyOnError(new ApiError('Conflict', 409, { errorCode: 'A0409', status: 409, retryable: false })),
    false,
  );
});

test('Codex P1-06: pending compaction keys persist cleanly across simulated sessionStorage reads', () => {
  const originalStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
  try {
    const store = installMockSessionStorage();
    writePendingCompactions({
      'sess-1': { operationKey: 'cmp-1', instructions: 'focus errors' },
    });
    assert.ok(store.has(PENDING_COMPACTIONS_KEY));
    assert.deepEqual(readPendingCompactions(), {
      'sess-1': { operationKey: 'cmp-1', instructions: 'focus errors' },
    });

    writePendingCompactions({});
    assert.equal(store.has(PENDING_COMPACTIONS_KEY), false);
    assert.deepEqual(readPendingCompactions(), {});
  } finally {
    if (originalStorage === undefined) {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: originalStorage });
    }
  }
});

function installMockLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
  return store;
}

function mountCatalogHook(): ReturnType<typeof useSessionCatalog> {
  let catalog!: ReturnType<typeof useSessionCatalog>;
  function Harness(): null {
    catalog = useSessionCatalog({
      onActiveRun: () => undefined,
      getActiveRun: () => null,
      onClearStream: () => undefined,
      onDeleteSession: () => undefined,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return catalog;
}

test('Codex P1-1: compactSession retains operationKey across retries and remount until definitive settlement', async () => {
  const originalSessionStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
  const originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const originalMethods = {
    compactSession: api.compactSession,
    getSession: api.getSession,
    getTree: api.getTree,
    getSessions: api.getSessions,
    getSessionContext: api.getSessionContext,
  };

  try {
    const ambiguousCases = [
      { label: 'network status 0', error: () => new ApiError('Network down', 0) },
      { label: 'HTTP 408', error: () => new ApiError('Request timeout', 408) },
      { label: 'HTTP 503', error: () => new ApiError('Service unavailable', 503) },
      { label: 'HTTP 409 C0409', error: () => new ApiError('Admission unknown', 409, { errorCode: 'C0409', status: 409 }) },
    ];

    for (const testCase of ambiguousCases) {
      const sessionId = `sess-${testCase.label.replace(/\s+/g, '-')}`;
      const sessionStore = installMockSessionStorage();
      installMockLocalStorage({ 'ja-studio-session': sessionId });

      const sentKeys: string[] = [];
      let mode: 'fail' | 'applied' = 'fail';
      Object.assign(api, {
        compactSession: async (_sid: string, payload?: { operationKey?: string }) => {
          assert.ok(payload?.operationKey, `${testCase.label}: operationKey must be sent`);
          sentKeys.push(payload.operationKey);
          if (mode === 'fail') throw testCase.error();
          return {
            status: 'APPLIED',
            applied: true,
            tokensBefore: 1000,
            tokensAfter: 300,
            removedMessages: 4,
            retainedMessages: 2,
          };
        },
        getSession: async () => ({
          sessionId,
          title: 'Compact Test',
          version: 1,
          tipEntryId: null,
          activeRunId: null,
          suspendedRunId: null,
          latestRunId: null,
          runState: null,
          messages: [],
        }),
        getTree: async () => ({ sessionId, tipEntryId: null, nodes: [] }),
        getSessions: async () => [],
        getSessionContext: async () => ({ sessionId, contextWindowTokens: 128000, estimatedTokens: 300 }),
      });

      const firstMount = mountCatalogHook();
      await firstMount.compactSession('  keep SQL facts  ');
      await firstMount.compactSession('keep SQL facts');
      await firstMount.compactSession(' keep SQL facts ');

      assert.equal(sentKeys.length, 3, testCase.label);
      assert.equal(new Set(sentKeys).size, 1, `${testCase.label}: 3 retries must reuse the exact same operationKey`);
      assert.equal(
        readPendingCompactions()[sessionId]?.operationKey,
        sentKeys[0],
        `${testCase.label}: finally block must not clear retained pendingCompaction`,
      );

      // Simulate unmount + remount reading durable state from sessionStorage.
      const remounted = mountCatalogHook();
      mode = 'applied';
      const settled = await remounted.compactSession('keep SQL facts');
      assert.equal(settled.ok, true, `${testCase.label}: remounted retry should succeed`);
      assert.equal(sentKeys[3], sentKeys[0], `${testCase.label}: remounted retry must reuse persisted operationKey`);
      assert.equal(sessionStore.has(PENDING_COMPACTIONS_KEY), false, `${testCase.label}: APPLIED must clear pendingCompaction`);
    }

    // Verify SKIPPED and non-retryable 400 also clear the retained key so the next call gets a fresh key.
    for (const settlement of ['SKIPPED', 'HTTP_400'] as const) {
      const sessionId = `sess-clear-${settlement}`;
      const sessionStore = installMockSessionStorage();
      installMockLocalStorage({ 'ja-studio-session': sessionId });

      const sentKeys: string[] = [];
      let step = 0;
      Object.assign(api, {
        compactSession: async (_sid: string, payload?: { operationKey?: string }) => {
          assert.ok(payload?.operationKey);
          sentKeys.push(payload.operationKey);
          step += 1;
          if (step === 1) throw new ApiError('Temporary outage', 503);
          if (step === 2) {
            if (settlement === 'HTTP_400') {
              throw new ApiError('Bad request', 400, { status: 400, retryable: false });
            }
            return { status: 'SKIPPED', applied: false, skipReason: 'NO_MESSAGES', tokensBefore: 0, tokensAfter: 0 };
          }
          return { status: 'APPLIED', applied: true, tokensBefore: 100, tokensAfter: 50 };
        },
        getSession: async () => ({
          sessionId,
          title: 'Compact Clear Test',
          version: 1,
          tipEntryId: null,
          activeRunId: null,
          suspendedRunId: null,
          latestRunId: null,
          runState: null,
          messages: [],
        }),
        getTree: async () => ({ sessionId, tipEntryId: null, nodes: [] }),
        getSessions: async () => [],
        getSessionContext: async () => ({ sessionId, contextWindowTokens: 128000, estimatedTokens: 50 }),
      });

      const hook = mountCatalogHook();
      await hook.compactSession('focus logs');
      assert.equal(readPendingCompactions()[sessionId]?.operationKey, sentKeys[0]);

      await hook.compactSession('focus logs');
      assert.equal(sentKeys[1], sentKeys[0], `${settlement}: retry must send retained key`);
      assert.equal(sessionStore.has(PENDING_COMPACTIONS_KEY), false, `${settlement}: definitive settlement must clear key`);

      await hook.compactSession('focus logs');
      assert.notEqual(sentKeys[2], sentKeys[0], `${settlement}: subsequent compaction must mint a fresh operationKey`);
    }
  } finally {
    Object.assign(api, originalMethods);
    if (originalSessionStorage === undefined) {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: originalSessionStorage });
    }
    if (originalLocalStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalLocalStorage });
    }
  }
});
