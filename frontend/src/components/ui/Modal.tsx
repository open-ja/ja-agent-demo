import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button, IconButton } from './Button';
import { useOverlay } from './useOverlay';
import { useFocusTrap } from './useFocusTrap';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'md' | 'lg' | 'xl';
}

/** Modal restores focus and traps Tab so inspector dialogs never strand keyboard users. */
export function Modal({ open, onClose, title, description, children, footer, size = 'lg' }: ModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const overlayId = useOverlay(open, () => onCloseRef.current(), { capture: true });
  useFocusTrap(open, panelRef, overlayId);

  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4 sm:p-6" data-modal-root>
      <button className="absolute inset-0 cursor-default bg-black/35 backdrop-blur-[3px]" onClick={onClose} aria-label="关闭弹窗" tabIndex={-1} />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={cn(
          'relative flex max-h-[88dvh] w-full animate-fade-slide flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-float focus:outline-none',
          size === 'md' && 'max-w-md',
          size === 'lg' && 'max-w-2xl',
          size === 'xl' && 'max-w-4xl',
        )}
      >
        <header className="flex items-start gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="truncate text-base font-semibold text-ink">{title}</h2>
            {description && <p id={descriptionId} className="mt-1 text-xs leading-5 text-muted">{description}</p>}
          </div>
          <IconButton label="关闭" onClick={onClose} className="-mr-2 -mt-1"><X className="h-[18px] w-[18px]" /></IconButton>
        </header>
        <div className="min-h-0 flex-1 overflow-auto p-5">{children}</div>
        {footer && <footer className="flex items-center justify-end gap-2 border-t border-line bg-subtle/50 px-5 py-3">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  loading?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

/** Destructive actions use an explicit confirmation rather than a transient hover control. */
export function ConfirmDialog({ open, title, description, confirmLabel = '确认删除', loading, onClose, onConfirm }: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      size="md"
      footer={(
        <>
          <Button onClick={onClose} disabled={loading}>取消</Button>
          <Button variant="danger" onClick={onConfirm} loading={loading}>{confirmLabel}</Button>
        </>
      )}
    >
      <div className="flex items-start gap-3 rounded-xl bg-danger/5 p-4 text-sm leading-6 text-muted">
        <TriangleAlertIcon />
        <p>此操作无法撤销。会话中的消息与分支记录将一并删除。</p>
      </div>
    </Modal>
  );
}

function TriangleAlertIcon() {
  return <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-danger" aria-hidden="true" />;
}
