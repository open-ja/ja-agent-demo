import { useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  Clock3,
  GitBranch,
  HelpCircle,
  Laptop,
  LoaderCircle,
  Play,
  ShieldAlert,
  ShieldCheck,
  Square,
  XCircle,
} from 'lucide-react';
import type {
  ApprovalDecision,
  SuspensionBatch,
  SuspensionItem,
  SuspensionSubmitRequest,
} from '../../types';
import type { ActionOutcome } from '../../store/StudioProvider';
import {
  initialSuspensionFormValues,
  parseSuspensionInputSchema,
  validateSuspensionForm,
} from '../../lib/suspensionSchema.ts';
import { formatMoneyExact } from '../../lib/moneyFormat.ts';
import { cn, createOperationKey, prettyValue } from '../../lib/utils';
import { Button } from '../ui/Button';
import { ApprovalCountdown } from './ApprovalCountdown';

export interface SuspensionCardProps {
  batch: SuspensionBatch;
  onSubmitItem: (itemId: string, request: SuspensionSubmitRequest) => Promise<ActionOutcome>;
  onExpired?: () => void | Promise<void>;
  onAbort?: () => void | Promise<void>;
  className?: string;
}

const MONEY_KEYS = new Set(['amount', 'refundamount', 'price', 'unitprice', 'fee', 'total', 'cost']);

function formatSummaryValue(key: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  const normalized = key.replace(/[_\-\s]/g, '').toLowerCase();
  if (MONEY_KEYS.has(normalized)) {
    const exact = formatMoneyExact(value);
    if (exact !== null) return exact;
  }
  if (typeof value === 'object') return prettyValue(value);
  return String(value);
}

function isItemOpen(item: SuspensionItem): boolean {
  const s = (item.state ?? '').toUpperCase();
  return s === 'PENDING' || s === 'WAITING' || s === 'OPEN';
}

interface ResolvedItemMeta {
  label: string;
  badgeClass: string;
  icon: 'shield-check' | 'check' | 'ban' | 'clock' | 'x';
}

/**
 * Resolves closed suspension item badges accurately across Ja 1.0.0 terminal item states.
 * Prevents EXPIRED/CANCELLED items from rendering as `已提交` and distinguishes ANSWERED
 * approvals (approved vs denied) from answered input forms.
 */
function resolveClosedItemMeta(item: SuspensionItem, kind: 'APPROVAL' | 'INPUT' | 'CHILD_WAIT' | 'EXTERNAL_CALL'): ResolvedItemMeta {
  const state = (item.state ?? '').trim().toUpperCase();
  if (state === 'APPROVED') {
    return { label: '已批准', badgeClass: 'bg-success/10 text-success', icon: 'shield-check' };
  }
  if (state === 'ANSWERED') {
    if (kind === 'APPROVAL') {
      const approved = item.answer?.approved;
      if (approved === false) {
        return { label: '已拒绝', badgeClass: 'bg-danger/10 text-danger', icon: 'ban' };
      }
      return { label: '已批准', badgeClass: 'bg-success/10 text-success', icon: 'shield-check' };
    }
    if (kind === 'CHILD_WAIT') {
      return { label: '已完成', badgeClass: 'bg-success/10 text-success', icon: 'check' };
    }
    if (kind === 'EXTERNAL_CALL') {
      const isErr = item.answer?.isError === true || item.answer?.externalIsError === true;
      return isErr
        ? { label: '已回传错误', badgeClass: 'bg-danger/10 text-danger', icon: 'ban' }
        : { label: '已回传', badgeClass: 'bg-success/10 text-success', icon: 'check' };
    }
    return { label: '已提交', badgeClass: 'bg-success/10 text-success', icon: 'check' };
  }
  if (state === 'DENIED') {
    return { label: '已拒绝', badgeClass: 'bg-danger/10 text-danger', icon: 'ban' };
  }
  if (state === 'EXPIRED') {
    return { label: '已过期', badgeClass: 'bg-warning/10 text-warning', icon: 'clock' };
  }
  if (state === 'CANCELLED') {
    return { label: '已取消', badgeClass: 'bg-subtle text-muted', icon: 'x' };
  }
  if (state === 'COMPLETED') {
    return { label: '已完成', badgeClass: 'bg-success/10 text-success', icon: 'check' };
  }
  if (state === 'FAILED') {
    return { label: '已失败', badgeClass: 'bg-danger/10 text-danger', icon: 'ban' };
  }
  return { label: state || '已结束', badgeClass: 'bg-subtle text-muted', icon: 'clock' };
}

function ResolvedItemIcon({ icon, className }: { icon: ResolvedItemMeta['icon']; className?: string }) {
  if (icon === 'shield-check') return <ShieldCheck className={className} aria-hidden="true" />;
  if (icon === 'check') return <CheckCircle2 className={className} aria-hidden="true" />;
  if (icon === 'ban') return <Ban className={className} aria-hidden="true" />;
  if (icon === 'x') return <XCircle className={className} aria-hidden="true" />;
  return <Clock3 className={className} aria-hidden="true" />;
}

function ApprovalSuspensionItem({
  item,
  batch,
  onSubmitItem,
  onExpired,
}: {
  item: SuspensionItem;
  batch: SuspensionBatch;
  onSubmitItem: SuspensionCardProps['onSubmitItem'];
  onExpired?: () => void | Promise<void>;
}) {
  const approval = item.approval;
  const [reason, setReason] = useState('');
  const [showReason, setShowReason] = useState<'APPROVE' | 'DENY' | null>(null);
  const [busy, setBusy] = useState(false);
  const [expiredLocally, setExpiredLocally] = useState(false);
  const [expiredMessage, setExpiredMessage] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const opKeyRef = useRef<string | null>(null);

  if (!approval) return null;

  const open = isItemOpen(item);
  if (!open) {
    const meta = resolveClosedItemMeta(item, 'APPROVAL');
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line/80 bg-subtle/45 px-3 py-2 text-xs">
        <span className={cn(
          'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold',
          meta.badgeClass,
        )}>
          <ResolvedItemIcon icon={meta.icon} className="h-3 w-3" />
          {meta.label}
        </span>
        <span className="font-mono text-[11px] font-semibold text-ink">{approval.toolName}</span>
        {item.answeredBy && <span className="text-[11px] text-faint">处理人：{item.answeredBy}</span>}
      </div>
    );
  }

  const rows = Object.entries(approval.argumentSummary ?? {});
  const locked = busy || expiredLocally;

  async function submit(decision: ApprovalDecision): Promise<void> {
    if (locked) return;
    setBusy(true);
    setConflictMessage(null);
    const operationKey = opKeyRef.current ?? createOperationKey();
    opKeyRef.current = operationKey;
    try {
      const outcome = await onSubmitItem(item.itemId, {
        batchId: batch.batchId,
        expectedRevision: batch.revision,
        operationKey,
        decision,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      if (outcome.ok) {
        opKeyRef.current = null;
        setShowReason(null);
        setReason('');
      } else if (outcome.expired) {
        opKeyRef.current = null;
        setExpiredLocally(true);
        setExpiredMessage(outcome.message ?? '该审批项已过期或已在其他终端处理，正在同步最新状态…');
      } else if (outcome.conflict) {
        opKeyRef.current = null;
        setConflictMessage(outcome.message ?? '审批版本已变化，已同步最新状态并保留你填写的原因。');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="overflow-hidden rounded-xl border border-warning/30 bg-surface shadow-soft">
      <header className="flex flex-wrap items-center gap-2 border-b border-warning/15 bg-warning/[0.055] px-3 py-2.5">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-warning/25 bg-warning/10 text-warning">
          <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="rounded-md bg-warning/10 px-1.5 py-0.5 text-[10px] font-semibold text-warning">
          需要审批
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-ink">{approval.toolName}</span>
        {item.expiresAt && (
          <ApprovalCountdown
            expiresAt={item.expiresAt}
            serverTime={batch.serverTime}
            onExpired={onExpired}
            onExpiryReached={() => setExpiredLocally(true)}
            className="ml-auto"
          />
        )}
      </header>
      <div className="space-y-3 p-3">
        {expiredLocally && (
          <div role="status" className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/[0.08] px-3 py-2 text-[11px] leading-5 text-warning">
            <LoaderCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>{expiredMessage ?? '该审批项已到达截止时间，正在重新同步权威状态…'}</span>
          </div>
        )}
        {conflictMessage && !expiredLocally && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/[0.08] px-3 py-2 text-[11px] leading-5 text-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{conflictMessage}</span>
          </div>
        )}
        <p className="text-[13px] leading-5 text-ink">
          {approval.reason?.trim() || '该工具请求执行受保护操作，请确认后继续。'}
        </p>
        {rows.length > 0 && (
          <dl className="overflow-hidden rounded-lg border border-line/70 bg-subtle/35">
            {rows.map(([key, value], index) => (
              <div
                key={key}
                className={cn(
                  'grid grid-cols-[minmax(80px,auto)_minmax(0,1fr)] items-baseline gap-x-4 px-3 py-2',
                  index > 0 && 'border-t border-line/50',
                )}
              >
                <dt className="font-mono text-[11px] text-muted">{key}</dt>
                <dd className="min-w-0 break-words font-mono text-[11px] tabular-nums text-ink">
                  {formatSummaryValue(key, value)}
                </dd>
              </div>
            ))}
          </dl>
        )}

        {showReason ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit(showReason);
            }}
            className="space-y-2 rounded-lg border border-line/80 bg-subtle/40 p-2.5"
          >
            <input
              type="text"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={showReason === 'DENY' ? '拒绝原因（可选）' : '批准备注（可选）'}
              maxLength={500}
              disabled={locked}
              autoFocus
              className="h-8 w-full rounded-lg border border-line bg-surface px-2.5 text-xs text-ink outline-none placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/15"
            />
            <div className="flex items-center justify-end gap-2">
              <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setShowReason(null)}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant={showReason === 'DENY' ? 'danger' : 'primary'}
                loading={busy}
                disabled={locked}
              >
                {showReason === 'DENY' ? '确认拒绝' : '确认批准'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button type="button" size="sm" variant="danger" disabled={locked} onClick={() => setShowReason('DENY')}>
              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
              拒绝
            </Button>
            <button
              type="button"
              disabled={locked}
              onClick={() => setShowReason('APPROVE')}
              className="rounded-lg px-2 py-1 text-[11px] font-medium text-faint transition-colors hover:bg-subtle hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
            >
              + 备注
            </button>
            <Button type="button" size="sm" variant="primary" loading={busy} disabled={locked} onClick={() => void submit('APPROVE')}>
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              批准执行
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function InputSuspensionItem({
  item,
  batch,
  onSubmitItem,
  onExpired,
}: {
  item: SuspensionItem;
  batch: SuspensionBatch;
  onSubmitItem: SuspensionCardProps['onSubmitItem'];
  onExpired?: () => void | Promise<void>;
}) {
  const input = item.input;
  const fields = useMemo(() => parseSuspensionInputSchema(input?.schema), [input?.schema]);
  const [values, setValues] = useState<Record<string, unknown>>(() => initialSuspensionFormValues(fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [expiredLocally, setExpiredLocally] = useState(false);
  const [expiredMessage, setExpiredMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fieldRefs = useRef<Record<string, HTMLElement | null>>({});
  const formId = useId();
  const opKeyRef = useRef<string | null>(null);

  if (!input) return null;

  const open = isItemOpen(item);
  if (!open) {
    const meta = resolveClosedItemMeta(item, 'INPUT');
    return (
      <div className="rounded-xl border border-line/80 bg-subtle/45 px-3 py-2.5 text-xs">
        <div className="flex items-center gap-2">
          <ResolvedItemIcon icon={meta.icon} className={cn('h-3.5 w-3.5 shrink-0', meta.icon === 'check' ? 'text-success' : meta.icon === 'clock' ? 'text-warning' : 'text-muted')} />
          <span className="font-semibold text-ink">{input.title}</span>
          <span className={cn('ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium', meta.badgeClass)}>
            {meta.label}
          </span>
        </div>
      </div>
    );
  }

  function updateValue(key: string, value: unknown): void {
    setValues((current) => ({ ...current, [key]: value }));
    if (errors[key]) {
      setErrors((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting || expiredLocally) return;
    const validation = validateSuspensionForm(fields, values);
    if (!validation.valid) {
      setErrors(validation.errors);
      if (validation.firstErrorKey) {
        fieldRefs.current[validation.firstErrorKey]?.focus();
      }
      return;
    }
    setErrors({});
    setConflictMessage(null);
    setSubmitting(true);
    const operationKey = opKeyRef.current ?? createOperationKey();
    opKeyRef.current = operationKey;
    try {
      const outcome = await onSubmitItem(item.itemId, {
        batchId: batch.batchId,
        expectedRevision: batch.revision,
        operationKey,
        values: validation.normalizedValues,
      });
      if (outcome.ok) {
        opKeyRef.current = null;
      } else if (outcome.expired) {
        opKeyRef.current = null;
        setExpiredLocally(true);
        setExpiredMessage(outcome.message ?? '该表单已过期或已在其他终端处理，正在同步最新状态…');
      } else if (outcome.conflict) {
        opKeyRef.current = null;
        // Preserve ALL entered form values so the user never loses drafted input on 409.
        setConflictMessage(outcome.message ?? '表单版本已更新，已保留你的填写内容，请核对后重新提交。');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="overflow-hidden rounded-xl border border-accent/25 bg-surface shadow-soft">
      <header className="flex flex-wrap items-center gap-2 border-b border-accent/15 bg-accent/[0.05] px-3 py-2.5">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
          <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h4 className="truncate text-xs font-semibold text-ink">{input.title}</h4>
          {input.description && <p className="mt-0.5 text-[11px] leading-4 text-muted">{input.description}</p>}
        </div>
        <span className="shrink-0 rounded-md bg-accent/10 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
          需要补充信息
        </span>
        {item.expiresAt && (
          <ApprovalCountdown
            expiresAt={item.expiresAt}
            serverTime={batch.serverTime}
            subjectLabel="表单"
            onExpired={onExpired}
            onExpiryReached={() => setExpiredLocally(true)}
            className="ml-auto"
          />
        )}
      </header>

      <form id={formId} onSubmit={(event) => void handleSubmit(event)} className="space-y-3.5 p-3.5" noValidate>
        {expiredLocally && (
          <div role="status" className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/[0.08] px-3 py-2 text-[11px] leading-5 text-warning">
            <LoaderCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>{expiredMessage ?? '该表单已到达截止时间，正在重新同步权威状态…'}</span>
          </div>
        )}
        {conflictMessage && !expiredLocally && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/[0.08] px-3 py-2 text-[11px] leading-5 text-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{conflictMessage}</span>
          </div>
        )}

        {fields.map((field) => {
          const error = errors[field.key];
          const controlId = `${formId}-${field.key}`;
          const value = values[field.key];
          const commonInputClass = cn(
            'w-full rounded-xl border bg-surface px-3 text-xs text-ink outline-none transition placeholder:text-faint focus:ring-2',
            error
              ? 'border-danger/50 focus:border-danger focus:ring-danger/15'
              : 'border-line focus:border-accent/45 focus:ring-accent/15',
          );

          return (
            <div key={field.key} className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor={controlId} className="text-[11px] font-medium text-ink">
                  {field.label}
                  {field.required && <span className="ml-1 text-danger" aria-hidden="true">*</span>}
                </label>
                {field.description && <span className="text-[10px] text-faint">{field.description}</span>}
              </div>

              {field.kind === 'textarea' && (
                <textarea
                  ref={(el) => { fieldRefs.current[field.key] = el; }}
                  id={controlId}
                  rows={3}
                  disabled={submitting || expiredLocally}
                  value={String(value ?? '')}
                  onChange={(event) => updateValue(field.key, event.target.value)}
                  placeholder={field.placeholder}
                  aria-invalid={Boolean(error)}
                  className={cn(commonInputClass, 'resize-y py-2 leading-5 disabled:cursor-not-allowed disabled:opacity-60')}
                />
              )}

              {field.kind === 'text' && (
                <input
                  ref={(el) => { fieldRefs.current[field.key] = el; }}
                  id={controlId}
                  type="text"
                  disabled={submitting || expiredLocally}
                  value={String(value ?? '')}
                  onChange={(event) => updateValue(field.key, event.target.value)}
                  placeholder={field.placeholder}
                  aria-invalid={Boolean(error)}
                  className={cn(commonInputClass, 'h-9 disabled:cursor-not-allowed disabled:opacity-60')}
                />
              )}

              {field.kind === 'number' && (
                <input
                  ref={(el) => { fieldRefs.current[field.key] = el; }}
                  id={controlId}
                  type="number"
                  disabled={submitting || expiredLocally}
                  step={field.integerOnly ? 1 : 'any'}
                  min={field.min}
                  max={field.max}
                  value={String(value ?? '')}
                  onChange={(event) => updateValue(field.key, event.target.value)}
                  placeholder={field.placeholder}
                  aria-invalid={Boolean(error)}
                  className={cn(commonInputClass, 'h-9 font-mono tabular-nums disabled:cursor-not-allowed disabled:opacity-60')}
                />
              )}

              {field.kind === 'select' && (
                <select
                  ref={(el) => { fieldRefs.current[field.key] = el; }}
                  id={controlId}
                  disabled={submitting || expiredLocally}
                  value={String(value ?? '')}
                  onChange={(event) => updateValue(field.key, event.target.value)}
                  aria-invalid={Boolean(error)}
                  className={cn(commonInputClass, 'h-9 disabled:cursor-not-allowed disabled:opacity-60')}
                >
                  <option value="">请选择…</option>
                  {field.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              )}

              {field.kind === 'radio' && (
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={field.label}>
                  {field.options.map((opt, idx) => {
                    const checked = String(value ?? '') === opt.value;
                    return (
                      <label
                        key={opt.value}
                        className={cn(
                          'flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-xs transition-colors',
                          checked
                            ? 'border-accent/40 bg-accent/[0.08] font-medium text-accent'
                            : 'border-line bg-subtle/40 text-muted hover:text-ink',
                        )}
                      >
                        <input
                          ref={idx === 0 ? (el) => { fieldRefs.current[field.key] = el; } : undefined}
                          type="radio"
                          name={controlId}
                          value={opt.value}
                          checked={checked}
                          onChange={() => updateValue(field.key, opt.value)}
                          className="h-3.5 w-3.5 accent-[rgb(var(--accent))]"
                        />
                        {opt.label}
                      </label>
                    );
                  })}
                </div>
              )}

              {field.kind === 'multiselect' && (
                <div className="flex flex-wrap gap-2" role="group" aria-label={field.label}>
                  {field.options.map((opt, idx) => {
                    const list = Array.isArray(value) ? value.map(String) : [];
                    const checked = list.includes(opt.value);
                    return (
                      <label
                        key={opt.value}
                        className={cn(
                          'flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-xs transition-colors',
                          checked
                            ? 'border-accent/40 bg-accent/[0.08] font-medium text-accent'
                            : 'border-line bg-subtle/40 text-muted hover:text-ink',
                        )}
                      >
                        <input
                          ref={idx === 0 ? (el) => { fieldRefs.current[field.key] = el; } : undefined}
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const next = checked
                              ? list.filter((itemVal) => itemVal !== opt.value)
                              : [...list, opt.value];
                            updateValue(field.key, next);
                          }}
                          className="h-3.5 w-3.5 rounded accent-[rgb(var(--accent))]"
                        />
                        {opt.label}
                      </label>
                    );
                  })}
                </div>
              )}

              {field.kind === 'boolean' && (
                <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-line/80 bg-subtle/40 px-3 py-2 text-xs text-ink">
                  <input
                    ref={(el) => { fieldRefs.current[field.key] = el; }}
                    id={controlId}
                    type="checkbox"
                    checked={Boolean(value)}
                    onChange={(event) => updateValue(field.key, event.target.checked)}
                    className="h-4 w-4 rounded accent-[rgb(var(--accent))]"
                  />
                  <span>{field.description ?? field.label}</span>
                </label>
              )}

              {error && <p role="alert" className="text-[11px] text-danger">{error}</p>}
            </div>
          );
        })}

        <div className="flex items-center justify-end pt-1">
          <Button type="submit" size="sm" variant="primary" loading={submitting} disabled={submitting || expiredLocally}>
            提交答复
          </Button>
        </div>
      </form>
    </div>
  );
}

/** Read-only status card for CHILD_WAIT items — never renders external submit buttons. */
function ChildWaitSuspensionItem({ item }: { item: SuspensionItem }) {
  const wait = item.childWait;
  if (!wait) return null;
  const open = isItemOpen(item);
  const closedMeta = open ? null : resolveClosedItemMeta(item, 'CHILD_WAIT');
  return (
    <div className="rounded-xl border border-line/80 bg-subtle/45 px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line/70 bg-surface text-accent">
          <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-ink">{open ? '正在等待子任务完成' : '子任务等待已结束'}</p>
          <p className="mt-0.5 text-[11px] text-muted">
            {wait.requireAll ? '需全部完成' : '任一完成即可继续'} · 超时 {wait.timeoutSeconds}s
          </p>
        </div>
        {open ? (
          <span className="inline-flex items-center gap-1 rounded-md bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent" role="status">
            <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
            只读等待
          </span>
        ) : closedMeta && (
          <span className={cn('inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-medium', closedMeta.badgeClass)}>
            <ResolvedItemIcon icon={closedMeta.icon} className="h-3 w-3" />
            {closedMeta.label}
          </span>
        )}
      </div>
      {wait.childRunIds.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {wait.childRunIds.map((cid) => (
            <span
              key={cid}
              className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-surface px-2 py-0.5 font-mono text-[10px] text-muted"
            >
              <Clock3 className="h-3 w-3 text-faint" aria-hidden="true" />
              {cid}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Captures real browser viewport/locale/selection context for client-executed `EXTERNAL_CALL` tools. */
function captureBrowserExternalPayload(toolName: string, args: Record<string, unknown>): {
  content: string;
  details: Record<string, unknown>;
} {
  const timezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch {
      return '';
    }
  })();
  const includeViewport = args.includeViewport !== false;
  const includeSelection = args.includeSelection === true;
  const snapshot: Record<string, unknown> = {
    url: typeof window !== 'undefined' ? window.location.href : '',
    title: typeof document !== 'undefined' ? document.title : '',
    ...(includeViewport
      ? {
        viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 0,
        viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 0,
        devicePixelRatio: typeof window !== 'undefined' ? window.devicePixelRatio : 1,
      }
      : {}),
    ...(includeSelection
      ? {
        selection: typeof window !== 'undefined' ? (window.getSelection()?.toString() ?? '') : '',
      }
      : {}),
    language: typeof navigator !== 'undefined' ? navigator.language : '',
    timezone,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    capturedAt: new Date().toISOString(),
  };
  if (toolName !== 'browser_capture_context') {
    snapshot.executedTool = toolName;
    snapshot.arguments = args;
  }
  return {
    content: JSON.stringify(snapshot, null, 2),
    details: snapshot,
  };
}

/** Client-executed external tool suspension card with one-click capture and manual JSON override. */
function ExternalCallSuspensionItem({
  item,
  batch,
  onSubmitItem,
  onExpired,
}: {
  item: SuspensionItem;
  batch: SuspensionBatch;
  onSubmitItem: SuspensionCardProps['onSubmitItem'];
  onExpired?: () => void | Promise<void>;
}) {
  const ext = item.externalCall;
  const [manualOpen, setManualOpen] = useState(false);
  const [manualText, setManualText] = useState('');
  const [asError, setAsError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [expiredLocally, setExpiredLocally] = useState(false);
  const [expiredMessage, setExpiredMessage] = useState<string | null>(null);
  const opKeyRef = useRef<string | null>(null);

  if (!ext) return null;

  const open = isItemOpen(item);
  if (!open) {
    const meta = resolveClosedItemMeta(item, 'EXTERNAL_CALL');
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line/80 bg-subtle/45 px-3 py-2 text-xs">
        <span className={cn(
          'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold',
          meta.badgeClass,
        )}>
          <ResolvedItemIcon icon={meta.icon} className="h-3 w-3" />
          {meta.label}
        </span>
        <span className="font-mono text-[11px] font-semibold text-ink">{ext.toolName}</span>
        <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-faint">
          {ext.executionTarget || 'client'}
        </span>
      </div>
    );
  }

  const locked = busy || expiredLocally;
  const formattedArgs = prettyValue(ext.arguments ?? {});

  async function submitResult(content: string, isError: boolean, details?: Record<string, unknown>): Promise<void> {
    if (locked) return;
    setBusy(true);
    setErrorMessage(null);
    setConflictMessage(null);
    const operationKey = opKeyRef.current ?? createOperationKey();
    opKeyRef.current = operationKey;
    try {
      const outcome = await onSubmitItem(item.itemId, {
        batchId: batch.batchId,
        expectedRevision: batch.revision,
        operationKey,
        externalContent: content,
        externalIsError: isError,
        ...(details ? { externalDetails: details } : {}),
      });
      if (outcome.ok) {
        opKeyRef.current = null;
      } else if (outcome.expired) {
        opKeyRef.current = null;
        setExpiredLocally(true);
        setExpiredMessage(outcome.message ?? '该客户端工具请求已过期，正在同步最新状态…');
      } else if (outcome.conflict) {
        opKeyRef.current = null;
        // Preserve manual draft payload across 409 conflicts.
        setConflictMessage(outcome.message ?? '挂起批次版本已更新，已保留你编辑的返回值，请重新提交。');
      } else if (outcome.message) {
        setErrorMessage(outcome.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleAutoExecute(): Promise<void> {
    if (!ext) return;
    const captured = captureBrowserExternalPayload(ext.toolName, ext.arguments ?? {});
    setManualText(captured.content);
    setAsError(false);
    await submitResult(captured.content, false, captured.details);
  }

  async function handleManualSubmit(): Promise<void> {
    const trimmed = manualText.trim();
    if (!trimmed) {
      setErrorMessage('请输入要回传的内容或 JSON');
      return;
    }
    let parsedDetails: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedDetails = parsed as Record<string, unknown>;
      }
    } catch {
      // Allow plain-text / error string payloads without blocking submission.
    }
    await submitResult(trimmed, asError, parsedDetails);
  }

  return (
    <div className="overflow-hidden rounded-xl border border-accent/30 bg-surface shadow-soft">
      <header className="flex flex-wrap items-center gap-2 border-b border-accent/15 bg-accent/[0.055] px-3 py-2.5">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
          <Laptop className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="rounded-md bg-accent/10 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
          客户端工具
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-ink">{ext.toolName}</span>
        {ext.executionTarget && (
          <span className="rounded-md border border-line/70 bg-surface px-1.5 py-0.5 font-mono text-[10px] text-faint">
            {ext.executionTarget}
          </span>
        )}
        {item.expiresAt && (
          <ApprovalCountdown
            expiresAt={item.expiresAt}
            serverTime={batch.serverTime}
            subjectLabel="客户端工具"
            onExpired={onExpired}
            onExpiryReached={() => setExpiredLocally(true)}
            className="ml-auto"
          />
        )}
      </header>
      <div className="space-y-3 p-3">
        {expiredLocally && (
          <div role="status" className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/[0.08] px-3 py-2 text-[11px] leading-5 text-warning">
            <LoaderCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>{expiredMessage ?? '该请求已过期，正在重新同步权威状态…'}</span>
          </div>
        )}
        {conflictMessage && !expiredLocally && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/[0.08] px-3 py-2 text-[11px] leading-5 text-warning">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{conflictMessage}</span>
          </div>
        )}
        {errorMessage && (
          <div role="alert" className="rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2 text-[11px] leading-5 text-danger">
            {errorMessage}
          </div>
        )}
        <p className="text-[12px] leading-5 text-muted">
          该工具需由当前浏览器客户端执行并回传结果，完成后运行将继续。
        </p>
        {formattedArgs && formattedArgs !== '{}' && (
          <section>
            <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">
              调用参数 · JSON
            </h4>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-subtle/40 p-2.5 font-mono text-[11px] leading-5 text-muted">
              {formattedArgs}
            </pre>
          </section>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={locked}
            onClick={() => {
              setManualOpen((current) => {
                const next = !current;
                if (next && !manualText) {
                  setManualText(captureBrowserExternalPayload(ext.toolName, ext.arguments ?? {}).content);
                }
                return next;
              });
            }}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
          >
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', !manualOpen && '-rotate-90')} aria-hidden="true" />
            手动编辑返回值
          </button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            loading={busy}
            disabled={locked}
            onClick={() => void handleAutoExecute()}
          >
            {!busy && <Play className="h-3.5 w-3.5" aria-hidden="true" />}
            在浏览器执行并回传
          </Button>
        </div>

        {manualOpen && (
          <div className="space-y-2.5 rounded-lg border border-line/80 bg-subtle/40 p-3">
            <textarea
              rows={5}
              value={manualText}
              disabled={locked}
              onChange={(event) => {
                setManualText(event.target.value);
                opKeyRef.current = null;
                if (errorMessage) setErrorMessage(null);
              }}
              placeholder='{"ok": true, "message": "..."}'
              aria-label="客户端工具返回值"
              className="w-full resize-y rounded-lg border border-line bg-surface p-2.5 font-mono text-[11px] leading-5 text-ink outline-none placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/15 disabled:opacity-60"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex cursor-pointer items-center gap-2 text-[11px] text-muted">
                <input
                  type="checkbox"
                  checked={asError}
                  disabled={locked}
                  onChange={(event) => {
                    setAsError(event.target.checked);
                    opKeyRef.current = null;
                  }}
                  className="h-3.5 w-3.5 rounded accent-[rgb(var(--danger))]"
                />
                作为错误回传
              </label>
              <Button
                type="button"
                size="xs"
                variant={asError ? 'danger' : 'secondary'}
                loading={busy}
                disabled={locked}
                onClick={() => void handleManualSubmit()}
              >
                提交手动返回值
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Unified Ja 1.0.0 Suspension Card covering APPROVAL, INPUT (`ask_user`), EXTERNAL_CALL, and read-only CHILD_WAIT items.
 * Zero legacy ApprovalBatchView shims and zero fake optimistic completions.
 *
 * @author kongweiguang
 */
export function SuspensionCard({ batch, onSubmitItem, onExpired, onAbort, className }: SuspensionCardProps) {
  const [aborting, setAborting] = useState(false);
  const openCount = batch.items.filter(isItemOpen).length;
  const hasActionable = batch.items.some((item) => isItemOpen(item) && item.kind !== 'CHILD_WAIT');

  async function handleAbort(): Promise<void> {
    if (!onAbort || aborting) return;
    setAborting(true);
    try {
      await onAbort();
    } finally {
      setAborting(false);
    }
  }

  return (
    <section
      role="region"
      aria-label={`运行挂起批次，待处理 ${openCount} 项`}
      data-suspension-batch={batch.batchId}
      className={cn('space-y-2.5', className)}
    >
      <header className="flex flex-wrap items-center gap-2 px-1">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted">
          <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-warning" aria-hidden="true" />
          <span>
            挂起批次 · rev <span className="font-mono tabular-nums text-ink">{batch.revision}</span>
            {openCount > 0 && ` · 剩余 ${openCount} 项`}
          </span>
        </span>
        {onAbort && hasActionable && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto h-7 px-2.5 text-[11px]"
            onClick={() => void handleAbort()}
            loading={aborting}
            disabled={aborting}
            title="终止本次运行（而非仅收起当前待处理卡片）"
          >
            {!aborting && <Square className="h-3 w-3" aria-hidden="true" />}
            取消本次运行
          </Button>
        )}
      </header>
      {onAbort && hasActionable && (
        <p className="px-1 text-[11px] text-faint">
          提示：点击「取消本次运行」将直接终止整次任务，而非仅跳过当前审批或表单。
        </p>
      )}

      <div className="space-y-2.5">
        {batch.items.map((item) => {
          if (item.kind === 'APPROVAL') {
            return (
              <ApprovalSuspensionItem
                key={item.itemId}
                item={item}
                batch={batch}
                onSubmitItem={onSubmitItem}
                onExpired={onExpired}
              />
            );
          }
          if (item.kind === 'INPUT') {
            return (
              <InputSuspensionItem
                key={item.itemId}
                item={item}
                batch={batch}
                onSubmitItem={onSubmitItem}
                onExpired={onExpired}
              />
            );
          }
          if (item.kind === 'EXTERNAL_CALL') {
            return (
              <ExternalCallSuspensionItem
                key={item.itemId}
                item={item}
                batch={batch}
                onSubmitItem={onSubmitItem}
                onExpired={onExpired}
              />
            );
          }
          return <ChildWaitSuspensionItem key={item.itemId} item={item} />;
        })}
      </div>
    </section>
  );
}
