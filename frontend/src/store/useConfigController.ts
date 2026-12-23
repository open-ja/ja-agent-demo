import { useEffect, useRef, useState } from 'react';
import { api, errorMessage, errorTitle } from '../lib/api';
import type { AgentConfig, ConfigTestResult, ConfigUpdate } from '../types';
import { normalizeConfigApi, normalizeToolExecutionMode } from '../types';
import { useToast } from '../components/ui/ToastProvider';

/** Normalizes an API config payload — strict ToolExecutionMode, safe defaults for missing fields. */
function normalizeAgentConfig(raw: AgentConfig): AgentConfig {
  return {
    ...raw,
    api: normalizeConfigApi(raw.api),
    toolExecutionMode: normalizeToolExecutionMode(raw.toolExecutionMode),
  };
}

export interface SettingsDraftState {
  /** Non-sensitive partial config edits preserved across inspector tab switches. */
  draft: Partial<Omit<ConfigUpdate, 'apiKey'>>;
  /** Monotonic edit revision incremented on every local draft change. */
  revision: number;
}

/** Configuration, non-sensitive settings draft, and health polling lifecycle. */
export function useConfigController() {
  const { pushToast } = useToast();
  const [config, setConfig] = useState<AgentConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [health, setHealth] = useState<'unknown' | 'online' | 'offline'>('unknown');
  const [settingsDraft, setSettingsDraftState] = useState<SettingsDraftState>({ draft: {}, revision: 0 });
  const settingsDraftRef = useRef<SettingsDraftState>(settingsDraft);
  const mountedRef = useRef(true);
  settingsDraftRef.current = settingsDraft;

  function notifyError(error: unknown): void {
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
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
    if (submittedRevision !== undefined && settingsDraftRef.current.revision !== submittedRevision) {
      return;
    }
    const next: SettingsDraftState = { draft: {}, revision: settingsDraftRef.current.revision + 1 };
    settingsDraftRef.current = next;
    setSettingsDraftState(next);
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

  async function saveConfig(update: ConfigUpdate, submittedDraftRevision?: number): Promise<boolean> {
    const draftRev = submittedDraftRevision ?? settingsDraftRef.current.revision;
    try {
      const saved = await api.updateConfig(update);
      if (mountedRef.current) {
        setConfig(normalizeAgentConfig(saved));
        resetSettingsDraft(draftRev);
      }
      pushToast({ variant: 'success', title: '配置已保存', description: `${saved.provider} · ${saved.model}` });
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    }
  }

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
    health,
    settingsDraft,
    updateSettingsDraft,
    resetSettingsDraft,
    refreshConfig: loadConfig,
    saveConfig,
    testConfig,
  };
}
