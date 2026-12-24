/**
 * Protocol-aware endpoint defaults and a client-side preview mirroring Ja's
 * `ModelRouteSupport.resolveEndpoint` validation/expansion rules.
 *
 * Keeping this pure module free of React/DOM APIs lets Node unit tests and SettingsPanel share
 * exactly one source of truth for effective URLs, default destinations, and inline errors.
 */
import {
  DEFAULT_MAGPIE_ENDPOINT,
  DEFAULT_MAGPIE_MODEL,
  LIVE_APIS,
  PROTOCOL_LABELS,
  connectionPlaceholders,
  defaultEndpoint,
  defaultModelFor,
  defaultProviderFor,
} from './providerCatalog.ts';
import type { LiveApi } from './providerCatalog.ts';

export {
  DEFAULT_MAGPIE_ENDPOINT,
  DEFAULT_MAGPIE_MODEL,
  LIVE_APIS,
  PROTOCOL_LABELS,
  connectionPlaceholders,
  defaultEndpoint,
  defaultModelFor,
  defaultProviderFor,
};
export type { LiveApi };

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

/**
 * Resolves and validates an endpoint exactly like backend `RuntimeRouteFactory.endpoint`:
 * delegates protocol path expansion/templates/query rules to `ModelRouteSupport` semantics and
 * returns either the complete URL or a concise localized error message.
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
    throw new Error(`不支持的模型协议：${api}`);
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
  throw new Error(`不支持的模型协议：${api}`);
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
      throw new Error(`地址路径与所选协议 ${api} 冲突`);
    }
  }
  if (lowerPath.includes(':streamgeneratecontent') || lowerPath.includes(':generatecontent')) {
    throw new Error(`地址路径与所选协议 ${api} 冲突`);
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
    throw new Error('Gemini 服务地址路径不能包含编码的路径分隔符（%2F/%5C）');
  }
  for (const terminal of TERMINAL_SUFFIXES) {
    if (lowerPath.endsWith(terminal)) {
      throw new Error(`Gemini 服务地址路径与协议后缀 ${terminal} 冲突`);
    }
  }
  if (
    lowerPath.includes(':generatecontent')
    || (lowerPath.includes(':streamgeneratecontent')
      && !rawPath.endsWith(STREAM_GENERATE_ACTION))
  ) {
    throw new Error('Gemini 服务地址包含无效的流式动作，应使用 :streamGenerateContent');
  }
  const streamActionIndex = rawPath.indexOf(STREAM_GENERATE_ACTION);
  if (
    streamActionIndex >= 0
    && streamActionIndex !== rawPath.length - STREAM_GENERATE_ACTION.length
  ) {
    throw new Error('Gemini 服务地址路径必须以 :streamGenerateContent 结尾');
  }

  const modelAction = GEMINI_MODEL_ACTION.exec(rawPath);
  let resolvedPath: string;
  if (modelAction) {
    const segment = modelAction[1];
    if (!hasTemplate && segment !== normalizedModel) {
      throw new Error(
        `Gemini 地址中的模型「${segment}」与当前模型「${normalizedModel}」不一致`,
      );
    }
    resolvedPath = rawPath;
  } else if (hasTemplate) {
    throw new Error('Gemini 模型模板路径必须以 /models/{model}:streamGenerateContent 结尾');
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
    throw new Error('Gemini 模型名称不能为空');
  }
  if (/%2f|%5c/i.test(normalized)) {
    throw new Error(`Gemini 模型名称包含非法编码字符：${normalized}`);
  }
  if (/[/\\:?#\s]/.test(normalized)) {
    throw new Error(`Gemini 模型名称包含非法字符：${normalized}`);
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
    throw new Error('Gemini 模型占位符 {model}/{modelId} 只能出现在路径中');
  }
  if (!GEMINI_PLACEHOLDER_PATH.test(normalizeRawPath(pathPart))) {
    throw new Error('Gemini 模型模板路径必须以 /models/{model}:streamGenerateContent 结尾');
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
          throw new Error('Gemini 地址的 alt 参数必须为 sse');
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
    throw new Error('服务地址格式无效，请输入完整的 http(s) 地址');
  }
  const withoutFragment = stripFragment(value);
  const queryIndex = withoutFragment.indexOf('?');
  const beforeQuery = queryIndex < 0 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  const query = queryIndex < 0 ? null : withoutFragment.slice(queryIndex + 1);
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(beforeQuery);
  if (!schemeMatch) {
    throw new Error('服务地址格式无效，请输入完整的 http(s) 地址');
  }
  const scheme = schemeMatch[1];
  if (scheme.toLowerCase() !== 'http' && scheme.toLowerCase() !== 'https') {
    throw new Error('服务地址必须以 http:// 或 https:// 开头');
  }
  const rest = schemeMatch[2];
  const slash = rest.indexOf('/');
  const authority = slash >= 0 ? rest.slice(0, slash) : rest;
  const path = slash >= 0 ? rest.slice(slash) : '';
  if (!authority) {
    throw new Error('服务地址必须包含主机名');
  }
  if (authority.includes('@')) {
    throw new Error('服务地址不能包含内嵌账号或密码（userinfo）');
  }
  let host: string;
  let portText: string | undefined;
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']');
    if (closing < 0) {
      throw new Error('服务地址主机名格式无效');
    }
    host = authority.slice(0, closing + 1);
    const tail = authority.slice(closing + 1);
    if (tail) {
      if (!tail.startsWith(':')) {
        throw new Error('服务地址端口格式无效');
      }
      portText = tail.slice(1);
    }
  } else {
    const firstColon = authority.indexOf(':');
    if (firstColon >= 0) {
      if (authority.indexOf(':', firstColon + 1) >= 0) {
        throw new Error('服务地址主机名格式无效');
      }
      host = authority.slice(0, firstColon);
      portText = authority.slice(firstColon + 1);
    } else {
      host = authority;
    }
    // Mirror Java URI.getHost(): DNS host labels cannot contain underscores.
    if (host.includes('_')) {
      throw new Error('服务地址主机名不能包含下划线（_）');
    }
  }
  if (!host || host === '[]') {
    throw new Error('服务地址必须包含主机名');
  }
  if (portText !== undefined) {
    if (!/^\d+$/.test(portText)) {
      throw new Error('服务地址端口必须在 1 到 65535 之间');
    }
    const port = Number(portText);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
      throw new Error('服务地址端口必须在 1 到 65535 之间');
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
