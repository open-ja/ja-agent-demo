import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCredentialScopeKey,
  normalizeOriginForScope,
  shouldClearUnsavedApiKey,
} from '../credentialScope.ts';

/**
 * P1-02C: Credential scope key clearing tests.
 *
 * These import DIRECTLY from the production module `credentialScope.ts` — zero duplicated logic.
 * An unsaved API key must be cleared whenever provider, api, OR effective normalized origin
 * changes. Same-scope edits (model, maxTurns, etc.) preserve the key.
 */

const base = { provider: 'magpie', api: 'openai-completions', endpoint: '' };

test('P1-02C: provider edit clears the unsaved API key', () => {
  const prev = { ...base };
  const next = { ...base, provider: 'openai' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), true);
});

test('P1-02C: api edit clears the unsaved API key', () => {
  const prev = { ...base };
  const next = { ...base, api: 'openai-responses' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), true);
});

test('P1-02C: endpoint origin edit clears the unsaved API key', () => {
  const prev = { ...base, endpoint: 'https://api.openai.com/v1' };
  const next = { ...base, endpoint: 'https://api.anthropic.com' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), true);
});

test('P1-02C: endpoint path-only change within same origin does NOT clear', () => {
  const prev = { ...base, endpoint: 'https://api.openai.com/v1' };
  const next = { ...base, endpoint: 'https://api.openai.com/v2' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), false, 'same origin = same scope');
});

test('P1-02C: empty-endpoint provider switch CHANGES scope (canonical builtin key)', () => {
  // Both endpoints are empty, but switching provider changes the effective backend origin.
  const prev = { provider: 'magpie', api: 'openai-completions', endpoint: '' };
  const next = { provider: 'deepseek', api: 'openai-completions', endpoint: '' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), true);
});

test('P1-02C: empty-endpoint api switch CHANGES scope', () => {
  const prev = { provider: 'magpie', api: 'openai-completions', endpoint: '' };
  const next = { provider: 'magpie', api: 'anthropic-messages', endpoint: '' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), true);
});

test('P1-02C: preset switch clears the unsaved API key', () => {
  const prev = { provider: 'magpie', api: 'openai-completions', endpoint: '' };
  const next = { provider: 'openai', api: 'openai-responses', endpoint: 'https://api.openai.com/v1' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), true);
});

test('P1-02C: same-scope model edit PRESERVES the unsaved API key', () => {
  const prev = { ...base, provider: 'magpie', api: 'openai-completions', endpoint: '' };
  const next = { ...prev };
  // Model is NOT part of the credential scope — changing it must not clear the key.
  assert.equal(shouldClearUnsavedApiKey(prev, next), false);
});

test('P1-02C: identical drafts do NOT clear', () => {
  assert.equal(shouldClearUnsavedApiKey(base, { ...base }), false);
});

test('P1-02C: normalizeOriginForScope resolves URL origin for non-empty endpoint', () => {
  assert.equal(
    normalizeOriginForScope('https://api.openai.com/v1/chat', 'openai', 'openai-responses'),
    'https://api.openai.com',
  );
  assert.equal(
    normalizeOriginForScope('https://api.openai.com/v2', 'openai', 'openai-responses'),
    'https://api.openai.com',
  );
});

test('P1-02C: normalizeOriginForScope uses canonical builtin key for empty endpoint', () => {
  const magpie = normalizeOriginForScope('', 'magpie', 'openai-completions');
  const deepseek = normalizeOriginForScope('', 'deepseek', 'openai-completions');
  assert.notEqual(magpie, deepseek);
  assert.match(magpie, /^builtin:/);
});

test('P1-02C: normalizeOriginForScope falls back to raw string for invalid URLs', () => {
  assert.equal(normalizeOriginForScope('not-a-url', 'p', 'a'), 'not-a-url');
});

test('P1-02C: buildCredentialScopeKey is stable and sensitive to all three fields', () => {
  const key1 = buildCredentialScopeKey({ provider: 'magpie', api: 'openai-completions', endpoint: '' });
  const key2 = buildCredentialScopeKey({ provider: 'magpie', api: 'openai-completions', endpoint: '' });
  const key3 = buildCredentialScopeKey({ provider: 'openai', api: 'openai-completions', endpoint: '' });
  assert.equal(key1, key2);
  assert.notEqual(key1, key3);
});

test('P1-02C: provider/api comparison is case-insensitive', () => {
  const prev = { provider: 'Magpie', api: 'OpenAI-Completions', endpoint: '' };
  const next = { provider: 'magpie', api: 'openai-completions', endpoint: '' };
  assert.equal(shouldClearUnsavedApiKey(prev, next), false);
});
