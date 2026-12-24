/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, api, apiFetch, responseToApiError } from '../api.ts';
import {
  requiresAdmissionReconciliation,
  validateAcceptedRunResponse,
  validateRunCommandResponse,
} from '../runAdmissionResponse.ts';

/** Creates an accepted response whose stream fails while the client reads its body. */
function truncatedAcceptedResponse(): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"runId":"run-1"'));
      controller.error(new Error('truncated 202 body'));
    },
  });
  return new Response(body, { status: 202 });
}

test('malformed and truncated 202 responses stay ambiguous and recover with the submitted operation key', async () => {
  const originalFetch = globalThis.fetch;
  const cases = [
    {
      operationKey: 'op-malformed',
      createResponse: () => new Response('{"runId":"run-1"', { status: 202 }),
    },
    {
      operationKey: 'op-truncated',
      createResponse: truncatedAcceptedResponse,
    },
  ];

  try {
    for (const testCase of cases) {
      const requests: Array<{ url: string; method: string; body: string }> = [];
      globalThis.fetch = async (input, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? init.body : '';
        requests.push({ url: String(input), method, body });
        if (method === 'POST') return testCase.createResponse();
        return Response.json({ operationKey: testCase.operationKey, runId: 'run-1', state: 'RUNNING' });
      };

      let acceptedError: unknown;
      try {
        const response = await api.startRun('sess-1', {
          text: 'continue',
          operationKey: testCase.operationKey,
          mode: 'start',
        });
        validateAcceptedRunResponse(response, 'sess-1', testCase.operationKey);
      } catch (error) {
        acceptedError = error;
      }

      assert.ok(acceptedError instanceof ApiError);
      assert.equal(acceptedError.status, 0);
      assert.equal(requiresAdmissionReconciliation(acceptedError), true);
      const submittedOperationKey = JSON.parse(requests[0].body).operationKey as string;
      assert.equal(submittedOperationKey, testCase.operationKey);

      await api.lookupOperation('sess-1', submittedOperationKey);
      assert.equal(
        requests[1].url,
        `/api/v1/sessions/sess-1/operations/${encodeURIComponent(submittedOperationKey)}`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('accepted run responses allow only known states and validate optional fields', () => {
  const base = {
    runId: 'run-1',
    sessionId: 'sess-1',
    operationKey: 'op-1',
    state: 'RUNNING',
  };
  const validStates = [
    'ACCEPTED',
    'RUNNING',
    'CANCEL_REQUESTED',
    'SUSPENDED',
    'OUTCOME_UNKNOWN',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
  ];
  for (const state of validStates) {
    assert.equal(
      validateAcceptedRunResponse({ ...base, state }, 'sess-1', 'op-1').state,
      state,
    );
  }
  assert.equal(
    validateAcceptedRunResponse({ ...base, state: ' running ' }, 'sess-1', 'op-1').state,
    'RUNNING',
  );

  for (const value of [
    { ...base, state: 'BOGUS' },
    { ...base, state: 'INTERRUPTED' },
    { ...base, state: 'RESUME_REQUESTED' },
    { ...base, cursor: -1 },
    { ...base, cursor: '-1' },
    { ...base, streamEpoch: {} },
    { ...base, profileId: 123 },
    { ...base, streamEpoch: '   ' },
    { ...base, profileId: false },
  ]) {
    assert.throws(
      () => validateAcceptedRunResponse(value, 'sess-1', 'op-1'),
      (error: unknown) => error instanceof ApiError
        && error.status === 0
        && error.errorCode === 'INVALID_RUN_ACCEPTED_RESPONSE'
        && error.retryable === true,
    );
  }

  for (const cursor of [0, 42, '0', '12345', '42:epoch-1:7']) {
    assert.equal(validateAcceptedRunResponse({ ...base, cursor }, 'sess-1', 'op-1').cursor, cursor);
  }
  for (const cursor of [NaN, Infinity, 0.5, '', 'garbage', '1:e:', '1e3:e:2', '0x10:e:3', '1 :e:2', '1:e: 2', {}, [], true]) {
    assert.throws(() => validateAcceptedRunResponse({ ...base, cursor }, 'sess-1', 'op-1'));
  }

  assert.equal(validateAcceptedRunResponse(base, 'sess-1', 'op-1').runId, 'run-1');
  assert.doesNotThrow(() => validateAcceptedRunResponse({
    ...base,
    cursor: null,
    streamEpoch: null,
    profileId: null,
  }, 'sess-1', 'op-1'));
});

test('run command responses require valid acceptance, state, and matching expected identity', () => {
  const expected = { sessionId: 'sess-1', runId: 'run-1', command: 'STEER' as const };
  const validResponse = {
    sessionId: 'sess-1',
    runId: 'run-1',
    command: 'STEER',
    accepted: true,
    state: 'RUNNING',
  };
  const invalidResponses = [
    'response',
    null,
    [],
    {},
    { accepted: 'yes', state: 'RUNNING' },
    { accepted: true },
    { accepted: false, state: '  ' },
    { ...validResponse, state: 'INTERRUPTED' },
    { ...validResponse, state: 'RESUME_REQUESTED' },
    { ...validResponse, state: 'BOGUS' },
  ];
  for (const value of invalidResponses) {
    assert.throws(
      () => validateRunCommandResponse(value),
      (error: unknown) => error instanceof ApiError
        && error.status === 0
        && error.errorCode === 'INVALID_RUN_COMMAND_RESPONSE'
        && error.retryable === true,
    );
  }

  assert.equal(validateRunCommandResponse({ accepted: true, state: 'RUNNING' }).accepted, true);
  assert.equal(validateRunCommandResponse({ accepted: false, state: 'COMPLETED' }).state, 'COMPLETED');
  assert.deepEqual(validateRunCommandResponse(validResponse, expected), validResponse);
  for (const value of [
    { ...validResponse, sessionId: 'other-s' },
    { ...validResponse, runId: 'other-r' },
    { ...validResponse, command: 'CANCEL' },
    { ...validResponse, command: 42 },
    { ...validResponse, state: 'INVALID' },
  ]) {
    assert.throws(
      () => validateRunCommandResponse(value, expected),
      (error: unknown) => error instanceof ApiError
        && error.status === 0
        && error.errorCode === 'INVALID_RUN_COMMAND_RESPONSE'
        && error.retryable === true,
    );
  }
});

test('apiFetch rejects malformed successful JSON while non-2xx text remains readable', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('{ malformed', { status: 202 });
    await assert.rejects(
      apiFetch<unknown>('/runs/run-1/commands'),
      (error: unknown) => error instanceof ApiError
        && error.status === 0
        && error.errorCode === 'INVALID_JSON_RESPONSE'
        && error.retryable === true,
    );

    const proxyError = await responseToApiError(new Response('<html>proxy unavailable</html>', { status: 502 }));
    assert.equal(proxyError.status, 502);
    assert.equal(proxyError.message, '<html>proxy unavailable</html>');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
