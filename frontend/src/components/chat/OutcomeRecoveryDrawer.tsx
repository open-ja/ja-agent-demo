import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ReceiptText, ShieldAlert, X } from 'lucide-react';
import type { OutcomeDisposition, OutcomeDispositionRequest, UnknownOutcome } from '../../types';
import type { ActionOutcome } from '../../store/StudioProvider';
import {
  OUTCOME_DISPOSITIONS,
  applyOutcomeConflict,
  buildOutcomeDispositionRequest,
  clearOutcomeConflict,
  createOutcomeDraft,
} from '../../lib/outcomeRecovery.ts';
import type { OutcomeRecoveryDraft } from '../../lib/outcomeRecovery.ts';
import { formatMoneyExact } from '../../lib/moneyFormat.ts';
import { cn, createOperationKey, prettyValue } from '../../lib/utils';
import { Button, IconButton } from '../ui/Button';

export interface OutcomeRecoveryDrawerProps {
  outcome: UnknownOutcome | null;
  onClose: () => void;
  onResolve: (intentId: string, request: OutcomeDispositionRequest) => Promise<ActionOutcome>;
}

/**
 * Slide-over reconciliation drawer for Ja 1.0.0 `OUTCOME_UNKNOWN` tool executions.
 * Displays real `DemoRefundLedger` voucher evidence and enforces explicit operator reasoning
 * across all four dispositions while preserving user drafts on HTTP 409 Conflict.
 *
 * @author kongweiguang
 */
export function OutcomeRecoveryDrawer({ outcome, onClose, onResolve }: OutcomeRecoveryDrawerProps) {
  const [draft, setDraft] = useState<OutcomeRecoveryDraft>(() => createOutcomeDraft());
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const lastIntentRef = useRef<string | null>(null);
  const opKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!outcome) return;
    if (lastIntentRef.current !== outcome.intentId) {
      lastIntentRef.current = outcome.intentId;
      opKeyRef.current = null;
      setDraft(createOutcomeDraft());
      setError(null);
      setConfirming(false);
    }
  }, [outcome]);

  useEffect(() => {
    if (!outcome) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [outcome, submitting, onClose]);

  if (!outcome) return null;

  const selectedMeta = OUTCOME_DISPOSITIONS.find((item) => item.value === draft.disposition) ?? OUTCOME_DISPOSITIONS[0];
  const ledger = outcome.ledgerRecord ?? null;

  function setDisposition(value: OutcomeDisposition): void {
    setDraft((current) => clearOutcomeConflict({ ...current, disposition: value }));
    setConfirming(false);
    setError(null);
  }

  async function handleConfirmSubmit(): Promise<void> {
    if (!outcome || submitting) return;
    const operationKey = opKeyRef.current ?? createOperationKey();
    opKeyRef.current = operationKey;
    const built = buildOutcomeDispositionRequest(outcome, draft, operationKey);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const result = await onResolve(outcome.intentId, built.request);
      if (result.ok) {
        opKeyRef.current = null;
        setConfirming(false);
        onClose();
      } else if (result.conflict) {
        opKeyRef.current = null;
        setConfirming(false);
        // Preserve user's disposition, reason, and confirmedResultText across 409 resync.
        setDraft((current) => applyOutcomeConflict(current, result.message));
      } else if (result.message) {
        setError(result.message);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[85] flex justify-end" role="dialog" aria-modal="true" aria-label="核对执行结果">
      <button
        type="button"
        className="absolute inset-0 cursor-default bg-black/35 backdrop-blur-[2px]"
        onClick={() => { if (!submitting) onClose(); }}
        aria-label="关闭核对抽屉"
        tabIndex={-1}
      />
      <aside className="relative flex h-full w-full max-w-[460px] animate-drawer-in flex-col border-l border-line bg-surface shadow-float">
        <header className="flex items-start gap-3 border-b border-line px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-danger/10 text-danger">
            <ShieldAlert className="h-[18px] w-[18px]" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-ink">核对未知执行结果</h2>
            <p className="mt-0.5 truncate font-mono text-[11px] text-faint">
              {outcome.toolName} · rev {outcome.revision} · attempt {outcome.attempt}
            </p>
          </div>
          <IconButton label="关闭" onClick={() => { if (!submitting) onClose(); }}>
            <X className="h-[18px] w-[18px]" />
          </IconButton>
        </header>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          {draft.conflictMessage && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/[0.08] p-3 text-xs leading-5 text-warning">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{draft.conflictMessage}</span>
            </div>
          )}

          {outcome.reconciliationHint && (
            <div className="rounded-xl border border-danger/20 bg-danger/[0.05] p-3 text-xs leading-5 text-danger">
              {outcome.reconciliationHint}
            </div>
          )}

          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
              <ReceiptText className="h-3.5 w-3.5 text-faint" aria-hidden="true" />
              账本凭证 (DemoRefundLedger)
            </h3>
            {ledger ? (
              <dl className="overflow-hidden rounded-xl border border-success/25 bg-success/[0.05] text-xs">
                <div className="flex items-center gap-2 border-b border-success/15 px-3 py-2 text-success">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="font-semibold">已检索到真实退款账本记录</span>
                </div>
                <div className="space-y-1.5 p-3 font-mono text-[11px]">
                  <div className="flex justify-between gap-3"><dt className="text-muted">refundId</dt><dd className="truncate text-ink">{ledger.refundId}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-muted">orderId</dt><dd className="truncate text-ink">{ledger.orderId}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-muted">amount</dt><dd className="tabular-nums text-ink">{formatMoneyExact(ledger.amount) ?? String(ledger.amount)}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-muted">executionKey</dt><dd className="truncate text-ink">{ledger.executionKey}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-muted">refundedAt</dt><dd className="text-ink">{ledger.refundedAt}</dd></div>
                  {ledger.reason && <div className="flex justify-between gap-3"><dt className="text-muted">reason</dt><dd className="text-right font-sans text-ink">{ledger.reason}</dd></div>}
                </div>
              </dl>
            ) : (
              <div className="rounded-xl border border-dashed border-line bg-subtle/40 p-3 text-xs leading-5 text-muted">
                暂未在本地退款台账中查询到 <code className="font-mono text-[11px]">{outcome.executionKey}</code> 对应的已落账凭证。
              </div>
            )}
          </section>

          {outcome.argumentSummary && Object.keys(outcome.argumentSummary).length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">脱敏调用参数</h3>
              <pre className="max-h-40 overflow-auto rounded-xl border border-line/70 bg-subtle/50 p-3 font-mono text-[11px] leading-5 text-muted">
                {prettyValue(outcome.argumentSummary)}
              </pre>
            </section>
          )}

          <section className="space-y-2.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">选择处置方式</h3>
            <div className="space-y-2" role="radiogroup" aria-label="人工核对处置方式">
              {OUTCOME_DISPOSITIONS.map((item) => {
                const selected = draft.disposition === item.value;
                return (
                  <label
                    key={item.value}
                    className={cn(
                      'flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors',
                      selected
                        ? item.tone === 'danger'
                          ? 'border-danger/40 bg-danger/[0.06]'
                          : item.tone === 'warning'
                            ? 'border-warning/40 bg-warning/[0.07]'
                            : item.tone === 'success'
                              ? 'border-success/40 bg-success/[0.06]'
                              : 'border-accent/40 bg-accent/[0.07]'
                        : 'border-line/80 bg-surface hover:bg-subtle/60',
                    )}
                  >
                    <input
                      type="radio"
                      name="outcome-disposition"
                      value={item.value}
                      checked={selected}
                      onChange={() => setDisposition(item.value)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[rgb(var(--accent))]"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-semibold text-ink">{item.label}</span>
                      <span className="mt-0.5 block text-[11px] leading-4 text-muted">{item.description}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </section>

          <section className="space-y-3">
            <label className="block">
              <span className="mb-1.5 block text-[11px] font-medium text-ink">
                核对依据与说明 <span className="text-danger">*</span>
              </span>
              <textarea
                rows={3}
                value={draft.reason}
                onChange={(event) => {
                  setDraft((current) => ({ ...current, reason: event.target.value }));
                  if (error) setError(null);
                }}
                placeholder="例如：已核对 DemoRefundLedger 凭证 REF-1024，确认退款已完成落账…"
                className="w-full resize-y rounded-xl border border-line bg-surface p-3 text-xs leading-5 text-ink outline-none placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/15"
              />
            </label>

            {selectedMeta.supportsConfirmedResult && (
              <label className="block">
                <span className="mb-1.5 block text-[11px] font-medium text-muted">确认结果文本（可选）</span>
                <input
                  type="text"
                  value={draft.confirmedResultText}
                  onChange={(event) => setDraft((current) => ({ ...current, confirmedResultText: event.target.value }))}
                  placeholder="例如：退款成功，凭证号 REF-1024"
                  className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-xs text-ink outline-none placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/15"
                />
              </label>
            )}

            {error && (
              <p role="alert" className="rounded-lg bg-danger/[0.06] px-3 py-2 text-[11px] text-danger">
                {error}
              </p>
            )}
          </section>
        </div>

        <footer className="safe-bottom border-t border-line bg-subtle/40 px-5 py-3.5">
          {!confirming ? (
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
                取消
              </Button>
              <Button
                type="button"
                variant={selectedMeta.tone === 'danger' ? 'danger' : 'primary'}
                size="sm"
                disabled={!draft.reason.trim() || submitting}
                onClick={() => setConfirming(true)}
              >
                下一步：确认处置
              </Button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="text-[11px] leading-4 text-muted">
                即将以 <span className="font-semibold text-ink">「{selectedMeta.label}」</span> 处置{' '}
                <code className="font-mono text-[10px]">{outcome.intentId}</code>，此操作将写入审计记录。
              </p>
              <div className="flex items-center justify-end gap-2">
                <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={() => setConfirming(false)}>
                  返回修改
                </Button>
                <Button
                  type="button"
                  variant={selectedMeta.tone === 'danger' ? 'danger' : 'primary'}
                  size="sm"
                  loading={submitting}
                  disabled={submitting}
                  onClick={() => void handleConfirmSubmit()}
                >
                  确认提交处置
                </Button>
              </div>
            </div>
          )}
        </footer>
      </aside>
    </div>
  );
}
