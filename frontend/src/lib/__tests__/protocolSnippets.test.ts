/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCurlSnippet,
  buildProtocolRequestSpec,
  buildProtocolSamplePayload,
  buildTypeScriptSnippet,
  createLiveProtocolRequestSpec,
  normalizeOrigin,
  resolveEffectiveStreaming,
  resolveProtocolRequestUrl,
} from '../protocolSnippets.ts';
import type { ProtocolAdapterInfo } from '../../types.ts';

const ADAPTERS: Record<string, ProtocolAdapterInfo> = {
  openai: {
    id: 'openai-chat',
    name: 'OpenAI Chat Completions',
    streaming: true,
    nonStreaming: true,
    endpoint: '/api/v1/compat/openai/chat/completions',
    contentType: 'text/event-stream',
    description: 'OpenAI Chat Completions compatible endpoint',
  },
  anthropic: {
    id: 'anthropic-messages',
    name: 'Anthropic Messages',
    streaming: true,
    nonStreaming: true,
    endpoint: '/api/v1/compat/anthropic/messages',
    contentType: 'text/event-stream',
    description: 'Anthropic Messages compatible endpoint',
  },
  gemini: {
    id: 'google-gemini',
    name: 'Google Gemini',
    streaming: true,
    nonStreaming: true,
    endpoint: '/api/v1/compat/gemini/generate',
    contentType: 'text/event-stream',
    description: 'Google Gemini compatible endpoint',
  },
  agui: {
    id: 'ag-ui',
    name: 'AG-UI 1.0',
    streaming: true,
    nonStreaming: false,
    endpoint: '/api/v1/compat/agui/run',
    contentType: 'text/event-stream',
    description: 'AG-UI streaming protocol',
  },
  aisdk: {
    id: 'vercel-ai-sdk',
    name: 'Vercel AI SDK',
    streaming: true,
    nonStreaming: false,
    endpoint: '/api/v1/compat/aisdk/chat',
    contentType: 'text/event-stream',
    headers: { 'x-vercel-ai-ui-message-stream': 'v1' },
    description: 'Vercel AI SDK UI Message Stream v1',
  },
};

test('buildProtocolSamplePayload produces wire-accurate payloads for all 5 protocols', () => {
  const openaiStream = buildProtocolSamplePayload('openai-chat', { prompt: 'Hello', stream: true });
  assert.equal(openaiStream.stream, true);
  assert.deepEqual(openaiStream.stream_options, { include_usage: true });
  assert.deepEqual(openaiStream.messages, [{ role: 'user', content: 'Hello' }]);

  const openaiJson = buildProtocolSamplePayload('openai-chat', { prompt: 'Hello', stream: false });
  assert.equal(openaiJson.stream, false);
  assert.equal('stream_options' in openaiJson, false);

  const anthropic = buildProtocolSamplePayload('anthropic-messages', { prompt: 'Hi Claude', stream: true });
  assert.equal(anthropic.max_tokens, 1024);
  assert.equal(anthropic.stream, true);
  assert.deepEqual(anthropic.messages, [{ role: 'user', content: 'Hi Claude' }]);

  const gemini = buildProtocolSamplePayload('google-gemini', { prompt: 'Hi Gemini' });
  assert.deepEqual(gemini, {
    contents: [{ role: 'user', parts: [{ text: 'Hi Gemini' }] }],
  });

  const agui = buildProtocolSamplePayload('ag-ui', { prompt: 'Run AG-UI' });
  assert.equal(agui.threadId, 'demo-thread');
  assert.equal(agui.runId, 'demo-run-1');
  assert.deepEqual(agui.messages, [{ id: 'msg-1', role: 'user', content: 'Run AG-UI' }]);

  const aisdk = buildProtocolSamplePayload('vercel-ai-sdk', { prompt: 'Use chat' });
  assert.equal(aisdk.trigger, 'submit-message');
  assert.deepEqual(aisdk.messages, [
    { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'Use chat' }] },
  ]);
});

test('resolveEffectiveStreaming respects streaming-only and non-streaming-only adapters', () => {
  assert.equal(resolveEffectiveStreaming(ADAPTERS.agui, false), true);
  assert.equal(resolveEffectiveStreaming(ADAPTERS.aisdk, false), true);
  assert.equal(resolveEffectiveStreaming(ADAPTERS.openai, false), false);
  assert.equal(resolveEffectiveStreaming(ADAPTERS.openai, true), true);
  assert.equal(resolveEffectiveStreaming({ streaming: false, nonStreaming: true }, true), false);
});

test('resolveProtocolRequestUrl handles Gemini alt=sse and Vercel AI SDK stream=false', () => {
  assert.equal(
    resolveProtocolRequestUrl(ADAPTERS.gemini, 'http://localhost:5173/', true),
    'http://localhost:5173/api/v1/compat/gemini/generate?alt=sse',
  );
  assert.equal(
    resolveProtocolRequestUrl(ADAPTERS.gemini, 'http://localhost:5173/', false),
    'http://localhost:5173/api/v1/compat/gemini/generate',
  );
  assert.equal(
    resolveProtocolRequestUrl(ADAPTERS.aisdk, 'http://localhost:5173/', true),
    'http://localhost:5173/api/v1/compat/aisdk/chat',
  );
  assert.equal(
    resolveProtocolRequestUrl(ADAPTERS.aisdk, 'http://localhost:5173/', false),
    'http://localhost:5173/api/v1/compat/aisdk/chat?stream=false',
  );
  assert.equal(
    resolveProtocolRequestUrl(
      { id: 'vercel-ai-sdk', endpoint: '/api/v1/compat/aisdk/chat?profile=ops' },
      'http://localhost:5173/',
      false,
    ),
    'http://localhost:5173/api/v1/compat/aisdk/chat?profile=ops&stream=false',
  );
  assert.equal(
    resolveProtocolRequestUrl(ADAPTERS.openai, 'https://demo.ja.dev///', true),
    'https://demo.ja.dev/api/v1/compat/openai/chat/completions',
  );
});

test('vercel-ai-sdk dual-mode snippets emit ?stream=false only when non-streaming', () => {
  const dualAiSdk: ProtocolAdapterInfo = {
    ...ADAPTERS.aisdk,
    streaming: true,
    nonStreaming: true,
  };

  const curlStream = buildCurlSnippet(dualAiSdk, {
    origin: 'http://localhost:8080',
    prompt: 'Stream reply',
    stream: true,
  });
  assert.match(curlStream, /^curl -N -X POST 'http:\/\/localhost:8080\/api\/v1\/compat\/aisdk\/chat'/);
  assert.doesNotMatch(curlStream, /stream=false/);
  assert.match(curlStream, /Accept: text\/event-stream/);

  const curlJson = buildCurlSnippet(dualAiSdk, {
    origin: 'http://localhost:8080',
    prompt: 'JSON reply',
    stream: false,
  });
  assert.match(curlJson, /^curl -X POST 'http:\/\/localhost:8080\/api\/v1\/compat\/aisdk\/chat\?stream=false'/);
  assert.match(curlJson, /Accept: application\/json/);

  const tsStream = buildTypeScriptSnippet(dualAiSdk, {
    origin: 'http://localhost:8080',
    prompt: 'Stream reply',
    stream: true,
  });
  assert.match(tsStream, /fetch\("http:\/\/localhost:8080\/api\/v1\/compat\/aisdk\/chat"/);
  assert.match(tsStream, /getReader\(\)/);

  const tsJson = buildTypeScriptSnippet(dualAiSdk, {
    origin: 'http://localhost:8080',
    prompt: 'JSON reply',
    stream: false,
  });
  assert.match(tsJson, /fetch\("http:\/\/localhost:8080\/api\/v1\/compat\/aisdk\/chat\?stream=false"/);
  assert.match(tsJson, /await response\.json\(\)/);
  assert.doesNotMatch(tsJson, /getReader\(\)/);
});

test('createLiveProtocolRequestSpec injects fresh IDs without mutating static snippet specs', () => {
  const aguiBase = buildProtocolRequestSpec(ADAPTERS.agui, { origin: 'http://localhost:8080', prompt: 'Hi' });
  const aguiLive = createLiveProtocolRequestSpec(aguiBase, 'live-123-abc');
  assert.equal(aguiBase.body.threadId, 'demo-thread');
  assert.equal(aguiBase.body.runId, 'demo-run-1');
  assert.equal(aguiLive.body.threadId, 'live-123-abc-thread');
  assert.equal(aguiLive.body.runId, 'live-123-abc-run');

  const aisdkBase = buildProtocolRequestSpec(ADAPTERS.aisdk, { origin: 'http://localhost:8080', prompt: 'Hi' });
  const aisdkLive = createLiveProtocolRequestSpec(aisdkBase, 'live-456-def');
  assert.equal(aisdkBase.body.id, 'demo-chat');
  assert.equal(aisdkLive.body.id, 'live-456-def-chat');

  const geminiBase = buildProtocolRequestSpec(ADAPTERS.gemini, {
    origin: 'http://localhost:8080',
    prompt: 'Hi',
    stream: true,
  });
  const geminiLive = createLiveProtocolRequestSpec(geminiBase, 'live-789-ghi');
  assert.equal(geminiBase.url, 'http://localhost:8080/api/v1/compat/gemini/generate?alt=sse');
  assert.equal(
    geminiLive.url,
    'http://localhost:8080/api/v1/compat/gemini/generate?alt=sse&sessionId=live-789-ghi',
  );

  const openaiBase = buildProtocolRequestSpec(ADAPTERS.openai, {
    origin: 'http://localhost:8080',
    prompt: 'Hi',
    stream: false,
  });
  const openaiLive = createLiveProtocolRequestSpec(openaiBase, 'live-000-xyz');
  assert.equal(
    openaiLive.url,
    'http://localhost:8080/api/v1/compat/openai/chat/completions?sessionId=live-000-xyz',
  );
});

test('buildCurlSnippet and buildTypeScriptSnippet generate valid streaming and JSON snippets', () => {
  const curlStream = buildCurlSnippet(ADAPTERS.aisdk, {
    origin: 'http://localhost:8080',
    prompt: "Check user's order",
    stream: false, // streaming-only adapter forces SSE
  });
  assert.match(curlStream, /^curl -N -X POST 'http:\/\/localhost:8080\/api\/v1\/compat\/aisdk\/chat'/);
  assert.match(curlStream, /Accept: text\/event-stream/);
  assert.match(curlStream, /user'\\''s order/);

  const curlJson = buildCurlSnippet(ADAPTERS.openai, {
    origin: 'http://localhost:8080',
    prompt: 'Ping',
    stream: false,
  });
  assert.match(curlJson, /^curl -X POST 'http:\/\/localhost:8080\/api\/v1\/compat\/openai\/chat\/completions'/);
  assert.match(curlJson, /Accept: application\/json/);

  const tsStream = buildTypeScriptSnippet(ADAPTERS.agui, {
    origin: 'https://studio.example.com',
    prompt: 'Hello AG-UI',
    stream: true,
  });
  assert.match(tsStream, /fetch\("https:\/\/studio\.example\.com\/api\/v1\/compat\/agui\/run"/);
  assert.match(tsStream, /response\.body\.getReader\(\)/);

  const tsJson = buildTypeScriptSnippet(ADAPTERS.anthropic, {
    origin: 'https://studio.example.com',
    prompt: 'Hello JSON',
    stream: false,
  });
  assert.match(tsJson, /await response\.json\(\)/);
  assert.doesNotMatch(tsJson, /getReader\(\)/);
});

test('buildProtocolRequestSpec handles custom adapters gracefully', () => {
  const spec = buildProtocolRequestSpec(
    {
      id: 'custom-v1',
      endpoint: '/api/v1/compat/custom',
      streaming: false,
      nonStreaming: true,
    },
    { origin: 'http://127.0.0.1:8080', prompt: 'Custom ping', stream: true },
  );
  assert.equal(spec.streaming, false);
  assert.equal(spec.url, 'http://127.0.0.1:8080/api/v1/compat/custom');
  assert.equal(spec.headers.Accept, 'application/json');
  assert.deepEqual(spec.body, {
    messages: [{ role: 'user', content: 'Custom ping' }],
    stream: false,
  });
});

test('normalizeOrigin defaults to localhost:8088 and model option flows into OpenAI/Anthropic snippets', () => {
  assert.equal(normalizeOrigin(undefined), 'http://localhost:8088');
  assert.equal(normalizeOrigin('   '), 'http://localhost:8088');
  assert.equal(normalizeOrigin('http://localhost:8088///'), 'http://localhost:8088');

  const openaiSpec = buildProtocolRequestSpec(ADAPTERS.openai, {
    origin: '',
    prompt: 'Hello',
    stream: true,
    model: 'ja-demo-sim',
  });
  assert.equal(openaiSpec.url, 'http://localhost:8088/api/v1/compat/openai/chat/completions');
  assert.equal(openaiSpec.body.model, 'ja-demo-sim');

  const anthropicCurl = buildCurlSnippet(ADAPTERS.anthropic, {
    origin: '',
    prompt: 'Hello',
    stream: false,
    model: 'claude-sonnet-4-5',
  });
  assert.match(anthropicCurl, /http:\/\/localhost:8088\/api\/v1\/compat\/anthropic\/messages/);
  assert.match(anthropicCurl, /"model": "claude-sonnet-4-5"/);

  const openaiTs = buildTypeScriptSnippet(ADAPTERS.openai, {
    origin: 'http://localhost:8088',
    prompt: 'Hello',
    stream: false,
    model: 'gpt-4o-mini',
  });
  assert.match(openaiTs, /"model": "gpt-4o-mini"/);
});
