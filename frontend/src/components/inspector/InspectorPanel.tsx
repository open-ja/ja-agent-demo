import { Activity, Blocks, ListTree, Settings2, X } from 'lucide-react';
import type { InspectorTab } from '../../types';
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

/** Inspector keeps tab state visible inside the drawer as well as in the compact chat header. */
export function InspectorPanel({ tab, onTabChange, onClose }: InspectorPanelProps) {
  const active = tabs.find((item) => item.id === tab) ?? tabs[0];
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
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => onTabChange(item.id)}
            className={cn(
              'flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              tab === item.id ? 'bg-surface text-accent shadow-sm' : 'text-muted hover:bg-surface/60 hover:text-ink',
            )}
          >
            <item.icon className="h-3.5 w-3.5" />{item.label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1" role="tabpanel">
        {tab === 'tree' && <SessionTreePanel />}
        {tab === 'capabilities' && <CapabilitiesPanel />}
        {tab === 'metrics' && <MetricsPanel visible={tab === 'metrics'} />}
        {tab === 'settings' && <SettingsPanel />}
      </div>
    </div>
  );
}
