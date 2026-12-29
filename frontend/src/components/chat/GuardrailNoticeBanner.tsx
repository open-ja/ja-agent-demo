/* SPDX-License-Identifier: Apache-2.0 */
import { Pencil, ShieldAlert, ShieldBan, ShieldCheck, X } from 'lucide-react';
import type { GuardrailNotice } from '../../types';
import { cn } from '../../lib/utils';
import { Button, IconButton } from '../ui/Button';

export interface GuardrailNoticeBannerProps {
  notice: GuardrailNotice;
  onEditAndResend?: (text: string) => void;
  onDismiss?: () => void;
  className?: string;
}

function actionMeta(action: string): { label: string; badgeClass: string; borderClass: string; bgClass: string; icon: 'block' | 'redact' | 'warn' } {
  const upper = (action ?? '').trim().toUpperCase();
  if (upper === 'BLOCK' || upper === 'REJECT' || upper === 'DENY') {
    return {
      label: 'BLOCK',
      badgeClass: 'bg-danger/10 text-danger',
      borderClass: 'border-danger/25',
      bgClass: 'bg-danger/[0.05]',
      icon: 'block',
    };
  }
  if (upper === 'REDACT' || upper === 'MASK') {
    return {
      label: 'REDACT',
      badgeClass: 'bg-warning/15 text-warning',
      borderClass: 'border-warning/30',
      bgClass: 'bg-warning/[0.06]',
      icon: 'redact',
    };
  }
  return {
    label: upper || 'WARN',
    badgeClass: 'bg-warning/10 text-warning',
    borderClass: 'border-warning/25',
    bgClass: 'bg-warning/[0.05]',
    icon: 'warn',
  };
}

/**
 * Calm inline banner surfacing Ja input/output guardrail interventions (`BLOCK` / `REDACT` / `WARN`).
 *
 * @author kongweiguang
 */
export function GuardrailNoticeBanner({ notice, onEditAndResend, onDismiss, className }: GuardrailNoticeBannerProps) {
  const meta = actionMeta(notice.action);
  const Icon = meta.icon === 'block' ? ShieldBan : meta.icon === 'redact' ? ShieldCheck : ShieldAlert;
  const canEdit = Boolean(onEditAndResend && (meta.icon === 'block' || notice.excerpt));

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'flex animate-fade-slide flex-wrap items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs leading-5',
        meta.borderClass,
        meta.bgClass,
        className,
      )}
    >
      <Icon
        className={cn('mt-0.5 h-4 w-4 shrink-0', meta.icon === 'block' ? 'text-danger' : 'text-warning')}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={cn('font-semibold', meta.icon === 'block' ? 'text-danger' : 'text-warning')}>
            护栏已介入
          </span>
          <span className="rounded bg-surface/85 px-1.5 py-0.5 font-mono text-[10px] text-ink">
            {notice.guardrailName}
          </span>
          <span className={cn('rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold', meta.badgeClass)}>
            {meta.label}
          </span>
          {notice.stage && (
            <span className="rounded bg-surface/70 px-1.5 py-0.5 font-mono text-[10px] text-faint">
              {notice.stage}
            </span>
          )}
        </div>
        {notice.reason && <p className="mt-1 break-words text-[11px] leading-5 text-ink">{notice.reason}</p>}
        {notice.excerpt && (
          <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/70 bg-surface/80 px-2.5 py-1.5 font-mono text-[11px] leading-4 text-muted">
            {notice.excerpt}
          </pre>
        )}
      </div>
      {(canEdit || onDismiss) && (
        <div className="flex shrink-0 items-center gap-1">
          {canEdit && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => onEditAndResend?.(notice.excerpt ?? '')}
            >
              <Pencil className="h-3 w-3" aria-hidden="true" />
              编辑并重发
            </Button>
          )}
          {onDismiss && (
            <IconButton
              label="关闭护栏提示"
              size="xs"
              onClick={onDismiss}
            >
              <X className="h-3.5 w-3.5" />
            </IconButton>
          )}
        </div>
      )}
    </div>
  );
}
