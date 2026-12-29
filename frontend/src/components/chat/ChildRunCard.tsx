import { useEffect, useId, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  ExternalLink,
  GitBranch,
  Square,
} from 'lucide-react';
import type { ChildRun, SubRunLiveEvent } from '../../types';
import { isTerminalChildState } from '../../lib/childRuns.ts';
import { cn, copyText } from '../../lib/utils';
import { Button } from '../ui/Button';

interface ChildRunCardProps {
  child: ChildRun;
  liveEvents?: SubRunLiveEvent[];
  onOpenSession?: (childSessionId: string) => void;
  onOpenChildSession?: (child: ChildRun) => void;
  onCancel?: (childRunId: string) => Promise<boolean> | void;
  defaultExpanded?: boolean;
  className?: string;
}

type ChildStateKind = 'running' | 'waiting' | 'cancel_requested' | 'completed' | 'failed' | 'cancelled' | 'other';
type CopyState = 'idle' | 'copied' | 'error';

interface ChildStateMeta {
  kind: ChildStateKind;
  label: string;
  badgeClassName: string;
  dotClassName: string;
  pulse: boolean;
}

/** Maps every child run lifecycle state to a distinct badge tone and live indicator. */
function childStateMeta(state: string): ChildStateMeta {
  const normalized = (state ?? '').toUpperCase();
  if (normalized === 'ACCEPTED') {
    return { kind: 'running', label: '已接受', badgeClassName: 'bg-accent/10 text-accent', dotClassName: 'bg-accent', pulse: true };
  }
  if (normalized === 'RUNNING' || normalized === 'IN_PROGRESS' || normalized === 'ACTIVE') {
    return { kind: 'running', label: '正在工作', badgeClassName: 'bg-accent/10 text-accent', dotClassName: 'bg-accent', pulse: true };
  }
  if (normalized === 'PAUSED') {
    return { kind: 'waiting', label: '已暂停', badgeClassName: 'bg-warning/10 text-warning', dotClassName: 'bg-warning', pulse: false };
  }
  if (normalized === 'OUTCOME_UNKNOWN') {
    return { kind: 'failed', label: '结果未知', badgeClassName: 'bg-danger/10 text-danger', dotClassName: 'bg-danger', pulse: true };
  }
  if (normalized === 'CANCEL_REQUESTED') {
    return { kind: 'cancel_requested', label: '正在取消…', badgeClassName: 'bg-warning/10 text-warning', dotClassName: 'bg-warning', pulse: true };
  }
  if (normalized === 'PENDING_APPROVAL') {
    return { kind: 'waiting', label: '等待审批', badgeClassName: 'bg-warning/10 text-warning', dotClassName: 'bg-warning', pulse: true };
  }
  if (normalized === 'SUSPENDED' || normalized === 'WAITING') {
    return { kind: 'waiting', label: '等待人工处理', badgeClassName: 'bg-warning/10 text-warning', dotClassName: 'bg-warning', pulse: true };
  }
  if (normalized === 'COMPLETED' || normalized === 'SUCCEEDED' || normalized === 'SUCCESS') {
    return { kind: 'completed', label: '已完成', badgeClassName: 'bg-success/10 text-success', dotClassName: 'bg-success', pulse: false };
  }
  if (normalized === 'FAILED' || normalized === 'ERROR') {
    return { kind: 'failed', label: '失败', badgeClassName: 'bg-danger/10 text-danger', dotClassName: 'bg-danger', pulse: false };
  }
  if (normalized === 'CANCELLED' || normalized === 'CANCELED' || normalized === 'ABORTED') {
    return { kind: 'cancelled', label: '已取消', badgeClassName: 'bg-danger/10 text-danger', dotClassName: 'bg-danger', pulse: false };
  }
  return { kind: 'other', label: state?.trim() || '未知状态', badgeClassName: 'bg-subtle text-muted', dotClassName: 'bg-faint', pulse: false };
}

/** Formats sub-run duration compactly across millisecond, second and minute scales. */
function formatDuration(millis: number): string {
  if (!Number.isFinite(millis) || millis < 0) return '0 ms';
  if (millis < 1000) return `${Math.round(millis)} ms`;
  const seconds = millis / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const wholeSeconds = Math.round(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  const remain = wholeSeconds % 60;
  return `${minutes}m ${remain}s`;
}

/** Formats a forwarded sub-run event summary payload into scannable text. */
export function formatSubRunEventSummary(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('{')) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return trimmed;
    const parts: string[] = [];
    if (typeof parsed.toolName === 'string' && parsed.toolName) {
      parts.push(`工具 ${parsed.toolName}`);
    }
    if (typeof parsed.isError === 'boolean') {
      parts.push(parsed.isError ? '失败' : '成功');
    }
    if (typeof parsed.text === 'string' && parsed.text) {
      const compact = parsed.text.replace(/\s+/g, ' ').trim();
      parts.push(compact.length > 80 ? `${compact.slice(0, 80)}…` : compact);
    }
    if (typeof parsed.terminalState === 'string' && parsed.terminalState) {
      parts.push(parsed.terminalState);
    }
    if (typeof parsed.errorCode === 'string' && parsed.errorCode) {
      parts.push(`(${parsed.errorCode})`);
    }
    if (typeof parsed.reason === 'string' && parsed.reason) {
      parts.push(parsed.reason);
    }
    if (typeof parsed.itemCount === 'number') {
      parts.push(`${parsed.itemCount} 项挂起`);
    }
    if (typeof parsed.state === 'string' && parsed.state && !parsed.terminalState) {
      parts.push(parsed.state);
    }
    return parts.length > 0 ? parts.join(' · ') : trimmed;
  } catch {
    return trimmed;
  }
}

/** Collapsible child-run card with live status, result summary and independent-session actions. */
export function ChildRunCard({ child, liveEvents = [], onOpenSession, onOpenChildSession, onCancel, defaultExpanded = false, className }: ChildRunCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [traceOpen, setTraceOpen] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const [cancelling, setCancelling] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const bodyId = useId();
  const traceId = useId();

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const status = childStateMeta(child.state);
  const isTerminal = isTerminalChildState(child.state);
  const isCancelRequested = status.kind === 'cancel_requested';
  const cancelPending = cancelling || isCancelRequested;
  const title = child.title?.trim() || '未命名子任务';
  const summary = child.summary?.trim() ?? '';
  const errorMessage = child.errorMessage?.trim() ?? '';
  const copyPayload = summary || errorMessage;

  async function handleCancel(): Promise<void> {
    if (!onCancel || cancelPending || isTerminal) return;
    setCancelling(true);
    try {
      await onCancel(child.childRunId);
    } finally {
      setCancelling(false);
    }
  }

  async function handleCopy(): Promise<void> {
    if (!copyPayload) return;
    try {
      await copyText(copyPayload);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopyState('idle');
    }, 1800);
  }

  return (
    <div
      className={cn(
        'overflow-hidden rounded-xl border bg-subtle/35 transition-colors',
        status.kind === 'failed' || status.kind === 'cancelled'
          ? 'border-danger/25'
          : status.kind === 'waiting' || status.kind === 'cancel_requested'
            ? 'border-warning/30'
            : status.kind === 'running'
              ? 'border-accent/25'
              : 'border-line/90',
        className,
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        aria-controls={bodyId}
        className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-subtle/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <ChevronDown
          className={cn('mt-1 h-4 w-4 shrink-0 text-faint transition-transform duration-200', !expanded && '-rotate-90')}
          aria-hidden="true"
        />
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line/70 bg-surface text-accent">
          <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="shrink-0 rounded-md border border-line/80 bg-surface px-1.5 py-0.5 text-[10px] font-medium leading-4 text-muted">子任务</span>
            {child.profileId && (
              <span className="shrink-0 rounded-md bg-accent/[0.08] px-1.5 py-0.5 font-mono text-[9px] font-medium text-accent">
                {child.profileId}
              </span>
            )}
            <span className="min-w-0 truncate text-xs font-semibold text-ink" title={title}>{title}</span>
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] leading-4 text-faint">
            {typeof child.turns === 'number' && (
              <>
                <span>{child.turns} 轮</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span className="font-mono tabular-nums">{formatDuration(child.durationMillis)}</span>
          </span>
        </span>
        <span
          className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium leading-4', status.badgeClassName)}
          role="status"
          title={child.state}
          data-state={(child.state ?? '').toUpperCase()}
        >
          <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', status.dotClassName, status.pulse && 'animate-soft-pulse')} aria-hidden="true" />
          {status.label}
        </span>
      </button>

      {expanded && (
        <div id={bodyId} className="animate-fade-slide space-y-3 border-t border-line/70 px-3 py-3">
          {errorMessage && (
            <div className="flex items-start gap-2 rounded-lg border border-danger/20 bg-danger/5 px-3 py-2 text-[11px] leading-5 text-danger" role="alert">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{errorMessage}</span>
            </div>
          )}
          {summary ? (
            <div className="rounded-lg border border-line/70 bg-surface px-3 py-2.5 text-[12px] leading-6 text-ink">
              <p className="whitespace-pre-wrap break-words">{summary}</p>
            </div>
          ) : !errorMessage ? (
            <p className="text-[11px] leading-5 text-faint">
              {status.kind === 'cancel_requested'
                ? '取消请求已提交，正在等待子任务完成清理并安全退出…'
                : status.kind === 'running'
                  ? '子任务正在运行，整理出结果后会自动展示摘要。'
                  : '暂无结果摘要，可打开独立会话查看完整过程。'}
            </p>
          ) : null}
          {liveEvents.length > 0 && (
            <div className="overflow-hidden rounded-lg border border-line/70 bg-surface">
              <button
                type="button"
                aria-expanded={traceOpen}
                aria-controls={traceId}
                onClick={() => setTraceOpen((current) => !current)}
                className="flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-[11px] font-medium text-muted transition-colors hover:bg-subtle/60 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
              >
                <Activity className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">实时轨迹 ({liveEvents.length})</span>
                <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-faint transition-transform', !traceOpen && '-rotate-90')} aria-hidden="true" />
              </button>
              {traceOpen && (
                <ul id={traceId} className="max-h-48 space-y-1 overflow-y-auto border-t border-line/60 px-2.5 py-2">
                  {liveEvents.map((ev, idx) => {
                    const time = (() => {
                      const d = new Date(ev.at);
                      return Number.isFinite(d.getTime())
                        ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
                        : '';
                    })();
                    return (
                      <li key={`${ev.childRunId}-${ev.eventType}-${ev.at}-${idx}`} className="flex min-w-0 items-start gap-2 text-[11px] leading-4">
                        {time && <span className="shrink-0 font-mono text-[10px] tabular-nums text-faint">{time}</span>}
                        <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 font-mono text-[9px] font-medium text-accent">
                          {ev.eventType}
                        </span>
                        <span className="min-w-0 flex-1 break-words text-muted">{formatSubRunEventSummary(ev.summary)}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-line/70 bg-surface px-1.5 py-0.5 font-mono text-[10px] leading-4 text-faint"
              title={`独立会话 ${child.childSessionId}`}
            >
              <span className="shrink-0 text-[9px] uppercase tracking-wide">会话</span>
              <span className="max-w-[11rem] truncate">{child.childSessionId}</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {!isTerminal && onCancel && (
                <Button
                  type="button"
                  size="xs"
                  variant={isCancelRequested ? 'secondary' : 'danger'}
                  loading={cancelPending}
                  disabled={cancelPending}
                  onClick={() => void handleCancel()}
                  title={isCancelRequested ? '取消请求已提交，等待安全收口' : '取消子任务'}
                  className="min-w-[92px]"
                >
                  {!cancelPending && <Square className="h-3 w-3" aria-hidden="true" />}
                  {isCancelRequested ? '正在取消…' : '取消子任务'}
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="soft"
                onClick={() => {
                  if (onOpenChildSession) onOpenChildSession(child);
                  else onOpenSession?.(child.childSessionId);
                }}
                disabled={!onOpenChildSession && !onOpenSession}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                查看独立会话
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void handleCopy()}
                disabled={!copyPayload}
                title={copyPayload ? '复制子任务结果' : '暂无可复制的结果'}
                className={cn(copyState === 'copied' && 'text-success', copyState === 'error' && 'text-danger')}
              >
                {copyState === 'copied' ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : copyState === 'error' ? <CircleAlert className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                {copyState === 'copied' ? '已复制' : copyState === 'error' ? '复制失败' : '复制结果'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
