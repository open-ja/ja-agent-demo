import { useEffect, useId, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Clock3,
  LoaderCircle,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ToolCall, ToolCallStatus } from '../../types';
import { cn, prettyValue, truncate } from '../../lib/utils';

const statusLabels: Record<ToolCallStatus, string> = {
  preparing: '准备调用',
  pending: '等待执行',
  running: '执行中',
  success: '已完成',
  error: '执行失败',
};

const statusStyles: Record<ToolCallStatus, string> = {
  preparing: 'bg-warning/10 text-warning',
  pending: 'bg-subtle text-muted',
  running: 'bg-accent/10 text-accent',
  success: 'bg-success/10 text-success',
  error: 'bg-danger/10 text-danger',
};

/** Tool arguments, live progress, outcome and measured duration share one stable collapsible card. */
export function ToolCallCard({ call }: { call: ToolCall }) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const contentId = useId();
  const status: ToolCallStatus = call.status ?? (call.isError ? 'error' : call.result !== undefined ? 'success' : 'pending');
  const running = status === 'running';
  const duration = call.durationMillis ?? (call.startedAt ? Math.max(0, now - call.startedAt) : undefined);
  const StatusIcon = status === 'success' ? CheckCircle2 : status === 'error' ? XCircle : status === 'running' ? LoaderCircle : status === 'preparing' ? Sparkles : Clock3;
  const argumentsText = prettyValue(call.arguments);
  const resultText = prettyValue(call.result);

  useEffect(() => {
    if (!running || !call.startedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [running, call.startedAt]);

  return (
    <div className={cn('mb-3 overflow-hidden rounded-xl border bg-subtle/45 transition-colors', status === 'error' ? 'border-danger/25' : 'border-line/90')}>
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        aria-controls={contentId}
        className="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-subtle/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line/70 bg-surface', status === 'error' ? 'text-danger' : status === 'success' ? 'text-success' : 'text-accent')}>
          <Wrench className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono text-xs font-semibold text-ink">{call.name}</span>
            <span className={cn('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium', statusStyles[status])} role="status">
              <StatusIcon className={cn('h-3 w-3', running && 'animate-spin', status === 'preparing' && 'animate-soft-pulse')} />
              {statusLabels[status]}
            </span>
            {duration !== undefined && <span className="font-mono text-[10px] tabular-nums text-faint">{duration} ms</span>}
          </span>
          <span className="mt-1 block truncate text-[11px] leading-4 text-faint" title={call.progress}>
            {call.progress ? truncate(call.progress, 120) : running ? '正在执行，进度更新会显示在这里…' : status === 'preparing' ? '正在接收工具参数…' : '点击查看输入与执行结果'}
          </span>
        </span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-faint transition-transform duration-200', expanded && 'rotate-180')} />
      </button>
      {expanded && (
        <div id={contentId} className={cn('grid animate-fade-slide gap-3 border-t border-line/70 p-3', argumentsText && resultText && 'md:grid-cols-2')}>
          <section className="min-w-0">
            <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">输入参数 · JSON</h4>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-surface p-3 font-mono text-[11px] leading-5 text-muted">{argumentsText || (status === 'preparing' ? '正在接收参数…' : '无参数')}</pre>
          </section>
          {(resultText || call.progress || status === 'error') && (
            <section className="min-w-0">
              <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">执行结果</h4>
              <pre className={cn('max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-surface p-3 font-mono text-[11px] leading-5', status === 'error' ? 'border-danger/20 text-danger' : 'border-line/70 text-muted')}>{resultText || call.progress || '工具未返回详细结果'}</pre>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
