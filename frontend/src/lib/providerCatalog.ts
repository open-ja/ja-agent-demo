/**
 * Single frontend source of truth for built-in provider presets, protocol defaults,
 * coherent protocol transitions, and localized connection labels.
 *
 * Keeping this pure module free of React/DOM and cyclic imports lets SettingsPanel,
 * endpointPreview, credentialScope, and Node unit tests share one authoritative catalog.
 *
 * @author kongweiguang
 */
import type { AuthenticationMode, ConfigApi, ConfigUpdate } from '../types';

export const LIVE_APIS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-gemini',
] as const;

export type LiveApi = (typeof LIVE_APIS)[number];

export const DEFAULT_MAGPIE_ENDPOINT = 'http://127.0.0.1:3425/v1';
export const DEFAULT_MAGPIE_MODEL = 'auto/deepseek-v4.1-flash';
export const DEFAULT_OLLAMA_ENDPOINT = 'http://127.0.0.1:11434/v1';
export const DEFAULT_OLLAMA_MODEL = 'qwen3:8b';

export const PROTOCOL_LABELS: Record<ConfigApi, string> = {
  'openai-completions': 'OpenAI Chat',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-gemini': 'Google Gemini',
  'demo-sim': '本地模拟',
};

export const PROVIDER_LABELS: Record<string, string> = {
  magpie: 'Magpie',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  gemini: 'Google Gemini',
  deepseek: 'DeepSeek',
  ollama: 'Local Ollama',
  demo: '本地模拟',
};

export const API_KEY_SOURCE_LABELS: Record<string, string> = {
  manual: '手动配置',
  env: '环境变量',
  'local-pi': '本机 Pi 配置',
  none: '未配置',
};

export interface ProviderPreset {
  id: string;
  label: string;
  provider: string;
  api: ConfigApi;
  model: string;
  endpoint: string;
  authenticationMode: AuthenticationMode;
}

/**
 * Built-in quick-fill presets. Presets never invent new wire protocols; they populate
 * a mutually coherent combination of provider, API, model, base URL, and auth mode.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'magpie',
    label: 'Magpie',
    provider: 'magpie',
    api: 'openai-completions',
    model: DEFAULT_MAGPIE_MODEL,
    endpoint: '',
    authenticationMode: 'API_KEY',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    api: 'openai-responses',
    model: 'gpt-4.1-mini',
    endpoint: 'https://api.openai.com/v1',
    authenticationMode: 'API_KEY',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    provider: 'anthropic',
    api: 'anthropic-messages',
    model: 'claude-sonnet-4-5',
    endpoint: 'https://api.anthropic.com/v1',
    authenticationMode: 'API_KEY',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    provider: 'google',
    api: 'google-gemini',
    model: 'gemini-2.5-flash',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    authenticationMode: 'API_KEY',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    provider: 'deepseek',
    api: 'openai-completions',
    model: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/v1',
    authenticationMode: 'API_KEY',
  },
  {
    id: 'ollama',
    label: 'Local Ollama',
    provider: 'ollama',
    api: 'openai-completions',
    model: DEFAULT_OLLAMA_MODEL,
    endpoint: DEFAULT_OLLAMA_ENDPOINT,
    authenticationMode: 'ANONYMOUS',
  },
];

export interface ProtocolDefault {
  provider: string;
  model: string;
  endpoint: string;
}

export const PROTOCOL_DEFAULTS: Record<LiveApi, ProtocolDefault> = {
  'openai-completions': {
    provider: 'openai',
    model: 'gpt-4.1-mini',
    endpoint: 'https://api.openai.com/v1',
  },
  'openai-responses': {
    provider: 'openai',
    model: 'gpt-4.1-mini',
    endpoint: 'https://api.openai.com/v1',
  },
  'anthropic-messages': {
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    endpoint: 'https://api.anthropic.com/v1',
  },
  'google-gemini': {
    provider: 'google',
    model: 'gemini-2.5-flash',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
  },
};

const KNOWN_ENDPOINT_KEYS = new Set(
  [
    '',
    DEFAULT_MAGPIE_ENDPOINT,
    DEFAULT_OLLAMA_ENDPOINT,
    'http://localhost:11434/v1',
    'https://api.openai.com',
    'https://api.openai.com/v1',
    'https://api.anthropic.com',
    'https://api.anthropic.com/v1',
    'https://generativelanguage.googleapis.com',
    'https://generativelanguage.googleapis.com/v1beta',
    'https://api.deepseek.com',
    'https://api.deepseek.com/v1',
    'https://api.deepseek.com/anthropic',
  ].map((value) => normalizeEndpointKey(value)),
);

const KNOWN_MODELS = new Set([
  DEFAULT_MAGPIE_MODEL,
  DEFAULT_OLLAMA_MODEL,
  'gpt-4.1-mini',
  'claude-sonnet-4-5',
  'claude-3-5-sonnet-latest',
  'gemini-2.5-flash',
  'deepseek-chat',
]);

const TERMINAL_PATH_SUFFIXES = [
  '/chat/completions',
  '/responses',
  '/messages',
  ':streamgeneratecontent',
  ':generatecontent',
] as const;

const PROTOCOL_TERMINAL_SUFFIXES: Partial<Record<ConfigApi, string>> = {
  'openai-completions': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/messages',
};

function normalizeProviderValue(value: string): string {
  return (value || '').trim().toLowerCase();
}

function normalizePresetAuthMode(value: string | undefined): AuthenticationMode {
  return (value || '').trim().toUpperCase() === 'ANONYMOUS' ? 'ANONYMOUS' : 'API_KEY';
}

function normalizeEndpointKey(endpoint: string): string {
  const withoutFragment = (endpoint || '').trim().split('#', 1)[0] ?? '';
  const withoutQuery = withoutFragment.split('?', 1)[0] ?? '';
  return withoutQuery.replace(/\/+$/, '').toLowerCase();
}

/**
 * Returns true only when BOTH the normalized origin and path match a built-in official
 * vendor endpoint (or configured local Magpie/Ollama preset). Custom gateways paired with
 * a built-in provider name intentionally return false so transitions never hijack them.
 */
function isOfficialEndpoint(endpoint: string): boolean {
  const raw = (endpoint || '').trim();
  if (!raw) return true;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const origin = parsed.origin.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
  switch (origin) {
    case 'https://api.openai.com':
      return ['', '/v1', '/v1/chat/completions', '/v1/responses', '/chat/completions', '/responses'].includes(path);
    case 'https://api.anthropic.com':
      return ['', '/v1', '/v1/messages', '/messages'].includes(path);
    case 'https://generativelanguage.googleapis.com':
      return path === ''
        || path === '/v1beta'
        || (path.startsWith('/v1beta/models/')
          && (path.endsWith(':streamgeneratecontent') || path.endsWith(':generatecontent')));
    case 'https://api.deepseek.com':
      return [
        '',
        '/v1',
        '/anthropic',
        '/v1/chat/completions',
        '/chat/completions',
        '/anthropic/v1/messages',
        '/anthropic/messages',
        '/v1/messages',
        '/messages',
      ].includes(path);
    case 'http://127.0.0.1:3425':
      return ['', '/v1', '/v1/chat/completions', '/v1/responses', '/chat/completions', '/responses'].includes(path);
    case 'http://127.0.0.1:11434':
    case 'http://localhost:11434':
      return ['', '/v1', '/v1/chat/completions', '/chat/completions'].includes(path);
    default:
      return false;
  }
}

/**
 * Preserves a custom gateway's origin, query, and path prefix across protocol switches while
 * replacing or stripping any conflicting terminal protocol suffix.
 */
function adaptCustomEndpointForProtocol(endpoint: string, nextApi: ConfigApi): string {
  const raw = (endpoint || '').trim();
  if (!raw) return '';
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  const lowerPath = trimmedPath.toLowerCase();
  const nextSuffix = PROTOCOL_TERMINAL_SUFFIXES[nextApi];
  let prefix: string | null = null;
  let strippedGeminiQuery = false;

  for (const suffix of ['/chat/completions', '/responses', '/messages']) {
    if (lowerPath.endsWith(suffix)) {
      prefix = trimmedPath.slice(0, trimmedPath.length - suffix.length);
      break;
    }
  }
  if (prefix === null) {
    const geminiMatch = /^(.*)\/models\/[^/]+:(?:streamgeneratecontent|generatecontent)$/i.exec(trimmedPath);
    if (geminiMatch) {
      prefix = geminiMatch[1];
      strippedGeminiQuery = true;
    }
  }
  if (prefix === null) {
    return raw;
  }

  const nextPath = nextSuffix ? `${prefix}${nextSuffix}` : prefix;
  let search = parsed.search;
  if (strippedGeminiQuery && search) {
    const params = new URLSearchParams(search);
    params.delete('alt');
    const serialized = params.toString();
    search = serialized ? `?${serialized}` : '';
  }
  return `${parsed.origin}${nextPath}${search}`;
}

/** Formats a backend `apiKeySource` code into a localized Chinese label. */
export function formatApiKeySource(source: string | undefined, hasApiKey: boolean): string {
  const normalized = (source || '').trim().toLowerCase();
  if (normalized && API_KEY_SOURCE_LABELS[normalized]) {
    return API_KEY_SOURCE_LABELS[normalized];
  }
  return hasApiKey ? '服务端已配置' : '未配置';
}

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

/** Returns the protocol-aware default model aligned with backend and presets. */
export function defaultModelFor(provider: string, api: string): string {
  const normalizedProvider = normalizeProviderValue(provider);
  if (normalizedProvider === 'magpie') return DEFAULT_MAGPIE_MODEL;
  if (normalizedProvider === 'ollama') return DEFAULT_OLLAMA_MODEL;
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
 * Returns the canonical base URL for a built-in provider/protocol.
 * Custom/unknown providers must supply an explicit Base URL to prevent misdirected requests.
 */
export function defaultEndpoint(provider: string, api: string): string {
  const normalizedProvider = normalizeProviderValue(provider);
  const normalizedApi = (api || '').trim().toLowerCase();
  switch (normalizedProvider) {
    case 'magpie':
      return DEFAULT_MAGPIE_ENDPOINT;
    case 'ollama':
      return DEFAULT_OLLAMA_ENDPOINT;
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
      throw new Error(`自定义服务商「${(provider || '').trim()}」必须填写服务地址（Base URL）`);
  }
}

/** Returns dynamic placeholders and contextual hints for Model and Base URL fields. */
export function connectionPlaceholders(
  provider: string,
  api: string,
): { model: string; endpoint: string; note?: string } {
  const normalizedProvider = normalizeProviderValue(provider);
  if (normalizedProvider === 'magpie') {
    return {
      model: DEFAULT_MAGPIE_MODEL,
      endpoint: DEFAULT_MAGPIE_ENDPOINT,
      note: 'Magpie 预设留空以使用服务端本机接入（http://127.0.0.1:3425/v1）。',
    };
  }
  if (normalizedProvider === 'ollama') {
    return {
      model: DEFAULT_OLLAMA_MODEL,
      endpoint: DEFAULT_OLLAMA_ENDPOINT,
      note: 'Ollama 本地默认地址（http://127.0.0.1:11434/v1），通常无需 API Key。',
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

/** Returns true when `provider` is one of the built-in known providers for `api`. */
export function isKnownProviderFor(provider: string, api: ConfigApi): boolean {
  const normalized = normalizeProviderValue(provider);
  if (!normalized) return false;
  switch (api) {
    case 'openai-completions':
      return normalized === 'magpie'
        || normalized === 'deepseek'
        || normalized === 'openai'
        || normalized === 'ollama';
    case 'openai-responses':
      return normalized === 'openai';
    case 'anthropic-messages':
      return normalized === 'anthropic' || normalized === 'deepseek';
    case 'google-gemini':
      return normalized === 'google' || normalized === 'gemini';
    default:
      return false;
  }
}

/** Returns true when an endpoint string points to a full terminal protocol action URL. */
export function isCompleteEndpointUrl(endpoint: string): boolean {
  const key = normalizeEndpointKey(endpoint);
  if (!key) return false;
  return TERMINAL_PATH_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

/** Returns true when an endpoint matches a built-in base URL or is empty. */
export function isKnownBaseEndpoint(endpoint: string): boolean {
  return KNOWN_ENDPOINT_KEYS.has(normalizeEndpointKey(endpoint));
}

/**
 * Computes one atomic protocol transition patch while keeping provider/model/endpoint coherent:
 * 1. DeepSeek switching between `openai-completions` and `anthropic-messages` preserves
 *    `provider: 'deepseek'` and any explicit model (filling `'deepseek-chat'` only when blank),
 *    swapping official endpoints while preserving custom gateway destinations.
 * 2. Custom providers (not built-in for the current protocol) preserve `provider`, `model`,
 *    and `endpoint` verbatim — including preserving a blank endpoint as `''`.
 * 3. Built-in providers paired with a custom (non-official) gateway URL preserve the custom
 *    origin, path prefix, provider, and model, adapting only conflicting terminal suffixes.
 * 4. Built-in providers on blank/official endpoints replace all three fields coherently so
 *    a complete URL such as `/v1/responses` or `/v1/chat/completions` never leaks onto another
 *    wire protocol (same-provider OpenAI switches preserve custom models while normalizing URLs).
 */
export function buildProtocolTransitionPatch(
  current: Pick<ConfigUpdate, 'provider' | 'api' | 'model' | 'endpoint'>,
  nextApi: ConfigApi,
): Partial<Omit<ConfigUpdate, 'apiKey'>> {
  if (nextApi === current.api) return {};
  const nextDefaults = PROTOCOL_DEFAULTS[nextApi as LiveApi];
  if (!nextDefaults) return { api: nextApi };

  const oldProvider = current.provider.trim();
  const normalizedOldProvider = normalizeProviderValue(oldProvider);
  const oldModel = current.model.trim();
  const oldEndpoint = current.endpoint.trim();

  // Case 1: DeepSeek dual-protocol switch preserves explicit model and custom gateways.
  if (
    normalizedOldProvider === 'deepseek'
    && ((current.api === 'openai-completions' && nextApi === 'anthropic-messages')
      || (current.api === 'anthropic-messages' && nextApi === 'openai-completions'))
  ) {
    const nextEndpoint = !oldEndpoint || isOfficialEndpoint(oldEndpoint)
      ? defaultEndpoint('deepseek', nextApi)
      : adaptCustomEndpointForProtocol(oldEndpoint, nextApi);
    return {
      api: nextApi,
      provider: 'deepseek',
      model: oldModel || 'deepseek-chat',
      endpoint: nextEndpoint,
    };
  }

  // Case 2: Blank provider adopts target protocol defaults coherently.
  if (!normalizedOldProvider) {
    return {
      api: nextApi,
      provider: nextDefaults.provider,
      model: nextDefaults.model,
      endpoint: nextDefaults.endpoint,
    };
  }

  // Case 3: Custom providers preserve provider, model, and base/blank endpoint while adapting
  // any incompatible terminal protocol suffix on non-official gateways across round-trips.
  if (!isKnownProviderFor(oldProvider, current.api)) {
    return {
      api: nextApi,
      provider: oldProvider,
      model: oldModel,
      endpoint: oldEndpoint && !isOfficialEndpoint(oldEndpoint)
        ? adaptCustomEndpointForProtocol(oldEndpoint, nextApi)
        : oldEndpoint,
    };
  }

  // Case 4: OpenAI staying on OpenAI (`openai-completions` <-> `openai-responses`) keeps
  // a custom model name and preserves custom gateways while normalizing official URLs.
  if (
    normalizedOldProvider === 'openai'
    && (nextApi === 'openai-completions' || nextApi === 'openai-responses')
  ) {
    const nextModel = !oldModel || KNOWN_MODELS.has(oldModel) ? nextDefaults.model : oldModel;
    const nextEndpoint = !oldEndpoint || isOfficialEndpoint(oldEndpoint)
      ? nextDefaults.endpoint
      : adaptCustomEndpointForProtocol(oldEndpoint, nextApi);
    return {
      api: nextApi,
      provider: nextDefaults.provider,
      model: nextModel,
      endpoint: nextEndpoint,
    };
  }

  // Case 5: Built-in provider paired with a custom gateway preserves its destination and model.
  if (oldEndpoint && !isOfficialEndpoint(oldEndpoint)) {
    return {
      api: nextApi,
      provider: oldProvider,
      model: oldModel,
      endpoint: adaptCustomEndpointForProtocol(oldEndpoint, nextApi),
    };
  }

  // Case 6: Built-in provider/preset on blank or official endpoint replaces all three fields.
  return {
    api: nextApi,
    provider: nextDefaults.provider,
    model: nextDefaults.model,
    endpoint: nextDefaults.endpoint,
  };
}

/** Fallback URL normalizer used by `presetMatchesForm` when no custom resolver is provided. */
function fallbackNormalizePresetEndpoint(
  provider: string,
  api: string,
  _model: string,
  endpoint: string,
): string | null {
  const raw = endpoint.trim();
  let effective = raw;
  if (!effective) {
    try {
      effective = defaultEndpoint(provider, api);
    } catch {
      return null;
    }
  }
  if (!effective) return null;
  try {
    const parsed = new URL(effective);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
  } catch {
    return null;
  }
}

/** Returns true when a form matches a built-in preset after canonical endpoint and auth-mode normalization. */
export function presetMatchesForm(
  preset: ProviderPreset,
  form: Pick<ConfigUpdate, 'mode' | 'provider' | 'api' | 'model' | 'endpoint' | 'authenticationMode'>,
  normalizeEndpoint: (
    provider: string,
    api: string,
    model: string,
    endpoint: string,
  ) => string | null = fallbackNormalizePresetEndpoint,
): boolean {
  if (form.mode !== 'live') return false;
  if (normalizeProviderValue(form.provider) !== normalizeProviderValue(preset.provider)) return false;
  if (form.api !== preset.api) return false;
  if (form.model.trim() !== preset.model) return false;
  if (normalizePresetAuthMode(form.authenticationMode) !== preset.authenticationMode) return false;
  const currentEndpoint = normalizeEndpoint(form.provider, form.api, form.model, form.endpoint);
  const presetEndpoint = normalizeEndpoint(preset.provider, preset.api, preset.model, preset.endpoint);
  return currentEndpoint !== null && presetEndpoint !== null && currentEndpoint === presetEndpoint;
}
