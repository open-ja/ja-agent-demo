import type { ReactNode } from 'react';
import { cn } from '../../lib/utils';

export type MetricTone = 'accent' | 'success' | 'warning' | 'danger' | 'cyan' | 'neutral';

interface MetricValueProps {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  /** Semantic accent dot keeps related metrics scannable without adding decorative chrome. */
  tone?: MetricTone;
  title?: string;
  className?: string;
}

const toneDot: Record<MetricTone, string> = {
  accent: 'bg-accent',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  cyan: 'bg-cyan',
  neutral: 'bg-faint',
};

/** Compact stat tile shared by every MetricsPanel section to keep labels, values and units aligned. */
export function MetricValue({ label, value, sub, tone = 'accent', title, className }: MetricValueProps) {
  return (
    <div className={cn('min-w-0 rounded-xl border border-line/75 bg-surface/70 px-3 py-2.5', className)} title={title}>
      <div className="flex min-w-0 items-center gap-1.5">
        <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', toneDot[tone])} aria-hidden="true" />
        <span className="truncate text-[10px] font-medium leading-none text-muted">{label}</span>
      </div>
      <div className="mt-1.5 flex min-w-0 items-baseline gap-1.5">
        <span className="truncate font-mono text-[17px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-ink">{value}</span>
        {sub ? <span className="min-w-0 truncate text-[9px] leading-none text-faint">{sub}</span> : null}
      </div>
    </div>
  );
}
