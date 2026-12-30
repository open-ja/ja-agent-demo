import { useEffect, useId, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  Clock3,
  FileText,
  HelpCircle,
  LoaderCircle,
  Search,
  ShieldAlert,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ToolCall } from '../../types';
import { formatToolOutputBytes, parseToolOutputRef } from '../../lib/toolOutputRef.ts';
import type { ToolOutputRef } from '../../lib/toolOutputRef.ts';
import { isToolSearchCall, parseToolSearchCall } from '../../lib/toolSearchParser.ts';
import { cn, prettyValue, truncate } from '../../lib/utils';

type CanonicalToolStatus =
  | 'preparing'
  | 'pending'
  | 'awaiting_approval'
  | 'awaiting_input'
  | 'waiting_child'
  | 'running'
  | 'success'
  | 'error'
  | 'outcome_unknown'
  | 'denied'
  | 'expired';

const STATUS_LABELS: Record<CanonicalToolStatus, string> = {
  preparing: '准备调用',
  pending: '等待执行',
  awaiting_approval: '等待审批',
  awaiting_input: '等待补充信息',
  waiting_child: '等待子任务',
  running: '执行中',
  success: '已完成',
  error: '执行失败',
  outcome_unknown: '结果未知',
  denied: '已拒绝',
  expired: '审批过期',
};

const STATUS_STYLES: Record<CanonicalToolStatus, string> = {
  preparing: 'bg-warning/10 text-warning',
  pending: 'bg-subtle text-muted',
  awaiting_approval: 'bg-warning/10 text-warning',
  awaiting_input: 'bg-accent/10 text-accent',
  waiting_child: 'bg-cyan/10 text-cyan',
  running: 'bg-accent/10 text-accent',
  success: 'bg-success/10 text-success',
  error: 'bg-danger/10 text-danger',
  outcome_unknown: 'bg-danger/10 text-danger',
  denied: 'bg-danger/[0.08] text-danger/85',
  expired: 'bg-subtle text-faint',
};

const CARD_BORDERS: Record<CanonicalToolStatus, string> = {
  preparing: 'border-line/90',
  pending: 'border-line/90',
  awaiting_approval: 'border-warning/30',
  awaiting_input: 'border-accent/30',
  waiting_child: 'border-cyan/30',
  running: 'border-line/90',
  success: 'border-line/90',
  error: 'border-danger/25',
  outcome_unknown: 'border-danger/35',
  denied: 'border-danger/20',
  expired: 'border-line/80',
};

/** Resolve template-literal and approval-derived statuses into the canonical UI states. */
function normalizeToolStatus(call: ToolCall): CanonicalToolStatus {
  const raw = call.status;
  if (raw) {
    switch (raw) {
      case 'preparing':
      case 'pending':
      case 'awaiting_approval':
      case 'awaiting_input':
      case 'waiting_child':
      case 'running':
      case 'success':
      case 'error':
      case 'outcome_unknown':
      case 'denied':
      case 'expired':
        return raw;
      default:
        if (raw.startsWith('awaiting_')) return 'awaiting_approval';
        if (raw.startsWith('denied')) return 'denied';
        if (raw.startsWith('expired')) return 'expired';
        break;
    }
  }
  switch (call.approvalStatus) {
    case 'PENDING':
      return 'awaiting_approval';
    case 'APPROVED':
      return 'pending';
    case 'DENIED':
    case 'CANCELLED':
      return 'denied';
    case 'EXPIRED':
      return 'expired';
    default:
      break;
  }
  return call.isError ? 'error' : call.result !== undefined ? 'success' : 'pending';
}

function iconToneClass(status: CanonicalToolStatus): string {
  switch (status) {
    case 'success':
      return 'text-success';
    case 'error':
    case 'outcome_unknown':
      return 'text-danger';
    case 'denied':
      return 'text-danger/75';
    case 'awaiting_approval':
    case 'preparing':
      return 'text-warning';
    case 'waiting_child':
      return 'text-cyan';
    case 'expired':
      return 'text-faint';
    case 'pending':
      return 'text-muted';
    default:
      return 'text-accent';
  }
}

function defaultHint(status: CanonicalToolStatus): string {
  switch (status) {
    case 'preparing':
      return '正在接收工具参数…';
    case 'pending':
      return '等待执行';
    case 'awaiting_approval':
      return '等待审批通过后继续执行…';
    case 'awaiting_input':
      return '等待用户补充表单信息…';
    case 'waiting_child':
      return '正在等待关联子任务返回结果…';
    case 'running':
      return '正在执行，进度更新会显示在这里…';
    case 'outcome_unknown':
      return '执行结果未知，请先人工核对账本凭证，禁止自动重试';
    case 'denied':
      return '审批未通过，工具未执行';
    case 'expired':
      return '审批已过期，工具未执行';
    case 'error':
      return '点击查看错误详情';
    case 'success':
    default:
      return '点击查看输入与执行结果';
  }
}

function fallbackResultText(status: CanonicalToolStatus): string {
  if (status === 'outcome_unknown') return '执行结果未知，请通过人工核对抽屉查阅凭证并显式处置。';
  if (status === 'denied') return '审批被拒绝，工具未执行';
  if (status === 'expired') return '审批已过期，工具未执行';
  return '工具未返回详细结果';
}

function statusIconFor(status: CanonicalToolStatus) {
  switch (status) {
    case 'success':
      return CheckCircle2;
    case 'error':
      return XCircle;
    case 'outcome_unknown':
      return AlertTriangle;
    case 'denied':
      return Ban;
    case 'awaiting_approval':
      return ShieldAlert;
    case 'awaiting_input':
      return HelpCircle;
    case 'running':
    case 'waiting_child':
      return LoaderCircle;
    case 'preparing':
      return Sparkles;
    default:
      return Clock3;
  }
}

/** Tracks live elapsed duration for running tool calls and returns recorded duration once finished. */
function useToolElapsed(call: ToolCall, status: CanonicalToolStatus): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  const running = status === 'running';

  useEffect(() => {
    if (!running || !call.startedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [running, call.startedAt]);

  return call.durationMillis
    ?? (call.startedAt && (running || status === 'success' || status === 'error')
      ? Math.max(0, now - call.startedAt)
      : undefined);
}

/** Shared status pill with icon animations used by standard tool and tool_search cards. */
function ToolStatusBadge({ status, label }: { status: CanonicalToolStatus; label?: string }) {
  const StatusIcon = statusIconFor(status);
  const running = status === 'running';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium',
        STATUS_STYLES[status],
      )}
      role="status"
    >
      <StatusIcon
        className={cn(
          'h-3 w-3',
          running && 'animate-spin',
          status === 'preparing' && 'animate-soft-pulse',
        )}
        aria-hidden="true"
      />
      {label ?? STATUS_LABELS[status]}
    </span>
  );
}

/** Shared offloaded-output and OUTCOME_UNKNOWN reconciliation banners for tool cards. */
function ToolCardBanners({
  call,
  status,
  outputRef,
  onInspectOutcome,
  onOpenToolOutput,
}: {
  call: ToolCall;
  status: CanonicalToolStatus;
  outputRef: ToolOutputRef | null;
  onInspectOutcome?: (call: ToolCall) => void;
  onOpenToolOutput?: (ref: ToolOutputRef) => void;
}) {
  const outputSizeLabel = formatToolOutputBytes(outputRef?.totalBytes);
  return (
    <>
      {outputRef && onOpenToolOutput && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 bg-accent/[0.04] px-3 py-2">
          <span className="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
            <FileText className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span className="rounded bg-accent/10 px-1.5 py-0.5 font-medium text-accent">
              已转存
              {outputRef.totalLines !== undefined ? ` · ${outputRef.totalLines.toLocaleString()} 行` : ''}
              {outputSizeLabel ? ` · ${outputSizeLabel}` : ''}
            </span>
          </span>
          <button
            type="button"
            onClick={() => onOpenToolOutput(outputRef)}
            className="shrink-0 rounded-lg border border-accent/30 bg-surface px-2.5 py-1 text-[11px] font-semibold text-accent transition-colors hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            查看完整输出
          </button>
        </div>
      )}
      {status === 'outcome_unknown' && onInspectOutcome && (
        <div className="flex items-center justify-between gap-2 border-t border-danger/20 bg-danger/[0.05] px-3 py-2">
          <span className="text-[11px] text-danger">禁止自动重试，请人工核对业务凭证</span>
          <button
            type="button"
            onClick={() => onInspectOutcome(call)}
            className="shrink-0 rounded-lg border border-danger/35 bg-surface px-2.5 py-1 text-[11px] font-semibold text-danger transition-colors hover:bg-danger/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger"
          >
            需要核对执行结果
          </button>
        </div>
      )}
    </>
  );
}

/** Shared collapsible raw JSON arguments and execution result inspector. */
function ToolExpandedJson({
  contentId,
  status,
  argumentsText,
  resultText,
  progress,
}: {
  contentId: string;
  status: CanonicalToolStatus;
  argumentsText: string;
  resultText: string;
  progress?: string;
}) {
  const showResultSection = Boolean(
    resultText || progress || status === 'error' || status === 'denied' || status === 'expired',
  );
  return (
    <div
      id={contentId}
      className={cn(
        'grid animate-fade-slide gap-3 border-t border-line/70 p-3',
        argumentsText && (resultText || progress) && 'md:grid-cols-2',
      )}
    >
      <section className="min-w-0">
        <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">
          输入参数 · JSON
        </h4>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-surface p-3 font-mono text-[11px] leading-5 text-muted">
          {argumentsText || (status === 'preparing' ? '正在接收参数…' : '无参数')}
        </pre>
      </section>
      {showResultSection && (
        <section className="min-w-0">
          <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">
            执行结果
          </h4>
          <pre
            className={cn(
              'max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-surface p-3 font-mono text-[11px] leading-5',
              status === 'error' || status === 'denied'
                ? 'border-danger/20 text-danger'
                : 'border-line/70 text-muted',
            )}
          >
            {resultText || progress || fallbackResultText(status)}
          </pre>
        </section>
      )}
    </div>
  );
}

function ToolCallCardBody({
  call,
  onInspectOutcome,
  onOpenToolOutput,
}: {
  call: ToolCall;
  onInspectOutcome?: (call: ToolCall) => void;
  onOpenToolOutput?: (ref: ToolOutputRef) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const status = normalizeToolStatus(call);
  const duration = useToolElapsed(call, status);
  const argumentsText = prettyValue(call.arguments);
  const resultText = prettyValue(call.result);
  const outputRef = parseToolOutputRef(call.result);

  return (
    <div
      className={cn(
        'mb-3 overflow-hidden rounded-xl border bg-subtle/45 transition-colors',
        CARD_BORDERS[status],
      )}
      data-tool-status={status}
    >
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        aria-controls={expanded ? contentId : undefined}
        className="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-subtle/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <span
          className={cn(
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line/70 bg-surface',
            iconToneClass(status),
          )}
        >
          <Wrench className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono text-xs font-semibold text-ink">{call.name}</span>
            <ToolStatusBadge status={status} />
            {duration !== undefined && (
              <span className="font-mono text-[10px] tabular-nums text-faint">{duration} ms</span>
            )}
          </span>
          <span
            className="mt-1 block truncate text-[11px] leading-4 text-faint"
            title={call.progress || undefined}
          >
            {call.progress ? truncate(call.progress, 120) : defaultHint(status)}
          </span>
        </span>
        <ChevronDown
          className={cn(
            'h-4 w-4 shrink-0 text-faint transition-transform duration-200',
            expanded && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>

      <ToolCardBanners
        call={call}
        status={status}
        outputRef={outputRef}
        onInspectOutcome={onInspectOutcome}
        onOpenToolOutput={onOpenToolOutput}
      />

      {expanded && (
        <ToolExpandedJson
          contentId={contentId}
          status={status}
          argumentsText={argumentsText}
          resultText={resultText}
          progress={call.progress}
        />
      )}
    </div>
  );
}

/**
 * Dedicated card body for {@code tool_search}: surfaces the search query and renders each
 * discovered deferred tool once on a compact row pairing its mono name pill with its summary.
 */
function ToolSearchCallCardBody({
  call,
  onInspectOutcome,
  onOpenToolOutput,
}: {
  call: ToolCall;
  onInspectOutcome?: (call: ToolCall) => void;
  onOpenToolOutput?: (ref: ToolOutputRef) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const status = normalizeToolStatus(call);
  const running = status === 'running';
  const duration = useToolElapsed(call, status);
  const summary = parseToolSearchCall(call.arguments, call.result);
  const argumentsText = prettyValue(call.arguments);
  const resultText = prettyValue(call.result);
  const outputRef = parseToolOutputRef(call.result);

  return (
    <div
      className={cn(
        'mb-3 overflow-hidden rounded-xl border bg-subtle/45 transition-colors',
        CARD_BORDERS[status],
      )}
      data-tool-status={status}
      data-tool-kind="tool_search"
    >
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        aria-controls={expanded ? contentId : undefined}
        className="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-subtle/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <span
          className={cn(
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line/70 bg-surface',
            status === 'error' || status === 'outcome_unknown'
              ? 'text-danger'
              : status === 'awaiting_approval' || status === 'preparing'
                ? 'text-warning'
                : status === 'success'
                  ? 'text-cyan'
                  : 'text-accent',
          )}
        >
          {running
            ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
            : <Search className="h-4 w-4" aria-hidden="true" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-xs font-semibold text-ink">工具检索</span>
            <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-faint">
              {call.name}
            </span>
            <ToolStatusBadge status={status} label={running ? '检索中' : undefined} />
            {duration !== undefined && (
              <span className="font-mono text-[10px] tabular-nums text-faint">{duration} ms</span>
            )}
          </span>
          <span className="mt-1 block truncate text-[11px] leading-4 text-muted">
            {summary.query ? (
              <>
                检索{' '}
                <span className="font-medium text-ink">“{truncate(summary.query, 90)}”</span>
                {summary.limit !== undefined && (
                  <span className="ml-1.5 font-mono text-[10px] text-faint">
                    limit {summary.limit}
                  </span>
                )}
              </>
            ) : status === 'error' ? (
              '点击查看错误详情'
            ) : running || status === 'preparing' ? (
              '正在检索匹配的延迟工具…'
            ) : (
              '按需检索延迟工具目录'
            )}
          </span>
        </span>
        <span className="hidden shrink-0 font-mono text-[10px] text-faint sm:inline">
          {expanded ? '收起' : 'JSON'}
        </span>
        <ChevronDown
          className={cn(
            'h-4 w-4 shrink-0 text-faint transition-transform duration-200',
            expanded && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>

      {summary.discoveredTools.length > 0 && status !== 'error' && (
        <div className="border-t border-line/60 bg-surface/60 px-3 py-2.5">
          <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-cyan">
            <Sparkles className="h-3 w-3" aria-hidden="true" />
            已解锁 {summary.discoveredTools.length} 个工具
          </span>
          <ul className="mt-1.5 space-y-1">
            {summary.discoveredTools.map((toolName) => {
              const desc = summary.toolDescriptions[toolName];
              return (
                <li key={toolName} className="flex items-center gap-2 text-[11px] leading-4">
                  <span className="inline-flex shrink-0 items-center rounded-md border border-accent/20 bg-accent/[0.07] px-2 py-0.5 font-mono text-[11px] font-medium text-accent">
                    {toolName}
                  </span>
                  {desc && (
                    <span className="min-w-0 truncate text-muted" title={desc}>
                      {desc}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {summary.discoveredTools.length === 0 && summary.noMatches && status !== 'error' && (
        <div className="border-t border-line/60 bg-surface/40 px-3 py-2 text-[11px] text-faint">
          未检索到匹配的延迟工具
        </div>
      )}

      <ToolCardBanners
        call={call}
        status={status}
        outputRef={outputRef}
        onInspectOutcome={onInspectOutcome}
        onOpenToolOutput={onOpenToolOutput}
      />

      {expanded && (
        <ToolExpandedJson
          contentId={contentId}
          status={status}
          argumentsText={argumentsText}
          resultText={resultText}
          progress={call.progress}
        />
      )}
    </div>
  );
}

export interface ToolCallCardProps {
  /** Tool call payload rendered by this card. */
  toolCall: ToolCall;
  /** Opens the OutcomeRecoveryDrawer for OUTCOME_UNKNOWN tool cards. */
  onInspectOutcome?: (call: ToolCall) => void;
  /** Opens the ToolOutputDrawer when a tool result contains an offloaded output reference. */
  onOpenToolOutput?: (ref: ToolOutputRef) => void;
}

/** Tool arguments, live progress, approval states and outcome share one stable collapsible card. */
export function ToolCallCard({ toolCall, onInspectOutcome, onOpenToolOutput }: ToolCallCardProps) {
  if (isToolSearchCall(toolCall.name)) {
    return (
      <ToolSearchCallCardBody
        call={toolCall}
        onInspectOutcome={onInspectOutcome}
        onOpenToolOutput={onOpenToolOutput}
      />
    );
  }
  return <ToolCallCardBody call={toolCall} onInspectOutcome={onInspectOutcome} onOpenToolOutput={onOpenToolOutput} />;
}
