import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Ban,
  ChevronDown,
  CircleSlash2,
  Clock3,
  Code2,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ApprovalDecision, ApprovalItem, ApprovalStatus } from '../../types';
import { cn, prettyValue } from '../../lib/utils';
import { formatMoneyExact } from '../../lib/moneyFormat.ts';
import { Button } from '../ui/Button';
import { ApprovalCountdown } from './ApprovalCountdown';

export type ApprovalDecisionCallback = (
  approvalId: string,
  decision: ApprovalDecision,
  reason?: string,
  expectedSessionVersion?: number,
) => Promise<boolean | void> | boolean | void;

export interface ApprovalCardProps {
  item: ApprovalItem;
  expectedSessionVersion: number;
  serverTime: string;
  /** Per-item lock owned by the batch/container; combined with the card's own in-flight guard. */
  busy?: boolean;
  onDecision: ApprovalDecisionCallback;
  onExpired?: () => void | Promise<void>;
  className?: string;
}
const ARGUMENT_LABELS: Record<string, string> = {
  orderid: '订单编号',
  orderno: '订单编号',
  ordernumber: '订单编号',
  amount: '金额',
  refundamount: '退款金额',
  currency: '币种',
  account: '收款账户',
  accountno: '收款账户',
  accountnumber: '收款账户',
  cardno: '收款账户',
  cardnumber: '收款账户',
  targetaccount: '收款账户',
  recipient: '收件人',
  recipientaccount: '收款账户',
  email: '邮箱',
  mail: '邮箱',
  to: '收件人',
  subject: '主题',
  body: '内容',
  message: '内容',
  content: '内容',
  path: '路径',
  filepath: '文件路径',
  file: '文件',
  filename: '文件名',
  url: '地址',
  command: '命令',
  query: '查询条件',
  sql: 'SQL',
  userid: '用户编号',
  customerid: '客户编号',
  sessionid: '会话编号',
  runid: '运行编号',
  reason: '原因',
  note: '备注',
  description: '说明',
  status: '状态',
  action: '操作',
  method: '方法',
  environment: '环境',
  limit: '数量限制',
  count: '数量',
  quantity: '数量',
  price: '单价',
  total: '合计',
  items: '条目',
};

const MONEY_KEYS = new Set(['amount', 'refundamount', 'price', 'unitprice', 'fee', 'total', 'cost']);

function normalizeArgumentKey(key: string): string {
  return key.replace(/[_\-\s]/g, '').toLowerCase();
}

function argumentLabel(key: string, toolName: string): string {
  const normalized = normalizeArgumentKey(key);
  if (normalized === 'amount' && toolName.toLowerCase().includes('refund')) return '退款金额';
  return ARGUMENT_LABELS[normalized] ?? key;
}

/** Legacy numeric path — only used when the value is already a JS number (no string source). */
function formatMoney(value: number): string {
  const exact = formatMoneyExact(value);
  if (exact !== null) return exact;
  return `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

interface SummaryRow {
  key: string;
  label: string;
  display: string;
  full: string;
  mono: boolean;
}

function formatSummaryValue(key: string, value: unknown): Omit<SummaryRow, 'key' | 'label'> {
  if (value === null || value === undefined || value === '') {
    return { display: '—', full: '', mono: false };
  }
  if (typeof value === 'boolean') {
    return { display: value ? '是' : '否', full: String(value), mono: false };
  }
  const moneyKey = MONEY_KEYS.has(normalizeArgumentKey(key));
  if (typeof value === 'number') {
    if (moneyKey && Number.isFinite(value)) {
      const formatted = formatMoney(value);
      return { display: formatted, full: formatted, mono: true };
    }
    return { display: value.toLocaleString('zh-CN'), full: String(value), mono: true };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { display: '—', full: '', mono: false };
    if (moneyKey) {
      // P1-03: format the decimal STRING directly — never via Number() which loses precision.
      const formatted = formatMoneyExact(trimmed);
      if (formatted !== null) {
        return { display: formatted, full: formatted, mono: true };
      }
    }
    const display = trimmed.length > 180 ? `${trimmed.slice(0, 180)}…` : trimmed;
    const mono = /order|account|card|id$|url|path|command|key|token|code|email/m.test(key)
      || /^[A-Z]{2,}-\S+$/.test(trimmed);
    return { display, full: trimmed, mono };
  }
  let serialized = '';
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    serialized = String(value);
  }
  const display = serialized.length > 180 ? `${serialized.slice(0, 180)}…` : serialized;
  return { display, full: serialized, mono: true };
}

function buildSummaryRows(summary: Record<string, unknown> | null | undefined, toolName: string): SummaryRow[] {
  if (!summary || typeof summary !== 'object') return [];
  return Object.entries(summary).map(([key, value]) => ({
    key,
    label: argumentLabel(key, toolName),
    ...formatSummaryValue(key, value),
  }));
}

function approveActionLabel(toolName: string): string {
  const normalized = toolName.toLowerCase();
  if (normalized.includes('refund')) return '批准退款';
  if (normalized.includes('delete') || normalized.includes('remove')) return '批准删除';
  if (normalized.includes('send') || normalized.includes('email') || normalized.includes('notify')) return '批准发送';
  if (normalized.includes('transfer') || normalized.includes('payment') || normalized.includes('pay')) return '批准转账';
  if (normalized.includes('publish') || normalized.includes('deploy')) return '批准发布';
  if (normalized.includes('update') || normalized.includes('modify') || normalized.includes('write')) return '批准修改';
  return '批准执行';
}

interface ResolvedMeta {
  label: string;
  Icon: LucideIcon;
  badgeClass: string;
  rowClass: string;
}

const RESOLVED_META: Record<Exclude<ApprovalStatus, 'PENDING'>, ResolvedMeta> = {
  APPROVED: {
    label: '已批准',
    Icon: ShieldCheck,
    badgeClass: 'bg-success/10 text-success',
    rowClass: 'border-success/20 bg-success/[0.04]',
  },
  DENIED: {
    label: '已拒绝',
    Icon: Ban,
    badgeClass: 'bg-danger/[0.08] text-danger/85',
    rowClass: 'border-danger/20 bg-danger/[0.04]',
  },
  EXPIRED: {
    label: '已过期',
    Icon: Clock3,
    badgeClass: 'bg-subtle text-faint',
    rowClass: 'border-line/80 bg-subtle/45',
  },
  CANCELLED: {
    label: '已取消',
    Icon: CircleSlash2,
    badgeClass: 'bg-subtle text-muted',
    rowClass: 'border-line/80 bg-subtle/45',
  },
};

const FALLBACK_RESOLVED_META: ResolvedMeta = {
  label: '已结束',
  Icon: CircleSlash2,
  badgeClass: 'bg-subtle text-muted',
  rowClass: 'border-line/80 bg-subtle/45',
};

function formatResolvedAt(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  const pad = (part: number): string => String(part).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return sameDay ? time : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

/** Terminal approvals collapse into a scannable status line so history stays quiet. */
function ResolvedApprovalRow({ item, className }: { item: ApprovalItem; className?: string }) {
  const status = item.status as Exclude<ApprovalStatus, 'PENDING'>;
  const meta = RESOLVED_META[status] ?? FALLBACK_RESOLVED_META;
  const resolution = item.resolution;
  const reason = resolution?.reason?.trim()
    || (item.status === 'EXPIRED' ? '等待超时，已自动过期' : item.status === 'CANCELLED' ? '运行已取消，审批作废' : '');
  const decidedBy = resolution?.decidedBy?.trim();
  const decidedAt = resolution?.decidedAt ?? (item.status === 'EXPIRED' ? item.expiresAt : null);
  const timeText = formatResolvedAt(decidedAt);

  return (
    <div
      role="region"
      aria-label={`${item.toolName} 审批结果：${meta.label}`}
      data-approval-id={item.approvalId}
      className={cn(
        'flex animate-fade-slide flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border px-3 py-2.5 text-xs transition-colors',
        meta.rowClass,
        className,
      )}
    >
      <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold', meta.badgeClass)}>
        <meta.Icon className="h-3 w-3" aria-hidden="true" />
        {meta.label}
      </span>
      <span className="max-w-[42%] truncate font-mono text-[11px] font-semibold text-ink" title={item.toolName}>
        {item.toolName}
      </span>
      {decidedBy && (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted" title="审批人">
          <UserCheck className="h-3 w-3 text-faint" aria-hidden="true" />
          <span className="sr-only">审批人：</span>
          <span>{decidedBy}</span>
        </span>
      )}
      {reason && (
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted" title={reason}>
          {reason}
        </span>
      )}
      {timeText && (
        <span
          className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-faint"
          title={decidedAt ?? undefined}
        >
          {timeText}
        </span>
      )}
    </div>
  );
}

/** Pending approval card mirrors the ToolCallCard surface while keeping approve one click away. */
function PendingApprovalCard({
  item,
  expectedSessionVersion,
  serverTime,
  busy = false,
  onDecision,
  onExpired,
  className,
}: ApprovalCardProps) {
  const [showParams, setShowParams] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [approving, setApproving] = useState(false);
  const [approveReason, setApproveReason] = useState('');
  const [pendingDecision, setPendingDecision] = useState<ApprovalDecision | null>(null);
  /** P2-12: set when the countdown reaches zero — locks all decision buttons immediately. */
  const [expiredLocally, setExpiredLocally] = useState(false);
  const inFlightRef = useRef(false);
  const rejectInputRef = useRef<HTMLInputElement>(null);
  const approveInputRef = useRef<HTMLInputElement>(null);
  const rejectTriggerRef = useRef<HTMLSpanElement>(null);
  const approveTriggerRef = useRef<HTMLSpanElement>(null);
  const reasonId = useId();
  const paramsId = useId();
  const rejectInputId = useId();
  const approveInputId = useId();

  const rows = buildSummaryRows(item.argumentSummary, item.toolName);
  const parametersText = prettyValue(item.argumentSummary ?? {});
  const reasonText = item.reason?.trim();
  const locked = busy || pendingDecision !== null || expiredLocally;
  const approveLabel = approveActionLabel(item.toolName);

  useEffect(() => {
    if (!rejecting) return;
    rejectInputRef.current?.focus();
  }, [rejecting]);

  useEffect(() => {
    if (!approving) return;
    approveInputRef.current?.focus();
  }, [approving]);

  /** P2-12: countdown reached zero — lock buttons immediately while server state refreshes. */
  function handleExpiryReached(): void {
    setExpiredLocally(true);
    setRejecting(false);
    setApproving(false);
  }

  async function submitDecision(decision: ApprovalDecision, reason?: string): Promise<boolean> {
    if (inFlightRef.current || locked || item.status !== 'PENDING') return false;
    inFlightRef.current = true;
    setPendingDecision(decision);
    try {
      const result = await onDecision(item.approvalId, decision, reason, expectedSessionVersion);
      return result !== false;
    } catch {
      // The store owns error toasts; keeping the card interactive enables an immediate retry.
      return false;
    } finally {
      inFlightRef.current = false;
      setPendingDecision(null);
    }
  }

  function openReject(): void {
    if (locked) return;
    setApproving(false);
    setRejecting(true);
  }

  function closeReject(): void {
    if (pendingDecision !== null) return;
    setRejecting(false);
    setRejectReason('');
    window.requestAnimationFrame(() => {
      rejectTriggerRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    });
  }

  function openApprove(): void {
    if (locked) return;
    setRejecting(false);
    setApproving(true);
  }

  function closeApprove(): void {
    if (pendingDecision !== null) return;
    setApproving(false);
    setApproveReason('');
    window.requestAnimationFrame(() => {
      approveTriggerRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    });
  }

  async function handleRejectSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (locked) return;
    const trimmed = rejectReason.trim();
    const accepted = await submitDecision('DENY', trimmed || undefined);
    if (accepted) {
      setRejecting(false);
      setRejectReason('');
    }
  }

  async function handleApproveSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (locked) return;
    const trimmed = approveReason.trim();
    const accepted = await submitDecision('APPROVE', trimmed || undefined);
    if (accepted) {
      setApproving(false);
      setApproveReason('');
    }
  }

  function handleRejectKeyDown(event: ReactKeyboardEvent<HTMLFormElement>): void {
    // Guard IME composition so confirming Chinese input never submits an accidental denial.
    if (event.key === 'Enter' && event.nativeEvent.isComposing) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && pendingDecision === null) {
      event.preventDefault();
      closeReject();
    }
  }

  function handleApproveKeyDown(event: ReactKeyboardEvent<HTMLFormElement>): void {
    if (event.key === 'Enter' && event.nativeEvent.isComposing) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && pendingDecision === null) {
      event.preventDefault();
      closeApprove();
    }
  }

  return (
    <section
      role="region"
      aria-label={`审批请求：${item.toolName}`}
      aria-describedby={reasonId}
      aria-busy={locked}
      data-approval-id={item.approvalId}
      className={cn(
        'animate-fade-slide overflow-hidden rounded-xl border border-warning/30 bg-surface shadow-soft transition-colors',
        className,
      )}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-warning/15 bg-warning/[0.055] px-3 py-2.5">
        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-warning/25 bg-warning/10 text-warning"
          aria-hidden="true"
        >
          <ShieldAlert className="h-3.5 w-3.5" />
        </span>
        <span className="inline-flex shrink-0 items-center rounded-md bg-warning/10 px-1.5 py-0.5 text-[10px] font-semibold text-warning">
          需要你的批准
        </span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-ink"
          title={item.toolName}
        >
          {item.toolName}
        </span>
        <ApprovalCountdown
          expiresAt={item.expiresAt}
          serverTime={serverTime}
          onExpired={onExpired}
          onExpiryReached={handleExpiryReached}
          className="ml-auto"
        />
      </header>

      <div className="space-y-3 p-3">
        <p id={reasonId} className="text-pretty text-[13px] leading-5 text-ink">
          {reasonText || '该工具请求执行受保护操作，请确认后继续。'}
        </p>

        {rows.length > 0 && (
          <dl className="overflow-hidden rounded-lg border border-line/70 bg-subtle/35">
            {rows.map((row, index) => (
              <div
                key={row.key}
                className={cn(
                  'grid grid-cols-[minmax(76px,auto)_minmax(0,1fr)] items-baseline gap-x-4 px-3 py-2',
                  index > 0 && 'border-t border-line/50',
                )}
              >
                <dt className="text-[11px] leading-5 text-muted">{row.label}</dt>
                <dd
                  className={cn(
                    'min-w-0 break-words text-[12px] leading-5 text-ink',
                    row.mono && 'font-mono text-[11px] tabular-nums',
                  )}
                  title={row.full && row.full !== row.display ? row.full : undefined}
                >
                  {row.display}
                </dd>
              </div>
            ))}
          </dl>
        )}

        <div>
          <button
            type="button"
            onClick={() => setShowParams((current) => !current)}
            aria-expanded={showParams}
            aria-controls={paramsId}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          >
            <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
            {showParams ? '收起参数' : '查看参数'}
            <ChevronDown
              className={cn('h-3.5 w-3.5 transition-transform duration-200', showParams && 'rotate-180')}
              aria-hidden="true"
            />
          </button>
          {showParams && (
            <div id={paramsId} className="mt-2 animate-fade-slide">
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-subtle/50 p-3 font-mono text-[11px] leading-5 text-muted">
                {parametersText}
              </pre>
            </div>
          )}
        </div>

        {!rejecting && !approving ? (
          <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
            <span ref={rejectTriggerRef} className="inline-flex">
              <Button
                type="button"
                variant="danger"
                size="sm"
                onClick={openReject}
                disabled={locked}
                title="拒绝并可选填写原因"
              >
                <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                拒绝
              </Button>
            </span>
            {/* UX: ONE crisp primary approve action. An optional note is a compact subtle
                toggle link instead of a second competing approve button. */}
            <button
              type="button"
              onClick={openApprove}
              disabled={locked}
              className="rounded-lg px-2 py-1 text-[11px] font-medium text-faint transition-colors hover:bg-subtle hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
              title="为本次批准添加可选备注"
            >
              + 添加审批备注
            </button>
            <span ref={approveTriggerRef} className="inline-flex">
              <Button
                type="button"
                variant="primary"
                size="sm"
                className="min-w-[96px]"
                onClick={() => void submitDecision('APPROVE')}
                loading={pendingDecision === 'APPROVE'}
                disabled={locked}
                aria-busy={pendingDecision === 'APPROVE'}
                title="批准（可通过“+ 添加审批备注”附言）"
              >
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                {approveLabel}
              </Button>
            </span>
          </div>
        ) : rejecting ? (
          <form
            onSubmit={(event) => void handleRejectSubmit(event)}
            onKeyDown={handleRejectKeyDown}
            className="animate-fade-slide space-y-2 rounded-lg border border-danger/20 bg-danger/[0.04] p-2.5"
          >
            <label htmlFor={rejectInputId} className="block text-[11px] font-medium text-muted">
              拒绝原因（可选）
            </label>
            <input
              ref={rejectInputRef}
              id={rejectInputId}
              type="text"
              value={rejectReason}
              onChange={(event) => setRejectReason(event.target.value)}
              maxLength={500}
              placeholder="例如：金额与订单不符"
              disabled={locked}
              autoComplete="off"
              className="h-8 w-full rounded-lg border border-line bg-surface px-2.5 text-xs text-ink placeholder:text-faint transition-colors focus:border-danger/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-danger/40 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={closeReject}
                disabled={pendingDecision !== null}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="danger"
                size="sm"
                className="min-w-[88px]"
                loading={pendingDecision === 'DENY'}
                disabled={busy || expiredLocally || (pendingDecision !== null && pendingDecision !== 'DENY')}
                aria-busy={pendingDecision === 'DENY'}
              >
                确认拒绝
              </Button>
            </div>
          </form>
        ) : (
          <form
            onSubmit={(event) => void handleApproveSubmit(event)}
            onKeyDown={handleApproveKeyDown}
            className="animate-fade-slide space-y-2 rounded-lg border border-success/20 bg-success/[0.04] p-2.5"
          >
            <label htmlFor={approveInputId} className="block text-[11px] font-medium text-muted">
              批准备注（可选）
            </label>
            <input
              ref={approveInputRef}
              id={approveInputId}
              type="text"
              value={approveReason}
              onChange={(event) => setApproveReason(event.target.value)}
              maxLength={500}
              placeholder="例如：已核对订单与退款金额"
              disabled={locked}
              autoComplete="off"
              className="h-8 w-full rounded-lg border border-line bg-surface px-2.5 text-xs text-ink placeholder:text-faint transition-colors focus:border-success/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-success/40 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={closeApprove}
                disabled={pendingDecision !== null}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                className="min-w-[88px]"
                loading={pendingDecision === 'APPROVE'}
                disabled={busy || expiredLocally || (pendingDecision !== null && pendingDecision !== 'APPROVE')}
                aria-busy={pendingDecision === 'APPROVE'}
              >
                确认批准
              </Button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}

/** HITL approval surface: pending items stay actionable, terminal items collapse automatically. */
export function ApprovalCard(props: ApprovalCardProps) {
  if (props.item.status !== 'PENDING') {
    return <ResolvedApprovalRow item={props.item} className={props.className} />;
  }
  return <PendingApprovalCard {...props} />;
}
