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
  ShieldOff,
  XCircle,
  Zap,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import { readScopedCredentialDraft } from '../../store/useConfigController';
import type { LiveConnectionDraft, useConfigController } from '../../store/useConfigController';
import type {
  AgentConfig,
  AuthenticationMode,
  ConfigApi,
  ConfigTestResult,
  ConfigUpdate,
  ConfigValidateRequest,
  ConfigValidateResult,
  ContextSummaryMode,
} from '../../types';
import {
  normalizeAuthenticationMode,
  normalizeConfigApi,
  normalizeContextSummaryMode,
  normalizeToolExecutionMode,
} from '../../types';
import { cn } from '../../lib/utils';
import { buildCredentialScopeKey, shouldClearUnsavedApiKey } from '../../lib/credentialScope.ts';
import {
  DEFAULT_MAGPIE_MODEL,
  LIVE_APIS,
  PROTOCOL_LABELS,
  PROVIDER_PRESETS,
  buildProtocolTransitionPatch,
  connectionPlaceholders,
  formatApiKeySource,
  presetMatchesForm,
} from '../../lib/providerCatalog.ts';
import type { ProviderPreset } from '../../lib/providerCatalog.ts';
import { normalizeEffectiveEndpoint, resolveEndpointPreview } from '../../lib/endpointPreview.ts';
import { resolveProbeResult } from '../../lib/probeGuard.ts';
import { errorMessage, errorTitle } from '../../lib/api';
import { useToast } from '../ui/ToastProvider';
import { Button } from '../ui/Button';
import { MarkdownView } from '../chat/MarkdownView';

type ExtendedConfigController = ReturnType<typeof useConfigController>;

const DEFAULT_FORM: ConfigUpdate = {
  mode: 'live',
  provider: 'magpie',
  api: 'openai-completions',
  model: DEFAULT_MAGPIE_MODEL,
  endpoint: '',
  authenticationMode: 'API_KEY',
  thinkingLevel: 'medium',
  systemPrompt: '',
  toolExecutionMode: 'PARALLEL',
  maxTurns: 20,
  autoCompactEnabled: true,
  summaryMode: 'auto',
  autoCompactThreshold: 0.8,
  keepRecentTokens: 16384,
  observationPruningEnabled: true,
  overflowRecoveryEnabled: true,
};

const MAX_PROVIDER_LENGTH = 64;
const MAX_MODEL_LENGTH = 512;
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_API_KEY_LENGTH = 4096;
const MAX_SYSTEM_PROMPT_LENGTH = 20000;
const MIN_MAX_TURNS = 1;
const MAX_MAX_TURNS = 100;
const MIN_KEEP_RECENT_TOKENS = 1;
const MAX_KEEP_RECENT_TOKENS = 2_147_483_647;
const VALIDATE_DEBOUNCE_MS = 250;

const inputClass = 'h-10 w-full rounded-xl border border-line bg-surface px-3 text-xs text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10';
const inputErrorClass = 'border-danger/60 focus:border-danger focus:ring-danger/15';
const labelClass = 'mb-1.5 block text-[11px] font-medium text-muted';

function configToForm(config: AgentConfig): ConfigUpdate {
  return {
    mode: config.mode,
    provider: config.provider,
    api: normalizeConfigApi(config.api),
    model: config.model,
    endpoint: config.endpoint,
    authenticationMode: normalizeAuthenticationMode(config.authenticationMode),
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

function buildLiveValidationKey(
  form: Pick<ConfigUpdate, 'mode' | 'provider' | 'api' | 'model' | 'endpoint' | 'authenticationMode'>,
): string {
  return JSON.stringify([
    form.mode,
    form.provider.trim().toLowerCase(),
    form.api,
    form.model.trim(),
    form.endpoint.trim(),
    normalizeAuthenticationMode(form.authenticationMode),
  ]);
}

/** Translates common English backend endpoint validation errors into friendly Chinese copy. */
function localizeServerValidationError(message?: string | null): string {
  const trimmed = (message || '').trim();
  if (!trimmed) return '服务端校验未通过';
  if (/[\u4e00-\u9fff]/.test(trimmed)) return trimmed;
  const customProviderMatch = /base url is required for custom provider:\s*(.+)$/i.exec(trimmed);
  if (customProviderMatch) {
    return `自定义服务商「${customProviderMatch[1].trim()}」必须填写服务地址（Base URL）`;
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('base url is required')) {
    return '请填写服务地址（Base URL）';
  }
  if (lower.includes('userinfo')) {
    return '服务地址不能包含内嵌账号或密码（userinfo）';
  }
  if (lower.includes('conflicts with protocol') || lower.includes('conflict')) {
    return '服务地址路径与当前所选协议冲突';
  }
  if (lower.includes('missing origin')) {
    return '服务地址缺少有效的主机来源（origin）';
  }
  if (lower.includes('unsupported api')) {
    return '不支持的模型协议';
  }
  if (lower.includes('unsupported authenticationmode')) {
    return '不支持的身份验证方式';
  }
  if (lower.includes('apikey cannot be supplied') && lower.includes('anonymous')) {
    return '免鉴权模式（ANONYMOUS）下不能填写 API Key';
  }
  if (lower.includes('apikey cannot be supplied') && lower.includes('demo')) {
    return 'Demo 模式下不能填写 API Key';
  }
  if (lower.includes('endpoint is too long')) {
    return '服务地址长度超出限制';
  }
  return `连接配置校验未通过：${trimmed}`;
}

function parseStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Settings keeps secrets strictly in memory; only validated edits are sent on explicit save. */
export function SettingsPanel() {
  const studio = useStudio();
  const {
    config,
    configLoading,
    health,
    profiles,
    settingsDraft,
    updateSettingsDraft,
    resetSettingsDraft,
    refreshConfig,
    testConfig,
  } = studio;
  // Access newly added controller fields safely while StudioContextValue catches up.
  const configExtras = studio as Partial<ExtendedConfigController>;
  const saveConfigWithGuards = studio.saveConfig as ExtendedConfigController['saveConfig'];
  const { pushToast } = useToast();

  const baseForm = useMemo(() => (config ? configToForm(config) : DEFAULT_FORM), [config]);
  const form = useMemo<ConfigUpdate>(() => ({
    ...baseForm,
    ...settingsDraft.draft,
    authenticationMode: normalizeAuthenticationMode(
      settingsDraft.draft.authenticationMode ?? baseForm.authenticationMode,
    ),
  }), [baseForm, settingsDraft.draft]);

  // Fallback ephemeral refs when mounted against an older StudioContextValue shape.
  const [localApiKey, setLocalApiKey] = useState('');
  const [localClearApiKey, setLocalClearApiKey] = useState(false);
  const [localSaving, setLocalSaving] = useState(false);
  const localCredRevRef = useRef(0);
  const localCredScopeRef = useRef('');
  const localLiveDraftRef = useRef<LiveConnectionDraft | null>(null);

  const [showApiKey, setShowApiKey] = useState(false);
  const saving = configExtras.saving ?? localSaving;
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConfigTestResult | null>(null);
  const [maxTurnsText, setMaxTurnsText] = useState(() => String(form.maxTurns));
  const [keepRecentTokensText, setKeepRecentTokensText] = useState(
    () => String(form.keepRecentTokens ?? 16384),
  );
  const [validating, setValidating] = useState(false);
  const [serverValidationState, setServerValidationState] = useState<{
    key: string;
    result: ConfigValidateResult;
  } | null>(null);

  const testResultRef = useRef<HTMLDivElement | null>(null);
  const configRevisionRef = useRef(0);
  const validationRevisionRef = useRef(0);
  const lastConfigRef = useRef<AgentConfig | null>(null);
  const formRef = useRef(form);
  formRef.current = form;

  const authMode = normalizeAuthenticationMode(form.authenticationMode);
  const isAnonymous = authMode === 'ANONYMOUS';

  const currentScopeKey = useMemo(() => buildCredentialScopeKey({
    provider: form.provider,
    api: form.api,
    endpoint: form.endpoint,
    authenticationMode: authMode,
  }), [form.provider, form.api, form.endpoint, authMode]);

  const scopedCredential = useMemo(() => {
    if (configExtras.credentialDraft) {
      return readScopedCredentialDraft(configExtras.credentialDraft, currentScopeKey);
    }
    const matches = localCredScopeRef.current === currentScopeKey;
    return {
      apiKey: matches ? localApiKey : '',
      clearApiKey: matches ? localClearApiKey : false,
      revision: matches ? localCredRevRef.current : undefined,
      matches,
    };
  }, [configExtras.credentialDraft, currentScopeKey, localApiKey, localClearApiKey]);

  const apiKey = scopedCredential.apiKey;
  const clearApiKey = scopedCredential.clearApiKey;
  const trimmedApiKey = apiKey.trim();

  const placeholders = useMemo(
    () => connectionPlaceholders(form.provider, form.api),
    [form.provider, form.api],
  );
  const endpointPreview = useMemo(
    () => resolveEndpointPreview(form.api, form.model, form.endpoint, form.provider),
    [form.api, form.model, form.endpoint, form.provider],
  );
  const baseLiveValidationKey = useMemo(() => buildLiveValidationKey(baseForm), [baseForm]);
  const liveValidationKey = useMemo(() => buildLiveValidationKey(form), [form]);
  const connectionFieldsChanged = form.mode === 'live' && liveValidationKey !== baseLiveValidationKey;
  const activeServerValidation = serverValidationState?.key === liveValidationKey
    ? serverValidationState.result
    : null;
  const awaitingServerValidation = Boolean(
    configExtras.validateConfig
    && connectionFieldsChanged
    && validating,
  );

  const credentialDestinationChanged = useMemo(() => shouldClearUnsavedApiKey(
    {
      provider: config?.provider ?? '',
      api: config?.api ?? '',
      endpoint: config?.endpoint ?? '',
      authenticationMode: config?.authenticationMode,
    },
    {
      provider: form.provider,
      api: form.api,
      endpoint: form.endpoint,
      authenticationMode: authMode,
    },
  ), [config?.provider, config?.api, config?.endpoint, config?.authenticationMode, form.provider, form.api, form.endpoint, authMode]);

  // Keep raw numeric editing strings aligned when external config or draft resets change values.
  useEffect(() => {
    const parsed = parseStrictInteger(maxTurnsText);
    if (parsed !== form.maxTurns && (parsed !== null || maxTurnsText.trim() !== '')) {
      setMaxTurnsText(String(form.maxTurns));
    }
    // Intentionally sync only when authoritative form.maxTurns changes externally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.maxTurns]);

  useEffect(() => {
    const target = form.keepRecentTokens ?? 16384;
    const parsed = parseStrictInteger(keepRecentTokensText);
    if (parsed !== target && (parsed !== null || keepRecentTokensText.trim() !== '')) {
      setKeepRecentTokensText(String(target));
    }
    // Intentionally sync only when authoritative form.keepRecentTokens changes externally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.keepRecentTokens]);

  // Clear stale probe results whenever authoritative config updates, while preserving drafts.
  useEffect(() => {
    if (lastConfigRef.current === config) return;
    lastConfigRef.current = config;
    configRevisionRef.current += 1;
    setTestResult(null);
    if (config) {
      const nextBase = configToForm(config);
      if (settingsDraft.draft.maxTurns === undefined) setMaxTurnsText(String(nextBase.maxTurns));
      if (settingsDraft.draft.keepRecentTokens === undefined) {
        setKeepRecentTokensText(String(nextBase.keepRecentTokens ?? 16384));
      }
    }
  }, [config, settingsDraft.draft.maxTurns, settingsDraft.draft.keepRecentTokens]);

  // Scroll the connection test card into view when clicking the fixed-footer Test button.
  useEffect(() => {
    if (testResult) {
      testResultRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [testResult]);

  // Debounced server-side route validation; sends connection fields only so unrelated edits
  // (e.g. systemPrompt) never trigger redundant checks or send stale non-connection fields.
  useEffect(() => {
    const validateFn = configExtras.validateConfig;
    const reqRev = validationRevisionRef.current + 1;
    validationRevisionRef.current = reqRev;
    if (
      !validateFn
      || form.mode !== 'live'
      || !form.provider.trim()
      || form.provider.trim().length > MAX_PROVIDER_LENGTH
      || !form.model.trim()
      || form.model.trim().length > MAX_MODEL_LENGTH
      || form.endpoint.trim().length > MAX_ENDPOINT_LENGTH
      || !endpointPreview.ok
    ) {
      setValidating(false);
      return;
    }

    const reqKey = liveValidationKey;
    const payload: ConfigValidateRequest = {
      mode: form.mode,
      provider: form.provider.trim(),
      api: form.api,
      model: form.model.trim(),
      endpoint: form.endpoint.trim(),
      authenticationMode: authMode,
    };
    setValidating(true);

    const timer = window.setTimeout(() => {
      void validateFn(payload)
        .then((result) => {
          if (validationRevisionRef.current !== reqRev) return;
          setValidating(false);
          if (result) {
            setServerValidationState({ key: reqKey, result });
          }
        })
        .catch(() => {
          if (validationRevisionRef.current === reqRev) setValidating(false);
        });
    }, VALIDATE_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
    // Depend only on connection fields and local endpoint validity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.mode, liveValidationKey, endpointPreview.ok, configExtras.validateConfig]);

  const formValidation = useMemo(() => {
    const errors: Record<string, string> = {};
    if (form.mode === 'live') {
      const provider = form.provider.trim();
      if (!provider) {
        errors.provider = '请输入服务商（Provider）';
      } else if (provider.length > MAX_PROVIDER_LENGTH) {
        errors.provider = `服务商长度不能超过 ${MAX_PROVIDER_LENGTH} 个字符`;
      }

      const model = form.model.trim();
      if (!model) {
        errors.model = '请输入模型名称';
      } else if (model.length > MAX_MODEL_LENGTH) {
        errors.model = `模型名称长度不能超过 ${MAX_MODEL_LENGTH} 个字符`;
      }

      const endpoint = form.endpoint.trim();
      if (endpoint.length > MAX_ENDPOINT_LENGTH) {
        errors.endpoint = `服务地址长度不能超过 ${MAX_ENDPOINT_LENGTH} 个字符`;
      } else if (!endpointPreview.ok) {
        errors.endpoint = endpointPreview.error;
      } else if (activeServerValidation && !activeServerValidation.valid) {
        errors.endpoint = localizeServerValidationError(activeServerValidation.error);
      }

      if (!isAnonymous && trimmedApiKey.length > MAX_API_KEY_LENGTH) {
        errors.apiKey = `API Key 长度不能超过 ${MAX_API_KEY_LENGTH} 个字符`;
      }
    }

    if (form.systemPrompt.length > MAX_SYSTEM_PROMPT_LENGTH) {
      errors.systemPrompt = `系统提示词长度不能超过 ${MAX_SYSTEM_PROMPT_LENGTH} 个字符`;
    }

    const parsedMaxTurns = parseStrictInteger(maxTurnsText);
    if (parsedMaxTurns === null || parsedMaxTurns < MIN_MAX_TURNS || parsedMaxTurns > MAX_MAX_TURNS) {
      errors.maxTurns = `请输入 ${MIN_MAX_TURNS} 到 ${MAX_MAX_TURNS} 之间的整数`;
    }

    const parsedKeepRecent = parseStrictInteger(keepRecentTokensText);
    if (
      parsedKeepRecent === null
      || parsedKeepRecent < MIN_KEEP_RECENT_TOKENS
      || parsedKeepRecent > MAX_KEEP_RECENT_TOKENS
    ) {
      errors.keepRecentTokens = `请输入 ${MIN_KEEP_RECENT_TOKENS} 到 ${MAX_KEEP_RECENT_TOKENS} 之间的整数`;
    }

    const keys = Object.keys(errors);
    return {
      valid: keys.length === 0,
      canSave: keys.length === 0 && !awaitingServerValidation,
      errors,
      summary: keys.length > 0 ? errors[keys[0]] : null,
    };
  }, [
    form,
    endpointPreview,
    activeServerValidation,
    awaitingServerValidation,
    isAnonymous,
    trimmedApiKey,
    maxTurnsText,
    keepRecentTokensText,
  ]);

  const baseMaxTurnsStr = String(baseForm.maxTurns);
  const baseKeepRecentStr = String(baseForm.keepRecentTokens ?? 16384);
  const hasCredentialChange = form.mode === 'live'
    && !isAnonymous
    && (Boolean(trimmedApiKey) || clearApiKey);
  const dirty = useMemo(() => (
    JSON.stringify(form) !== JSON.stringify(baseForm)
    || maxTurnsText.trim() !== baseMaxTurnsStr
    || keepRecentTokensText.trim() !== baseKeepRecentStr
    || hasCredentialChange
  ), [form, baseForm, maxTurnsText, baseMaxTurnsStr, keepRecentTokensText, baseKeepRecentStr, hasCredentialChange]);

  function clearUnsavedCredential(submittedRev?: number, submittedScope?: string): void {
    if (configExtras.clearUnsavedCredential) {
      configExtras.clearUnsavedCredential(submittedRev, submittedScope);
      return;
    }
    if (submittedRev !== undefined && localCredRevRef.current !== submittedRev) return;
    if (submittedScope !== undefined && localCredScopeRef.current && localCredScopeRef.current !== submittedScope) {
      return;
    }
    localCredRevRef.current += 1;
    localCredScopeRef.current = '';
    setLocalApiKey('');
    setLocalClearApiKey(false);
  }

  function setApiKeyValue(value: string): void {
    configRevisionRef.current += 1;
    setTestResult(null);
    if (configExtras.updateApiKeyDraft) {
      configExtras.updateApiKeyDraft(value, currentScopeKey);
      return;
    }
    localCredRevRef.current += 1;
    localCredScopeRef.current = currentScopeKey;
    setLocalApiKey(value);
    setLocalClearApiKey(false);
  }

  function setClearApiKeyValue(checked: boolean): void {
    configRevisionRef.current += 1;
    setTestResult(null);
    if (configExtras.updateClearApiKeyDraft) {
      configExtras.updateClearApiKeyDraft(checked, currentScopeKey);
      return;
    }
    localCredRevRef.current += 1;
    localCredScopeRef.current = currentScopeKey;
    setLocalClearApiKey(checked);
    if (checked) setLocalApiKey('');
  }

  function saveLastLiveDraft(draft: LiveConnectionDraft | null): void {
    if (configExtras.setLastLiveDraft) {
      configExtras.setLastLiveDraft(draft);
      return;
    }
    localLiveDraftRef.current = draft;
  }

  function readLastLiveDraft(): LiveConnectionDraft | null {
    return configExtras.lastLiveDraft ?? localLiveDraftRef.current;
  }

  function update<K extends keyof ConfigUpdate>(key: K, value: ConfigUpdate[K]): void {
    const current = formRef.current;
    const next: ConfigUpdate = { ...current, [key]: value };
    if (shouldClearUnsavedApiKey(current, next)) {
      clearUnsavedCredential();
    }
    configRevisionRef.current += 1;
    updateSettingsDraft({ [key]: value } as Partial<Omit<ConfigUpdate, 'apiKey'>>);
    setTestResult(null);
  }

  function changeAuthMode(nextAuthMode: AuthenticationMode): void {
    if (nextAuthMode === authMode) return;
    clearUnsavedCredential();
    configRevisionRef.current += 1;
    updateSettingsDraft({ authenticationMode: nextAuthMode });
    setTestResult(null);
  }

  function changeApi(nextApi: ConfigApi): void {
    const current = formRef.current;
    if (nextApi === current.api) return;
    const patch = buildProtocolTransitionPatch(current, nextApi);
    // Leaving the anonymous Ollama preset for another built-in provider restores API_KEY mode.
    const nextPatch: Partial<Omit<ConfigUpdate, 'apiKey'>> =
      current.provider.trim().toLowerCase() === 'ollama'
      && patch.provider
      && patch.provider.toLowerCase() !== 'ollama'
        ? { ...patch, authenticationMode: 'API_KEY' }
        : patch;
    const next: ConfigUpdate = { ...current, ...nextPatch };
    if (shouldClearUnsavedApiKey(current, next)) {
      clearUnsavedCredential();
    }
    configRevisionRef.current += 1;
    updateSettingsDraft(nextPatch);
    setTestResult(null);
  }

  function applyPreset(preset: ProviderPreset): void {
    const current = formRef.current;
    const patch: Partial<Omit<ConfigUpdate, 'apiKey'>> = {
      mode: 'live',
      provider: preset.provider,
      api: preset.api,
      model: preset.model,
      endpoint: preset.endpoint,
      authenticationMode: preset.authenticationMode,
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
      saveLastLiveDraft({
        provider: current.provider,
        api: current.api,
        model: current.model,
        endpoint: current.endpoint,
        authenticationMode: normalizeAuthenticationMode(current.authenticationMode),
      });
      patch = { mode: 'demo' };
      clearUnsavedCredential();
    } else {
      // Restore priority: controller lastLiveDraft -> non-demo current -> live baseForm -> DEFAULT_FORM.
      const fallbackLive: LiveConnectionDraft = readLastLiveDraft()
        ?? (current.mode !== 'demo' ? {
          provider: current.provider,
          api: current.api,
          model: current.model,
          endpoint: current.endpoint,
          authenticationMode: normalizeAuthenticationMode(current.authenticationMode),
        } : baseForm.mode === 'live' ? {
          provider: baseForm.provider,
          api: baseForm.api,
          model: baseForm.model,
          endpoint: baseForm.endpoint,
          authenticationMode: normalizeAuthenticationMode(baseForm.authenticationMode),
        } : {
          provider: DEFAULT_FORM.provider,
          api: DEFAULT_FORM.api,
          model: DEFAULT_FORM.model,
          endpoint: DEFAULT_FORM.endpoint,
          authenticationMode: DEFAULT_FORM.authenticationMode,
        });
      patch = { mode: 'live', ...fallbackLive };
      const next: ConfigUpdate = { ...current, ...patch };
      if (shouldClearUnsavedApiKey(current, next)) {
        clearUnsavedCredential();
      }
    }
    configRevisionRef.current += 1;
    updateSettingsDraft(patch);
    setTestResult(null);
  }

  function handleMaxTurnsChange(raw: string): void {
    setMaxTurnsText(raw);
    const parsed = parseStrictInteger(raw);
    if (parsed !== null && parsed >= MIN_MAX_TURNS && parsed <= MAX_MAX_TURNS) {
      update('maxTurns', parsed);
    } else {
      configRevisionRef.current += 1;
      setTestResult(null);
    }
  }

  function handleKeepRecentTokensChange(raw: string): void {
    setKeepRecentTokensText(raw);
    const parsed = parseStrictInteger(raw);
    if (
      parsed !== null
      && parsed >= MIN_KEEP_RECENT_TOKENS
      && parsed <= MAX_KEEP_RECENT_TOKENS
    ) {
      update('keepRecentTokens', parsed);
    } else {
      configRevisionRef.current += 1;
      setTestResult(null);
    }
  }

  function handleDiscardDraft(): void {
    clearUnsavedCredential();
    saveLastLiveDraft(null);
    configRevisionRef.current += 1;
    resetSettingsDraft();
    setMaxTurnsText(String(baseForm.maxTurns));
    setKeepRecentTokensText(String(baseForm.keepRecentTokens ?? 16384));
    setServerValidationState(null);
    setTestResult(null);
  }

  async function handleSave(): Promise<void> {
    if (saving || !dirty || !formValidation.canSave) return;
    const submittedDraftRevision = settingsDraft.revision;
    const submittedScopeKey = currentScopeKey;
    const latestCredential = configExtras.credentialDraft
      ? readScopedCredentialDraft(configExtras.credentialDraft, submittedScopeKey)
      : scopedCredential;
    const safeApiKey = latestCredential.matches ? latestCredential.apiKey.trim() : '';
    const safeClearApiKey = latestCredential.matches ? latestCredential.clearApiKey : false;
    const submittedCredentialRevision = latestCredential.matches ? latestCredential.revision : undefined;
    const payload: ConfigUpdate = {
      ...form,
      provider: form.provider.trim(),
      model: form.model.trim(),
      endpoint: form.endpoint.trim(),
      authenticationMode: authMode,
      maxTurns: parseStrictInteger(maxTurnsText) ?? form.maxTurns,
      keepRecentTokens: parseStrictInteger(keepRecentTokensText) ?? (form.keepRecentTokens ?? 16384),
      ...(form.mode === 'live' && !isAnonymous && safeApiKey ? { apiKey: safeApiKey } : {}),
      ...(form.mode === 'live' && !isAnonymous && safeClearApiKey ? { clearApiKey: true } : {}),
    };
    const controllerOwnsSaving = configExtras.saving !== undefined;
    if (!controllerOwnsSaving) setLocalSaving(true);
    const success = await saveConfigWithGuards(
      payload,
      submittedDraftRevision,
      submittedCredentialRevision,
      submittedScopeKey,
    );
    // Fallback cleanup only when using local refs; useConfigController owns guarded settlement.
    if (success && !configExtras.clearUnsavedCredential) {
      clearUnsavedCredential(submittedCredentialRevision, submittedScopeKey);
    }
    if (!controllerOwnsSaving) setLocalSaving(false);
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
          <Button type="button" variant="secondary" size="sm" className="mt-4" onClick={() => void refreshConfig()}><RefreshCw className="h-3.5 w-3.5" />重新加载</Button>
        </div>
      </div>
    );
  }

  const showDestinationWarning = credentialDestinationChanged && config.hasApiKey && !isAnonymous;
  const showManualClearOption = config.apiKeySource === 'manual' && !credentialDestinationChanged && !isAnonymous;
  const apiKeyPlaceholder = credentialDestinationChanged && config.hasApiKey
    ? '目标已变更，请输入新目标的 API Key'
    : config.hasApiKey
      ? '留空则保持服务端已有 Key'
      : '输入新的 API Key';
  const profileHint = profiles.length > 0
    ? `保存后会与内置角色指令组合生效，对全部 ${profiles.length} 个对话或子任务 Profile 均有效。`
    : '保存后会与内置角色指令组合生效，对所有对话和子任务 Profile 均有效。';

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
            <span className="text-[10px] text-faint">{dirty ? '有未保存修改' : '与服务端已同步'}</span>
          </div>

          {form.mode === 'live' ? (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <h4 className="text-[11px] font-medium text-muted">快捷预设</h4>
                  <span className="text-[9px] text-faint">填入表单，保存后生效</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PROVIDER_PRESETS.map((preset) => {
                    const active = presetMatchesForm(preset, form, normalizeEffectiveEndpoint);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset)}
                        aria-pressed={active}
                        className={cn(
                          'rounded-full border px-2.5 py-1 text-[10px] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                          active
                            ? 'border-accent/30 bg-accent/[0.08] font-medium text-accent'
                            : 'border-line bg-surface/60 text-muted hover:border-accent/20 hover:text-ink',
                        )}
                      >
                        {preset.label}
                        {preset.authenticationMode === 'ANONYMOUS' && (
                          <span className="ml-1 opacity-75">免鉴权</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="block">
                <span className={labelClass}>服务商（Provider）</span>
                <input
                  value={form.provider}
                  onChange={(event) => update('provider', event.target.value)}
                  className={cn(inputClass, 'font-mono', formValidation.errors.provider && inputErrorClass)}
                  aria-invalid={Boolean(formValidation.errors.provider)}
                  autoCapitalize="none"
                  spellCheck={false}
                />
                {formValidation.errors.provider && (
                  <span className="mt-1 block text-[10px] leading-4 text-danger" role="alert">
                    {formValidation.errors.provider}
                  </span>
                )}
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
                <span className={labelClass}>模型名称（Model）</span>
                <input
                  value={form.model}
                  onChange={(event) => update('model', event.target.value)}
                  className={cn(inputClass, 'font-mono', formValidation.errors.model && inputErrorClass)}
                  aria-invalid={Boolean(formValidation.errors.model)}
                  placeholder={placeholders.model}
                  autoCapitalize="none"
                  spellCheck={false}
                />
                {formValidation.errors.model && (
                  <span className="mt-1 block text-[10px] leading-4 text-danger" role="alert">
                    {formValidation.errors.model}
                  </span>
                )}
              </label>

              <label className="block">
                <span className={labelClass}>服务地址（Base URL / Endpoint）</span>
                <input
                  value={form.endpoint}
                  onChange={(event) => update('endpoint', event.target.value)}
                  className={cn(inputClass, 'font-mono text-[11px]', formValidation.errors.endpoint && inputErrorClass)}
                  aria-invalid={Boolean(formValidation.errors.endpoint)}
                  placeholder={placeholders.endpoint}
                  inputMode="url"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                {formValidation.errors.endpoint ? (
                  <span className="mt-1.5 block break-words font-mono text-[10px] leading-4 text-danger" role="alert">
                    {formValidation.errors.endpoint}
                  </span>
                ) : endpointPreview.ok ? (
                  <span className="mt-1.5 block break-all font-mono text-[10px] leading-4 text-faint">
                    将请求：{activeServerValidation?.valid && activeServerValidation.resolvedEndpoint
                      ? activeServerValidation.resolvedEndpoint
                      : endpointPreview.url}
                    {validating && <span className="ml-1.5 text-muted">· 正在向服务端校验…</span>}
                    {!validating && activeServerValidation?.valid && (
                      <span className="ml-1.5 text-success">· 已通过服务端校验</span>
                    )}
                  </span>
                ) : null}
                {placeholders.note && (
                  <span className="mt-1 block text-[10px] leading-4 text-faint">{placeholders.note}</span>
                )}
                <span className="mt-1 block text-[10px] leading-4 text-faint">可填写服务根地址、版本化 Base URL 或完整协议端点，服务端会按所选协议自动补全。</span>
              </label>

              <section className="space-y-3 border-t border-line/70 pt-4">
                <h4 className="text-[11px] font-semibold text-ink">身份验证</h4>
                <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-line bg-subtle/50 p-1" role="group" aria-label="身份验证方式">
                  <button
                    type="button"
                    aria-pressed={!isAnonymous}
                    onClick={() => changeAuthMode('API_KEY')}
                    className={cn(
                      'flex h-8 items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                      !isAnonymous ? 'bg-surface text-ink shadow-sm' : 'text-muted hover:text-ink',
                    )}
                  >
                    <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                    API Key 认证
                  </button>
                  <button
                    type="button"
                    aria-pressed={isAnonymous}
                    onClick={() => changeAuthMode('ANONYMOUS')}
                    className={cn(
                      'flex h-8 items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                      isAnonymous ? 'bg-surface text-ink shadow-sm' : 'text-muted hover:text-ink',
                    )}
                  >
                    <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                    无需认证
                  </button>
                </div>

                {isAnonymous ? (
                  <div className="flex items-start gap-2 rounded-xl border border-line/80 bg-surface/60 px-3 py-2.5 text-[10px] leading-4 text-muted">
                    <ShieldOff className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                    <div>
                      <p className="font-medium text-ink">本地免鉴权模式</p>
                      <p className="mt-0.5 text-faint">适用于 Ollama、vLLM、LM Studio 等无需 API Key 的本地或内网服务，请求不会携带鉴权头。</p>
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className={labelClass} htmlFor="agent-api-key">API Key</label>
                    <div className="relative">
                      <KeyRound className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
                      <input
                        id="agent-api-key"
                        type={showApiKey ? 'text' : 'password'}
                        value={apiKey}
                        onChange={(event) => setApiKeyValue(event.target.value)}
                        className={cn(inputClass, 'pl-9 pr-10 font-mono', formValidation.errors.apiKey && inputErrorClass)}
                        aria-invalid={Boolean(formValidation.errors.apiKey)}
                        placeholder={apiKeyPlaceholder}
                        autoComplete="new-password"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        onClick={() => setShowApiKey((current) => !current)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-faint hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                      >
                        {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                    {formValidation.errors.apiKey && (
                      <span className="mt-1 block text-[10px] leading-4 text-danger" role="alert">
                        {formValidation.errors.apiKey}
                      </span>
                    )}
                    <div className="mt-2 rounded-lg bg-subtle/70 px-2.5 py-2 font-mono text-[10px] leading-4 text-faint">
                      <div className="font-sans text-[10px] font-medium text-muted">
                        {dirty ? '当前已保存凭据' : '已保存凭据'}
                      </div>
                      <div className="mt-1">来源 · {formatApiKeySource(config.apiKeySource, config.hasApiKey)}</div>
                      <div className="mt-0.5">掩码 · {config.apiKeyMask || (config.hasApiKey ? '••••••••' : '—')}</div>
                    </div>
                    {showDestinationWarning && (
                      <p className="mt-2 rounded-lg bg-warning/10 px-2 py-1.5 text-[10px] leading-4 text-warning" role="status">
                        目标地址、协议或认证方式已变更，保存后不会复用原目标的已保存 Key。
                      </p>
                    )}
                    {showManualClearOption && (
                      <label className="mt-2 flex cursor-pointer items-center gap-2 text-[11px] text-muted">
                        <input
                          type="checkbox"
                          checked={clearApiKey}
                          onChange={(event) => setClearApiKeyValue(event.target.checked)}
                          className="h-3.5 w-3.5 rounded border-line accent-[rgb(var(--accent))]"
                        />
                        清除手动配置的密钥，保留环境配置
                      </label>
                    )}
                    <p className="mt-2 flex items-start gap-1.5 text-[10px] leading-4 text-faint">
                      <ShieldCheck className="mt-0.5 h-3 w-3 shrink-0" />
                      API Key 仅随本次保存请求发送，绝不写入 localStorage。
                    </p>
                  </div>
                )}
              </section>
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

          {testResult && (
            <div
              ref={testResultRef}
              className={cn('animate-fade-slide rounded-xl border bg-surface p-3', testResult.ok ? 'border-success/20' : 'border-danger/20')}
              role="status"
            >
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
          <h3 className="text-[11px] font-semibold text-ink">运行参数</h3>
          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className={labelClass}>推理强度</span>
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
              <span className={labelClass}>工具执行方式</span>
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
            <span className={labelClass}>最大轮次</span>
            <input
              type="text"
              inputMode="numeric"
              value={maxTurnsText}
              onChange={(event) => handleMaxTurnsChange(event.target.value)}
              className={cn(inputClass, 'font-mono tabular-nums', formValidation.errors.maxTurns && inputErrorClass)}
              aria-invalid={Boolean(formValidation.errors.maxTurns)}
              placeholder="1 - 100"
            />
            {formValidation.errors.maxTurns && (
              <span className="mt-1 block text-[10px] leading-4 text-danger" role="alert">
                {formValidation.errors.maxTurns}
              </span>
            )}
          </label>
          <label className="block">
            <span className={labelClass}>系统提示词</span>
            <textarea
              value={form.systemPrompt}
              onChange={(event) => update('systemPrompt', event.target.value)}
              rows={5}
              className={cn(
                'w-full resize-y rounded-xl border border-line bg-surface p-3 text-xs leading-5 text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10',
                formValidation.errors.systemPrompt && inputErrorClass,
              )}
              aria-invalid={Boolean(formValidation.errors.systemPrompt)}
              placeholder="可选：为当前模型指定角色、约束与输出风格…"
            />
            {formValidation.errors.systemPrompt && (
              <span className="mt-1 block text-[10px] leading-4 text-danger" role="alert">
                {formValidation.errors.systemPrompt}
              </span>
            )}
            <span className="mt-1 block text-[10px] leading-4 text-faint">{profileHint}</span>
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
                  type="text"
                  inputMode="numeric"
                  value={keepRecentTokensText}
                  onChange={(event) => handleKeepRecentTokensChange(event.target.value)}
                  className={cn(inputClass, 'font-mono tabular-nums', formValidation.errors.keepRecentTokens && inputErrorClass)}
                  aria-invalid={Boolean(formValidation.errors.keepRecentTokens)}
                  placeholder=">= 1"
                />
                {formValidation.errors.keepRecentTokens && (
                  <span className="mt-1 block text-[10px] leading-4 text-danger" role="alert">
                    {formValidation.errors.keepRecentTokens}
                  </span>
                )}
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

      <footer className="safe-bottom flex shrink-0 flex-wrap items-center gap-2 border-t border-line bg-sidebar/95 px-4 py-3 backdrop-blur">
        <div className="min-w-0 flex-1 text-[11px] leading-4 text-faint">
          {!formValidation.valid ? (
            <span className="flex items-center gap-1.5 text-danger" role="alert">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" />
              <span className="truncate">{formValidation.summary}</span>
            </span>
          ) : awaitingServerValidation ? (
            <span className="flex items-center gap-1.5 text-muted" role="status">
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
              正在校验连接配置…
            </span>
          ) : dirty ? (
            <span className="flex items-center gap-1.5 text-warning">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
              有未保存修改
            </span>
          ) : (
            '配置已同步'
          )}
        </div>
        <Button
          type="button"
          variant="soft"
          size="sm"
          onClick={() => void handleTest()}
          loading={testing}
          disabled={dirty || testing}
          title={dirty ? '请先保存配置后再测试连接' : '测试服务端已保存配置'}
        >
          {!testing && <Zap className="h-3.5 w-3.5" />}测试连接
        </Button>
        {dirty && (
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={handleDiscardDraft}>
            放弃
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          size="sm"
          loading={saving}
          disabled={saving || !dirty || !formValidation.canSave}
          className="min-w-[88px]"
        >
          {!saving && <Save className="h-3.5 w-3.5" />}保存配置
        </Button>
      </footer>
    </form>
  );
}
