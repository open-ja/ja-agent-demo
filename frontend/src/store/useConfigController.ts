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

/** Configuration and health polling have a separate lifecycle from session streaming. */
export function useConfigController() {
  const { pushToast } = useToast();
  const [config, setConfig] = useState<AgentConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [health, setHealth] = useState<'unknown' | 'online' | 'offline'>('unknown');
  const mountedRef = useRef(true);

  function notifyError(error: unknown): void {
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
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

  async function saveConfig(update: ConfigUpdate): Promise<boolean> {
    try {
      const saved = await api.updateConfig(update);
      setConfig(normalizeAgentConfig(saved));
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

  return { config, configLoading, health, refreshConfig: loadConfig, saveConfig, testConfig };
}
