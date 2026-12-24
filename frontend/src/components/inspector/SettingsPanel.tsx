import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  RefreshCw,
  Save,
  ShieldCheck,
  XCircle,
  Zap,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { AgentConfig, ConfigApi, ConfigTestResult, ConfigUpdate, ContextSummaryMode } from '../../types';
import { normalizeConfigApi, normalizeContextSummaryMode, normalizeToolExecutionMode } from '../../types';
import { cn } from '../../lib/utils';
import { shouldClearUnsavedApiKey } from '../../lib/credentialScope.ts';
import {
  LIVE_APIS,
  PROTOCOL_LABELS,
  connectionPlaceholders,
  defaultModelFor,
  normalizeEffectiveEndpoint,
  resolveEndpointPreview,
} from '../../lib/endpointPreview.ts';
import { resolveProbeResult } from '../../lib/probeGuard.ts';
import { errorMessage, errorTitle } from '../../lib/api';
import { useToast } from '../ui/ToastProvider';
import { Button } from '../ui/Button';
import { MarkdownView } from '../chat/MarkdownView';

const DEFAULT_FORM: ConfigUpdate = {
  mode: 'live',
  provider: 'magpie',
  api: 'openai-completions',
  model: 'auto/deepseek-v4.1-flash',
  endpoint: '',
  thinkingLevel: 'medium',
  systemPrompt: '',
  toolExecutionMode: 'SEQUENTIAL',
  maxTurns: 20,
  autoCompactEnabled: true,
  summaryMode: 'auto',
  autoCompactThreshold: 0.8,
  keepRecentTokens: 16384,
  observationPruningEnabled: true,
  overflowRecoveryEnabled: true,
};

interface Preset {
  id: string;
  label: string;
  provider: string;
  api: ConfigApi;
  model: string;
  endpoint: string;
}

// Quick-fill presets populate provider/protocol/model/base URL; they never add protocol types.
const presets: Preset[] = [
  {
    id: 'magpie',
    label: 'Magpie',
    provider: 'magpie',
    api: 'openai-completions',
    model: 'auto/deepseek-v4.1-flash',
    endpoint: '',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    api: 'openai-responses',
    model: 'gpt-4.1-mini',
    endpoint: 'https://api.openai.com/v1',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    provider: 'anthropic',
    api: 'anthropic-messages',
    model: 'claude-sonnet-4-5',
    endpoint: 'https://api.anthropic.com/v1',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    provider: 'google',
    api: 'google-gemini',
    model: 'gemini-2.5-flash',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    provider: 'deepseek',
    api: 'openai-completions',
    model: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/v1',
  },
];

interface ProtocolDefault {
  provider: string;
  model: string;
  endpoint: string;
}

const PROTOCOL_DEFAULTS: Record<string, ProtocolDefault> = {
  'openai-completions': {
    provider: 'openai',
    model: defaultModelFor('openai', 'openai-completions'),
    endpoint: 'https://api.openai.com/v1',
  },
  'openai-responses': {
    provider: 'openai',
    model: defaultModelFor('openai', 'openai-responses'),
    endpoint: 'https://api.openai.com/v1',
  },
  'anthropic-messages': {
    provider: 'anthropic',
    model: defaultModelFor('anthropic', 'anthropic-messages'),
    endpoint: 'https://api.anthropic.com/v1',
  },
  'google-gemini': {
    provider: 'google',
    model: defaultModelFor('google', 'google-gemini'),
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
  },
};

const KNOWN_MODELS_BY_API: Partial<Record<ConfigApi, Set<string>>> = {
  'openai-completions': new Set(['auto/deepseek-v4.1-flash', 'gpt-4.1-mini', 'deepseek-chat']),
  'openai-responses': new Set(['gpt-4.1-mini']),
  'anthropic-messages': new Set(['claude-sonnet-4-5', 'claude-3-5-sonnet-latest']),
  'google-gemini': new Set(['gemini-2.5-flash']),
};

const KNOWN_ENDPOINT_KEYS = new Set(
  [
    '',
    'http://127.0.0.1:3425/v1',
    'https://api.openai.com/v1',
    'https://api.anthropic.com/v1',
    'https://api.anthropic.com',
    'https://generativelanguage.googleapis.com/v1beta',
    'https://generativelanguage.googleapis.com',
    'https://api.deepseek.com',
    'https://api.deepseek.com/v1',
    'https://api.deepseek.com/anthropic',
  ].map((value) => value.trim().replace(/\/+$/, '').toLowerCase()),
);

type LiveConnectionDraft = Pick<ConfigUpdate, 'provider' | 'api' | 'model' | 'endpoint'>;

const inputClass = 'h-10 w-full rounded-xl border border-line bg-surface px-3 text-xs text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10';
const labelClass = 'mb-1.5 block text-[11px] font-medium text-muted';

function normalizeProviderValue(value: string): string {
  return value.trim().toLowerCase();
}

function isKnownProviderFor(provider: string, api: ConfigApi): boolean {
  const normalized = normalizeProviderValue(provider);
  if (!normalized) return true;
  switch (api) {
    case 'openai-completions':
      return normalized === 'magpie' || normalized === 'deepseek' || normalized === 'openai';
    case 'openai-responses':
      return normalized === 'openai';
    case 'anthropic-messages':
      return normalized === 'anthropic';
    case 'google-gemini':
      return normalized === 'google' || normalized === 'gemini';
    default:
      return false;
  }
}

function isKnownEndpointValue(endpoint: string): boolean {
  return KNOWN_ENDPOINT_KEYS.has(endpoint.trim().replace(/\/+$/, '').toLowerCase());
}

/**
 * Computes one atomic protocol transition patch: default/preset values from the previous
 * protocol move to the new protocol's coherent defaults, while custom compatible values stay.
 */
function buildProtocolTransitionPatch(
  current: ConfigUpdate,
  nextApi: ConfigApi,
): Partial<Omit<ConfigUpdate, 'apiKey'>> {
  if (nextApi === current.api) return {};
  const nextDefaults = PROTOCOL_DEFAULTS[nextApi];
  if (!nextDefaults) return { api: nextApi };
  const oldProvider = current.provider.trim();
  const oldModel = current.model.trim();
  const oldEndpoint = current.endpoint.trim();
  const nextProvider = isKnownProviderFor(oldProvider, current.api)
    ? nextDefaults.provider
    : oldProvider;
  const knownModels = KNOWN_MODELS_BY_API[current.api];
  const nextModel = !oldModel || knownModels?.has(oldModel)
    ? nextDefaults.model
    : oldModel;
  const nextEndpoint = isKnownEndpointValue(oldEndpoint)
    ? nextDefaults.endpoint
    : oldEndpoint;
  return {
    api: nextApi,
    provider: nextProvider,
    model: nextModel,
    endpoint: nextEndpoint,
  };
}

function presetMatchesForm(preset: Preset, form: ConfigUpdate): boolean {
  if (form.mode !== 'live') return false;
  if (normalizeProviderValue(form.provider) !== normalizeProviderValue(preset.provider)) return false;
  if (form.api !== preset.api) return false;
  if (form.model.trim() !== preset.model) return false;
  const currentEndpoint = normalizeEffectiveEndpoint(
    form.provider,
    form.api,
    form.model,
    form.endpoint,
  );
  const presetEndpoint = normalizeEffectiveEndpoint(
    preset.provider,
    preset.api,
    preset.model,
    preset.endpoint,
  );
  return currentEndpoint !== null
    && presetEndpoint !== null
    && currentEndpoint === presetEndpoint;
}

function configToForm(config: AgentConfig): ConfigUpdate {
  return {
    mode: config.mode,
    provider: config.provider,
    api: normalizeConfigApi(config.api),
    model: config.model,
    endpoint: config.endpoint,
    thinkingLevel: (config.thinkingLevel || 'medium').toLowerCase(),
    systemPrompt: config.systemPrompt,
    toolExecutionMode: normalizeToolExecutionMode(config.toolExecutionMode),
    maxTurns: config.maxTurns,
    autoCompactEnabled: config.autoCompactEnabled ?? true,
    summaryMode: normalizeContextSummaryMode(config.summaryMode),
    autoCompactThreshold: typeof config.autoCompactThreshold === 'number' && Number.isFinite(config.autoCompactThreshold)
      ? config.autoCompactThreshold
      : 0.8,
    keepRecentTokens: typeof config.keepRecentTokens === 'number' && Number.isFinite(config.keepRecentTokens)
      ? config.keepRecentTokens
      : 16384,
    observationPruningEnabled: config.observationPruningEnabled ?? true,
    overflowRecoveryEnabled: config.overflowRecoveryEnabled ?? true,
  };
}

/** Settings never persists credentials locally; only non-secret form fields are sent on explicit save. */
export function SettingsPanel() {
  const {
    config,
    configLoading,
    health,
    settingsDraft,
    updateSettingsDraft,
    resetSettingsDraft,
    refreshConfig,
    saveConfig,
    testConfig,
  } = useStudio();
  const { pushToast } = useToast();
  const baseForm = useMemo(() => (config ? configToForm(config) : DEFAULT_FORM), [config]);
  const form = useMemo<ConfigUpdate>(() => ({ ...baseForm, ...settingsDraft.draft }), [baseForm, settingsDraft.draft]);
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConfigTestResult | null>(null);
  /** Preserves the previous Live connection draft across Live -> Demo -> Live switches. */
  const liveDraftRef = useRef<LiveConnectionDraft | null>(null);
  /**
   * P2 + 10.5: monotonic probe revision combining saved config version and local draft revision.
   * A connection-test response is only applied when the revision captured at probe start still matches.
   */
  const configRevisionRef = useRef(0);
  const lastConfigRef = useRef<AgentConfig | null>(null);
  const formRef = useRef(form);
  formRef.current = form;

  const placeholders = useMemo(
    () => connectionPlaceholders(form.provider, form.api),
    [form.provider, form.api],
  );
  const endpointPreview = useMemo(
    () => resolveEndpointPreview(form.api, form.model, form.endpoint, form.provider),
    [form.api, form.model, form.endpoint, form.provider],
  );
  const credentialDestinationChanged = useMemo(() => shouldClearUnsavedApiKey(
    { provider: config?.provider ?? '', api: config?.api ?? '', endpoint: config?.endpoint ?? '' },
    { provider: form.provider, api: form.api, endpoint: form.endpoint },
  ), [config?.provider, config?.api, config?.endpoint, form.provider, form.api, form.endpoint]);

  // Clear stale probe results whenever authoritative config updates, while preserving any
  // newer non-sensitive draft edits stored in useConfigController.settingsDraft.
  useEffect(() => {
    if (lastConfigRef.current === config) return;
    lastConfigRef.current = config;
    configRevisionRef.current += 1;
    setTestResult(null);
  }, [config]);

  const dirty = useMemo(() => (
    JSON.stringify(form) !== JSON.stringify(baseForm) || Boolean(apiKey) || clearApiKey
  ), [form, baseForm, apiKey, clearApiKey]);

  /** Clears the ephemeral unsaved secret whenever credential destination identity changes. */
  function clearUnsavedCredential(): void {
    setApiKey('');
    setClearApiKey(false);
  }

  /**
   * Applies a persistent non-sensitive draft patch via `useConfigController`, clearing any
   * unsaved API key whenever the credential destination scope changes.
   */
  function update<K extends keyof ConfigUpdate>(key: K, value: ConfigUpdate[K]): void {
    const current = formRef.current;
    const next = { ...current, [key]: value };
    if (shouldClearUnsavedApiKey(current, next)) {
      clearUnsavedCredential();
    }
    configRevisionRef.current += 1;
    updateSettingsDraft({ [key]: value } as Partial<Omit<ConfigUpdate, 'apiKey'>>);
    setTestResult(null);
  }

  function changeApi(nextApi: ConfigApi): void {
    const current = formRef.current;
    if (nextApi === current.api) return;
    const patch = buildProtocolTransitionPatch(current, nextApi);
    const next: ConfigUpdate = { ...current, ...patch };
    if (shouldClearUnsavedApiKey(current, next)) {
      clearUnsavedCredential();
    }
    configRevisionRef.current += 1;
    updateSettingsDraft(patch);
    setTestResult(null);
  }

  function applyPreset(preset: Preset): void {
    const current = formRef.current;
    const patch: Partial<Omit<ConfigUpdate, 'apiKey'>> = {
      mode: 'live',
      provider: preset.provider,
      api: preset.api,
      model: preset.model,
      endpoint: preset.endpoint,
    };
    const next: ConfigUpdate = { ...current, ...patch };
    if (shouldClearUnsavedApiKey(current, next)) {
      clearUnsavedCredential();
    }
    configRevisionRef.current += 1;
    updateSettingsDraft(patch);
    setTestResult(null);
  }

  function changeMode(mode: ConfigUpdate['mode']): void {
    if (mode === form.mode) return;
    const current = formRef.current;
    let patch: Partial<Omit<ConfigUpdate, 'apiKey'>>;
    if (mode === 'demo') {
      liveDraftRef.current = {
        provider: current.provider,
        api: current.api,
        model: current.model,
        endpoint: current.endpoint,
      };
      patch = { mode: 'demo' };
      clearUnsavedCredential();
    } else {
      const restored: LiveConnectionDraft = liveDraftRef.current ?? {
        provider: DEFAULT_FORM.provider,
        api: DEFAULT_FORM.api,
        model: DEFAULT_FORM.model,
        endpoint: DEFAULT_FORM.endpoint,
      };
      patch = { mode: 'live', ...restored };
      const next: ConfigUpdate = { ...current, ...patch };
      if (shouldClearUnsavedApiKey(current, next)) {
        clearUnsavedCredential();
      }
    }
    configRevisionRef.current += 1;
    updateSettingsDraft(patch);
    setTestResult(null);
  }

  function handleDiscardDraft(): void {
    clearUnsavedCredential();
    liveDraftRef.current = null;
    configRevisionRef.current += 1;
    resetSettingsDraft();
    setTestResult(null);
  }

  async function handleSave(): Promise<void> {
    const submittedDraftRevision = settingsDraft.revision;
    setSaving(true);
    const success = await saveConfig({
      ...form,
      ...(apiKey ? { apiKey } : {}),
      ...(clearApiKey ? { clearApiKey: true } : {}),
    }, submittedDraftRevision);
    if (success) {
      clearUnsavedCredential();
    }
    setSaving(false);
  }

  /**
   * 10.5: runs the connection probe under the revision guard. The probe itself is pure (no
   * toast inside useConfigController.testConfig); THIS caller owns both the inline result and
   * the toast, and discards BOTH when the form revision advanced while the probe was in flight.
   */
  async function handleTest(): Promise<void> {
    if (dirty || testing) return;
    setTesting(true);
    const reqRevision = configRevisionRef.current;
    try {
      const result = await testConfig();
      // 10.5: discard BOTH inline result AND toast when the revision advanced mid-flight.
      const applied = resolveProbeResult(reqRevision, configRevisionRef.current, result);
      if (applied !== undefined) {
        setTestResult(applied);
        pushToast({
          variant: applied.ok ? 'success' : 'error',
          title: applied.ok ? '连接测试通过' : '连接测试失败',
          description: applied.ok ? `${applied.model} · ${applied.latencyMs} ms` : applied.error,
        });
      }
    } catch (error) {
      const applied = resolveProbeResult(reqRevision, configRevisionRef.current, error);
      if (applied !== undefined) {
        setTestResult(null);
        pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
      }
    } finally {
      setTesting(false);
    }
  }

  if (configLoading && !config) {
    return <div className="space-y-4 p-4" aria-label="正在加载模型设置">{[0, 1, 2, 3, 4].map((item) => <div key={item} className="h-16 animate-pulse rounded-xl bg-surface/70" />)}</div>;
  }

  if (!config) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-sm text-center">
          <KeyRound className="mx-auto h-7 w-7 text-faint" />
          <h3 className="mt-3 text-sm font-semibold text-ink">暂时无法读取配置</h3>
          <p className="mt-2 text-xs leading-5 text-muted">请确认后端已启动，且 /api/v1/config 可访问。</p>
          <Button variant="secondary" size="sm" className="mt-4" onClick={() => void refreshConfig()}><RefreshCw className="h-3.5 w-3.5" />重新加载</Button>
        </div>
      </div>
    );
  }

  const showManualClearOption = config.apiKeySource === 'manual';

  return (
    <form className="flex h-full min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div className="flex items-center gap-2 rounded-xl border border-line/80 bg-surface/60 px-3 py-2.5">
          <span className={cn('h-2 w-2 rounded-full', health === 'online' ? 'bg-success' : health === 'offline' ? 'bg-danger' : 'bg-warning')} />
          <span className="flex-1 text-[11px] text-muted">后端 {health === 'online' ? '在线' : health === 'offline' ? '离线' : '状态检查中'}</span>
          <span className="font-mono text-[9px] text-faint">{health === 'online' ? '同源代理 · 已连接' : health === 'offline' ? '连接异常' : '检测中…'}</span>
        </div>

        <section>
          <h3 className={labelClass}>运行模式</h3>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => changeMode('live')} aria-pressed={form.mode === 'live'} className={cn('rounded-xl border p-3 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent', form.mode === 'live' ? 'border-accent/35 bg-accent/[0.07]' : 'border-line bg-surface/60 hover:bg-surface')}>
              <Zap className={cn('h-4 w-4', form.mode === 'live' ? 'text-accent' : 'text-faint')} />
              <span className="mt-2 block text-xs font-semibold text-ink">Live 真实模型</span>
              <span className="mt-1 block text-[10px] leading-4 text-faint">调用配置的模型服务</span>
            </button>
            <button type="button" onClick={() => changeMode('demo')} aria-pressed={form.mode === 'demo'} className={cn('rounded-xl border p-3 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent', form.mode === 'demo' ? 'border-accent/35 bg-accent/[0.07]' : 'border-line bg-surface/60 hover:bg-surface')}>
              <FlaskConical className={cn('h-4 w-4', form.mode === 'demo' ? 'text-accent' : 'text-faint')} />
              <span className="mt-2 block text-xs font-semibold text-ink">Demo 本地模拟</span>
              <span className="mt-1 block text-[10px] leading-4 text-faint">无需外部模型凭据</span>
            </button>
          </div>
        </section>

        <section className="space-y-4 border-t border-line/70 pt-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold text-ink">模型连接</h3>
            <Button
              type="button"
              variant="soft"
              size="sm"
              onClick={() => void handleTest()}
              loading={testing}
              disabled={dirty || testing}
              title={dirty ? '请先保存配置后再测试连接' : '测试服务端已保存配置'}
            >{!testing && <Zap className="h-3.5 w-3.5" />}测试连接</Button>
          </div>

          {form.mode === 'live' ? (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <h4 className="text-[11px] font-medium text-muted">快捷预设</h4>
                  <span className="text-[9px] text-faint">填入表单，保存后生效</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {presets.map((preset) => {
                    const active = presetMatchesForm(preset, form);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset)}
                        aria-pressed={active}
                        className={cn(
                          'rounded-full border px-2.5 py-1 text-[10px] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                          active
                            ? 'border-accent/30 bg-accent/[0.08] text-accent'
                            : 'border-line bg-surface/60 text-muted hover:border-accent/20 hover:text-ink',
                        )}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="block">
                <span className={labelClass}>Provider</span>
                <input value={form.provider} onChange={(event) => update('provider', event.target.value)} className={cn(inputClass, 'font-mono')} autoCapitalize="none" spellCheck={false} />
              </label>
              <label className="block">
                <span className={labelClass}>协议（API）</span>
                <select
                  value={form.api}
                  onChange={(event) => changeApi(event.target.value as ConfigApi)}
                  className={inputClass}
                >
                  {LIVE_APIS.map((api) => (
                    <option key={api} value={api}>{PROTOCOL_LABELS[api]}</option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className={labelClass}>Model</span>
                <input value={form.model} onChange={(event) => update('model', event.target.value)} className={cn(inputClass, 'font-mono')} placeholder={placeholders.model} autoCapitalize="none" spellCheck={false} />
              </label>
              <label className="block">
                <span className={labelClass}>Base URL / Endpoint</span>
                <input value={form.endpoint} onChange={(event) => update('endpoint', event.target.value)} className={cn(inputClass, 'font-mono text-[11px]')} placeholder={placeholders.endpoint} inputMode="url" autoCapitalize="none" spellCheck={false} />
                {endpointPreview.ok ? (
                  <span className="mt-1.5 block break-all font-mono text-[10px] leading-4 text-faint">
                    将请求：{endpointPreview.url}
                  </span>
                ) : (
                  <span className="mt-1.5 block break-words font-mono text-[10px] leading-4 text-danger" role="alert">
                    {endpointPreview.error}
                  </span>
                )}
                {placeholders.note && (
                  <span className="mt-1 block text-[10px] leading-4 text-faint">{placeholders.note}</span>
                )}
                <span className="mt-1 block text-[10px] leading-4 text-faint">可填写服务根地址、版本化 Base URL 或完整协议端点，服务端会按所选协议自动补全。</span>
              </label>

              <div>
                <label className={labelClass} htmlFor="agent-api-key">API Key</label>
                <div className="relative">
                  <KeyRound className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
                  <input
                    id="agent-api-key"
                    type={showApiKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(event) => {
                      configRevisionRef.current += 1;
                      setApiKey(event.target.value);
                      setClearApiKey(false);
                      setTestResult(null);
                    }}
                    className={cn(inputClass, 'pl-9 pr-10 font-mono')}
                    placeholder={config.hasApiKey ? '留空则保持服务端已有 Key' : '输入新的 API Key'}
                    autoComplete="new-password"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                  <button type="button" onClick={() => setShowApiKey((current) => !current)} className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-faint hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}>
                    {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <div className="mt-2 rounded-lg bg-subtle/70 px-2.5 py-2 font-mono text-[10px] leading-4 text-faint">
                  <div>来源 · {config.apiKeySource || (config.hasApiKey ? '服务端已配置' : '未配置')}</div>
                  <div className="mt-0.5">掩码 · {config.apiKeyMask || (config.hasApiKey ? '••••••••' : '—')}</div>
                </div>
                {credentialDestinationChanged && (
                  <p className="mt-2 rounded-lg bg-warning/10 px-2 py-1.5 text-[10px] leading-4 text-warning" role="status">
                    目标地址或协议已变更，保存后不会复用原目标的已保存 Key。
                  </p>
                )}
                {showManualClearOption && (
                  <label className="mt-2 flex cursor-pointer items-center gap-2 text-[11px] text-muted">
                    <input type="checkbox" checked={clearApiKey} onChange={(event) => { configRevisionRef.current += 1; setClearApiKey(event.target.checked); if (event.target.checked) setApiKey(''); setTestResult(null); }} className="h-3.5 w-3.5 rounded border-line accent-[rgb(var(--accent))]" />
                    保存时清除服务端已有 Key
                  </label>
                )}
                <p className="mt-2 flex items-start gap-1.5 text-[10px] leading-4 text-faint"><ShieldCheck className="mt-0.5 h-3 w-3 shrink-0" />API Key 仅随本次保存请求发送，绝不写入 localStorage。</p>
              </div>
            </>
          ) : (
            <div className="flex items-start gap-2.5 rounded-xl border border-line/80 bg-surface/60 px-3 py-3">
              <FlaskConical className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-ink">Demo 使用内置本地模拟器</p>
                <p className="mt-1 text-[10px] leading-4 text-faint">无需 API Key、Provider 或外部网络凭据，Live 连接草稿会自动保留。</p>
              </div>
            </div>
          )}

          {dirty && (
            <p className="rounded-lg bg-warning/10 px-2 py-1.5 text-[10px] leading-4 text-warning">
              请先保存配置后再测试连接；当前有未保存修改。
            </p>
          )}
          <p className="text-[10px] leading-4 text-muted">测试服务端<span className="font-medium">已保存</span>配置并返回真实延迟与模型回复。</p>
          {testResult && (
            <div className={cn('animate-fade-slide rounded-xl border bg-surface p-3', testResult.ok ? 'border-success/20' : 'border-danger/20')} role="status">
              <div className="flex items-center gap-2">
                {testResult.ok ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-danger" />}
                <span className={cn('text-xs font-semibold', testResult.ok ? 'text-success' : 'text-danger')}>{testResult.ok ? '连接成功' : '测试失败'}</span>
                <span className="ml-auto font-mono text-[10px] tabular-nums text-faint">{testResult.latencyMs} ms</span>
              </div>
              <p className="mt-1.5 truncate font-mono text-[10px] text-muted">{testResult.model}</p>
              {testResult.reply && <MarkdownView content={testResult.reply} className="mt-2 border-t border-line/70 pt-2 text-xs" />}
              {testResult.error && <p className="mt-2 whitespace-pre-wrap break-words text-[11px] leading-5 text-danger">{testResult.error}</p>}
            </div>
          )}
        </section>

        <section className="space-y-3.5 border-t border-line/70 pt-4">
          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className={labelClass}>Thinking Level</span>
              <select
                value={(form.thinkingLevel || 'medium').toLowerCase()}
                onChange={(event) => update('thinkingLevel', event.target.value)}
                className={inputClass}
              >
                <option value="off">关闭（off）</option>
                <option value="minimal">极简（minimal）</option>
                <option value="low">低（low）</option>
                <option value="medium">中（medium）</option>
                <option value="high">高（high）</option>
              </select>
            </label>
            <label>
              <span className={labelClass}>Tool Execution Mode</span>
              <select
                value={form.toolExecutionMode}
                onChange={(event) => update('toolExecutionMode', normalizeToolExecutionMode(event.target.value))}
                className={inputClass}
              >
                <option value="PARALLEL">并行执行（推荐）</option>
                <option value="SEQUENTIAL">顺序执行</option>
              </select>
            </label>
          </div>
          <label className="block">
            <span className={labelClass}>Max Turns</span>
            <input type="number" min={1} max={100} step={1} value={form.maxTurns} onChange={(event) => update('maxTurns', Number(event.target.value))} className={cn(inputClass, 'font-mono tabular-nums')} />
          </label>
          <label className="block">
            <span className={labelClass}>System Prompt</span>
            <textarea value={form.systemPrompt} onChange={(event) => update('systemPrompt', event.target.value)} rows={5} className="w-full resize-y rounded-xl border border-line bg-surface p-3 text-xs leading-5 text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10" placeholder="可选：为当前模型指定角色、约束与输出风格…" />
            <span className="mt-1 block text-[10px] leading-4 text-faint">保存后会与内置角色指令组合生效，对全部 3 个对话或子任务 Profile 均有效。</span>
          </label>
        </section>

        <details className="group rounded-2xl border border-line/80 bg-surface/40">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
            <span className="flex items-center gap-2">
              <Archive className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span className="text-[11px] font-semibold text-ink">上下文压缩（高级）</span>
            </span>
            <span className="flex items-center gap-1.5 text-[10px] text-faint">
              自动压缩 {form.autoCompactEnabled === false ? '已关闭' : '已开启'}
              <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
            </span>
          </summary>
          <div className="space-y-3.5 border-t border-line/70 p-3.5">
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-line/80 bg-surface/60 px-3 py-2.5">
              <span className="min-w-0">
                <span className="block text-[11px] font-medium text-ink">自动压缩</span>
                <span className="mt-0.5 block text-[10px] leading-4 text-faint">接近上下文窗口上限时自动生成摘要</span>
              </span>
              <input
                type="checkbox"
                checked={Boolean(form.autoCompactEnabled)}
                onChange={(event) => update('autoCompactEnabled', event.target.checked)}
                className="h-4 w-4 shrink-0 rounded border-line accent-[rgb(var(--accent))]"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label>
                <span className={labelClass}>摘要模式</span>
                <select
                  value={form.summaryMode ?? 'auto'}
                  onChange={(event) => update('summaryMode', event.target.value as ContextSummaryMode)}
                  className={inputClass}
                >
                  <option value="auto">自动（推荐）</option>
                  <option value="model">模型摘要</option>
                  <option value="deterministic">离线摘要</option>
                </select>
              </label>
              <label>
                <span className={labelClass}>保留近期 Token</span>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={form.keepRecentTokens ?? 16384}
                  onChange={(event) => update('keepRecentTokens', Math.max(1, Math.floor(Number(event.target.value) || 1)))}
                  className={cn(inputClass, 'font-mono tabular-nums')}
                />
              </label>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between text-[11px]">
                <label htmlFor="auto-compact-threshold" className="font-medium text-muted">触发阈值</label>
                <span className="font-mono font-semibold tabular-nums text-accent">
                  {Math.round((form.autoCompactThreshold ?? 0.8) * 100)}%
                </span>
              </div>
              <input
                id="auto-compact-threshold"
                type="range"
                min={0.5}
                max={0.95}
                step={0.05}
                value={form.autoCompactThreshold ?? 0.8}
                onChange={(event) => update('autoCompactThreshold', Number(event.target.value))}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-subtle accent-[rgb(var(--accent))]"
              />
              <div className="mt-1 flex justify-between font-mono text-[9px] text-faint">
                <span>50%</span>
                <span>75%</span>
                <span>95%</span>
              </div>
            </div>

            <div className="space-y-2">
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-line/70 bg-subtle/40 px-3 py-2">
                <span className="min-w-0">
                  <span className="block text-[11px] font-medium text-ink">历史工具观测裁剪</span>
                  <span className="block text-[10px] text-faint">优先瘦身过大的历史工具返回输出</span>
                </span>
                <input
                  type="checkbox"
                  checked={Boolean(form.observationPruningEnabled)}
                  onChange={(event) => update('observationPruningEnabled', event.target.checked)}
                  className="h-4 w-4 shrink-0 rounded border-line accent-[rgb(var(--accent))]"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-line/70 bg-subtle/40 px-3 py-2">
                <span className="min-w-0">
                  <span className="block text-[11px] font-medium text-ink">溢出自动恢复</span>
                  <span className="block text-[10px] text-faint">遇到上下文超限时自动压缩并重试</span>
                </span>
                <input
                  type="checkbox"
                  checked={Boolean(form.overflowRecoveryEnabled)}
                  onChange={(event) => update('overflowRecoveryEnabled', event.target.checked)}
                  className="h-4 w-4 shrink-0 rounded border-line accent-[rgb(var(--accent))]"
                />
              </label>
            </div>
          </div>
        </details>
      </div>

      <footer className="safe-bottom flex shrink-0 items-center gap-2 border-t border-line bg-sidebar/95 px-4 py-3 backdrop-blur">
        <div className="min-w-0 flex-1 text-[11px] leading-4 text-faint">
          {dirty ? <span className="flex items-center gap-1.5 text-warning"><span className="h-1.5 w-1.5 rounded-full bg-warning" />有未保存修改</span> : '配置已同步'}
        </div>
        {dirty && (
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={handleDiscardDraft}>
            放弃
          </Button>
        )}
        <Button type="submit" variant="primary" size="sm" loading={saving} disabled={saving || !dirty} className="min-w-[96px]">
          {!saving && <Save className="h-3.5 w-3.5" />}保存配置
        </Button>
      </footer>
    </form>
  );
}
