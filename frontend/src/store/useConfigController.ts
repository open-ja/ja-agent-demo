import { useEffect, useRef, useState } from 'react';
import { api, errorMessage, errorTitle } from '../lib/api';
import type { AgentConfig, ConfigTestResult, ConfigUpdate } from '../types';
import { useToast } from '../components/ui/ToastProvider';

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
      if (mountedRef.current) setConfig(result);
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
      setConfig(saved);
      pushToast({ variant: 'success', title: '配置已保存', description: `${saved.provider} · ${saved.model}` });
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    }
  }

  async function testConfig(): Promise<ConfigTestResult | undefined> {
    try {
      const result = await api.testConfig();
      pushToast({
        variant: result.ok ? 'success' : 'error',
        title: result.ok ? '连接测试通过' : '连接测试失败',
        description: result.ok ? `${result.model} · ${result.latencyMs} ms` : result.error,
      });
      return result;
    } catch (error) {
      notifyError(error);
      return undefined;
    }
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
