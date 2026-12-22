import { useId, useState } from 'react';
import { Archive, ArrowRight, ChevronDown, LocateFixed } from 'lucide-react';
import type { Compaction } from '../../types';
import {
  compactionSavedPercent,
  compactionStrategyLabel,
  compactionTriggerLabel,
  formatCompactionDuration,
  formatTokensCompact,
} from '../../lib/contextBudget';
import { cn } from '../../lib/utils';
import { MarkdownView } from './MarkdownView';

interface CompactionCardProps {
  compaction: Compaction;
  /** Jumps smoothly to the first retained entry ID in the active conversation window. */
  onJumpToEntry?: (entryId: string) => void;
}

/**
 * Compaction is rendered as a crisp, non-overlapping history boundary showing trigger/strategy
 * provenance, token savings, message counts, and an expandable summary with jump-to-boundary.
 *
 * @author kongweiguang
 */
export function CompactionCard({ compaction, onJumpToEntry }: CompactionCardProps) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const savedPct = compactionSavedPercent(compaction.tokensBefore, compaction.tokensAfter);
  const durationLabel = formatCompactionDuration(compaction.durationMillis);
  const hasCounts = typeof compaction.removedMessages === 'number' || typeof compaction.retainedMessages === 'number';
  const triggerLabel = compactionTriggerLabel(compaction.trigger);
  const strategyLabel = compactionStrategyLabel(compaction.strategy);

  return (
    <div className="my-5">
      <div className="mb-2.5 flex items-center gap-3" aria-hidden="true">
        <div className="h-px flex-1 bg-line" />
        <span className="flex h-6 w-6 items-center justify-center rounded-full border border-line bg-surface text-faint">
          <Archive className="h-3.5 w-3.5" />
        </span>
        <div className="h-px flex-1 bg-line" />
      </div>
      <div className="mx-auto max-w-2xl rounded-xl border border-line/80 bg-subtle/60 px-4 py-3">
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          aria-expanded={expanded}
          aria-controls={contentId}
          className="flex w-full items-start gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-ink">上下文已压缩</span>
              <span className="rounded-md border border-line/80 bg-surface px-1.5 py-0.5 text-[10px] font-medium text-muted">
                {triggerLabel}
              </span>
              <span className="rounded-md border border-line/80 bg-surface px-1.5 py-0.5 text-[10px] font-medium text-faint">
                {strategyLabel}
              </span>
              {compaction.splitTurn && (
                <span className="rounded-md border border-warning/25 bg-warning/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-warning">
                  单轮切分
                </span>
              )}
            </span>
            <span
              className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px] tabular-nums text-muted"
              title={`${compaction.tokensBefore.toLocaleString()} → ${compaction.tokensAfter.toLocaleString()} tokens`}
            >
              <span className="inline-flex items-center gap-1">
                <span>{formatTokensCompact(compaction.tokensBefore)}</span>
                <ArrowRight className="h-3 w-3 text-faint" aria-hidden="true" />
                <span className="font-semibold text-accent">{formatTokensCompact(compaction.tokensAfter)}</span>
              </span>
              {savedPct > 0 && (
                <span className="rounded-full bg-success/10 px-1.5 py-0.5 font-sans text-[10px] font-semibold text-success">
                  节省 {savedPct}%
                </span>
              )}
              {hasCounts && (
                <span className="font-sans text-faint">
                  压缩 {compaction.removedMessages ?? 0} 条 · 保留 {compaction.retainedMessages ?? 0} 条
                </span>
              )}
              {durationLabel && <span className="text-faint">{durationLabel}</span>}
            </span>
          </span>
          <span className="mt-0.5 flex shrink-0 items-center gap-1 text-[11px] text-muted">
            <span>{expanded ? '收起摘要' : '查看摘要'}</span>
            <ChevronDown className={cn('h-4 w-4 text-faint transition-transform', expanded && 'rotate-180')} />
          </span>
        </button>

        {expanded && (
          <div id={contentId} className="mt-3 animate-fade-slide border-t border-line/70 pt-3">
            {compaction.customInstructions && (
              <blockquote className="mb-3 rounded-lg border-l-2 border-accent/40 bg-surface/80 px-3 py-2 text-[11px] leading-5 text-muted">
                聚焦指令：{compaction.customInstructions}
              </blockquote>
            )}
            <div className="text-[12px] leading-5 [&_h1]:mb-1.5 [&_h1]:mt-3 [&_h1]:text-[13px] [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:mt-3 [&_h2]:text-[12px] [&_h2]:font-semibold [&_h2]:text-ink first:[&_h2]:mt-0 [&_h3]:mb-1 [&_h3]:mt-2 [&_h3]:text-[11px] [&_h3]:font-semibold [&_h3]:text-muted [&_li]:my-0.5 [&_p]:my-1 [&_ul]:my-1">
              <MarkdownView content={compaction.summary} className="text-[12px]" />
            </div>
            {compaction.firstKeptEntryId && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2.5">
                <p className="min-w-0 truncate font-mono text-[10px] text-faint">
                  保留起点 · {compaction.firstKeptEntryId}
                </p>
                {onJumpToEntry && (
                  <button
                    type="button"
                    onClick={() => onJumpToEntry(compaction.firstKeptEntryId)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1 text-[10px] font-medium text-accent transition-colors hover:border-accent/30 hover:bg-accent/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <LocateFixed className="h-3 w-3" aria-hidden="true" />
                    定位保留起点
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
