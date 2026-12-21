import { useId, useState } from 'react';
import { BrainCircuit, ChevronDown } from 'lucide-react';
import { cn, truncate } from '../../lib/utils';

/** Reasoning starts collapsed but exposes a live character preview until the user chooses to expand it. */
export function ThinkingBlock({ thinking, active }: { thinking: string; active: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const preview = truncate(thinking.slice(-160), 160);

  return (
    <div className="mb-3 overflow-hidden rounded-xl border border-line/80 bg-subtle/55">
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        aria-controls={contentId}
        className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-lg', active ? 'bg-accent/10 text-accent' : 'bg-surface text-muted')}>
          <BrainCircuit className={cn('h-4 w-4', active && 'animate-soft-pulse')} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 text-xs font-medium text-muted">
            {active && <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" />}
            {active ? '正在思考' : '推理过程'}
            <span className="font-mono text-[10px] font-normal tabular-nums text-faint">{thinking.length} 字符</span>
          </span>
          {active && !expanded && preview && <span className="mt-0.5 block truncate font-mono text-[10px] leading-4 text-faint">{preview}</span>}
        </span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-faint transition-transform duration-200', expanded && 'rotate-180')} />
      </button>
      {expanded && (
        <div id={contentId} className="animate-fade-slide border-t border-line/70 px-4 py-3">
          <div className="max-h-80 overflow-y-auto whitespace-pre-wrap border-l-2 border-accent/20 pl-3 font-mono text-[12px] leading-6 text-muted">{thinking}</div>
        </div>
      )}
    </div>
  );
}
