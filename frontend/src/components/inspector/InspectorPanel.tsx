import { useId, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { Activity, Blocks, ListTree, Settings2, X } from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import { readScopedCredentialDraft } from '../../store/useConfigController';
import type { CredentialDraftState } from '../../store/useConfigController';
import { buildCredentialScopeKey } from '../../lib/credentialScope';
import type { AgentConfig, ConfigUpdate, InspectorTab } from '../../types';
import {
  normalizeAuthenticationMode,
  normalizeConfigApi,
  normalizeContextSummaryMode,
  normalizeToolExecutionMode,
} from '../../types';
import { cn } from '../../lib/utils';
import { IconButton } from '../ui/Button';
import { SessionTreePanel } from './SessionTreePanel';
import { CapabilitiesPanel } from './CapabilitiesPanel';
import { MetricsPanel } from './MetricsPanel';
import { SettingsPanel } from './SettingsPanel';

interface InspectorPanelProps {
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  onClose: () => void;
}

const tabs = [
  { id: 'tree' as const, label: '会话树', icon: ListTree },
  { id: 'capabilities' as const, label: '能力', icon: Blocks },
  { id: 'metrics' as const, label: '指标', icon: Activity },
  { id: 'settings' as const, label: '设置', icon: Settings2 },
];

/**
 * Mirrors SettingsPanel dirty detection so reverted draft fields clear the tab dot
 * and unsaved credential edits (API key / clearApiKey) light it up immediately.
 */
function hasUnsavedSettingsChanges(
  config: AgentConfig | null,
  draft: Partial<Omit<ConfigUpdate, 'apiKey'>>,
  credentialDraft: CredentialDraftState,
): boolean {
  const effectiveMode = draft.mode ?? config?.mode ?? 'live';
  const effectiveAuthMode = normalizeAuthenticationMode(draft.authenticationMode ?? config?.authenticationMode);
  const currentScopeKey = buildCredentialScopeKey({
    provider: draft.provider ?? config?.provider ?? '',
    api: draft.api ?? config?.api ?? '',
    endpoint: draft.endpoint ?? config?.endpoint ?? '',
    authenticationMode: effectiveAuthMode,
  });
  const scopedCredential = readScopedCredentialDraft(credentialDraft, currentScopeKey);
  const hasCredentialChange = effectiveMode === 'live'
    && effectiveAuthMode !== 'ANONYMOUS'
    && scopedCredential.matches
    && (Boolean(scopedCredential.apiKey.trim()) || scopedCredential.clearApiKey);
  if (hasCredentialChange) return true;
  if (!config) {
    return Object.values(draft).some((value) => value !== undefined);
  }
  const base: Partial<Record<keyof Omit<ConfigUpdate, 'apiKey'>, unknown>> = {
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
  for (const [key, rawValue] of Object.entries(draft)) {
    if (rawValue === undefined) continue;
    const typedKey = key as keyof Omit<ConfigUpdate, 'apiKey'>;
    const normalizedDraft = typedKey === 'authenticationMode'
      ? normalizeAuthenticationMode(rawValue as ConfigUpdate['authenticationMode'])
      : typedKey === 'api'
        ? normalizeConfigApi(rawValue as ConfigUpdate['api'])
        : typedKey === 'toolExecutionMode'
          ? normalizeToolExecutionMode(rawValue as ConfigUpdate['toolExecutionMode'])
          : typedKey === 'summaryMode'
            ? normalizeContextSummaryMode(rawValue as ConfigUpdate['summaryMode'])
            : typedKey === 'thinkingLevel'
              ? String(rawValue || 'medium').toLowerCase()
              : rawValue;
    const baseline = typedKey in base
      ? base[typedKey]
      : (config as unknown as Record<string, unknown>)[key];
    if (!Object.is(normalizedDraft, baseline)) return true;
  }
  return false;
}

/** Inspector keeps tab state visible inside the drawer with keyboard navigation and unsaved settings indicator. */
export function InspectorPanel({ tab, onTabChange, onClose }: InspectorPanelProps) {
  const { config, settingsDraft, credentialDraft } = useStudio();
  const hasUnsavedSettings = hasUnsavedSettingsChanges(config, settingsDraft.draft, credentialDraft);
  const tabIdPrefix = useId();
  const tabRefs = useRef<Partial<Record<InspectorTab, HTMLButtonElement | null>>>({});
  const active = tabs.find((item) => item.id === tab) ?? tabs[0];

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, currentIndex: number): void {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex].id;
    onTabChange(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

  return (
    <div className="flex h-full w-full flex-col bg-sidebar">
      <header className="flex h-[68px] shrink-0 items-center gap-3 border-b border-line/80 px-4">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/[0.08] text-accent"><active.icon className="h-[18px] w-[18px]" /></span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-ink">{active.label}</h2>
          <p className="mt-0.5 font-mono text-[9px] uppercase tracking-[0.1em] text-faint">Agent Inspector</p>
        </div>
        <IconButton label="关闭检查器" onClick={onClose}><X className="h-[18px] w-[18px]" /></IconButton>
      </header>
      <div className="flex shrink-0 gap-1 border-b border-line/70 p-2" role="tablist" aria-label="检查器视图">
        {tabs.map((item, index) => {
          const selected = tab === item.id;
          const showUnsavedDot = item.id === 'settings' && hasUnsavedSettings;
          return (
            <button
              key={item.id}
              ref={(el) => { tabRefs.current[item.id] = el; }}
              id={`${tabIdPrefix}-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${tabIdPrefix}-panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              title={showUnsavedDot ? '设置（有未保存修改）' : item.label}
              onClick={() => onTabChange(item.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className={cn(
                'relative flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                selected ? 'bg-surface text-accent shadow-sm' : 'text-muted hover:bg-surface/60 hover:text-ink',
              )}
            >
              <item.icon className="h-3.5 w-3.5" />
              <span>{item.label}</span>
              {showUnsavedDot && (
                <>
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                  <span className="sr-only">（有未保存修改）</span>
                </>
              )}
            </button>
          );
        })}
      </div>
      <div
        id={`${tabIdPrefix}-panel-${tab}`}
        className="min-h-0 flex-1"
        role="tabpanel"
        aria-labelledby={`${tabIdPrefix}-tab-${tab}`}
      >
        {tab === 'tree' && <SessionTreePanel />}
        {tab === 'capabilities' && <CapabilitiesPanel />}
        {tab === 'metrics' && <MetricsPanel visible={tab === 'metrics'} />}
        {tab === 'settings' && <SettingsPanel />}
      </div>
    </div>
  );
}
