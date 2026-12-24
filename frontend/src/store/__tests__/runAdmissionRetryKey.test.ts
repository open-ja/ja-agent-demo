/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

const { useRunAdmission } = await import('../useRunAdmission.ts');

test('useRunAdmission keeps the STEER operation key after an HTTP 202 identity mismatch', async () => {
  const originalFetch = globalThis.fetch;
  const errors: unknown[] = [];
  const requests: Array<Record<string, unknown>> = [];
  const toasts: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '{}';
    requests.push(JSON.parse(body) as Record<string, unknown>);
    return Response.json({
      sessionId: 'other-s',
      runId: 'other-r',
      command: 'CANCEL',
      accepted: true,
      state: 'RUNNING',
    }, { status: 202 });
  };

  const params = {
    mountedRef: { current: true },
    selectedSessionId: 'session-1',
    selectedSessionIdRef: { current: 'session-1' },
    sessionsRef: { current: [] },
    detailsRef: { current: {} },
    configMode: 'demo',
    attachmentsController: {
      attachments: [],
      totalSizeBytes: 0,
      errors: [],
      addFiles: () => undefined,
      removeAttachment: () => undefined,
      clearAttachments: () => undefined,
      clearErrors: () => undefined,
      getAttachments: () => [],
      transferDrafts: () => undefined,
      removeAttachmentsByIds: () => undefined,
      clearSession: () => undefined,
    },
    getCurrentRunIds: () => ({ active: 'run-1', suspended: null }),
    ensureStream: () => undefined,
    notifyError: (error: unknown) => errors.push(error),
    pushToast: (toast: unknown) => toasts.push(toast),
  } as unknown as Parameters<typeof useRunAdmission>[0];

  let admission: ReturnType<typeof useRunAdmission> | null = null;
  function Harness(): null {
    admission = useRunAdmission(params);
    return null;
  }

  try {
    renderToStaticMarkup(createElement(Harness));
    assert.ok(admission);
    const activeAdmission = admission as ReturnType<typeof useRunAdmission>;
    assert.equal(await activeAdmission.submit('repeat this', 'steer'), false);
    assert.equal(await activeAdmission.submit('repeat this', 'steer'), false);

    assert.equal(errors.length, 2);
    assert.deepEqual(errors.map((error) => (error as { status?: unknown }).status), [0, 0]);
    assert.deepEqual(errors.map((error) => (error as { errorCode?: unknown }).errorCode), [
      'INVALID_RUN_COMMAND_RESPONSE',
      'INVALID_RUN_COMMAND_RESPONSE',
    ]);
    assert.equal(toasts.some((toast) => (toast as { variant?: unknown }).variant === 'success'), false);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map((request) => request.type), ['STEER', 'STEER']);
    assert.deepEqual(requests.map((request) => request.text), ['repeat this', 'repeat this']);
    assert.equal(typeof requests[0].operationKey, 'string');
    assert.equal(requests[1].operationKey, requests[0].operationKey);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('useRunAdmission reuses a STEER operation key after malformed HTTP 202 JSON', async () => {
  const originalFetch = globalThis.fetch;
  const errors: unknown[] = [];
  const requests: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '{}';
    requests.push(JSON.parse(body) as Record<string, unknown>);
    return new Response('{ malformed', { status: 202 });
  };

  const params = {
    mountedRef: { current: true },
    selectedSessionId: 'session-1',
    selectedSessionIdRef: { current: 'session-1' },
    sessionsRef: { current: [] },
    detailsRef: { current: {} },
    configMode: 'demo',
    attachmentsController: {
      attachments: [],
      totalSizeBytes: 0,
      errors: [],
      addFiles: () => undefined,
      removeAttachment: () => undefined,
      clearAttachments: () => undefined,
      clearErrors: () => undefined,
      getAttachments: () => [],
      transferDrafts: () => undefined,
      removeAttachmentsByIds: () => undefined,
      clearSession: () => undefined,
    },
    getCurrentRunIds: () => ({ active: 'run-1', suspended: null }),
    ensureStream: () => undefined,
    notifyError: (error: unknown) => errors.push(error),
    pushToast: () => undefined,
  } as unknown as Parameters<typeof useRunAdmission>[0];

  let admission: ReturnType<typeof useRunAdmission> | null = null;
  function Harness(): null {
    admission = useRunAdmission(params);
    return null;
  }

  try {
    renderToStaticMarkup(createElement(Harness));
    assert.ok(admission);
    const activeAdmission = admission as ReturnType<typeof useRunAdmission>;
    assert.equal(await activeAdmission.submit('repeat this', 'steer'), false);
    assert.equal(await activeAdmission.submit('repeat this', 'steer'), false);

    assert.equal(errors.length, 2);
    assert.deepEqual(errors.map((error) => (error as { status?: unknown }).status), [0, 0]);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map((request) => request.type), ['STEER', 'STEER']);
    assert.deepEqual(requests.map((request) => request.text), ['repeat this', 'repeat this']);
    assert.equal(typeof requests[0].operationKey, 'string');
    assert.equal(requests[1].operationKey, requests[0].operationKey);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
