import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, AlertTriangle, Braces, Coins, Cpu, RefreshCw, Wrench } from 'lucide-react';
import { api, errorMessage } from '../../lib/api';
import type { ObservabilitySummary } from '../../types';
import { cn } from '../../lib/utils';
import { Button, IconButton } from '../ui/Button';
import { MetricValue } from './MetricValue';
import { formatLatencyMs, LatencySparkline } from './LatencySparkline';
import { formatBudgetCost } from '../../lib/runBudget';
import { parseDecimalAmount } from '../../lib/wireDecoder';

interface MetricsPanelProps {
  visible: boolean;
}

const POLL_INTERVAL_MS = 6000;

const EMPTY_TOKENS: ObservabilitySummary['tokens'] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
const EMPTY_TOOLS: ObservabilitySummary['tools'] = { success: 0, error: 0, denied: 0 };
const EMPTY_APPROVALS: ObservabilitySummary['approvals'] = { requested: 0, approved: 0, denied: 0, expired: 0, avgWaitMs: 0 };
const EMPTY_SUBRUNS: ObservabilitySummary['subRuns'] = { total: 0, completed: 0, failed: 0, cancelled: 0 };

/** Compact counters while preserving exact small values such as tool counts and call totals. */
function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${Number((value / 1_000_000_000).toFixed(2))}B`;
  if (abs >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
  if (abs >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`;
  return String(Math.round(value));
}

function formatClock(date: Date | null): string {
  if (!date) return '—';
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Micrometer-backed observability panel.
 *
 * Polling is intentionally scoped to this mounted, active inspector tab: the interval only runs while
 * `visible && document.visibilityState === 'visible'`, and hiding the tab aborts the in-flight request
 * and clears the timer until the browser becomes visible again.
 */
export function MetricsPanel({ visible }: MetricsPanelProps) {
  const [summary, setSummary] = useState<ObservabilitySummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const sequenceRef = useRef(0);

  const load = useCallback(async (manual = false) => {
    if (requestRef.current && !requestRef.current.signal.aborted) {
      if (!manual) return;
      requestRef.current.abort();
    }
    sequenceRef.current += 1;
    const seq = sequenceRef.current;
    // P2-09: pass the AbortSignal through to the API client so hiding the tab or unmounting
    // aborts the actual fetch transport, not just the logical sequence guard.
    const controller = new AbortController();
    requestRef.current = controller;
    if (manual) setRefreshing(true);
    try {
      const result = await api.getObservabilitySummary(controller.signal);
      if (seq !== sequenceRef.current || controller.signal.aborted) return;
      setSummary(result);
      setError(null);
      const captured = new Date(result.capturedAt);
      setUpdatedAt(Number.isNaN(captured.getTime()) ? new Date() : captured);
    } catch (caught) {
      if (seq !== sequenceRef.current || controller.signal.aborted) return;
      setError(errorMessage(caught));
    } finally {
      if (seq === sequenceRef.current) {
        requestRef.current = null;
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!visible) {
      sequenceRef.current += 1;
      requestRef.current?.abort();
      requestRef.current = null;
      setRefreshing(false);
      return;
    }

    let disposed = false;
    let timer: number | null = null;

    const stopTimer = (): void => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const startTimer = (): void => {
      if (disposed || timer !== null) return;
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') void load(false);
      }, POLL_INTERVAL_MS);
    };

    const abortInFlight = (): void => {
      sequenceRef.current += 1;
      requestRef.current?.abort();
      requestRef.current = null;
      setRefreshing(false);
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        void load(false);
        startTimer();
      } else {
        stopTimer();
        abortInFlight();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    if (document.visibilityState === 'visible') {
      void load(false);
      startTimer();
    }

    return () => {
      disposed = true;
      stopTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      sequenceRef.current += 1;
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [visible, load]);

  const tokens = summary?.tokens ?? EMPTY_TOKENS;
  const tools = summary?.tools ?? EMPTY_TOOLS;
  const approvals = summary?.approvals ?? EMPTY_APPROVALS;
  const subRuns = summary?.subRuns ?? EMPTY_SUBRUNS;

  const statusDot = error && summary
    ? 'bg-warning'
    : refreshing
      ? 'animate-soft-pulse bg-accent'
      : summary?.available
        ? 'bg-success'
        : summary
          ? 'bg-warning'
          : 'bg-faint';

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="shrink-0 border-b border-line/70 p-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-xs font-semibold text-ink">运行指标</h3>
            <p className="mt-1 text-[11px] leading-5 text-faint">来自 Micrometer 实时聚合 · 每 6 秒刷新</p>
          </div>
          <IconButton label="手动刷新指标" onClick={() => void load(true)} disabled={refreshing}>
            <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} />
          </IconButton>
        </div>
        <div className="mt-2.5 flex items-center gap-2 text-[10px] text-faint">
          <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', statusDot)} aria-hidden="true" />
          <span className="tabular-nums">上次更新 {formatClock(updatedAt)}</span>
          {summary?.available && <span className="ml-auto font-mono text-[9px]">6s</span>}
        </div>
      </header>

      {!summary && !error ? (
        <div className="space-y-3 p-4" aria-label="正在加载可观测性指标">
          <div className="h-24 animate-pulse rounded-xl bg-surface/70" />
          <div className="h-28 animate-pulse rounded-xl bg-surface/70" />
          <div className="h-36 animate-pulse rounded-xl bg-surface/70" />
          <div className="h-32 animate-pulse rounded-xl bg-surface/70" />
        </div>
      ) : !summary ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center" role="alert">
          <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-danger/[0.08] text-danger">
            <AlertTriangle className="h-5 w-5" />
          </span>
          <h3 className="mt-3 text-sm font-semibold text-ink">可观测性指标不可用</h3>
          <p className="mt-2 max-w-xs break-words text-xs leading-5 text-muted">{error}</p>
          <p className="mt-1 text-[10px] leading-4 text-faint">请确认后端已启动，且 /api/v1/observability/summary 可访问。</p>
          <Button variant="secondary" size="sm" className="mt-4" onClick={() => void load(true)} loading={refreshing}>
            {!refreshing && <RefreshCw className="h-3.5 w-3.5" />}重试
          </Button>
        </div>
      ) : !summary.available ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-warning/[0.08] text-warning">
            <Activity className="h-5 w-5" />
          </span>
          <h3 className="mt-3 text-sm font-semibold text-ink">指标采集未启用</h3>
          <p className="mt-2 max-w-xs text-xs leading-5 text-muted">当前实例未提供真实 Micrometer 指标，可观测性模块处于不可用状态。</p>
          <p className="mt-1 text-[10px] leading-4 text-faint">模型调用与会话功能不受影响。</p>
          <Button variant="secondary" size="sm" className="mt-4" onClick={() => void load(true)} loading={refreshing}>
            {!refreshing && <RefreshCw className="h-3.5 w-3.5" />}重试
          </Button>
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-warning/25 bg-warning/[0.06] px-3 py-2 text-[10px] leading-4 text-warning">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate" title={error}>刷新失败：{error}</span>
              <button type="button" onClick={() => void load(true)} className="shrink-0 font-medium underline underline-offset-2 hover:text-ink">重试</button>
            </div>
          )}

          <MetricsSection title="运行概览" icon={Activity}>
            <div className="grid grid-cols-2 gap-2">
              <MetricValue label="活跃 Run" value={formatCompact(summary.activeRuns)} sub="执行中" tone="accent" />
              <MetricValue
                label="挂起 / 暂停"
                value={formatCompact(summary.waitingRuns)}
                sub={summary.waitingRuns > 0 ? '挂起或暂停中' : '无挂起'}
                tone={summary.waitingRuns > 0 ? 'warning' : 'neutral'}
              />
              <MetricValue label="已完成" value={formatCompact(summary.completedRuns)} sub="本次启动" tone="success" />
              <MetricValue
                label="失败 / 取消"
                value={`${formatCompact(summary.failedRuns)} / ${formatCompact(summary.cancelledRuns)}`}
                tone={summary.failedRuns > 0 ? 'danger' : summary.cancelledRuns > 0 ? 'warning' : 'neutral'}
              />
              {typeof summary.unknownOutcomeRuns === 'number' && (
                <MetricValue
                  label="结果未知"
                  value={formatCompact(summary.unknownOutcomeRuns)}
                  sub={summary.unknownOutcomeRuns > 0 ? '需人工核对' : '无异常'}
                  tone={summary.unknownOutcomeRuns > 0 ? 'danger' : 'neutral'}
                />
              )}
              {parseDecimalAmount(summary.totalEstimatedCost) !== null && (
                <MetricValue
                  label="累计预估费用"
                  value={formatBudgetCost(summary.totalEstimatedCost, summary.totalEstimatedCostCurrency)}
                  sub="估算值"
                  tone="cyan"
                />
              )}
            </div>
          </MetricsSection>

          <MetricsSection title="模型调用" icon={Cpu}>
            <div className="grid grid-cols-3 gap-2">
              <MetricValue label="调用次数" value={formatCompact(summary.modelCalls)} tone="accent" />
              <MetricValue label="平均耗时" value={formatLatencyMs(summary.modelAvgLatencyMs)} tone="cyan" />
              <MetricValue label="P95" value={formatLatencyMs(summary.modelP95LatencyMs)} tone="warning" />
            </div>
            <LatencySparkline values={summary.recentLatenciesMs ?? []} className="mt-2" />
          </MetricsSection>

          <MetricsSection title="Token 消耗" icon={Coins}>
            <div className="grid grid-cols-2 gap-2">
              <MetricValue label="输入" value={formatCompact(tokens.input)} tone="accent" />
              <MetricValue label="输出" value={formatCompact(tokens.output)} tone="cyan" />
              <MetricValue
                label="缓存读取"
                value={formatCompact(tokens.cacheRead)}
                sub={tokens.cacheWrite > 0 ? `写入 ${formatCompact(tokens.cacheWrite)}` : undefined}
                tone="success"
              />
              <MetricValue label="思考推理" value={formatCompact(tokens.reasoning)} tone="warning" />
              <MetricValue label="总计" value={formatCompact(tokens.total)} sub="tokens" tone="accent" className="col-span-2" />
            </div>
            <p className="mb-1.5 mt-3 px-0.5 text-[10px] font-medium text-faint">上下文压缩</p>
            <div className="grid grid-cols-2 gap-2">
              <MetricValue
                label="压缩次数"
                value={formatCompact(summary.compactionsTotal ?? 0)}
                tone={(summary.compactionsTotal ?? 0) > 0 ? 'cyan' : 'neutral'}
              />
              <MetricValue
                label="累计节省 Token"
                value={formatCompact(summary.compactionTokensSaved ?? 0)}
                sub="tokens"
                tone={(summary.compactionTokensSaved ?? 0) > 0 ? 'success' : 'neutral'}
              />
            </div>
          </MetricsSection>

          <MetricsSection title="工具与审批" icon={Wrench}>
            <p className="mb-1.5 px-0.5 text-[10px] font-medium text-faint">工具执行</p>
            <div className="grid grid-cols-3 gap-2">
              <MetricValue label="成功" value={formatCompact(tools.success)} tone="success" />
              <MetricValue label="失败" value={formatCompact(tools.error)} tone={tools.error > 0 ? 'danger' : 'neutral'} />
              <MetricValue label="拒绝" value={formatCompact(tools.denied)} tone={tools.denied > 0 ? 'warning' : 'neutral'} />
            </div>
            <p className="mb-1.5 mt-3 px-0.5 text-[10px] font-medium text-faint">审批流程</p>
            <div className="grid grid-cols-2 gap-2">
              <MetricValue label="审批请求" value={formatCompact(approvals.requested)} tone="accent" />
              <MetricValue label="已批准" value={formatCompact(approvals.approved)} tone="success" />
              <MetricValue label="已拒绝" value={formatCompact(approvals.denied)} tone={approvals.denied > 0 ? 'danger' : 'neutral'} />
              <MetricValue label="已过期" value={formatCompact(approvals.expired)} tone={approvals.expired > 0 ? 'warning' : 'neutral'} />
              <MetricValue
                label="平均等待"
                value={formatLatencyMs(approvals.avgWaitMs)}
                tone="cyan"
                className="col-span-2"
              />
            </div>
          </MetricsSection>

          <MetricsSection title="结构化与子任务" icon={Braces}>
            <MetricValue
              label="结构化纠正"
              value={formatCompact(summary.outputCorrections)}
              sub={summary.outputCorrections > 0 ? '次纠正校验' : '无纠正'}
              tone={summary.outputCorrections > 0 ? 'warning' : 'neutral'}
            />
            <p className="mb-1.5 mt-3 px-0.5 text-[10px] font-medium text-faint">子任务运行</p>
            <div className="grid grid-cols-2 gap-2">
              <MetricValue label="子任务总数" value={formatCompact(subRuns.total)} tone="accent" />
              <MetricValue label="已完成" value={formatCompact(subRuns.completed)} tone="success" />
              <MetricValue label="失败" value={formatCompact(subRuns.failed)} tone={subRuns.failed > 0 ? 'danger' : 'neutral'} />
              <MetricValue label="取消" value={formatCompact(subRuns.cancelled)} tone={subRuns.cancelled > 0 ? 'warning' : 'neutral'} />
            </div>
          </MetricsSection>
        </div>
      )}
    </div>
  );
}

function MetricsSection({ title, icon: Icon, children }: { title: string; icon: typeof Activity; children: ReactNode }) {
  return (
    <section>
      <header className="mb-2 flex items-center gap-1.5 px-0.5">
        <Icon className="h-3.5 w-3.5 text-faint" />
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">{title}</h3>
      </header>
      {children}
    </section>
  );
}
