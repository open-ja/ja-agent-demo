/* SPDX-License-Identifier: Apache-2.0 */

/**
 * Pure request payload and code-snippet builder for Ja's multi-protocol compatibility gateway.
 *
 * Generates exact wire-compliant payloads, `cURL` commands, and TypeScript `fetch` snippets
 * aligned with `ja-protocol`'s 5 built-in adapters (`openai-chat`, `anthropic-messages`,
 * `google-gemini`, `ag-ui`, `vercel-ai-sdk`) plus graceful fallback for custom adapters.
 * Kept free of DOM/React imports so Node's native TS test runner executes unit tests directly.
 *
 * @author kongweiguang
 */

import type { ProtocolAdapterInfo } from '../types.ts';

export type KnownProtocolId =
  | 'openai-chat'
  | 'anthropic-messages'
  | 'google-gemini'
  | 'ag-ui'
  | 'vercel-ai-sdk';

export interface ProtocolRequestSpec {
  protocolId: string;
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: Record<string, unknown>;
  streaming: boolean;
}

export interface ProtocolSnippetOptions {
  origin: string;
  prompt?: string;
  stream?: boolean;
  model?: string;
}

export const DEFAULT_PROTOCOL_PROMPT = '用一句话介绍 Ja 框架的核心优势';

const DEFAULT_ENDPOINTS: Record<KnownProtocolId, string> = {
  'openai-chat': '/api/v1/compat/openai/chat/completions',
  'anthropic-messages': '/api/v1/compat/anthropic/messages',
  'google-gemini': '/api/v1/compat/gemini/generate',
  'ag-ui': '/api/v1/compat/agui/run',
  'vercel-ai-sdk': '/api/v1/compat/aisdk/chat',
};

/** Normalizes an origin string (stripping trailing slashes) with the demo backend localhost:8088 fallback. */
export function normalizeOrigin(origin: string | undefined | null): string {
  const trimmed = typeof origin === 'string' ? origin.trim() : '';
  if (!trimmed) return 'http://localhost:8088';
  return trimmed.replace(/\/+$/, '');
}

/** Resolves whether a protocol call should use streaming given adapter capabilities and user choice. */
export function resolveEffectiveStreaming(
  adapter: Pick<ProtocolAdapterInfo, 'streaming' | 'nonStreaming'>,
  requestedStream?: boolean,
): boolean {
  if (adapter.streaming && !adapter.nonStreaming) return true;
  if (!adapter.streaming && adapter.nonStreaming) return false;
  return requestedStream ?? adapter.streaming;
}

/**
 * Resolves the canonical request endpoint URL including Gemini's `?alt=sse` stream flag
 * and Vercel AI SDK's `?stream=false` non-streaming flag when needed.
 */
export function resolveProtocolRequestUrl(
  adapter: Pick<ProtocolAdapterInfo, 'id' | 'endpoint'>,
  origin: string,
  streaming: boolean,
): string {
  const baseOrigin = normalizeOrigin(origin);
  const rawEndpoint = adapter.endpoint?.trim()
    || DEFAULT_ENDPOINTS[adapter.id as KnownProtocolId]
    || '/api/v1/compat/openai/chat/completions';
  const normalizedPath = rawEndpoint.startsWith('http://') || rawEndpoint.startsWith('https://')
    ? rawEndpoint
    : `${baseOrigin}${rawEndpoint.startsWith('/') ? rawEndpoint : `/${rawEndpoint}`}`;

  if (adapter.id === 'google-gemini' && streaming && !/[?&]alt=sse(?:&|$)/i.test(normalizedPath)) {
    return `${normalizedPath}${normalizedPath.includes('?') ? '&' : '?'}alt=sse`;
  }
  if (adapter.id === 'vercel-ai-sdk' && !streaming && !/[?&]stream=/i.test(normalizedPath)) {
    return `${normalizedPath}${normalizedPath.includes('?') ? '&' : '?'}stream=false`;
  }
  return normalizedPath;
}

/** Builds a protocol-compliant sample JSON body aligned with `ja-protocol`'s inbound DTOs. */
export function buildProtocolSamplePayload(
  protocolId: string,
  options: { prompt?: string; stream?: boolean; model?: string } = {},
): Record<string, unknown> {
  const prompt = options.prompt?.trim() || DEFAULT_PROTOCOL_PROMPT;
  const stream = options.stream ?? true;
  const model = options.model?.trim() || 'default';

  switch (protocolId) {
    case 'openai-chat':
      return {
        model,
        messages: [{ role: 'user', content: prompt }],
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      };

    case 'anthropic-messages':
      return {
        model,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
        stream,
      };

    case 'google-gemini':
      return {
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }],
          },
        ],
      };

    case 'ag-ui':
      return {
        threadId: 'demo-thread',
        runId: 'demo-run-1',
        messages: [
          {
            id: 'msg-1',
            role: 'user',
            content: prompt,
          },
        ],
      };

    case 'vercel-ai-sdk':
      return {
        id: 'demo-chat',
        messages: [
          {
            id: 'msg-1',
            role: 'user',
            parts: [{ type: 'text', text: prompt }],
          },
        ],
        trigger: 'submit-message',
      };

    default:
      return {
        messages: [{ role: 'user', content: prompt }],
        stream,
      };
  }
}

/** Builds the complete HTTP request specification used by both snippets and the live runner. */
export function buildProtocolRequestSpec(
  adapter: Pick<ProtocolAdapterInfo, 'id' | 'endpoint' | 'streaming' | 'nonStreaming'>,
  options: ProtocolSnippetOptions,
): ProtocolRequestSpec {
  const streaming = resolveEffectiveStreaming(adapter, options.stream);
  const url = resolveProtocolRequestUrl(adapter, options.origin, streaming);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: streaming ? 'text/event-stream' : 'application/json',
  };
  const body = buildProtocolSamplePayload(adapter.id, {
    prompt: options.prompt,
    stream: streaming,
    model: options.model,
  });

  return {
    protocolId: adapter.id,
    url,
    method: 'POST',
    headers,
    body,
    streaming,
  };
}

/**
 * Clones a request spec with fresh per-invocation session/thread/run identifiers for live runs.
 *
 * Keeps copyable snippets readable with static demo IDs while guaranteeing repeated live
 * playground clicks or post-abort retries never collide with HTTP 409 conflict/busy errors.
 */
export function createLiveProtocolRequestSpec(
  spec: ProtocolRequestSpec,
  nonce?: string,
): ProtocolRequestSpec {
  const token = nonce?.trim()
    || `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const body: Record<string, unknown> = { ...spec.body };
  let url = spec.url;

  if (spec.protocolId === 'ag-ui') {
    body.threadId = `${token}-thread`;
    body.runId = `${token}-run`;
  } else if (spec.protocolId === 'vercel-ai-sdk') {
    body.id = `${token}-chat`;
  } else {
    const encoded = encodeURIComponent(token);
    if (/([?&])sessionId=[^&]*/i.test(url)) {
      url = url.replace(/([?&])sessionId=[^&]*/i, `$1sessionId=${encoded}`);
    } else {
      url = `${url}${url.includes('?') ? '&' : '?'}sessionId=${encoded}`;
    }
  }

  return {
    ...spec,
    url,
    body,
  };
}

/** Escapes single quotes safely for POSIX shell single-quoted literals. */
function escapeSingleQuotes(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

/** Generates a copy-ready `curl` command for the selected protocol adapter. */
export function buildCurlSnippet(
  adapter: Pick<ProtocolAdapterInfo, 'id' | 'endpoint' | 'streaming' | 'nonStreaming'>,
  options: ProtocolSnippetOptions,
): string {
  const spec = buildProtocolRequestSpec(adapter, options);
  const lines: string[] = [
    `curl ${spec.streaming ? '-N ' : ''}-X POST '${escapeSingleQuotes(spec.url)}' \\`,
  ];
  for (const [key, value] of Object.entries(spec.headers)) {
    lines.push(`  -H '${escapeSingleQuotes(key)}: ${escapeSingleQuotes(value)}' \\`);
  }
  const formattedJson = JSON.stringify(spec.body, null, 2);
  lines.push(`  -d '${escapeSingleQuotes(formattedJson)}'`);
  return lines.join('\n');
}

/** Generates a clean, zero-dependency TypeScript `fetch` snippet for the selected protocol adapter. */
export function buildTypeScriptSnippet(
  adapter: Pick<ProtocolAdapterInfo, 'id' | 'endpoint' | 'streaming' | 'nonStreaming'>,
  options: ProtocolSnippetOptions,
): string {
  const spec = buildProtocolRequestSpec(adapter, options);
  const headersJson = JSON.stringify(spec.headers, null, 2).replace(/\n/g, '\n  ');
  const bodyJson = JSON.stringify(spec.body, null, 2).replace(/\n/g, '\n  ');

  if (!spec.streaming) {
    return [
      `const response = await fetch(${JSON.stringify(spec.url)}, {`,
      `  method: 'POST',`,
      `  headers: ${headersJson},`,
      `  body: JSON.stringify(${bodyJson}),`,
      `});`,
      ``,
      `if (!response.ok) throw new Error(\`HTTP \${response.status}\`);`,
      `const data = await response.json();`,
      `console.log(data);`,
    ].join('\n');
  }

  return [
    `const response = await fetch(${JSON.stringify(spec.url)}, {`,
    `  method: 'POST',`,
    `  headers: ${headersJson},`,
    `  body: JSON.stringify(${bodyJson}),`,
    `});`,
    ``,
    `if (!response.ok || !response.body) {`,
    `  throw new Error(\`HTTP \${response.status}\`);`,
    `}`,
    ``,
    `const reader = response.body.getReader();`,
    `const decoder = new TextDecoder();`,
    `while (true) {`,
    `  const { done, value } = await reader.read();`,
    `  if (done) break;`,
    `  console.log(decoder.decode(value, { stream: true }));`,
    `}`,
  ].join('\n');
}
