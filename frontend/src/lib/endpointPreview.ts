/**
 * Protocol-aware endpoint defaults and a client-side preview mirroring Ja's
 * `ModelRouteSupport.resolveEndpoint` validation/expansion rules.
 *
 * Keeping this pure module free of React/DOM APIs lets Node unit tests and SettingsPanel share
 * exactly one source of truth for effective URLs, default destinations, and inline errors.
 */
import type { ConfigApi } from '../types.ts';

export const LIVE_APIS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-gemini',
] as const;

export type LiveApi = (typeof LIVE_APIS)[number];

export const PROTOCOL_LABELS: Record<ConfigApi, string> = {
  'openai-completions': 'OpenAI Chat',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-gemini': 'Google Gemini',
  'demo-sim': '本地模拟',
};

export const DEFAULT_MAGPIE_ENDPOINT = 'http://127.0.0.1:3425/v1';
export const DEFAULT_MAGPIE_MODEL = 'auto/deepseek-v4.1-flash';

export type EndpointPreviewResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

interface ParsedUrl {
  scheme: string;
  authority: string;
  path: string;
  query: string | null;
}

const TERMINAL_SUFFIXES = ['/chat/completions', '/responses', '/messages'] as const;
const VERSION_SEGMENT = /^v\d+(?:(?:alpha|beta)\d*)?$/i;
const GEMINI_MODEL_ACTION = /\/models\/([^/?#:]+):streamGenerateContent$/;
const GEMINI_PLACEHOLDER_PATH = /\/models\/(?:\{model\}|\{modelId\}):streamGenerateContent$/;
const STREAM_GENERATE_ACTION = ':streamGenerateContent';

/** Returns the default provider for a protocol, matching backend `ModelRouteSupport`. */
export function defaultProviderFor(api: string): string {
  switch ((api || '').trim().toLowerCase()) {
    case 'anthropic-messages':
      return 'anthropic';
    case 'google-gemini':
      return 'google';
    case 'demo-sim':
      return 'demo';
    default:
      return 'openai';
  }
}

/** Returns the protocol-aware default model placeholder for a connection form. */
export function defaultModelFor(provider: string, api: string): string {
  const normalizedProvider = (provider || '').trim().toLowerCase();
  if (normalizedProvider === 'magpie') return DEFAULT_MAGPIE_MODEL;
  if (normalizedProvider === 'deepseek') return 'deepseek-chat';
  switch ((api || '').trim().toLowerCase()) {
    case 'anthropic-messages':
      return 'claude-sonnet-4-5';
    case 'google-gemini':
      return 'gemini-2.5-flash';
    case 'demo-sim':
      return 'ja-demo-sim';
    default:
      return 'gpt-4.1-mini';
  }
}

/**
 * Returns the canonical base URL for a provider/protocol, mirroring `RuntimeConfig.defaultEndpoint`.
 * Custom/unknown providers must supply an explicit Base URL.
 */
export function defaultEndpoint(provider: string, api: string): string {
  const normalizedProvider = (provider || '').trim().toLowerCase();
  const normalizedApi = (api || '').trim().toLowerCase();
  switch (normalizedProvider) {
    case 'magpie':
      return DEFAULT_MAGPIE_ENDPOINT;
    case 'deepseek':
      return normalizedApi === 'anthropic-messages'
        ? 'https://api.deepseek.com/anthropic'
        : 'https://api.deepseek.com/v1';
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'anthropic':
      return 'https://api.anthropic.com/v1';
    case 'google':
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta';
    case 'demo':
      return '';
    default:
      throw new Error(`Base URL is required for custom provider: ${(provider || '').trim()}`);
  }
}

/** Returns dynamic placeholders/notes for Model and Base URL fields. */
export function connectionPlaceholders(
  provider: string,
  api: string,
): { model: string; endpoint: string; note?: string } {
  const normalizedProvider = (provider || '').trim().toLowerCase();
  if (normalizedProvider === 'magpie') {
    return {
      model: DEFAULT_MAGPIE_MODEL,
      endpoint: DEFAULT_MAGPIE_ENDPOINT,
      note: 'Magpie 预设留空以使用服务端本机接入（http://127.0.0.1:3425/v1）。',
    };
  }
  if (normalizedProvider === 'deepseek') {
    return {
      model: 'deepseek-chat',
      endpoint: (api || '').trim().toLowerCase() === 'anthropic-messages'
        ? 'https://api.deepseek.com/anthropic'
        : 'https://api.deepseek.com/v1',
    };
  }
  switch ((api || '').trim().toLowerCase()) {
    case 'anthropic-messages':
      return { model: 'claude-sonnet-4-5', endpoint: 'https://api.anthropic.com/v1' };
    case 'google-gemini':
      return {
        model: 'gemini-2.5-flash',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta',
      };
    default:
      return { model: 'gpt-4.1-mini', endpoint: 'https://api.openai.com/v1' };
  }
}

/**
 * Resolves and validates an endpoint exactly like backend `RuntimeRouteFactory.endpoint`:
 * delegates protocol path expansion/templates/query rules to `ModelRouteSupport` semantics and
 * returns either the complete URL or a concise safe error message.
 */
export function resolveEndpointPreview(
  api: string,
  model: string,
  baseOrEndpoint: string,
  provider?: string,
): EndpointPreviewResult {
  try {
    return { ok: true, url: resolveEndpointUrl(api, model, baseOrEndpoint, provider) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Returns a normalized resolved endpoint for preset highlighting, or null when invalid. */
export function normalizeEffectiveEndpoint(
  provider: string,
  api: string,
  model: string,
  endpoint: string,
): string | null {
  const preview = resolveEndpointPreview(api, model, endpoint, provider);
  if (!preview.ok) return null;
  try {
    const parsed = new URL(preview.url);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
  } catch {
    return preview.url.toLowerCase();
  }
}

/** Throws on invalid input; callers normally use {@link resolveEndpointPreview}. */
export function resolveEndpointUrl(
  api: string,
  model: string,
  baseOrEndpoint: string,
  provider?: string,
): string {
  const normalizedApi = (api || '').trim().toLowerCase();
  const rawInput = (baseOrEndpoint || '').trim();
  if (!normalizedApi) {
    throw new Error(`Unsupported model api: ${api}`);
  }
  if (normalizedApi === 'google-gemini') {
    const effective = rawInput || defaultForBlankEndpoint(provider, normalizedApi);
    return resolveGeminiEndpoint(model, effective);
  }
  if (
    normalizedApi === 'openai-completions'
    || normalizedApi === 'openai-responses'
    || normalizedApi === 'anthropic-messages'
  ) {
    const effective = rawInput || defaultForBlankEndpoint(provider, normalizedApi);
    return resolveStandardEndpoint(normalizedApi, effective);
  }
  throw new Error(`Unsupported model api: ${api}`);
}

/** Resolves blank endpoint defaults using the provider when supplied. */
function defaultForBlankEndpoint(provider: string | undefined, api: string): string {
  if (provider === undefined) {
    if (api === 'anthropic-messages') return 'https://api.anthropic.com/v1';
    if (api === 'google-gemini') return 'https://generativelanguage.googleapis.com/v1beta';
    return 'https://api.openai.com/v1';
  }
  return defaultEndpoint(provider, api);
}

/** Resolves an OpenAI/Anthropic HTTP endpoint with idempotent suffix expansion. */
function resolveStandardEndpoint(api: string, baseOrEndpoint: string): string {
  const suffix = api === 'openai-completions'
    ? '/chat/completions'
    : api === 'openai-responses'
      ? '/responses'
      : '/messages';
  const parsed = parseHttpUrl(baseOrEndpoint);
  const path = normalizeRawPath(parsed.path);
  const lowerPath = path.toLowerCase();
  for (const terminal of TERMINAL_SUFFIXES) {
    if (terminal !== suffix && lowerPath.endsWith(terminal)) {
      throw new Error(`Endpoint path conflicts with protocol ${api}`);
    }
  }
  if (lowerPath.includes(':streamgeneratecontent') || lowerPath.includes(':generatecontent')) {
    throw new Error(`Endpoint path conflicts with protocol ${api}`);
  }
  let resolvedPath: string;
  if (lowerPath.endsWith(suffix)) {
    resolvedPath = `${path.slice(0, path.length - suffix.length)}${suffix}`;
  } else if (endsWithVersionSegment(path)) {
    resolvedPath = `${path}${suffix}`;
  } else {
    resolvedPath = `${path}/v1${suffix}`;
  }
  return buildUrl(parsed, resolvedPath, parsed.query);
}

/** Resolves a Gemini streaming endpoint from base, template, or explicit action URL. */
function resolveGeminiEndpoint(modelName: string, baseOrEndpoint: string): string {
  const normalizedModel = normalizeGeminiModelName(modelName);
  const raw = baseOrEndpoint.trim() || 'https://generativelanguage.googleapis.com/v1beta';
  const hasTemplate = raw.includes('{model}') || raw.includes('{modelId}');
  if (hasTemplate) {
    validateGeminiPlaceholderPath(raw);
  }
  const stripped = stripFragment(raw);
  const sanitized = hasTemplate
    ? stripped.replaceAll('{model}', normalizedModel).replaceAll('{modelId}', normalizedModel)
    : stripped;
  const parsed = parseHttpUrl(sanitized);
  const rawPath = normalizeRawPath(parsed.path);
  const lowerPath = rawPath.toLowerCase();
  if (/%2f|%5c/i.test(rawPath)) {
    throw new Error('Gemini endpoint path must not contain encoded path separators');
  }
  for (const terminal of TERMINAL_SUFFIXES) {
    if (lowerPath.endsWith(terminal)) {
      throw new Error(`Gemini endpoint path conflicts with protocol suffix ${terminal}`);
    }
  }
  if (
    lowerPath.includes(':generatecontent')
    || (lowerPath.includes(':streamgeneratecontent')
      && !rawPath.endsWith(STREAM_GENERATE_ACTION))
  ) {
    throw new Error('Gemini endpoint path has an invalid streaming action');
  }
  const streamActionIndex = rawPath.indexOf(STREAM_GENERATE_ACTION);
  if (
    streamActionIndex >= 0
    && streamActionIndex !== rawPath.length - STREAM_GENERATE_ACTION.length
  ) {
    throw new Error('Gemini endpoint path must end with :streamGenerateContent');
  }

  const modelAction = GEMINI_MODEL_ACTION.exec(rawPath);
  let resolvedPath: string;
  if (modelAction) {
    const segment = modelAction[1];
    if (!hasTemplate && segment !== normalizedModel) {
      throw new Error(
        `Gemini endpoint model '${segment}' conflicts with requested model '${normalizedModel}'`,
      );
    }
    resolvedPath = rawPath;
  } else if (hasTemplate) {
    throw new Error('Gemini model template must end with /models/{model}:streamGenerateContent');
  } else if (rawPath.endsWith(STREAM_GENERATE_ACTION)) {
    resolvedPath = rawPath;
  } else if (endsWithVersionSegment(rawPath)) {
    resolvedPath = `${rawPath}/models/${normalizedModel}${STREAM_GENERATE_ACTION}`;
  } else {
    resolvedPath = `${rawPath}/v1beta/models/${normalizedModel}${STREAM_GENERATE_ACTION}`;
  }
  const finalQuery = normalizeGeminiQuery(parsed.query);
  return buildUrl(parsed, resolvedPath, finalQuery);
}

/** Normalizes a Gemini model identifier like backend `ModelRouteSupport`. */
function normalizeGeminiModelName(modelName: string): string {
  const trimmed = (modelName || '').trim();
  const normalized = trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed;
  if (!normalized) {
    throw new Error('Gemini model name must not be blank');
  }
  if (/%2f|%5c/i.test(normalized)) {
    throw new Error(`Invalid encoded character in Gemini model name: ${normalized}`);
  }
  if (/[/\\:?#\s]/.test(normalized)) {
    throw new Error(`Invalid character in Gemini model name: ${normalized}`);
  }
  return normalized;
}

/** Validates that Gemini template placeholders appear only in a supported model action path. */
function validateGeminiPlaceholderPath(raw: string): void {
  const withoutFragment = stripFragment(raw);
  const queryIndex = withoutFragment.indexOf('?');
  const withoutQuery = queryIndex < 0 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  const schemeIndex = withoutQuery.indexOf('://');
  let pathPart = '';
  if (schemeIndex >= 0) {
    const afterScheme = withoutQuery.slice(schemeIndex + 3);
    const slash = afterScheme.indexOf('/');
    if (slash >= 0) {
      pathPart = afterScheme.slice(slash);
    }
  }
  const count = (text: string, needle: string): number => {
    let total = 0;
    let index = 0;
    while ((index = text.indexOf(needle, index)) >= 0) {
      total += 1;
      index += needle.length;
    }
    return total;
  };
  const rawPlaceholders = count(raw, '{model}') + count(raw, '{modelId}');
  const pathPlaceholders = count(pathPart, '{model}') + count(pathPart, '{modelId}');
  if (rawPlaceholders !== pathPlaceholders) {
    throw new Error('Gemini model placeholders are only allowed in the endpoint path');
  }
  if (!GEMINI_PLACEHOLDER_PATH.test(normalizeRawPath(pathPart))) {
    throw new Error('Gemini model template must end with /models/{model}:streamGenerateContent');
  }
}

/** Normalizes Gemini `alt=sse` while preserving other query parameters in order. */
function normalizeGeminiQuery(query: string | null): string {
  const params: string[] = [];
  let altSeen = false;
  if (query) {
    for (const param of query.split('&')) {
      if (!param) continue;
      const equals = param.indexOf('=');
      const rawName = equals < 0 ? param : param.slice(0, equals);
      const rawValue = equals < 0 ? null : param.slice(equals + 1);
      const name = percentDecodeOnce(rawName);
      if (name.toLowerCase() === 'alt') {
        const value = rawValue === null ? null : percentDecodeOnce(rawValue);
        if (value === null || value.toLowerCase() !== 'sse') {
          throw new Error('Gemini endpoint alt parameter must be sse');
        }
        if (!altSeen) {
          params.push('alt=sse');
          altSeen = true;
        }
        continue;
      }
      params.push(param);
    }
  }
  if (!altSeen) {
    params.push('alt=sse');
  }
  return params.join('&');
}

/** Decodes percent-escaped UTF-8 once, leaving malformed sequences literal. */
function percentDecodeOnce(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parses an absolute HTTP(S) URL using raw components, rejecting userinfo/invalid ports. */
function parseHttpUrl(raw: string): ParsedUrl {
  const value = raw.trim();
  if (!value || /\s/.test(value) || /%(?![0-9a-f]{2})/i.test(value)) {
    throw new Error('Invalid model endpoint');
  }
  const withoutFragment = stripFragment(value);
  const queryIndex = withoutFragment.indexOf('?');
  const beforeQuery = queryIndex < 0 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  const query = queryIndex < 0 ? null : withoutFragment.slice(queryIndex + 1);
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(beforeQuery);
  if (!schemeMatch) {
    throw new Error('Invalid model endpoint');
  }
  const scheme = schemeMatch[1];
  if (scheme.toLowerCase() !== 'http' && scheme.toLowerCase() !== 'https') {
    throw new Error('Model endpoint must be an absolute http(s) URI');
  }
  const rest = schemeMatch[2];
  const slash = rest.indexOf('/');
  const authority = slash >= 0 ? rest.slice(0, slash) : rest;
  const path = slash >= 0 ? rest.slice(slash) : '';
  if (!authority) {
    throw new Error('Model endpoint must include a host');
  }
  if (authority.includes('@')) {
    throw new Error('Model endpoint must not contain embedded userinfo');
  }
  let host: string;
  let portText: string | undefined;
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']');
    if (closing < 0) {
      throw new Error('Model endpoint host is malformed');
    }
    host = authority.slice(0, closing + 1);
    const tail = authority.slice(closing + 1);
    if (tail) {
      if (!tail.startsWith(':')) {
        throw new Error('Model endpoint port is malformed');
      }
      portText = tail.slice(1);
    }
  } else {
    const firstColon = authority.indexOf(':');
    if (firstColon >= 0) {
      if (authority.indexOf(':', firstColon + 1) >= 0) {
        throw new Error('Model endpoint host is malformed');
      }
      host = authority.slice(0, firstColon);
      portText = authority.slice(firstColon + 1);
    } else {
      host = authority;
    }
  }
  if (!host || host === '[]') {
    throw new Error('Model endpoint must include a host');
  }
  if (portText !== undefined) {
    if (!/^\d+$/.test(portText)) {
      throw new Error('Model endpoint port must be between 1 and 65535');
    }
    const port = Number(portText);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
      throw new Error('Model endpoint port must be between 1 and 65535');
    }
  }
  return { scheme, authority, path, query };
}

/** Removes trailing slashes while keeping root path empty. */
function normalizeRawPath(rawPath: string): string {
  let result = rawPath || '';
  while (result.endsWith('/')) {
    result = result.slice(0, -1);
  }
  return result;
}

/** Drops any RFC 3986 fragment before parsing. */
function stripFragment(value: string): string {
  const hash = value.indexOf('#');
  return hash < 0 ? value : value.slice(0, hash);
}

/** Returns whether the final segment is a protocol version marker such as `v1beta`. */
function endsWithVersionSegment(path: string): boolean {
  const lastSlash = path.lastIndexOf('/');
  const segment = lastSlash < 0 ? path : path.slice(lastSlash + 1);
  return VERSION_SEGMENT.test(segment);
}

/** Rebuilds a URL from its original authority plus normalized path/query. */
function buildUrl(parsed: ParsedUrl, path: string, query: string | null | undefined): string {
  let url = `${parsed.scheme}://${parsed.authority}`;
  if (path) {
    url += path.startsWith('/') ? path : `/${path}`;
  }
  if (query) {
    url += `?${query}`;
  }
  return url;
}
