import { useId, useState } from 'react';
import { Archive, ArrowRight, ChevronDown } from 'lucide-react';
import type { Compaction } from '../../types';
import { cn } from '../../lib/utils';
import { MarkdownView } from './MarkdownView';

/** Compaction is a visible history boundary, with token accounting separated from the collapsible summary. */
export function CompactionCard({ compaction }: { compaction: Compaction }) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  return (
    <div className="my-6">
      <div className="flex items-center gap-3" aria-hidden="true">
        <div className="h-px flex-1 bg-line" />
        <Archive className="h-4 w-4 text-faint" />
        <div className="h-px flex-1 bg-line" />
      </div>
      <div className="mx-auto -mt-3 max-w-2xl rounded-xl border border-line/80 bg-subtle/60 px-4 py-3">
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          aria-expanded={expanded}
          aria-controls={contentId}
          className="flex w-full items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold text-ink">上下文已压缩</span>
            <span className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] tabular-nums text-faint">
              <span>{compaction.tokensBefore.toLocaleString()} tokens</span>
              <ArrowRight className="h-3 w-3" />
              <span className="text-accent">{compaction.tokensAfter.toLocaleString()} tokens</span>
            </span>
          </span>
          <span className="text-[11px] text-muted">{expanded ? '收起摘要' : '查看摘要'}</span>
          <ChevronDown className={cn('h-4 w-4 text-faint transition-transform', expanded && 'rotate-180')} />
        </button>
        {expanded && (
          <div id={contentId} className="animate-fade-slide border-t border-line/70 pt-3">
            <MarkdownView content={compaction.summary} className="text-[13px]" />
            {compaction.firstKeptEntryId && <p className="mt-3 truncate font-mono text-[10px] text-faint">保留起点 · {compaction.firstKeptEntryId}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
