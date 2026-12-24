import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, errorMessage, errorTitle } from '../lib/api';
import { buildCredentialScopeKey } from '../lib/credentialScope.ts';
import type {
  AgentConfig,
  AuthenticationMode,
  ConfigTestResult,
  ConfigUpdate,
  ConfigValidateRequest,
  ConfigValidateResult,
} from '../types';
import {
  normalizeAuthenticationMode,
  normalizeConfigApi,
  normalizeToolExecutionMode,
} from '../types';
import { useToast } from '../components/ui/ToastProvider';

/** Normalizes an API config payload — strict enums, safe defaults for missing fields. */
function normalizeAgentConfig(raw: AgentConfig): AgentConfig {
  return {
    ...raw,
    api: normalizeConfigApi(raw.api),
    toolExecutionMode: normalizeToolExecutionMode(raw.toolExecutionMode),
    authenticationMode: normalizeAuthenticationMode(raw.authenticationMode),
  };
}

export interface SettingsDraftState {
  /** Non-sensitive partial config edits preserved across inspector tab switches. */
  draft: Partial<Omit<ConfigUpdate, 'apiKey'>>;
  /** Monotonic edit revision incremented on every local draft change. */
  revision: number;
}

export interface LiveConnectionDraft {
  provider: ConfigUpdate['provider'];
  api: ConfigUpdate['api'];
  model: ConfigUpdate['model'];
  endpoint: ConfigUpdate['endpoint'];
  authenticationMode?: AuthenticationMode;
}

export interface CredentialDraftState {
  /** Ephemeral unsaved API key kept only in memory (never written to localStorage). */
  apiKey: string;
  clearApiKey: boolean;
  /** Monotonic edit revision incremented on every secret/clear change. */
  revision: number;
  /** Destination scope key captured when the secret/clear edit was made. */
  scopeKey: string;
}

/** Pure helper returning the empty initial credential draft state. */
export function createEmptyCredentialDraft(revision = 0): CredentialDraftState {
  return { apiKey: '', clearApiKey: false, revision, scopeKey: '' };
}

/** Pure helper recording an unsaved API key edit and bumping its revision. */
export function applyApiKeyDraftEdit(
  current: CredentialDraftState,
  apiKey: string,
  scopeKey: string,
): CredentialDraftState {
  return {
    apiKey,
    clearApiKey: false,
    revision: current.revision + 1,
    scopeKey,
  };
}

/** Pure helper recording a clear-key checkbox toggle and bumping its revision. */
export function applyClearApiKeyDraftEdit(
  current: CredentialDraftState,
  clearApiKey: boolean,
  scopeKey: string,
): CredentialDraftState {
  return {
    apiKey: clearApiKey ? '' : current.apiKey,
    clearApiKey,
    revision: current.revision + 1,
    scopeKey,
  };
}

/**
 * Pure settlement guard (P1-04): clears the in-memory credential draft only when neither
 * a newer secret edit nor a destination scope change occurred after the save started.
 */
export function settleCredentialDraft(
  current: CredentialDraftState,
  submittedCredentialRevision?: number,
  submittedScopeKey?: string,
): CredentialDraftState {
  if (
    submittedCredentialRevision !== undefined
    && current.revision !== submittedCredentialRevision
  ) {
    return current;
  }
  if (
    submittedScopeKey !== undefined
    && current.scopeKey !== ''
    && current.scopeKey !== submittedScopeKey
  ) {
    return current;
  }
  return createEmptyCredentialDraft(current.revision + 1);
}

/**
 * Pure scope gate (P1-2): exposes ephemeral secret/clear edits only when their captured
 * destination scope matches `currentScopeKey`; mismatched drafts render empty/unchecked.
 */
export function readScopedCredentialDraft(
  draft: CredentialDraftState,
  currentScopeKey: string,
): { apiKey: string; clearApiKey: boolean; revision: number | undefined; matches: boolean } {
  const matches = draft.scopeKey === currentScopeKey;
  if (!matches) {
    return { apiKey: '', clearApiKey: false, revision: undefined, matches: false };
  }
  return {
    apiKey: draft.apiKey,
    clearApiKey: draft.clearApiKey,
    revision: draft.revision,
    matches: true,
  };
}

/**
 * Pure payload sanitizer (P1-2): strips `apiKey` / `clearApiKey` whenever their owning scope
 * key does not match the submitted destination scope, preventing cross-destination leakage.
 */
export function sanitizeSavePayloadCredential(
  update: ConfigUpdate,
  submittedScopeKey: string | undefined,
  activeCredentialScopeKey: string,
): { payload: ConfigUpdate; credentialStripped: boolean } {
  const credentialIncluded = update.apiKey !== undefined || update.clearApiKey === true;
  if (!credentialIncluded) {
    return { payload: update, credentialStripped: false };
  }
  const destinationScopeKey = buildCredentialScopeKey({
    provider: update.provider,
    api: update.api,
    endpoint: update.endpoint,
    authenticationMode: update.authenticationMode,
  });
  const mismatched = (submittedScopeKey !== undefined && submittedScopeKey !== destinationScopeKey)
    || (
      submittedScopeKey === undefined
      && activeCredentialScopeKey !== ''
      && activeCredentialScopeKey !== destinationScopeKey
    );
  if (!mismatched) {
    return { payload: update, credentialStripped: false };
  }
  const copy = { ...update };
  delete copy.apiKey;
  delete copy.clearApiKey;
  return { payload: copy, credentialStripped: true };
}

/**
 * Pure settlement guard for non-sensitive settings edits: clears the draft only when no
 * newer edits occurred after `submittedRevision`.
 */
export function settleSettingsDraft(
  current: SettingsDraftState,
  submittedRevision?: number,
): SettingsDraftState {
  if (submittedRevision !== undefined && current.revision !== submittedRevision) {
    return current;
  }
  return { draft: {}, revision: current.revision + 1 };
}

/** Configuration, non-sensitive/ephemeral drafts, live draft memory, and health polling lifecycle. */
export function useConfigController() {
  const { pushToast } = useToast();
  const [config, setConfig] = useState<AgentConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configGeneration, setConfigGeneration] = useState(0);
  const [saving, setSaving] = useState(false);
  const [health, setHealth] = useState<'unknown' | 'online' | 'offline'>('unknown');
  const [settingsDraft, setSettingsDraftState] = useState<SettingsDraftState>({ draft: {}, revision: 0 });
  const [lastLiveDraft, setLastLiveDraftState] = useState<LiveConnectionDraft | null>(null);
  const [credentialDraft, setCredentialDraftState] = useState<CredentialDraftState>(() => createEmptyCredentialDraft());
  const settingsDraftRef = useRef<SettingsDraftState>(settingsDraft);
  const lastLiveDraftRef = useRef<LiveConnectionDraft | null>(lastLiveDraft);
  const credentialDraftRef = useRef<CredentialDraftState>(credentialDraft);
  const savingRef = useRef(false);
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);
  settingsDraftRef.current = settingsDraft;
  lastLiveDraftRef.current = lastLiveDraft;
  credentialDraftRef.current = credentialDraft;

  function notifyError(error: unknown): void {
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
  }

  /** Persists the last Live connection draft in memory across tab switches and drawer closes. */
  function setLastLiveDraft(draft: LiveConnectionDraft | null): void {
    lastLiveDraftRef.current = draft;
    setLastLiveDraftState(draft);
  }

  /** Merges non-sensitive settings edits and bumps revision so late save responses never clobber newer typing. */
  function updateSettingsDraft(patch: Partial<Omit<ConfigUpdate, 'apiKey'>>): number {
    const next: SettingsDraftState = {
      draft: { ...settingsDraftRef.current.draft, ...patch },
      revision: settingsDraftRef.current.revision + 1,
    };
    settingsDraftRef.current = next;
    setSettingsDraftState(next);
    return next.revision;
  }

  /** Clears the draft only when no newer edits occurred after `submittedRevision`. */
  function resetSettingsDraft(submittedRevision?: number): void {
    const next = settleSettingsDraft(settingsDraftRef.current, submittedRevision);
    if (next === settingsDraftRef.current) return;
    settingsDraftRef.current = next;
    setSettingsDraftState(next);
  }

  /** Records an ephemeral unsaved API key edit scoped to the destination key. */
  function updateApiKeyDraft(value: string, scopeKey: string): number {
    const next = applyApiKeyDraftEdit(credentialDraftRef.current, value, scopeKey);
    credentialDraftRef.current = next;
    setCredentialDraftState(next);
    return next.revision;
  }

  /** Records the clear-manual-key checkbox state scoped to the destination key. */
  function updateClearApiKeyDraft(checked: boolean, scopeKey: string): number {
    const next = applyClearApiKeyDraftEdit(credentialDraftRef.current, checked, scopeKey);
    credentialDraftRef.current = next;
    setCredentialDraftState(next);
    return next.revision;
  }

  /** Clears the unsaved credential draft only when revision and scope still match. */
  function clearUnsavedCredential(
    submittedCredentialRevision?: number,
    submittedScopeKey?: string,
  ): void {
    const next = settleCredentialDraft(
      credentialDraftRef.current,
      submittedCredentialRevision,
      submittedScopeKey,
    );
    if (next === credentialDraftRef.current) return;
    credentialDraftRef.current = next;
    setCredentialDraftState(next);
  }

  async function loadConfig(notify = false): Promise<void> {
    setConfigLoading(true);
    try {
      const result = await api.getConfig();
      if (mountedRef.current) setConfig(normalizeAgentConfig(result));
    } catch (error) {
      if (notify && mountedRef.current) notifyError(error);
    } finally {
      if (mountedRef.current) setConfigLoading(false);
    }
  }

  async function checkHealth(): Promise<void> {
    try {
      const result = await api.health();
      if (!mountedRef.current) return;
      const status = typeof result.status === 'string' ? result.status.toUpperCase() : 'UP';
      setHealth(status === 'DOWN' || status === 'OFFLINE' ? 'offline' : 'online');
    } catch {
      if (mountedRef.current) setHealth('offline');
    }
  }

  /**
   * Saves config with controller-owned `saving` lock, monotonic save sequence, scope-bound
   * credential stripping, and revision guards for BOTH non-sensitive and credential drafts.
   */
  async function saveConfig(
    update: ConfigUpdate,
    submittedDraftRevision?: number,
    submittedCredentialRevision?: number,
    submittedScopeKey?: string,
  ): Promise<boolean> {
    if (savingRef.current) return false;
    const draftRev = submittedDraftRevision ?? settingsDraftRef.current.revision;
    const credRev = submittedCredentialRevision ?? credentialDraftRef.current.revision;
    const destinationScopeKey = buildCredentialScopeKey({
      provider: update.provider,
      api: update.api,
      endpoint: update.endpoint,
      authenticationMode: update.authenticationMode,
    });
    const { payload, credentialStripped } = sanitizeSavePayloadCredential(
      update,
      submittedScopeKey,
      credentialDraftRef.current.scopeKey,
    );
    const saveSeq = saveSeqRef.current + 1;
    saveSeqRef.current = saveSeq;
    savingRef.current = true;
    setSaving(true);
    try {
      const saved = await api.updateConfig(payload);
      if (saveSeq !== saveSeqRef.current) {
        return false;
      }
      if (mountedRef.current) {
        setConfig(normalizeAgentConfig(saved));
        setConfigGeneration((gen) => gen + 1);
        resetSettingsDraft(draftRev);
        if (!credentialStripped) {
          clearUnsavedCredential(credRev, destinationScopeKey);
        }
      }
      pushToast({ variant: 'success', title: '配置已保存', description: `${saved.provider} · ${saved.model}` });
      return true;
    } catch (error) {
      if (saveSeq === saveSeqRef.current) {
        notifyError(error);
      }
      return false;
    } finally {
      if (saveSeq === saveSeqRef.current) {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  }

  /**
   * Calls `POST /api/v1/config/validate` for server-side route verification.
   * Memoized with empty deps so debounced validation effects never reset on unrelated renders.
   * Gracefully falls back to `null` on 404 or network errors without popping a toast.
   */
  const validateConfig = useCallback(async (update: ConfigValidateRequest): Promise<ConfigValidateResult | null> => {
    try {
      return await api.validateConfig(update);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 0)) {
        return null;
      }
      if (error instanceof ApiError && (error.status === 400 || error.status === 422)) {
        return {
          valid: false,
          resolvedEndpoint: null,
          normalizedOrigin: null,
          authenticationMode: normalizeAuthenticationMode(update.authenticationMode),
          error: error.message,
        };
      }
      return null;
    }
  }, []);

  /**
   * 10.5: Pure async connection probe — returns the result (or throws) WITHOUT toasting.
   * The CALLER owns toast + inline-result display under a revision guard, so a stale probe
   * that completes after the form changed can be silently discarded (no stale toast popups).
   */
  async function testConfig(): Promise<ConfigTestResult> {
    return api.testConfig();
  }

  useEffect(() => {
    mountedRef.current = true;
    void loadConfig(false);
    void checkHealth();
    const timer = window.setInterval(() => void checkHealth(), 30000);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, []);

  return {
    config,
    configLoading,
    configGeneration,
    saving,
    health,
    settingsDraft,
    updateSettingsDraft,
    resetSettingsDraft,
    lastLiveDraft,
    setLastLiveDraft,
    credentialDraft,
    updateApiKeyDraft,
    updateClearApiKeyDraft,
    clearUnsavedCredential,
    refreshConfig: loadConfig,
    saveConfig,
    validateConfig,
    testConfig,
  };
}
