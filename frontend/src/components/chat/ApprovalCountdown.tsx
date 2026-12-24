import { useEffect, useRef, useState } from 'react';
import { Clock3 } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface ApprovalCountdownProps {
  /** ISO-8601 server expiry instant for this approval item. */
  expiresAt: string;
  /** Server snapshot time used to correct client clock skew. */
  serverTime: string;
  /** Called once when the countdown reaches zero so the parent can refresh authoritative state. */
  onExpired?: () => void | Promise<void>;
  /**
   * Called immediately when the countdown reaches zero so the parent can disable pending
   * decision buttons while refreshing authoritative server state (P2-12). This prevents
   * stale clicks from racing expiry.
   */
  onExpiryReached?: () => void;
  /** Accessible subject noun announced in timer labels (defaults to `审批`). */
  subjectLabel?: string;
  className?: string;
}

function computeRemainingMs(expiresAt: string, serverTime: string): number {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return Number.NaN;
  const serverMs = Date.parse(serverTime);
  // Capture skew once per serverTime snapshot; recomputing it every tick would cancel elapsed time.
  const offsetMs = Number.isFinite(serverMs) ? serverMs - Date.now() : 0;
  return expiresMs - (Date.now() + offsetMs);
}

function formatRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const minutesText = String(minutes).padStart(2, '0');
  const secondsText = String(seconds).padStart(2, '0');
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${minutesText}:${secondsText}`
    : `${minutesText}:${secondsText}`;
}

/**
 * Countdown stays advisory: reaching zero only asks the parent to refresh real server state.
 * It never mutates approval status locally, so cross-tab or server-clock expiry stays authoritative.
 */
export function ApprovalCountdown({
  expiresAt,
  serverTime,
  onExpired,
  onExpiryReached,
  subjectLabel = '审批',
  className,
}: ApprovalCountdownProps) {
  const [remainingMs, setRemainingMs] = useState(() => computeRemainingMs(expiresAt, serverTime));
  const notifiedForRef = useRef<string | null>(null);
  const onExpiredRef = useRef(onExpired);
  const onExpiryReachedRef = useRef(onExpiryReached);
  onExpiredRef.current = onExpired;
  onExpiryReachedRef.current = onExpiryReached;

  useEffect(() => {
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs)) {
      setRemainingMs(Number.NaN);
      return;
    }
    const serverMs = Date.parse(serverTime);
    const offsetMs = Number.isFinite(serverMs) ? serverMs - Date.now() : 0;
    let timer: number | null = null;

    const tick = (): void => {
      const next = expiresMs - (Date.now() + offsetMs);
      setRemainingMs(next);
      if (next > 0) return;
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      if (notifiedForRef.current !== expiresAt) {
        notifiedForRef.current = expiresAt;
        // P2-12: immediately notify the parent to lock decision buttons, THEN refresh server state.
        onExpiryReachedRef.current?.();
        void Promise.resolve(onExpiredRef.current?.()).catch(() => undefined);
      }
    };

    tick();
    if (expiresMs - (Date.now() + offsetMs) > 0) {
      timer = window.setInterval(tick, 500);
    }
    return () => {
      if (timer !== null) window.clearInterval(timer);
    };
  }, [expiresAt, serverTime]);

  if (!Number.isFinite(remainingMs)) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-full border border-line/80 bg-subtle px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-faint',
          className,
        )}
        role="timer"
        aria-live="off"
        aria-label={`${subjectLabel}有效期未知`}
      >
        <Clock3 className="h-3 w-3" aria-hidden="true" />
        --:--
      </span>
    );
  }

  if (remainingMs <= 0) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1 rounded-full border border-line/80 bg-subtle px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-faint',
          className,
        )}
        role="timer"
        aria-live="off"
        aria-label={`${subjectLabel}已过期`}
        title={`${subjectLabel}已到期，正在刷新服务端状态`}
      >
        <Clock3 className="h-3 w-3" aria-hidden="true" />
        已过期
      </span>
    );
  }

  const urgent = remainingMs < 60_000;
  const label = formatRemaining(remainingMs);
  const expiresMs = Date.parse(expiresAt);
  const expiresTitle = Number.isFinite(expiresMs)
    ? `到期时间 ${new Date(expiresMs).toLocaleString('zh-CN', { hour12: false })}`
    : undefined;

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums transition-colors duration-200',
        urgent ? 'border-warning/30 bg-warning/10 text-warning' : 'border-line/80 bg-surface text-muted',
        className,
      )}
      role="timer"
      aria-live="off"
      aria-label={`${subjectLabel}剩余时间 ${label}`}
      title={expiresTitle}
    >
      <Clock3 className={cn('h-3 w-3', urgent && 'animate-soft-pulse')} aria-hidden="true" />
      {label}
    </span>
  );
}
