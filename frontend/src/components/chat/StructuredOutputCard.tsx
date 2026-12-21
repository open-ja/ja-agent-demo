import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  Braces,
  Check,
  CheckCircle2,
  CircleAlert,
  Code2,
  Copy,
  FileText,
  ListChecks,
  RotateCcw,
} from 'lucide-react';
import type { StructuredOutputResult } from '../../types';
import { cn, copyText } from '../../lib/utils';
import { formatMoneyExact } from '../../lib/moneyFormat.ts';
import { JsonSchemaViewer } from './JsonSchemaViewer';

interface StructuredOutputCardProps {
  output: StructuredOutputResult;
  className?: string;
}

type ReportKind = 'incident' | 'code-review' | 'order' | 'generic';
type ReportTab = 'report' | 'json' | 'schema';
type CopyState = 'idle' | 'copied' | 'error';
type ListTone = 'accent' | 'success' | 'warning' | 'danger';

const listToneDot: Record<ListTone, string> = {
  accent: 'bg-accent',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
};

/** Guards arbitrary structured values before iterating object fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Serializes structured values deterministically for JSON and fallback text views. */
function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

/** Converts a record field into safe display text without losing nested detail. */
function asDisplayText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return prettyJson(value);
}

/** Normalizes list-like fields so malformed records still render without crashing. */
function listItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

/**
 * Formats order amounts losslessly via the shared money helper — decimal strings are padded
 * to ≥2 fractional digits WITHOUT Number() rounding (P1-03B). Falls back to display text for
 * non-decimal values.
 */
function formatAmount(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  // P1-03B: use the shared lossless formatter (no currency prefix — the card adds its own).
  const exact = formatMoneyExact(value, '');
  if (exact !== null) return exact;
  return asDisplayText(value);
}

/** Maps contract metadata and record shape so known Demo records get tailored layouts. */
function detectReportKind(contractId: string, contractName: string, value: Record<string, unknown>): ReportKind {
  const metadata = `${contractId} ${contractName}`.toLowerCase();
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

  if ((has('severity') && has('findings') && has('suggestions')) || metadata.includes('incident') || contractName.includes('事件')) {
    return 'incident';
  }
  if ((has('issues') && has('improvements') && has('conclusion')) || metadata.includes('code') || metadata.includes('review') || contractName.includes('代码')) {
    return 'code-review';
  }
  if (has('orderId') || has('order_id') || (has('status') && has('amount') && has('risks')) || metadata.includes('order') || contractName.includes('订单')) {
    return 'order';
  }
  return 'generic';
}

/** Distinguishes native schema enforcement from tool-based fallback in the header badge. */
function strategyLabel(strategy: string | null | undefined): string {
  const normalized = (strategy ?? '').toUpperCase();
  if (normalized.includes('TOOL')) return 'Tool Fallback';
  if (normalized.includes('NATIVE')) return 'Native Schema';
  return strategy?.trim() || 'Native Schema';
}

/** Severity colors stay readable in both light and dark themes via semantic tokens. */
function severityTone(severity: string): string {
  const normalized = severity.toLowerCase();
  if (/critical|severe|blocker|高|严重|紧急|p0|p1/.test(normalized)) {
    return 'border-danger/25 bg-danger/10 text-danger';
  }
  if (/medium|moderate|major|中|警告|p2/.test(normalized)) {
    return 'border-warning/25 bg-warning/10 text-warning';
  }
  if (/low|minor|info|低|轻|p3/.test(normalized)) {
    return 'border-success/25 bg-success/10 text-success';
  }
  return 'border-accent/25 bg-accent/10 text-accent';
}

/** Shared section frame keeps report subsections visually consistent. */
function ReportSection({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-line/70 bg-subtle/30 p-3">
      <h5 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-muted">
        {title}
        {typeof count === 'number' && (
          <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-faint">{count}</span>
        )}
      </h5>
      {children}
    </section>
  );
}

/** Renders list fields with tone-coded bullets and a graceful empty state. */
function BulletList({ items, tone, emptyLabel }: { items: unknown[]; tone: ListTone; emptyLabel?: string }) {
  if (!items.length) {
    return <p className="text-xs leading-5 text-faint">{emptyLabel ?? '暂无内容'}</p>;
  }
  return (
    <ul className="space-y-1.5">
      {items.map((item, index) => (
        <li key={index} className="flex items-start gap-2 text-[13px] leading-6 text-ink">
          <span className={cn('mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full', listToneDot[tone])} aria-hidden="true" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{asDisplayText(item)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Metric tiles present scalar record fields (order id, status, amount) without tables. */
function MetricTile({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-xl border border-line/70 bg-subtle/40 px-3 py-2.5">
      <p className="text-[10px] font-medium text-faint">{label}</p>
      <p className={cn('mt-1 break-words text-[13px] font-semibold text-ink', mono && 'font-mono tabular-nums')}>{value || '—'}</p>
    </div>
  );
}

/** Recursively renders arbitrary field values in the generic structured-output fallback. */
function GenericFieldValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="text-faint">—</span>;
  if (typeof value === 'boolean') {
    return (
      <span className={cn('inline-flex rounded-md px-1.5 py-0.5 font-mono text-[11px] font-medium', value ? 'bg-success/10 text-success' : 'bg-subtle text-muted')}>
        {String(value)}
      </span>
    );
  }
  if (typeof value === 'number') return <span className="font-mono tabular-nums">{String(value)}</span>;
  if (typeof value === 'string') {
    return value
      ? <p className="whitespace-pre-wrap break-words">{value}</p>
      : <span className="text-faint">—</span>;
  }
  if (Array.isArray(value)) {
    if (!value.length) return <span className="text-faint">空列表</span>;
    const allPrimitive = value.every((item) => item === null || ['string', 'number', 'boolean'].includes(typeof item));
    if (allPrimitive) return <BulletList items={value} tone="accent" />;
    return (
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-surface p-2.5 font-mono text-[11px] leading-5 text-muted">
        {prettyJson(value)}
      </pre>
    );
  }
  if (isRecord(value)) {
    if (!Object.keys(value).length) return <span className="text-faint">空对象</span>;
    return (
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-surface p-2.5 font-mono text-[11px] leading-5 text-muted">
        {prettyJson(value)}
      </pre>
    );
  }
  return <span>{String(value)}</span>;
}

/** Renders key/value entries for arbitrary structured objects. */
function GenericEntries({ entries }: { entries: Array<[string, unknown]> }) {
  return (
    <dl className="space-y-2.5">
      {entries.map(([key, item]) => (
        <div key={key} className="rounded-xl border border-line/70 bg-subtle/30 px-3 py-2.5">
          <dt className="break-all font-mono text-[10px] font-semibold text-faint">{key}</dt>
          <dd className="mt-1.5 min-w-0 text-[13px] leading-6 text-ink">
            <GenericFieldValue value={item} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Keeps unexpected extra fields visible after a tailored record layout. */
function GenericExtras({ value, knownKeys }: { value: Record<string, unknown>; knownKeys: string[] }) {
  const known = new Set(knownKeys);
  const extras = Object.entries(value).filter(([key]) => !known.has(key));
  if (!extras.length) return null;
  return (
    <ReportSection title="其他字段">
      <GenericEntries entries={extras} />
    </ReportSection>
  );
}

/** Tailored IncidentReport layout: title, severity badge, findings and suggestions. */
function IncidentReportView({ value }: { value: Record<string, unknown> }) {
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  const severity = typeof value.severity === 'string' ? value.severity.trim() : asDisplayText(value.severity);
  const findings = listItems(value.findings);
  const suggestions = listItems(value.suggestions);
  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">事件分析</p>
          <h4 className="mt-1 text-sm font-semibold leading-5 text-ink">{title || '未命名事件'}</h4>
        </div>
        {severity && severity !== '—' && (
          <span className={cn('inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold', severityTone(severity))}>
            <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
            严重程度 · {severity}
          </span>
        )}
      </div>
      <ReportSection title="关键发现" count={findings.length}>
        <BulletList items={findings} tone="danger" emptyLabel="未记录具体发现" />
      </ReportSection>
      <ReportSection title="处理建议" count={suggestions.length}>
        <BulletList items={suggestions} tone="success" emptyLabel="暂无处理建议" />
      </ReportSection>
      <GenericExtras value={value} knownKeys={['title', 'severity', 'findings', 'suggestions']} />
    </div>
  );
}

/** Tailored OrderAnalysis layout: order identifier, status, amount and risk list. */
function OrderAnalysisView({ value }: { value: Record<string, unknown> }) {
  const orderId = value.orderId ?? value.order_id;
  const risks = listItems(value.risks);
  return (
    <div className="space-y-3.5">
      <div className="grid gap-2 sm:grid-cols-3">
        <MetricTile label="订单号" value={asDisplayText(orderId)} mono />
        <MetricTile label="状态" value={asDisplayText(value.status)} />
        <MetricTile label="金额" value={formatAmount(value.amount)} mono />
      </div>
      <ReportSection title="风险点" count={risks.length}>
        <BulletList items={risks} tone="warning" emptyLabel="未识别到异常风险" />
      </ReportSection>
      <GenericExtras value={value} knownKeys={['orderId', 'order_id', 'status', 'amount', 'risks']} />
    </div>
  );
}

/** Tailored CodeReviewReport layout: issues, improvements and a highlighted conclusion. */
function CodeReviewReportView({ value }: { value: Record<string, unknown> }) {
  const issues = listItems(value.issues);
  const improvements = listItems(value.improvements);
  const conclusion = typeof value.conclusion === 'string'
    ? value.conclusion
    : value.conclusion === null || value.conclusion === undefined
      ? ''
      : asDisplayText(value.conclusion);
  return (
    <div className="space-y-3.5">
      <ReportSection title="问题清单" count={issues.length}>
        <BulletList items={issues} tone="danger" emptyLabel="未发现问题" />
      </ReportSection>
      <ReportSection title="改进建议" count={improvements.length}>
        <BulletList items={improvements} tone="success" emptyLabel="暂无改进建议" />
      </ReportSection>
      <section className="rounded-xl border border-accent/20 bg-accent/[0.04] p-3">
        <h5 className="mb-1.5 text-[11px] font-semibold text-accent">审查结论</h5>
        <p className="whitespace-pre-wrap break-words text-[13px] leading-6 text-ink">{conclusion || '暂无结论'}</p>
      </section>
      <GenericExtras value={value} knownKeys={['issues', 'improvements', 'conclusion']} />
    </div>
  );
}

/** Generic fallback for arbitrary user-defined structured records. */
function GenericReportView({ value }: { value: Record<string, unknown> }) {
  const entries = Object.entries(value);
  if (!entries.length) return <p className="text-xs leading-5 text-faint">结构化结果为空对象。</p>;
  return <GenericEntries entries={entries} />;
}

/** Selects the tailored or generic report renderer for the validated record. */
function ReportView({ value, contractId, contractName }: { value: Record<string, unknown>; contractId: string; contractName: string }) {
  const kind = detectReportKind(contractId, contractName, value);
  if (kind === 'incident') return <IncidentReportView value={value} />;
  if (kind === 'code-review') return <CodeReviewReportView value={value} />;
  if (kind === 'order') return <OrderAnalysisView value={value} />;
  return <GenericReportView value={value} />;
}

/** Renders validated structured output with report, JSON and schema views plus copy feedback. */
export function StructuredOutputCard({ output, className }: StructuredOutputCardProps) {
  const [tab, setTab] = useState<ReportTab>('report');
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const copyTimerRef = useRef<number | null>(null);
  const panelId = useId();
  /** Roving-focus refs for ARIA tab keyboard navigation (P2). */
  const tabRefs = useRef<Record<ReportTab, HTMLButtonElement | null>>({ report: null, json: null, schema: null });

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const value = output.value;
  const contractId = output.contractId ?? '';
  const contractName = output.contractName?.trim() || contractId || '结构化输出';

  if (!output.valid || !value) {
    const violations = Array.isArray(output.violations) ? output.violations.filter(Boolean) : [];
    return (
      <div className={cn('my-3 rounded-xl border border-warning/30 bg-warning/[0.05] p-4', className)} role="alert">
        <div className="flex items-start gap-2.5">
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-ink">结构化输出未通过校验</p>
            <p className="mt-1 text-[11px] leading-5 text-muted">
              模板 {contractName} 未生成合法结果，暂不展示结构化内容。
              {output.correctionAttempts > 0 && ` 已尝试纠正 ${output.correctionAttempts} 次。`}
            </p>
            {violations.length > 0 && (
              <ul className="mt-2 space-y-1 rounded-lg border border-warning/20 bg-warning/[0.04] p-2.5">
                {violations.map((violation, index) => (
                  <li key={index} className="flex items-start gap-1.5 text-[11px] leading-5 text-warning">
                    <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                    <span className="min-w-0 flex-1 break-words">{violation}</span>
                  </li>
                ))}
              </ul>
            )}
            {output.rawJson && (
              <details className="mt-2">
                <summary className="cursor-pointer text-[11px] font-medium text-muted hover:text-ink">
                  查看原始输出
                </summary>
                <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-subtle/50 p-2.5 font-mono text-[10px] leading-4 text-muted">
                  {output.rawJson}
                </pre>
              </details>
            )}
          </div>
        </div>
      </div>
    );
  }

  const canonicalJson = prettyJson(value);

  const strategy = strategyLabel(output.strategyUsed);
  const isToolFallback = strategy === 'Tool Fallback';

  async function handleCopy(): Promise<void> {
    if (!canonicalJson) return;
    try {
      await copyText(canonicalJson);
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

  const tabs: Array<{ id: ReportTab; label: string; icon: ReactNode }> = [
    { id: 'report', label: '报告视图', icon: <FileText className="h-3.5 w-3.5" aria-hidden="true" /> },
    { id: 'json', label: 'JSON', icon: <Code2 className="h-3.5 w-3.5" aria-hidden="true" /> },
    { id: 'schema', label: 'Schema', icon: <Braces className="h-3.5 w-3.5" aria-hidden="true" /> },
  ];

  /** P2: ARIA tabs pattern — ArrowLeft/Right cycle, Home/End jump, roving tabIndex. */
  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, currentTab: ReportTab): void {
    const order: ReportTab[] = ['report', 'json', 'schema'];
    const currentIndex = order.indexOf(currentTab);
    let nextIndex: number | null = null;
    switch (event.key) {
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + order.length) % order.length;
        break;
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % order.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = order.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const nextTab = order[nextIndex];
    setTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

  return (
    <section className={cn('my-3 overflow-hidden rounded-xl border border-line/90 bg-surface shadow-sm', className)} aria-label="结构化输出结果">
      <header className="border-b border-line/70 bg-gradient-to-r from-success/[0.06] via-surface to-surface px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1.5 rounded-md bg-success/10 px-2 py-0.5 text-[10px] font-semibold text-success">
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              已通过 Schema + Record 校验
            </span>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h3 className="truncate text-sm font-semibold text-ink">{contractName}</h3>
              {contractId && <code className="font-mono text-[10px] text-faint">{contractId}</code>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
                isToolFallback
                  ? 'border-warning/25 bg-warning/10 text-warning'
                  : 'border-accent/25 bg-accent/10 text-accent',
              )}
            >
              {isToolFallback ? <ListChecks className="h-3 w-3" aria-hidden="true" /> : <Braces className="h-3 w-3" aria-hidden="true" />}
              {strategy}
            </span>
            {output.correctionAttempts > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-md border border-warning/25 bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                title="模型输出未一次通过校验，已自动重新生成"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                纠正 {output.correctionAttempts} 次
              </span>
            )}
          </div>
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-3 py-2">
        <div role="tablist" aria-label="结构化输出视图" className="inline-flex rounded-lg border border-line/70 bg-subtle/60 p-0.5">
          {tabs.map((item) => (
            <button
              key={item.id}
              ref={(el) => { tabRefs.current[item.id] = el; }}
              id={`${panelId}-${item.id}`}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              aria-controls={panelId}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => setTab(item.id)}
              onKeyDown={(event) => handleTabKeyDown(event, item.id)}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                tab === item.id ? 'bg-surface text-ink shadow-sm' : 'text-muted hover:text-ink',
              )}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className={cn(
            'flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            copyState === 'copied'
              ? 'bg-success/10 text-success'
              : copyState === 'error'
                ? 'bg-danger/10 text-danger'
                : 'text-muted hover:bg-subtle hover:text-ink',
          )}
          aria-label="复制结构化输出 JSON"
        >
          {copyState === 'copied' ? <Check className="h-3.5 w-3.5" /> : copyState === 'error' ? <CircleAlert className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copyState === 'copied' ? '已复制' : copyState === 'error' ? '复制失败' : '复制'}
        </button>
      </div>

      <div id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${tab}`} className="max-h-[30rem] overflow-auto">
        {tab === 'report' && (
          <div className="p-4">
            <ReportView value={value} contractId={contractId} contractName={contractName} />
          </div>
        )}
        {tab === 'json' && (
          <div className="bg-subtle/20 p-4">
            <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-5 text-ink">{canonicalJson}</pre>
          </div>
        )}
        {tab === 'schema' && (
          <div className="p-3">
            <JsonSchemaViewer schema={output.schema} />
          </div>
        )}
      </div>
    </section>
  );
}
