import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Layers3, LoaderCircle, Play, Square } from 'lucide-react';
import type { ApprovalBatch, ApprovalDecision } from '../../types';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';
import { ApprovalCard } from './ApprovalCard';
import type { ApprovalDecisionCallback } from './ApprovalCard';

export interface ApprovalBatchCardProps {
  batch: ApprovalBatch;
  onDecision: ApprovalDecisionCallback;
  onExpired?: () => void | Promise<void>;
  onAbort?: () => void | Promise<void>;
  /**
   * Wired to StudioProvider.resumeApprovalRun(sessionId, batch.runId) for READY batches (P1-04).
   * Callers must RETURN the promise: `await onResume(...)` below holds the in-flight lock until
   * the resume request fully settles (P1-07).
   */
  onResume?: (sessionId: string, runId: string) => unknown;
  sessionId?: string;
  className?: string;
}

/**
 * Batch wrapper preserves call order and locks only the approvalId currently in flight.
 * Independent items stay clickable so sequential decisions feel instant without duplicate POSTs.
 *
 * Lifecycle states (P1-04):
 * - WAITING: items pending decision — normal approve/deny cards.
 * - READY: all items decided but batch still open/suspended — show a prominent Resume action.
 * - EXECUTING: run claimed and executing — status indicator only, no duplicate action buttons.
 * - OUTCOME_UNKNOWN: side effect unconfirmed — red/amber banner, ALL controls disabled (P1-07).
 */
export function ApprovalBatchCard({
  batch,
  onDecision,
  onExpired,
  onAbort,
  onResume,
  sessionId,
  className,
}: ApprovalBatchCardProps) {
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightRef = useRef<Set<string>>(new Set());
  const [aborting, setAborting] = useState(false);
  const abortingRef = useRef(false);
  const [resuming, setResuming] = useState(false);
  const resumingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const approvals = batch.approvals ?? [];
  const pendingCount = approvals.filter((item) => item.status === 'PENDING').length;
  const batchState = batch.state ?? (pendingCount > 0 ? 'WAITING' : 'READY');
  const isOutcomeUnknown = batchState === 'OUTCOME_UNKNOWN';
  const isExecuting = batchState === 'EXECUTING';
  const isReady = batchState === 'READY' && pendingCount === 0;
  // When OUTCOME_UNKNOWN, every control is disabled — never auto-retry an unconfirmed side effect.
  const controlsLocked = isOutcomeUnknown || isExecuting;

  async function handleDecision(
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string,
    expectedSessionVersion?: number,
  ): Promise<boolean> {
    if (controlsLocked) return false;
    if (inFlightRef.current.has(approvalId)) return false;
    inFlightRef.current.add(approvalId);
    if (mountedRef.current) {
      setBusyIds((current) => {
        const next = new Set(current);
        next.add(approvalId);
        return next;
      });
    }
    try {
      const result = await onDecision(
        approvalId,
        decision,
        reason,
        expectedSessionVersion ?? batch.expectedSessionVersion,
      );
      return result !== false;
    } catch {
      return false;
    } finally {
      inFlightRef.current.delete(approvalId);
      if (mountedRef.current) {
        setBusyIds((current) => {
          if (!current.has(approvalId)) return current;
          const next = new Set(current);
          next.delete(approvalId);
          return next;
        });
      }
    }
  }

  async function handleAbort(): Promise<void> {
    if (!onAbort || abortingRef.current || controlsLocked) return;
    abortingRef.current = true;
    setAborting(true);
    try {
      await onAbort();
    } catch {
      // Abort failures are surfaced by the store; keep the control retryable.
    } finally {
      abortingRef.current = false;
      if (mountedRef.current) setAborting(false);
    }
  }

  async function handleResume(): Promise<void> {
    if (!onResume || !sessionId || resumingRef.current || controlsLocked) return;
    resumingRef.current = true;
    setResuming(true);
    try {
      await onResume(sessionId, batch.runId);
    } catch {
      // Resume failures are surfaced by the store.
    } finally {
      resumingRef.current = false;
      if (mountedRef.current) setResuming(false);
    }
  }

  return (
    <section
      role="region"
      aria-label={`审批批次，剩余 ${pendingCount} 项待处理`}
      data-batch-id={batch.batchId}
      data-batch-state={batchState}
      className={cn('space-y-2.5', className)}
    >
      {isOutcomeUnknown && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/[0.07] px-4 py-3"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-danger">执行结果未知 — 需要人工核对</p>
            <p className="mt-1 text-[11px] leading-5 text-danger/80">
              服务端无法确认本次操作是否已产生副作用，已禁止自动重试。请先人工核对业务状态（如退款台账、订单记录），确认后再决定如何处理。
            </p>
          </div>
        </div>
      )}

      {isExecuting && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-accent/25 bg-accent/[0.06] px-4 py-2.5"
        >
          <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-accent" aria-hidden="true" />
          <span className="text-xs font-medium text-accent">审批已通过，运行正在执行中…</span>
        </div>
      )}

      <header className="flex flex-wrap items-center gap-2 px-1">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted">
          <Layers3 className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>
            {'审批批次 '}
            <span className="text-faint">·</span>
            {' 剩余 '}
            <span className="font-mono tabular-nums text-ink">{pendingCount}</span>
            {' 项待处理'}
          </span>
        </span>
        {isReady && onResume && sessionId && (
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="ml-auto"
            onClick={() => void handleResume()}
            loading={resuming}
            disabled={resuming || controlsLocked}
            title="所有审批项已处理，继续执行被挂起的运行"
          >
            {!resuming && <Play className="h-3.5 w-3.5" aria-hidden="true" />}
            继续执行 (Resume execution)
          </Button>
        )}
        {onAbort && pendingCount > 0 && !controlsLocked && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(!isReady && 'ml-auto')}
            onClick={() => void handleAbort()}
            loading={aborting}
            disabled={aborting}
            title="取消本次运行并终止等待审批"
          >
            {!aborting && <Square className="h-3.5 w-3.5" aria-hidden="true" />}
            取消本次运行
          </Button>
        )}
      </header>

      {approvals.length > 0 ? (
        <div className="space-y-2.5">
          {approvals.map((item) => (
            <ApprovalCard
              key={item.approvalId}
              item={item}
              expectedSessionVersion={batch.expectedSessionVersion}
              serverTime={batch.serverTime}
              busy={busyIds.has(item.approvalId) || controlsLocked}
              onDecision={handleDecision}
              onExpired={onExpired}
            />
          ))}
        </div>
      ) : (
        <p className="rounded-xl border border-line/80 bg-subtle/40 px-3 py-2.5 text-xs text-muted">
          当前批次没有待审批的工具调用。
        </p>
      )}
    </section>
  );
}
