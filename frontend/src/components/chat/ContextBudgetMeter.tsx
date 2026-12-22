import { useEffect, useId, useRef, useState } from 'react';
import { Archive, LoaderCircle, X } from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import {
  contextToneFromRatio,
  estimateSourceLabel,
  formatTokensCompact,
} from '../../lib/contextBudget';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const toneClasses = {
  accent: {
    pill: 'border-transparent text-muted hover:bg-subtle hover:text-ink',
    pillOpen: 'border-accent/30 bg-accent/[0.08] text-accent',
    stroke: 'stroke-accent',
    text: 'text-accent',
  },
  warning: {
    pill: 'border-warning/25 bg-warning/[0.06] text-warning hover:bg-warning/[0.11]',
    pillOpen: 'border-warning/40 bg-warning/[0.12] text-warning',
    stroke: 'stroke-warning',
    text: 'text-warning',
  },
  danger: {
    pill: 'border-danger/25 bg-danger/[0.06] text-danger hover:bg-danger/[0.11]',
    pillOpen: 'border-danger/40 bg-danger/[0.12] text-danger',
    stroke: 'stroke-danger',
    text: 'text-danger',
  },
} as const;

interface BreakdownRow {
  key: string;
  label: string;
  tokens: number;
  swatchClass: string;
}

/**
 * Compact circular context-budget meter embedded in the composer toolbar.
 * Exposes live token composition, threshold proximity, estimate provenance, and one-click
 * manual compaction with optional focus instructions without crowding the chat stream.
 *
 * @author kongweiguang
 */
export function ContextBudgetMeter() {
  const {
    selectedSessionId,
    messages,
    contextUsage,
    contextUsageLoading,
    isRunning,
    isWaitingApproval,
    interactionState,
    isCompacting,
    compactSession,
    refreshContextUsage,
  } = useStudio();
  const [open, setOpen] = useState(false);
  const [focusInstructions, setFocusInstructions] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelId = useId();

  useEffect(() => {
    setOpen(false);
    setFocusInstructions('');
  }, [selectedSessionId]);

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

  const effectiveTokens = contextUsage?.effectiveInputTokens ?? 0;
  const inputLimit = contextUsage?.inputLimitTokens || contextUsage?.contextWindowTokens || 0;
  const contextWindow = contextUsage?.contextWindowTokens || inputLimit;
  const rawRatio = contextUsage
    ? (Number.isFinite(contextUsage.utilizationRatio) && contextUsage.utilizationRatio > 0
      ? contextUsage.utilizationRatio
      : inputLimit > 0 ? effectiveTokens / inputLimit : 0)
    : 0;
  const clampedRatio = Math.max(0, Math.min(1, rawRatio));
  const percent = Math.round(rawRatio * 100);
  const tone = contextToneFromRatio(rawRatio);
  const toneStyle = toneClasses[tone];
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - clampedRatio);

  const compactBlockedReason = !selectedSessionId
    ? '发送第一条消息创建会话后可压缩'
    : isWaitingApproval
      ? `${interactionState.headerLabel}期间暂不可压缩上下文`
      : isRunning
        ? '运行结束后可压缩上下文'
        : isCompacting
          ? '正在压缩上下文…'
          : messages.length === 0
            ? '当前会话暂无可压缩历史'
            : null;
  const compactDisabled = Boolean(compactBlockedReason);

  const segmentBase = Math.max(inputLimit || 1, effectiveTokens || 1);
  const segments: BreakdownRow[] = contextUsage ? [
    { key: 'system', label: '系统提示', tokens: contextUsage.systemTokens, swatchClass: 'bg-faint/70' },
    { key: 'tools', label: '工具定义', tokens: contextUsage.toolSchemaTokens, swatchClass: 'bg-cyan' },
    ...(contextUsage.responseSchemaTokens > 0
      ? [{ key: 'schema', label: '结构化契约', tokens: contextUsage.responseSchemaTokens, swatchClass: 'bg-cyan/55' }]
      : []),
    { key: 'conversation', label: '对话历史', tokens: contextUsage.conversationTokens, swatchClass: 'bg-accent' },
    { key: 'observations', label: '工具观测', tokens: contextUsage.toolObservationTokens, swatchClass: 'bg-warning/80' },
    { key: 'attachments', label: '附件', tokens: contextUsage.attachmentTokens, swatchClass: 'bg-accent/55' },
  ] : [];

  const triggerPercent = contextUsage && inputLimit > 0 && contextUsage.triggerTokens > 0
    ? Math.max(0, Math.min(100, (contextUsage.triggerTokens / segmentBase) * 100))
    : null;

  function togglePopover(): void {
    const next = !open;
    setOpen(next);
    if (next && selectedSessionId && !contextUsage && !contextUsageLoading) {
      void refreshContextUsage();
    }
  }

  function closePopover(restoreFocus = false): void {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }

  async function handleCompactClick(): Promise<void> {
    if (compactDisabled) return;
    const trimmed = focusInstructions.trim();
    const compacted = await compactSession(trimmed || undefined);
    if (compacted) {
      setFocusInstructions('');
      closePopover(true);
    }
  }

  return (
    <div ref={rootRef} className="relative inline-flex shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={togglePopover}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={isCompacting ? '正在压缩上下文' : `上下文占用 ${contextUsage ? `${percent}%` : '加载中'}`}
        title={isCompacting
          ? '正在压缩上下文…'
          : contextUsage
            ? `上下文占用 ${formatTokensCompact(effectiveTokens)} / ${formatTokensCompact(inputLimit)}（${percent}%）`
            : '查看上下文占用与手动压缩'}
        className={cn(
          'inline-flex h-8 items-center gap-1.5 rounded-xl border px-2 text-[11px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
          open ? toneStyle.pillOpen : toneStyle.pill,
        )}
      >
        {isCompacting ? (
          <LoaderCircle className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
        ) : (
          <svg className="h-4 w-4 -rotate-90" viewBox="0 0 20 20" aria-hidden="true">
            <circle
              cx="10"
              cy="10"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.2"
              className="stroke-line"
            />
            <circle
              cx="10"
              cy="10"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={strokeDashoffset}
              className={cn('transition-[stroke-dashoffset] duration-300', toneStyle.stroke)}
            />
          </svg>
        )}
        <span className="leading-none">
          {isCompacting ? '压缩中' : contextUsage ? `${percent}%` : '—'}
        </span>
      </button>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="上下文占用详情"
          className="absolute bottom-full right-0 z-50 mb-2 w-[min(320px,calc(100vw-2rem))] max-w-[320px] animate-fade-slide rounded-2xl border border-line bg-surface p-4 shadow-float"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold text-ink">上下文占用</h3>
                {contextUsage && (
                  <span className={cn('font-mono text-[11px] font-semibold tabular-nums', toneStyle.text)}>
                    {percent}%
                  </span>
                )}
              </div>
              <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted">
                {contextUsage
                  ? `${formatTokensCompact(effectiveTokens)} / ${formatTokensCompact(inputLimit)}`
                  : contextUsageLoading ? '正在统计…' : '暂无统计数据'}
                {contextUsage && contextWindow > inputLimit && (
                  <span className="ml-1 text-[10px] text-faint">（窗口 {formatTokensCompact(contextWindow)}）</span>
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={() => closePopover(true)}
              aria-label="关闭上下文占用面板"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {contextUsage ? (
            <>
              <div className="relative mt-3 h-2 w-full overflow-hidden rounded-full bg-subtle" aria-hidden="true">
                <div className="flex h-full w-full">
                  {segments.map((segment) => {
                    const widthPct = segment.tokens > 0 ? Math.max(0.8, (segment.tokens / segmentBase) * 100) : 0;
                    if (widthPct <= 0) return null;
                    return (
                      <span
                        key={segment.key}
                        className={cn('h-full transition-[width] duration-300', segment.swatchClass)}
                        style={{ width: `${widthPct}%` }}
                      />
                    );
                  })}
                </div>
                {triggerPercent !== null && triggerPercent > 0 && triggerPercent < 100 && (
                  <span
                    className="absolute inset-y-0 w-[1.5px] bg-ink/45"
                    style={{ left: `${triggerPercent}%` }}
                    title={`自动压缩触发线 · ${formatTokensCompact(contextUsage.triggerTokens)}`}
                  />
                )}
              </div>

              <dl className="mt-3 space-y-1.5 text-[11px]">
                {segments.map((row) => (
                  <div key={row.key} className="flex items-center justify-between gap-2">
                    <dt className="flex items-center gap-2 text-muted">
                      <span className={cn('h-2 w-2 shrink-0 rounded-full', row.swatchClass)} aria-hidden="true" />
                      <span>{row.label}</span>
                    </dt>
                    <dd className="font-mono tabular-nums text-ink">{formatTokensCompact(row.tokens)}</dd>
                  </div>
                ))}
                <div className="flex items-center justify-between gap-2 border-t border-line/70 pt-1.5">
                  <dt className="flex items-center gap-2 text-faint">
                    <span className="h-2 w-2 shrink-0 rounded-full border border-line bg-surface" aria-hidden="true" />
                    <span>输出预留</span>
                  </dt>
                  <dd className="font-mono tabular-nums text-muted">{formatTokensCompact(contextUsage.outputReserveTokens)}</dd>
                </div>
              </dl>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-line/70 bg-subtle/50 px-2.5 py-2 text-[10px]">
                <span className="tabular-nums text-muted">
                  自动压缩触发线 · <span className="font-mono font-medium text-ink">{formatTokensCompact(contextUsage.triggerTokens)}</span>
                </span>
                <span className="rounded-md bg-surface px-1.5 py-0.5 font-medium text-faint">
                  {estimateSourceLabel(contextUsage.estimateSource)}
                </span>
              </div>
              {contextUsage.estimateSource === 'PROVIDER_PLUS_DELTA' && (
                <p className="mt-1.5 text-[10px] leading-4 text-faint">
                  总计采用服务商真实计量 + 增量；上方各分项为启发式估算。
                </p>
              )}

              {contextUsage.compactionCount > 0 && (
                <p className="mt-2 text-[10px] text-faint tabular-nums">
                  已压缩 {contextUsage.compactionCount} 次 · 活跃 {contextUsage.activeMessageCount} 条 · 已归档 {contextUsage.compactedMessageCount} 条
                </p>
              )}
            </>
          ) : (
            <p className="mt-3 rounded-xl bg-subtle/60 px-3 py-2.5 text-[11px] leading-5 text-muted">
              发送消息后将展示系统提示、工具定义、对话历史与附件的实时 Token 占用。
            </p>
          )}

          <div className="mt-3 border-t border-line/70 pt-3">
            <input
              ref={inputRef}
              type="text"
              value={focusInstructions}
              onChange={(event) => setFocusInstructions(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void handleCompactClick();
                }
              }}
              disabled={compactDisabled}
              placeholder="聚焦指令（可选），例如：保留接口契约与待办"
              aria-label="压缩聚焦指令"
              className="h-9 w-full rounded-xl border border-line bg-surface px-2.5 text-[11px] text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10 disabled:cursor-not-allowed disabled:opacity-60"
            />
            <Button
              type="button"
              variant="soft"
              size="sm"
              className="mt-2 w-full"
              loading={isCompacting}
              disabled={compactDisabled}
              onClick={() => void handleCompactClick()}
              title={compactBlockedReason ?? '手动压缩当前会话上下文（也可在输入框输入 /compact）'}
            >
              {!isCompacting && <Archive className="h-3.5 w-3.5" />}
              {isCompacting ? '正在压缩…' : '立即压缩'}
            </Button>
            {compactBlockedReason && (
              <p className="mt-1.5 text-center text-[10px] text-faint">{compactBlockedReason}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
