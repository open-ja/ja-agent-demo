import { useEffect, useId, useRef, useState } from 'react';
import { Gauge, TriangleAlert, X } from 'lucide-react';
import type { RunBudgetView } from '../../types';
import {
  formatBudgetCost,
  formatBudgetRatio,
  formatBudgetTokens,
  formatElapsedTime,
  remainingBudget,
  runBudgetSummaryText,
  runBudgetTone,
} from '../../lib/runBudget';
import { cn } from '../../lib/utils';

export interface RunBudgetIndicatorProps {
  budget: RunBudgetView | null;
  placement?: 'header' | 'composer';
  className?: string;
}

const TONE_STYLES = {
  accent: {
    pill: 'border-line/80 bg-subtle/60 text-muted hover:border-accent/25 hover:text-ink',
    pillOpen: 'border-accent/35 bg-accent/[0.08] text-accent',
    bar: 'bg-accent',
    text: 'text-accent',
  },
  warning: {
    pill: 'border-warning/30 bg-warning/[0.07] text-warning hover:bg-warning/[0.12]',
    pillOpen: 'border-warning/45 bg-warning/[0.14] text-warning',
    bar: 'bg-warning',
    text: 'text-warning',
  },
  danger: {
    pill: 'border-danger/30 bg-danger/[0.07] text-danger hover:bg-danger/[0.12]',
    pillOpen: 'border-danger/45 bg-danger/[0.14] text-danger',
    bar: 'bg-danger',
    text: 'text-danger',
  },
} as const;

interface BudgetRowProps {
  label: string;
  usedText: string;
  limitText: string;
  remainingText: string | null;
  ratio: number | null;
  barClass: string;
}

function BudgetRow({ label, usedText, limitText, remainingText, ratio, barClass }: BudgetRowProps) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="text-muted">{label}</span>
        <span className="font-mono tabular-nums text-ink">
          {usedText}
          <span className="text-faint"> / {limitText}</span>
        </span>
      </div>
      {ratio !== null && (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle" aria-hidden="true">
          <div
            className={cn('h-full rounded-full transition-[width] duration-300', barClass)}
            style={{ width: `${Math.round(ratio * 100)}%` }}
          />
        </div>
      )}
      {remainingText && <p className="text-right font-mono text-[10px] tabular-nums text-faint">剩余 {remainingText}</p>}
    </div>
  );
}

/**
 * Single-line per-run resource budget indicator with clickable breakdown popover.
 * Strictly separate from `ContextBudgetMeter` (tracks model/tool calls, tokens, wall time, and cost).
 *
 * @author kongweiguang
 */
export function RunBudgetIndicator({ budget, placement = 'header', className }: RunBudgetIndicatorProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: Event): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handleOutside, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutside, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (!budget) return null;

  const tone = runBudgetTone(budget);
  const styles = TONE_STYLES[tone];
  const summary = runBudgetSummaryText(budget);

  const remainModel = remainingBudget(budget.usedModelCalls, budget.maxModelCalls);
  const remainTool = remainingBudget(budget.usedToolCalls, budget.maxToolCalls);
  const remainTokens = remainingBudget(budget.usedTotalTokens, budget.maxTotalTokens);
  const remainSeconds = remainingBudget(budget.elapsedMillis / 1_000, budget.maxWallTimeSeconds);
  const remainCost = remainingBudget(budget.estimatedCostAmount, budget.maxCostAmount);

  const popoverPosition = placement === 'header'
    ? 'top-full right-0 mt-2'
    : 'bottom-full right-0 mb-2';

  return (
    <div ref={rootRef} className={cn('relative inline-flex shrink-0', className)}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`运行预算：${summary}`}
        title={budget.exhausted ? '运行预算已耗尽' : '查看本次运行的调用、Token、耗时与费用预算'}
        className={cn(
          'inline-flex h-8 max-w-[220px] items-center gap-1.5 rounded-xl border px-2.5 font-mono text-[11px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
          open ? styles.pillOpen : styles.pill,
        )}
      >
        <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{summary}</span>
      </button>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="运行预算详情"
          className={cn(
            'absolute z-50 w-[min(320px,calc(100vw-2rem))] animate-fade-slide rounded-2xl border border-line bg-surface p-4 shadow-float',
            popoverPosition,
          )}
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5">
                <h3 className="text-xs font-semibold text-ink">运行预算</h3>
                {budget.exhausted && (
                  <span className="rounded-md bg-danger/10 px-1.5 py-0.5 text-[10px] font-semibold text-danger">
                    已耗尽
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[10px] text-faint">单次 Run 资源配额（独立于上下文窗口占比）</p>
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              aria-label="关闭运行预算面板"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mt-3.5 space-y-3">
            <BudgetRow
              label="模型调用"
              usedText={`${budget.usedModelCalls} 次`}
              limitText={budget.maxModelCalls ? `${budget.maxModelCalls} 次` : '不限'}
              remainingText={remainModel !== null ? `${remainModel} 次` : null}
              ratio={formatBudgetRatio(budget.usedModelCalls, budget.maxModelCalls)}
              barClass={styles.bar}
            />
            <BudgetRow
              label="工具调用"
              usedText={`${budget.usedToolCalls} 次`}
              limitText={budget.maxToolCalls ? `${budget.maxToolCalls} 次` : '不限'}
              remainingText={remainTool !== null ? `${remainTool} 次` : null}
              ratio={formatBudgetRatio(budget.usedToolCalls, budget.maxToolCalls)}
              barClass={styles.bar}
            />
            <BudgetRow
              label="总 Token"
              usedText={formatBudgetTokens(budget.usedTotalTokens)}
              limitText={budget.maxTotalTokens ? formatBudgetTokens(budget.maxTotalTokens) : '不限'}
              remainingText={remainTokens !== null ? formatBudgetTokens(remainTokens) : null}
              ratio={formatBudgetRatio(budget.usedTotalTokens, budget.maxTotalTokens)}
              barClass={styles.bar}
            />
            <BudgetRow
              label="运行时长"
              usedText={formatElapsedTime(budget.elapsedMillis)}
              limitText={budget.maxWallTimeSeconds ? `${budget.maxWallTimeSeconds}s` : '不限'}
              remainingText={remainSeconds !== null ? formatElapsedTime(remainSeconds * 1_000) : null}
              ratio={formatBudgetRatio(budget.elapsedMillis / 1_000, budget.maxWallTimeSeconds)}
              barClass={styles.bar}
            />
            <BudgetRow
              label="预估费用"
              usedText={budget.estimatedCostAmount !== null
                ? `${budget.unknownUsagePresent ? '≥' : ''}${formatBudgetCost(budget.estimatedCostAmount, budget.estimatedCostCurrency)}`
                : '—'}
              limitText={budget.maxCostAmount !== null
                ? formatBudgetCost(budget.maxCostAmount, budget.maxCostCurrency ?? budget.estimatedCostCurrency)
                : '不限'}
              remainingText={remainCost !== null
                ? formatBudgetCost(remainCost, budget.maxCostCurrency ?? budget.estimatedCostCurrency)
                : null}
              ratio={formatBudgetRatio(budget.estimatedCostAmount, budget.maxCostAmount)}
              barClass={styles.bar}
            />
          </div>

          <div className="mt-3 flex items-center justify-between border-t border-line/70 pt-2.5 font-mono text-[10px] tabular-nums text-faint">
            <span>输入 {formatBudgetTokens(budget.usedInputTokens)}</span>
            {typeof budget.turnCount === 'number' && Number.isFinite(budget.turnCount) && (
              <span>轮次 {budget.turnCount}</span>
            )}
            <span>输出 {formatBudgetTokens(budget.usedOutputTokens)}</span>
          </div>

          {budget.unknownUsagePresent && (
            <div className="mt-2.5 flex items-start gap-1.5 rounded-xl bg-warning/[0.08] px-2.5 py-2 text-[10px] leading-4 text-warning">
              <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
              <span>部分模型调用未返回真实计量，总 Token 与费用为下界估算。</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
