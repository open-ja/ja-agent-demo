import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  connectionPlaceholders,
  defaultEndpoint,
  defaultModelFor,
  defaultProviderFor,
  normalizeEffectiveEndpoint,
  resolveEndpointPreview,
} from '../endpointPreview.ts';

/** Ensures the preview mirrors backend ModelRouteSupport expansion and validation rules. */
function resolved(...args: Parameters<typeof resolveEndpointPreview>): string {
  const result = resolveEndpointPreview(...args);
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  return result.ok ? result.url : '';
}

test('defaultEndpoint mirrors canonical provider/protocol defaults', () => {
  assert.equal(defaultEndpoint('magpie', 'openai-completions'), 'http://127.0.0.1:3425/v1');
  assert.equal(defaultEndpoint('ollama', 'openai-completions'), 'http://127.0.0.1:11434/v1');
  assert.equal(defaultEndpoint('openai', 'openai-completions'), 'https://api.openai.com/v1');
  assert.equal(defaultEndpoint('openai', 'openai-responses'), 'https://api.openai.com/v1');
  assert.equal(defaultEndpoint('anthropic', 'anthropic-messages'), 'https://api.anthropic.com/v1');
  assert.equal(
    defaultEndpoint('google', 'google-gemini'),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(defaultEndpoint('gemini', 'google-gemini'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(defaultEndpoint('deepseek', 'openai-completions'), 'https://api.deepseek.com/v1');
  assert.equal(defaultEndpoint('deepseek', 'anthropic-messages'), 'https://api.deepseek.com/anthropic');
  assert.throws(
    () => defaultEndpoint('custom-provider', 'openai-completions'),
    /自定义服务商「custom-provider」必须填写服务地址（Base URL）/,
  );
});

test('preview expands OpenAI, Anthropic, DeepSeek, Ollama and Magpie base URLs idempotently', () => {
  assert.equal(
    resolved('openai-completions', 'gpt-4.1-mini', '', 'openai'),
    'https://api.openai.com/v1/chat/completions',
  );
  assert.equal(
    resolved('openai-responses', 'gpt-4.1-mini', 'https://api.openai.com/v1'),
    'https://api.openai.com/v1/responses',
  );
  assert.equal(
    resolved('anthropic-messages', 'claude-sonnet-4-5', '', 'anthropic'),
    'https://api.anthropic.com/v1/messages',
  );
  assert.equal(
    resolved('anthropic-messages', 'deepseek-chat', '', 'deepseek'),
    'https://api.deepseek.com/anthropic/v1/messages',
  );
  assert.equal(
    resolved('openai-completions', 'auto/deepseek-v4.1-flash', '', 'magpie'),
    'http://127.0.0.1:3425/v1/chat/completions',
  );
  assert.equal(
    resolved('openai-completions', 'qwen3:8b', '', 'ollama'),
    'http://127.0.0.1:11434/v1/chat/completions',
  );
  assert.equal(
    resolved(
      'openai-completions',
      'gpt-4.1-mini',
      'https://api.openai.com/v1/chat/completions',
    ),
    'https://api.openai.com/v1/chat/completions',
  );
});

test('preview preserves gateway query parameters on standard protocols', () => {
  const preview = resolveEndpointPreview(
    'openai-completions',
    'my-model',
    'https://gateway.example.com/v1?api-version=1',
    'custom-provider',
  );
  assert.equal(preview.ok, true);
  assert.equal(
    preview.ok ? preview.url : '',
    'https://gateway.example.com/v1/chat/completions?api-version=1',
  );
});

test('preview expands Gemini base, template, explicit action, and alt=sse query', () => {
  assert.equal(
    resolved('google-gemini', 'gemini-2.5-flash', '', 'google'),
    'https://generativelanguage.googleapis.com/v1beta/models/'
      + 'gemini-2.5-flash:streamGenerateContent?alt=sse',
  );
  assert.equal(
    resolved(
      'google-gemini',
      'gemini-2.5-flash',
      'https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse',
    ),
    'https://generativelanguage.googleapis.com/v1beta/models/'
      + 'gemini-2.5-flash:streamGenerateContent?alt=sse',
  );
  assert.equal(
    resolved(
      'google-gemini',
      'gemini-2.5-flash',
      'https://generativelanguage.googleapis.com/v1beta/models/'
        + 'gemini-2.5-flash:streamGenerateContent?alt=sse',
    ),
    'https://generativelanguage.googleapis.com/v1beta/models/'
      + 'gemini-2.5-flash:streamGenerateContent?alt=sse',
  );
  const conflict = resolveEndpointPreview(
    'google-gemini',
    'gemini-2.5-flash',
    'https://generativelanguage.googleapis.com/v1beta/models/'
      + 'gemini-2.5-flash:streamGenerateContent?alt=json',
  );
  assert.equal(conflict.ok, false);
  assert.match(conflict.ok ? '' : conflict.error, /alt 参数必须为 sse/);
});

test('preview reports clear localized Chinese errors for conflicts, invalid URLs, userinfo, and underscore hosts', () => {
  const conflict = resolveEndpointPreview(
    'openai-completions',
    'gpt-4.1-mini',
    'https://api.openai.com/v1/messages',
  );
  assert.equal(conflict.ok, false);
  assert.match(conflict.ok ? '' : conflict.error, /地址路径与所选协议 openai-completions 冲突/);

  const userinfo = resolveEndpointPreview(
    'openai-completions',
    'gpt-4.1-mini',
    'https://user:s3cr3t@api.openai.com/v1',
  );
  assert.equal(userinfo.ok, false);
  assert.match(userinfo.ok ? '' : userinfo.error, /userinfo/);
  assert.equal((userinfo.ok ? '' : userinfo.error).includes('s3cr3t'), false);

  const invalid = resolveEndpointPreview('openai-completions', 'gpt-4.1-mini', 'not-a-url');
  assert.equal(invalid.ok, false);
  assert.match(invalid.ok ? '' : invalid.error, /服务地址格式无效/);

  const underscoreHost = resolveEndpointPreview(
    'openai-completions',
    'gpt-4.1-mini',
    'http://my_gateway.internal:8080/v1',
  );
  assert.equal(underscoreHost.ok, false);
  assert.match(underscoreHost.ok ? '' : underscoreHost.error, /不能包含下划线（_）/);

  // Underscores in path are still allowed; only host labels are rejected.
  assert.equal(
    resolved('openai-completions', 'my-model', 'http://my-gateway.internal:8080/api_v1'),
    'http://my-gateway.internal:8080/api_v1/v1/chat/completions',
  );

  // IPv6 loopback host continues to work.
  assert.equal(
    resolved('openai-completions', 'qwen3:8b', 'http://[::1]:11434/v1'),
    'http://[::1]:11434/v1/chat/completions',
  );
});

test('preview rejects custom provider with blank endpoint', () => {
  const preview = resolveEndpointPreview('openai-completions', 'my-model', '', 'custom-provider');
  assert.equal(preview.ok, false);
  assert.match(preview.ok ? '' : preview.error, /自定义服务商「custom-provider」必须填写服务地址/);
});

test('helper defaults and normalized effective endpoints support preset highlighting', () => {
  assert.equal(defaultProviderFor('anthropic-messages'), 'anthropic');
  assert.equal(defaultProviderFor('google-gemini'), 'google');
  assert.equal(defaultModelFor('magpie', 'openai-completions'), 'auto/deepseek-v4.1-flash');
  assert.equal(defaultModelFor('openai', 'openai-responses'), 'gpt-4.1-mini');
  assert.equal(defaultModelFor('anthropic', 'anthropic-messages'), 'claude-sonnet-4-5');
  assert.equal(defaultModelFor('google', 'google-gemini'), 'gemini-2.5-flash');

  assert.equal(
    normalizeEffectiveEndpoint('magpie', 'openai-completions', 'auto/deepseek-v4.1-flash', ''),
    normalizeEffectiveEndpoint(
      'magpie',
      'openai-completions',
      'auto/deepseek-v4.1-flash',
      'http://127.0.0.1:3425/v1/',
    ),
  );
  assert.equal(
    normalizeEffectiveEndpoint('anthropic', 'anthropic-messages', 'claude-sonnet-4-5', ''),
    normalizeEffectiveEndpoint(
      'anthropic',
      'anthropic-messages',
      'claude-sonnet-4-5',
      'https://api.anthropic.com/v1',
    ),
  );
  assert.equal(
    normalizeEffectiveEndpoint('custom', 'openai-completions', 'm', 'not-a-url'),
    null,
  );

  const magpie = connectionPlaceholders('magpie', 'openai-completions');
  assert.equal(magpie.model, 'auto/deepseek-v4.1-flash');
  assert.equal(magpie.endpoint, 'http://127.0.0.1:3425/v1');
  assert.ok(magpie.note);
  const anthropic = connectionPlaceholders('anthropic', 'anthropic-messages');
  assert.equal(anthropic.model, 'claude-sonnet-4-5');
  assert.equal(anthropic.endpoint, 'https://api.anthropic.com/v1');
  assert.equal(anthropic.note, undefined);
  const gemini = connectionPlaceholders('google', 'google-gemini');
  assert.equal(gemini.model, 'gemini-2.5-flash');
  assert.equal(gemini.endpoint, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(gemini.note, undefined);
});
