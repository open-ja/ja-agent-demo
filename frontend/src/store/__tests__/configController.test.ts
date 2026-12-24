/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentConfig, ConfigUpdate } from '../../types.ts';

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
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export function useToast() { return { pushToast() {} }; }',
      };
    }
    return nextLoad(url, context);
  },
});

const {
  applyApiKeyDraftEdit,
  applyClearApiKeyDraftEdit,
  createEmptyCredentialDraft,
  readScopedCredentialDraft,
  sanitizeSavePayloadCredential,
  settleCredentialDraft,
  settleSettingsDraft,
  useConfigController,
} = await import('../useConfigController.ts');
const { api, ApiError } = await import('../../lib/api.ts');
const { buildCredentialScopeKey } = await import('../../lib/credentialScope.ts');

const sampleUpdate: ConfigUpdate = {
  mode: 'live',
  provider: 'openai',
  api: 'openai-responses',
  model: 'gpt-4.1-mini',
  endpoint: 'https://api.openai.com/v1',
  authenticationMode: 'API_KEY',
  thinkingLevel: 'medium',
  systemPrompt: '',
  toolExecutionMode: 'PARALLEL',
  maxTurns: 20,
};

const sampleConfig: AgentConfig = {
  ...sampleUpdate,
  hasApiKey: true,
  apiKeySource: 'manual',
  apiKeyMask: 'sk-***1234',
};

function mountController() {
  let controller!: ReturnType<typeof useConfigController>;
  function Harness() {
    controller = useConfigController();
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return controller;
}

test('P1-04: saving key A does NOT clear key B entered while save A was in flight', () => {
  const scopeOpenAi = 'openai|openai-responses|https://api.openai.com|API_KEY';
  let state = createEmptyCredentialDraft();

  // User types key A and starts save A.
  state = applyApiKeyDraftEdit(state, 'sk-key-A', scopeOpenAi);
  const submittedRevision = state.revision;
  const submittedScope = state.scopeKey;

  // User types key B while save A is still in flight.
  state = applyApiKeyDraftEdit(state, 'sk-key-B', scopeOpenAi);

  // Save A returns success: key B must survive untouched!
  const settled = settleCredentialDraft(state, submittedRevision, submittedScope);
  assert.equal(settled.apiKey, 'sk-key-B');
  assert.equal(settled.revision, state.revision);
});

test('P1-04: saving does NOT clear a credential edit entered for a different destination scope', () => {
  const scopeOpenAi = 'openai|openai-responses|https://api.openai.com|API_KEY';
  const scopeAnthropic = 'anthropic|anthropic-messages|https://api.anthropic.com|API_KEY';
  let state = createEmptyCredentialDraft();

  state = applyApiKeyDraftEdit(state, 'sk-openai', scopeOpenAi);
  const submittedRevision = state.revision;

  // Even if revision were somehow equal, a mismatched scope key protects the new secret.
  state = { ...state, apiKey: 'sk-anthropic', scopeKey: scopeAnthropic };
  const settled = settleCredentialDraft(state, submittedRevision, scopeOpenAi);
  assert.equal(settled.apiKey, 'sk-anthropic');
  assert.equal(settled.scopeKey, scopeAnthropic);
});

test('P1-04: clean save clears both apiKey and clearApiKey when revision and scope still match', () => {
  const scope = 'openai|openai-responses|https://api.openai.com|API_KEY';
  let state = createEmptyCredentialDraft();
  state = applyApiKeyDraftEdit(state, 'sk-secret', scope);
  const settledAfterKey = settleCredentialDraft(state, state.revision, scope);
  assert.equal(settledAfterKey.apiKey, '');
  assert.equal(settledAfterKey.clearApiKey, false);
  assert.equal(settledAfterKey.revision, state.revision + 1);

  state = applyClearApiKeyDraftEdit(settledAfterKey, true, scope);
  assert.equal(state.clearApiKey, true);
  assert.equal(state.apiKey, '');
  const settledAfterClear = settleCredentialDraft(state, state.revision, scope);
  assert.equal(settledAfterClear.clearApiKey, false);
  assert.equal(settledAfterClear.revision, state.revision + 1);
});

test('settings draft settlement preserves newer non-sensitive edits made during save', () => {
  const draftA = { draft: { model: 'gpt-4.1-mini' }, revision: 3 };
  const draftB = { draft: { model: 'gpt-4.1' }, revision: 4 };
  assert.equal(settleSettingsDraft(draftB, draftA.revision), draftB);
  assert.deepEqual(settleSettingsDraft(draftB, draftB.revision), { draft: {}, revision: 5 });
});

test('P1-2: delayed Save B cannot attach or clear key entered for A after discarding back to A', async () => {
  const updateA: ConfigUpdate = {
    ...sampleUpdate,
    provider: 'openai',
    api: 'openai-responses',
    model: 'gpt-4.1-mini',
    endpoint: 'https://api.openai.com/v1',
    authenticationMode: 'API_KEY',
  };
  const updateB: ConfigUpdate = {
    ...sampleUpdate,
    provider: 'anthropic',
    api: 'anthropic-messages',
    model: 'claude-sonnet-4-5',
    endpoint: 'https://api.anthropic.com/v1',
    authenticationMode: 'API_KEY',
  };
  const scopeA = buildCredentialScopeKey(updateA);
  const scopeB = buildCredentialScopeKey(updateB);

  // Pure scope-matching reader renders empty/unchecked whenever draft scope mismatches current form.
  const draftA = applyApiKeyDraftEdit(createEmptyCredentialDraft(), 'sk-key-A', scopeA);
  assert.deepEqual(readScopedCredentialDraft(draftA, scopeB), {
    apiKey: '',
    clearApiKey: false,
    revision: undefined,
    matches: false,
  });
  assert.equal(readScopedCredentialDraft(draftA, scopeA).apiKey, 'sk-key-A');

  // Pure payload sanitizer strips key A when submitted destination is B.
  const sanitized = sanitizeSavePayloadCredential(
    { ...updateB, apiKey: 'sk-key-A', clearApiKey: true },
    scopeA,
    scopeA,
  );
  assert.equal(sanitized.credentialStripped, true);
  assert.equal(sanitized.payload.apiKey, undefined);
  assert.equal(sanitized.payload.clearApiKey, undefined);
  assert.equal(sanitized.payload.provider, 'anthropic');

  // End-to-end controller sequence: A -> edit B -> delayed Save B -> discard back to A ->
  // enter key A -> overlapping save blocked -> Save B finishes without key A or clearing key A.
  const originalUpdateConfig = api.updateConfig;
  const capturedPayloads: ConfigUpdate[] = [];
  let resolveSaveB!: (cfg: AgentConfig) => void;
  try {
    api.updateConfig = (payload) => {
      capturedPayloads.push(payload);
      return new Promise<AgentConfig>((resolve) => { resolveSaveB = resolve; });
    };

    const controller = mountController();
    const draftRevB = controller.updateSettingsDraft({
      provider: updateB.provider,
      api: updateB.api,
      model: updateB.model,
      endpoint: updateB.endpoint,
    });
    const credRevB = controller.credentialDraft.revision;
    const saveBPromise = controller.saveConfig(updateB, draftRevB, credRevB, scopeB);

    // Overlapping save while Save B is still in flight is rejected immediately.
    const overlapping = await controller.saveConfig(updateA, undefined, undefined, scopeA);
    assert.equal(overlapping, false);
    assert.equal(capturedPayloads.length, 1);

    // Discard visible draft back to A and enter key A while Save B is still pending.
    controller.resetSettingsDraft();
    controller.clearUnsavedCredential();
    const revA = controller.updateApiKeyDraft('sk-key-A', scopeA);

    // Pure settlement check mirrors controller settlement when Save B returns.
    const settledAfterB = settleCredentialDraft(
      applyApiKeyDraftEdit(createEmptyCredentialDraft(revA - 1), 'sk-key-A', scopeA),
      credRevB,
      scopeB,
    );
    assert.equal(settledAfterB.apiKey, 'sk-key-A');
    assert.equal(settledAfterB.scopeKey, scopeA);

    // Finish Save B and verify key A was never attached to B.
    resolveSaveB({ ...sampleConfig, ...updateB });
    const savedOk = await saveBPromise;
    assert.equal(savedOk, true);
    assert.equal(capturedPayloads.length, 1);
    assert.equal(capturedPayloads[0].provider, 'anthropic');
    assert.equal(capturedPayloads[0].apiKey, undefined);
    assert.equal(capturedPayloads[0].clearApiKey, undefined);

    // Even if a stale caller attempts to send key A against destination B, saveConfig strips it.
    api.updateConfig = async (payload) => {
      capturedPayloads.push(payload);
      return { ...sampleConfig, ...updateB };
    };
    const strippedOk = await controller.saveConfig(
      { ...updateB, apiKey: 'sk-key-A' },
      undefined,
      revA,
      scopeA,
    );
    assert.equal(strippedOk, true);
    assert.equal(capturedPayloads.length, 2);
    assert.equal(capturedPayloads[1].provider, 'anthropic');
    assert.equal(capturedPayloads[1].apiKey, undefined);
  } finally {
    api.updateConfig = originalUpdateConfig;
  }
});

test('useConfigController exposes lastLiveDraft, configGeneration, and credential race protection', async () => {
  const originalUpdateConfig = api.updateConfig;
  const originalValidateConfig = api.validateConfig;
  try {
    let resolveSave!: (cfg: AgentConfig) => void;
    api.updateConfig = () => new Promise<AgentConfig>((resolve) => { resolveSave = resolve; });

    const controller = mountController();
    assert.equal(controller.configGeneration, 0);
    assert.equal(controller.lastLiveDraft, null);

    // lastLiveDraft survives inside controller across tab switches / unmounts.
    controller.setLastLiveDraft({
      provider: 'ollama',
      api: 'openai-completions',
      model: 'qwen3:8b',
      endpoint: 'http://127.0.0.1:11434/v1',
      authenticationMode: 'ANONYMOUS',
    });

    const scope = 'openai|openai-responses|https://api.openai.com|API_KEY';
    const revA = controller.updateApiKeyDraft('sk-A', scope);
    const savePromise = controller.saveConfig({ ...sampleUpdate, apiKey: 'sk-A' }, undefined, revA, scope);
    const revB = controller.updateApiKeyDraft('sk-B', scope);
    assert.ok(revB > revA);

    resolveSave(sampleConfig);
    const ok = await savePromise;
    assert.equal(ok, true);

    // validateConfig gracefully falls back to null on 404 or network errors (status 0).
    api.validateConfig = async () => {
      throw new ApiError('Not Found', 404);
    };
    assert.equal(await controller.validateConfig(sampleUpdate), null);

    api.validateConfig = async () => {
      throw new ApiError('Network down', 0);
    };
    assert.equal(await controller.validateConfig(sampleUpdate), null);

    // 400 validation errors are converted into structured ConfigValidateResult without throwing.
    api.validateConfig = async () => {
      throw new ApiError('服务地址主机名不能包含下划线', 400);
    };
    const invalidResult = await controller.validateConfig(sampleUpdate);
    assert.deepEqual(invalidResult, {
      valid: false,
      resolvedEndpoint: null,
      normalizedOrigin: null,
      authenticationMode: 'API_KEY',
      error: '服务地址主机名不能包含下划线',
    });
  } finally {
    api.updateConfig = originalUpdateConfig;
    api.validateConfig = originalValidateConfig;
  }
});
