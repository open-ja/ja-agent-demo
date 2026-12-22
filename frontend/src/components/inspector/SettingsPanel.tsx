import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  XCircle,
  Zap,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { AgentConfig, ConfigApi, ConfigTestResult, ConfigUpdate, ContextSummaryMode } from '../../types';
import { normalizeConfigApi, normalizeContextSummaryMode, normalizeToolExecutionMode } from '../../types';
import { cn } from '../../lib/utils';
import { buildCredentialScopeKey, shouldClearUnsavedApiKey } from '../../lib/credentialScope.ts';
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
  keepRecentTokens: 16000,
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

const presets: Preset[] = [
  { id: 'magpie', label: 'Magpie (本地 DeepSeek)', provider: 'magpie', api: 'openai-completions', model: 'auto/deepseek-v4.1-flash', endpoint: '' },
  { id: 'openai', label: 'OpenAI Responses', provider: 'openai', api: 'openai-responses', model: 'gpt-4.1-mini', endpoint: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic Claude', provider: 'anthropic', api: 'anthropic-messages', model: 'claude-sonnet-4-5', endpoint: 'https://api.anthropic.com' },
  { id: 'gemini', label: 'Google Gemini', provider: 'google', api: 'google-gemini', model: 'gemini-2.5-flash', endpoint: 'https://generativelanguage.googleapis.com' },
  { id: 'deepseek', label: 'DeepSeek Official', provider: 'deepseek', api: 'openai-completions', model: 'deepseek-chat', endpoint: 'https://api.deepseek.com' },
];

const inputClass = 'h-10 w-full rounded-xl border border-line bg-surface px-3 text-xs text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10';
const labelClass = 'mb-1.5 block text-[11px] font-medium text-muted';

function configToForm(config: AgentConfig): ConfigUpdate {
  return {
    mode: config.mode,
    provider: config.provider,
    api: normalizeConfigApi(config.api),
    model: config.model,
    endpoint: config.endpoint,
    thinkingLevel: config.thinkingLevel,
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
      : 16000,
    observationPruningEnabled: config.observationPruningEnabled ?? true,
    overflowRecoveryEnabled: config.overflowRecoveryEnabled ?? true,
  };
}

/** Settings never persists credentials locally; only non-secret form fields are sent on explicit save. */
export function SettingsPanel() {
  const { config, configLoading, health, refreshConfig, saveConfig, testConfig } = useStudio();
  const { pushToast } = useToast();
  const [form, setForm] = useState<ConfigUpdate>(DEFAULT_FORM);
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConfigTestResult | null>(null);
  /**
   * P2 + 10.5: monotonic form revision. Every field change bumps it; a connection-test response
   * is only applied when the revision captured at probe start still matches — stale results
   * from an older form state are silently discarded (both inline result AND toast).
   */
  const configRevisionRef = useRef(0);
  /** P1-02C: the credential-scope key the current unsaved apiKey was entered under. */
  const apiKeyScopeRef = useRef('');

  // 10.5: when the saved config syncs in, bump the revision AND clear any displayed probe
  // result — the old result describes a previous config and must not linger.
  useEffect(() => {
    if (config) setForm(configToForm(config));
    setApiKey('');
    setClearApiKey(false);
    apiKeyScopeRef.current = '';
    configRevisionRef.current += 1;
    setTestResult(null);
  }, [config]);

  const dirty = useMemo(() => {
    const saved = config ? configToForm(config) : DEFAULT_FORM;
    return JSON.stringify(form) !== JSON.stringify(saved) || Boolean(apiKey) || clearApiKey;
  }, [form, config, apiKey, clearApiKey]);

  /** P1-02C: clears the unsaved secret whenever the credential destination identity changes. */
  function clearUnsavedCredential(): void {
    setApiKey('');
    setClearApiKey(false);
    apiKeyScopeRef.current = '';
  }

  /**
   * P1-02C: applies a form-field update, clearing the unsaved API key whenever the credential
   * scope (provider / api / effective normalized origin) changes. Same-scope edits (model,
   * maxTurns, toolExecutionMode, thinkingLevel, systemPrompt) preserve the unsaved key.
   */
  function update<K extends keyof ConfigUpdate>(key: K, value: ConfigUpdate[K]): void {
    configRevisionRef.current += 1;
    setForm((current) => {
      const next = { ...current, [key]: value };
      // P1-02C: compare the FULL credential scope (provider + api + effective origin), not
      // just the endpoint — editing provider or api directly must also clear the unsaved key.
      if (apiKey && shouldClearUnsavedApiKey(current, next)) {
        clearUnsavedCredential();
      }
      return next;
    });
    // 10.5: any relevant connection-field change invalidates a displayed probe result.
    setTestResult(null);
  }

  function applyPreset(preset: Preset): void {
    configRevisionRef.current += 1;
    setForm((current) => {
      const next: ConfigUpdate = {
        ...current,
        mode: 'live',
        provider: preset.provider,
        api: preset.api,
        model: preset.model,
        endpoint: preset.endpoint,
      };
      // P1-02C: switching presets changes the destination identity — drop any unsaved secret.
      if (apiKey && shouldClearUnsavedApiKey(current, next)) {
        clearUnsavedCredential();
      }
      return next;
    });
    setTestResult(null);
  }

  function changeMode(mode: ConfigUpdate['mode']): void {
    // P2: clicking the already-selected mode card is a strict no-op — never reset the user's
    // custom provider/model/endpoint back to defaults.
    if (mode === form.mode) return;
    configRevisionRef.current += 1;
    setForm((current) => {
      const next: ConfigUpdate = mode === 'demo'
        ? { ...current, mode, provider: 'demo', api: 'demo-sim', model: 'demo-sim', endpoint: '' }
        : {
          ...DEFAULT_FORM,
          systemPrompt: current.systemPrompt,
          thinkingLevel: current.thinkingLevel,
          toolExecutionMode: current.toolExecutionMode,
          maxTurns: current.maxTurns,
          autoCompactEnabled: current.autoCompactEnabled,
          summaryMode: current.summaryMode,
          autoCompactThreshold: current.autoCompactThreshold,
          keepRecentTokens: current.keepRecentTokens,
          observationPruningEnabled: current.observationPruningEnabled,
          overflowRecoveryEnabled: current.overflowRecoveryEnabled,
        };
      if (apiKey && shouldClearUnsavedApiKey(current, next)) {
        clearUnsavedCredential();
      }
      return next;
    });
    setTestResult(null);
  }

  async function handleSave(): Promise<void> {
    setSaving(true);
    const success = await saveConfig({
      ...form,
      ...(apiKey ? { apiKey } : {}),
      ...(clearApiKey ? { clearApiKey: true } : {}),
    });
    if (success) {
      setApiKey('');
      setClearApiKey(false);
      apiKeyScopeRef.current = '';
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

  return (
    <form className="flex h-full min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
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

        <section>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[11px] font-medium text-muted">快捷预设</h3>
            <span className="text-[9px] text-faint">填入表单，保存后生效</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {presets.map((preset) => (
              <button key={preset.id} type="button" onClick={() => applyPreset(preset)} className={cn('rounded-full border px-2.5 py-1.5 text-[10px] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent', form.provider === preset.provider && form.model === preset.model ? 'border-accent/30 bg-accent/[0.08] text-accent' : 'border-line bg-surface/60 text-muted hover:border-accent/20 hover:text-ink')}>
                {preset.label}
              </button>
            ))}
          </div>
        </section>

        <section className="space-y-4 border-t border-line/70 pt-4">
          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className={labelClass}>Provider</span>
              <input value={form.provider} onChange={(event) => update('provider', event.target.value)} className={cn(inputClass, 'font-mono')} autoCapitalize="none" spellCheck={false} />
            </label>
            <label>
              <span className={labelClass}>API</span>
              <select value={form.api} onChange={(event) => update('api', event.target.value as ConfigApi)} className={inputClass}>
                <option value="openai-completions">openai-completions</option>
                <option value="openai-responses">openai-responses</option>
                <option value="anthropic-messages">anthropic-messages</option>
                <option value="google-gemini">google-gemini (Gemini)</option>
                <option value="demo-sim">demo-sim</option>
              </select>
            </label>
          </div>
          <label className="block">
            <span className={labelClass}>Model</span>
            <input value={form.model} onChange={(event) => update('model', event.target.value)} className={cn(inputClass, 'font-mono')} placeholder="auto/deepseek-v4.1-flash" autoCapitalize="none" spellCheck={false} />
          </label>
          <label className="block">
            <span className={labelClass}>Endpoint</span>
            <input type="url" value={form.endpoint} onChange={(event) => update('endpoint', event.target.value)} className={cn(inputClass, 'font-mono text-[11px]')} placeholder="留空使用服务端内置 Magpie 接入" autoCapitalize="none" spellCheck={false} />
            <span className="mt-1.5 block text-[10px] leading-4 text-faint">Magpie 预设留空以使用服务端本机接入；独立网关请填写完整地址。</span>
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
                  // P1-02C: record the full credential-scope key this secret was entered under.
                  apiKeyScopeRef.current = buildCredentialScopeKey(form);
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
            {config.hasApiKey && (
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-[11px] text-muted">
                <input type="checkbox" checked={clearApiKey} onChange={(event) => { configRevisionRef.current += 1; setClearApiKey(event.target.checked); if (event.target.checked) { setApiKey(''); apiKeyScopeRef.current = ''; } setTestResult(null); }} className="h-3.5 w-3.5 rounded border-line accent-[rgb(var(--accent))]" />
                保存时清除服务端已有 Key
              </label>
            )}
            <p className="mt-2 flex items-start gap-1.5 text-[10px] leading-4 text-faint"><ShieldCheck className="mt-0.5 h-3 w-3 shrink-0" />API Key 仅随本次保存请求发送，绝不写入 localStorage。</p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className={labelClass}>Thinking Level</span>
              <input list="thinking-levels" value={form.thinkingLevel} onChange={(event) => update('thinkingLevel', event.target.value)} className={cn(inputClass, 'font-mono')} placeholder="medium" />
              <datalist id="thinking-levels"><option value="off" /><option value="low" /><option value="medium" /><option value="high" /></datalist>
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
            <input type="number" min={1} max={100} value={form.maxTurns} onChange={(event) => update('maxTurns', Number(event.target.value))} className={cn(inputClass, 'font-mono tabular-nums')} />
          </label>
          <label className="block">
            <span className={labelClass}>System Prompt</span>
            <textarea value={form.systemPrompt} onChange={(event) => update('systemPrompt', event.target.value)} rows={5} className="w-full resize-y rounded-xl border border-line bg-surface p-3 text-xs leading-5 text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10" placeholder="可选：为当前模型指定角色、约束与输出风格…" />
          </label>
        </section>

        <section className="space-y-3.5 border-t border-line/70 pt-4">
          <div className="flex items-center gap-2">
            <Archive className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <h3 className="text-[11px] font-semibold text-ink">上下文压缩</h3>
          </div>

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
                min={1000}
                max={200000}
                step={1000}
                value={form.keepRecentTokens ?? 16000}
                onChange={(event) => update('keepRecentTokens', Math.max(1000, Number(event.target.value) || 16000))}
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
        </section>

        <section className="rounded-2xl border border-accent/20 bg-accent/[0.045] p-3.5">
          <div className="flex items-start gap-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent"><Sparkles className="h-4 w-4" /></span>
            <div className="min-w-0 flex-1">
              <h3 className="text-xs font-semibold text-ink">真实连接测试</h3>
              <p className="mt-1 font-mono text-[9px] leading-4 text-faint">POST /api/v1/config/test</p>
            </div>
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
          <p className="mt-2 text-[10px] leading-4 text-muted">测试服务端<span className="font-medium">已保存</span>配置并返回真实延迟与模型回复。</p>
          {dirty && <p className="mt-2 rounded-lg bg-warning/10 px-2 py-1.5 text-[10px] leading-4 text-warning">请先保存配置后再测试连接；当前有未保存修改。</p>}
          {testResult && (
            <div className={cn('mt-3 animate-fade-slide rounded-xl border bg-surface p-3', testResult.ok ? 'border-success/20' : 'border-danger/20')} role="status">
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
      </div>

      <footer className="safe-bottom flex shrink-0 items-center gap-3 border-t border-line bg-sidebar/95 px-4 py-3 backdrop-blur">
        <div className="min-w-0 flex-1 text-[10px] leading-4 text-faint">
          {dirty ? <span className="flex items-center gap-1.5 text-warning"><span className="h-1.5 w-1.5 rounded-full bg-warning" />有未保存修改</span> : '配置已同步'}
        </div>
        <Button type="submit" variant="primary" size="sm" loading={saving} disabled={saving || !dirty} className="min-w-[104px]">
          {!saving && <Save className="h-3.5 w-3.5" />}保存配置
        </Button>
      </footer>
    </form>
  );
}
