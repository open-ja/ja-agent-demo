/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, CheckCircle2, Copy, ReceiptText, ShieldAlert, X } from 'lucide-react';
import type { OutcomeDisposition, OutcomeDispositionRequest, UnknownOutcome } from '../../types';
import type { ActionOutcome } from '../../store/StudioProvider';
import {
  OUTCOME_DISPOSITIONS,
  applyOutcomeConflict,
  clearOutcomeConflict,
  createOutcomeDraft,
} from '../../lib/outcomeRecovery.ts';
import type { OutcomeRecoveryDraft } from '../../lib/outcomeRecovery.ts';
import { formatMoneyExact } from '../../lib/moneyFormat.ts';
import { cn, copyText, createOperationKey, prettyValue } from '../../lib/utils';
import { Button, IconButton } from '../ui/Button';
import { useOverlay } from '../ui/useOverlay';

export interface OutcomeRecoveryDrawerProps {
  outcome: UnknownOutcome | null;
  onClose: () => void;
  onResolve: (intentId: string, request: OutcomeDispositionRequest) => Promise<ActionOutcome>;
}

const MAX_REASON_LENGTH = 500;
const MAX_CONFIRMED_RESULT_LENGTH = 4000;
const focusableSelector = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Slide-over reconciliation drawer for Ja 1.0.0 `OUTCOME_UNKNOWN` tool executions.
 * Requires an explicit operator disposition choice (never silently preselecting `CONFIRM_SUCCEEDED`),
 * shows full copyable execution keys, traps/restores focus via the shared overlay stack, freezes
 * form inputs during submission, and enforces backend length limits (500 / 4,000 chars).
 *
 * @author kongweiguang
 */
export function OutcomeRecoveryDrawer({ outcome, onClose, onResolve }: OutcomeRecoveryDrawerProps) {
  const [selectedDisposition, setSelectedDisposition] = useState<OutcomeDisposition | null>(null);
  const [draft, setDraft] = useState<OutcomeRecoveryDraft>(() => createOutcomeDraft());
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [copiedKey, setCopiedKey] = useState<'execution' | 'ledger' | null>(null);
  const lastIntentRef = useRef<string | null>(null);
  const opKeyRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  const titleId = useId();
  onCloseRef.current = onClose;

  useOverlay(Boolean(outcome), () => onCloseRef.current(), {
    canDismiss: !submitting,
    capture: true,
  });

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!outcome) {
      lastIntentRef.current = null;
      return;
    }
    if (lastIntentRef.current !== outcome.intentId) {
      lastIntentRef.current = outcome.intentId;
      opKeyRef.current = null;
      setSelectedDisposition(null);
      setDraft(createOutcomeDraft());
      setError(null);
      setConfirming(false);
      setCopiedKey(null);
    }
  }, [outcome]);

  // Focus trap + focus restoration matching Modal.tsx.
  useEffect(() => {
    if (!outcome) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const panel = panelRef.current;
    const focusTimer = window.setTimeout(() => {
      const first = panel?.querySelector<HTMLElement>(focusableSelector);
      (first ?? panel)?.focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || !panel) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(focusableSelector));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, [Boolean(outcome)]);

  if (!outcome || typeof document === 'undefined') return null;

  const selectedMeta = selectedDisposition
    ? OUTCOME_DISPOSITIONS.find((item) => item.value === selectedDisposition) ?? null
    : null;
  const ledger = outcome.ledgerRecord ?? null;
  const trimmedReason = draft.reason.trim();
  const canProceed = Boolean(selectedMeta && trimmedReason && trimmedReason.length <= MAX_REASON_LENGTH && !submitting);

  function chooseDisposition(value: OutcomeDisposition): void {
    if (submitting) return;
    setSelectedDisposition(value);
    setDraft((current) => clearOutcomeConflict({ ...current, disposition: value }));
    opKeyRef.current = null;
    setConfirming(false);
    setError(null);
  }

  async function handleCopyKey(value: string, slot: 'execution' | 'ledger'): Promise<void> {
    if (!value) return;
    try {
      await copyText(value);
      setCopiedKey(slot);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey(null);
      }, 1800);
    } catch {
      setError('复制执行键失败，请手动选中文本复制。');
    }
  }

  async function handleConfirmSubmit(): Promise<void> {
    if (!outcome || submitting) return;
    if (!selectedDisposition) {
      setError('请先选择一项明确的处置方式');
      setConfirming(false);
      return;
    }
    const reason = draft.reason.trim();
    if (!reason) {
      setError('请填写人工核对依据与原因');
      setConfirming(false);
      return;
    }
    if (reason.length > MAX_REASON_LENGTH) {
      setError(`核对依据不能超过 ${MAX_REASON_LENGTH} 个字符`);
      setConfirming(false);
      return;
    }
    const confirmedResultText = draft.confirmedResultText.trim();
    if (confirmedResultText.length > MAX_CONFIRMED_RESULT_LENGTH) {
      setError(`确认结果文本不能超过 ${MAX_CONFIRMED_RESULT_LENGTH} 个字符`);
      setConfirming(false);
      return;
    }
    const operationKey = opKeyRef.current ?? createOperationKey();
    opKeyRef.current = operationKey;
    const request: OutcomeDispositionRequest = {
      batchId: outcome.batchId,
      callIndex: outcome.callIndex,
      expectedRevision: outcome.revision,
      disposition: selectedDisposition,
      reason,
      operationKey,
      ...(selectedDisposition === 'CONFIRM_SUCCEEDED' && confirmedResultText
        ? { confirmedResultText }
        : {}),
    };

    setError(null);
    setSubmitting(true);
    try {
      const result = await onResolve(outcome.intentId, request);
      if (result.ok) {
        opKeyRef.current = null;
        setConfirming(false);
        onClose();
      } else if (result.conflict) {
        opKeyRef.current = null;
        setConfirming(false);
        // Preserve user's chosen disposition, reason, and confirmedResultText across 409 resync.
        setDraft((current) => applyOutcomeConflict(current, result.message));
      } else if (result.message) {
        setError(result.message);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[85] flex justify-end"
      data-modal-root
    >
      <button
        type="button"
        className="absolute inset-0 cursor-default bg-black/35 backdrop-blur-[2px]"
        onClick={() => { if (!submitting) onClose(); }}
        aria-label="关闭核对抽屉"
        tabIndex={-1}
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative flex h-full w-full max-w-[460px] animate-drawer-in flex-col border-l border-line bg-surface shadow-float focus:outline-none"
      >
        <header className="flex items-start gap-3 border-b border-line px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-danger/10 text-danger">
            <ShieldAlert className="h-[18px] w-[18px]" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-sm font-semibold text-ink">核对未知执行结果</h2>
            <p className="mt-0.5 truncate font-mono text-[11px] text-faint">
              {outcome.toolName} · rev {outcome.revision} · attempt {outcome.attempt}
            </p>
          </div>
          <IconButton label="关闭" disabled={submitting} onClick={() => { if (!submitting) onClose(); }}>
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
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">执行键 (executionKey)</h3>
              <button
                type="button"
                onClick={() => void handleCopyKey(outcome.executionKey, 'execution')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border border-line/80 bg-surface px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  copiedKey === 'execution' ? 'border-success/30 text-success' : 'text-muted hover:text-ink',
                )}
              >
                {copiedKey === 'execution' ? <Check className="h-3 w-3" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
                {copiedKey === 'execution' ? '已复制' : '复制'}
              </button>
            </div>
            <div className="rounded-xl border border-line/80 bg-subtle/45 px-3 py-2 font-mono text-[11px] leading-5 text-ink break-all select-all">
              {outcome.executionKey}
            </div>
          </section>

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
                <div className="space-y-2 p-3 font-mono text-[11px]">
                  <div className="flex justify-between gap-3"><dt className="shrink-0 text-muted">refundId</dt><dd className="break-all text-right text-ink">{ledger.refundId}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="shrink-0 text-muted">orderId</dt><dd className="break-all text-right text-ink">{ledger.orderId}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="shrink-0 text-muted">amount</dt><dd className="tabular-nums text-ink">{formatMoneyExact(ledger.amount) ?? String(ledger.amount)}</dd></div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted">executionKey</dt>
                      <button
                        type="button"
                        onClick={() => void handleCopyKey(ledger.executionKey, 'ledger')}
                        className={cn(
                          'inline-flex items-center gap-1 rounded border border-success/25 bg-surface px-1.5 py-0.5 font-sans text-[10px] font-medium transition-colors hover:bg-subtle',
                          copiedKey === 'ledger' ? 'text-success' : 'text-muted hover:text-ink',
                        )}
                      >
                        {copiedKey === 'ledger' ? <Check className="h-3 w-3" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
                        {copiedKey === 'ledger' ? '已复制' : '复制'}
                      </button>
                    </div>
                    <dd className="break-all rounded-md bg-surface/70 px-2 py-1 text-ink select-all">{ledger.executionKey}</dd>
                  </div>
                  <div className="flex justify-between gap-3"><dt className="shrink-0 text-muted">refundedAt</dt><dd className="text-right text-ink">{ledger.refundedAt}</dd></div>
                  {ledger.reason && <div className="flex justify-between gap-3"><dt className="shrink-0 text-muted">reason</dt><dd className="text-right font-sans text-ink">{ledger.reason}</dd></div>}
                </div>
              </dl>
            ) : (
              <div className="rounded-xl border border-dashed border-line bg-subtle/40 p-3 text-xs leading-5 text-muted">
                暂未在本地退款台账中查询到上述执行键对应的已落账凭证，请仔细核对后再明确选择处置方式。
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
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
                选择处置方式 <span className="text-danger">*</span>
              </h3>
              {!selectedDisposition && (
                <span className="text-[11px] text-faint">请明确选择一项</span>
              )}
            </div>
            <div className="space-y-2" role="radiogroup" aria-label="人工核对处置方式">
              {OUTCOME_DISPOSITIONS.map((item) => {
                const selected = selectedDisposition === item.value;
                const suggestFromLedger = Boolean(ledger && item.value === 'CONFIRM_SUCCEEDED' && !selected);
                return (
                  <label
                    key={item.value}
                    className={cn(
                      'flex items-start gap-2.5 rounded-xl border p-3 transition-colors',
                      submitting ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                      selected
                        ? item.tone === 'danger'
                          ? 'border-danger/40 bg-danger/[0.06]'
                          : item.tone === 'warning'
                            ? 'border-warning/40 bg-warning/[0.07]'
                            : item.tone === 'success'
                              ? 'border-success/40 bg-success/[0.06]'
                              : 'border-accent/40 bg-accent/[0.07]'
                        : suggestFromLedger
                          ? 'border-success/30 bg-success/[0.03] hover:bg-success/[0.06]'
                          : 'border-line/80 bg-surface hover:bg-subtle/60',
                    )}
                  >
                    <input
                      type="radio"
                      name="outcome-disposition"
                      value={item.value}
                      checked={selected}
                      disabled={submitting}
                      onChange={() => chooseDisposition(item.value)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[rgb(var(--accent))] disabled:cursor-not-allowed"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-ink">{item.label}</span>
                        {ledger && item.value === 'CONFIRM_SUCCEEDED' && (
                          <span className="rounded bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success">
                            账本已命中 · 需手动确认
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-4 text-muted">{item.description}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </section>

          <section className="space-y-3">
            <label className="block">
              <span className="mb-1.5 flex items-baseline justify-between gap-2 text-[11px] font-medium text-ink">
                <span>
                  核对依据与说明 <span className="text-danger">*</span>
                </span>
                <span className={cn('font-mono text-[10px] tabular-nums', draft.reason.length >= MAX_REASON_LENGTH ? 'text-warning' : 'text-faint')}>
                  {draft.reason.length} / {MAX_REASON_LENGTH}
                </span>
              </span>
              <textarea
                rows={3}
                value={draft.reason}
                maxLength={MAX_REASON_LENGTH}
                disabled={submitting}
                onChange={(event) => {
                  setDraft((current) => ({ ...current, reason: event.target.value }));
                  opKeyRef.current = null;
                  if (error) setError(null);
                }}
                placeholder="例如：已核对 DemoRefundLedger 凭证 REF-1024，确认退款已完成落账…"
                className="w-full resize-y rounded-xl border border-line bg-surface p-3 text-xs leading-5 text-ink outline-none placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-60"
              />
            </label>

            {selectedMeta?.supportsConfirmedResult && (
              <label className="block">
                <span className="mb-1.5 flex items-baseline justify-between gap-2 text-[11px] font-medium text-muted">
                  <span>确认结果文本（可选）</span>
                  <span className={cn('font-mono text-[10px] tabular-nums', draft.confirmedResultText.length >= MAX_CONFIRMED_RESULT_LENGTH ? 'text-warning' : 'text-faint')}>
                    {draft.confirmedResultText.length} / {MAX_CONFIRMED_RESULT_LENGTH}
                  </span>
                </span>
                <textarea
                  rows={2}
                  value={draft.confirmedResultText}
                  maxLength={MAX_CONFIRMED_RESULT_LENGTH}
                  disabled={submitting}
                  onChange={(event) => {
                    setDraft((current) => ({ ...current, confirmedResultText: event.target.value }));
                    opKeyRef.current = null;
                  }}
                  placeholder="例如：退款成功，凭证号 REF-1024"
                  className="w-full resize-y rounded-xl border border-line bg-surface px-3 py-2 text-xs leading-5 text-ink outline-none placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-60"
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
                variant={selectedMeta?.tone === 'danger' ? 'danger' : 'primary'}
                size="sm"
                disabled={!canProceed}
                onClick={() => setConfirming(true)}
              >
                下一步：确认处置
              </Button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="text-[11px] leading-4 text-muted">
                即将以 <span className="font-semibold text-ink">「{selectedMeta?.label ?? '未选择'}」</span> 处置{' '}
                <code className="font-mono text-[10px] break-all">{outcome.intentId}</code>，此操作将写入审计记录。
              </p>
              <div className="flex items-center justify-end gap-2">
                <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={() => setConfirming(false)}>
                  返回修改
                </Button>
                <Button
                  type="button"
                  variant={selectedMeta?.tone === 'danger' ? 'danger' : 'primary'}
                  size="sm"
                  loading={submitting}
                  disabled={submitting || !selectedMeta}
                  onClick={() => void handleConfirmSubmit()}
                >
                  确认提交处置
                </Button>
              </div>
            </div>
          )}
        </footer>
      </aside>
    </div>,
    document.body,
  );
}
