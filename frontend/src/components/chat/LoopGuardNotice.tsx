import { ShieldAlert } from 'lucide-react';
import type { LoopGuardNotice as LoopGuardNoticeData } from '../../types';
import { cn } from '../../lib/utils';

export interface LoopGuardNoticeProps {
  notice: LoopGuardNoticeData;
  className?: string;
}

/**
 * Calm inline notice rendered once on the turn that triggered Ja 1.0.0 LoopGuard.
 * Completely hidden when the run is healthy so normal conversations stay quiet.
 *
 * @author kongweiguang
 */
export function LoopGuardNotice({ notice, className }: LoopGuardNoticeProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'my-2 flex animate-fade-slide items-start gap-2.5 rounded-xl border border-warning/25 bg-warning/[0.06] px-3 py-2.5 text-xs leading-5',
        className,
      )}
    >
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-warning">循环保护介入</span>
          <span className="rounded bg-surface/80 px-1.5 py-0.5 font-mono text-[10px] text-muted">
            Turn {notice.turnIndex + 1}
          </span>
          {notice.kind && (
            <span className="rounded bg-warning/10 px-1.5 py-0.5 font-mono text-[10px] text-warning">
              {notice.kind}
            </span>
          )}
        </div>
        {notice.reason && <p className="mt-1 text-[11px] leading-5 text-ink">{notice.reason}</p>}
        {notice.action && (
          <p className="mt-0.5 text-[11px] leading-4 text-muted">
            处置动作：<span className="font-medium text-ink">{notice.action}</span>
          </p>
        )}
      </div>
    </div>
  );
}
