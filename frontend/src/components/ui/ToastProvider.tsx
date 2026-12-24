import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { cn, createOperationKey } from '../../lib/utils';

export type ToastVariant = 'default' | 'success' | 'error' | 'info';

export interface ToastInput {
  title: string;
  description?: string;
  variant?: ToastVariant;
}

interface ToastItem extends ToastInput {
  id: string;
}

interface ToastContextValue {
  pushToast: (toast: ToastInput) => void;
  dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const icons = {
  default: Info,
  success: CheckCircle2,
  error: XCircle,
  info: Info,
};

/** Toasts are portaled above drawers and auto-dismiss, while errors remain long enough to read. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timers = useRef(new Map<string, number>());

  const dismissToast = useCallback((id: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
    const timer = timers.current.get(id);
    if (timer) window.clearTimeout(timer);
    timers.current.delete(id);
  }, []);

  const pushToast = useCallback((input: ToastInput) => {
    const id = createOperationKey();
    const variant = input.variant ?? 'default';
    setToasts((current) => [...current.slice(-2), { ...input, id, variant }]);
    const timer = window.setTimeout(() => dismissToast(id), variant === 'error' ? 7000 : 4200);
    timers.current.set(id, timer);
  }, [dismissToast]);

  const value = useMemo(() => ({ pushToast, dismissToast }), [pushToast, dismissToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {createPortal(
        <div className="pointer-events-none fixed inset-x-4 bottom-4 z-[100] mx-auto flex max-w-[380px] flex-col items-stretch gap-2 sm:inset-x-auto sm:bottom-5 sm:right-5 sm:mx-0 sm:w-[360px]" aria-live="polite" aria-atomic="false">
          {toasts.map((toast) => {
            const variant = toast.variant ?? 'default';
            const Icon = icons[variant];
            return (
              <div
                key={toast.id}
                role={variant === 'error' ? 'alert' : 'status'}
                className="pointer-events-auto flex w-full animate-toast-in items-start gap-3 rounded-2xl border border-line bg-surface/95 p-4 shadow-float backdrop-blur-xl"
              >
                <Icon className={cn(
                  'mt-0.5 h-[18px] w-[18px] shrink-0',
                  variant === 'success' && 'text-success',
                  variant === 'error' && 'text-danger',
                  (variant === 'default' || variant === 'info') && 'text-accent',
                )} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold leading-5 text-ink">{toast.title}</p>
                  {toast.description && <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-5 text-muted">{toast.description}</p>}
                </div>
                <button
                  type="button"
                  onClick={() => dismissToast(toast.id)}
                  className="pointer-events-auto rounded-lg p-1 text-faint transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  aria-label="关闭通知"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            );
          })}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast must be used inside ToastProvider');
  return context;
}
