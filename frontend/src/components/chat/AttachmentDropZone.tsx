import { useEffect, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { Upload } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface AttachmentDropZoneProps {
  disabled?: boolean;
  onFiles: (files: File[]) => void;
  children: ReactNode;
  className?: string;
  title?: string;
  description?: string;
}

function hasFilePayload(event: DragEvent<HTMLElement>): boolean {
  const transfer = event.dataTransfer;
  if (!transfer) return false;
  if (transfer.types && Array.from(transfer.types).includes('Files')) return true;
  return (transfer.files?.length ?? 0) > 0;
}

/**
 * Wraps the chat workspace with a nested drag counter: enter/leave events fire for every child
 * element, so only a zero-depth transition toggles the overlay or hides it mid-drag.
 */
export function AttachmentDropZone({
  disabled = false,
  onFiles,
  children,
  className,
  title = '释放以添加图片或 PDF 附件',
  description = '支持 PNG、JPG、WebP、GIF、PDF 以及文本 / JSON 文件',
}: AttachmentDropZoneProps) {
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (!disabled) return;
    dragDepthRef.current = 0;
    setDragging(false);
  }, [disabled]);

  // Dragging out of the window or cancelling with Esc can skip dragleave on the wrapper.
  useEffect(() => {
    if (!dragging) return;
    const reset = (): void => {
      dragDepthRef.current = 0;
      setDragging(false);
    };
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset);
      window.removeEventListener('blur', reset);
    };
  }, [dragging]);

  function handleDragEnter(event: DragEvent<HTMLDivElement>): void {
    if (!hasFilePayload(event)) return;
    event.preventDefault();
    if (disabled) return;
    dragDepthRef.current += 1;
    setDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (!hasFilePayload(event)) return;
    event.preventDefault();
    if (disabled) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      return;
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    if (!dragging) setDragging(true);
  }

  function handleDragLeave(): void {
    if (disabled || dragDepthRef.current === 0) return;
    dragDepthRef.current -= 1;
    if (dragDepthRef.current === 0) setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!hasFilePayload(event) && files.length === 0) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (disabled) return;
    if (files.length > 0) onFiles(files);
  }

  return (
    <div
      className={cn('relative h-full min-h-0', className)}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {children}
      {dragging && !disabled && (
        <div
          className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center rounded-[inherit] bg-surface/70 p-4 backdrop-blur-[2px]"
          aria-hidden="true"
        >
          <div className="flex max-w-sm animate-fade-slide flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-accent/50 bg-surface/95 px-6 py-5 text-center shadow-float">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-accent/10 text-accent">
              <Upload className="h-5 w-5" />
            </span>
            <p className="text-sm font-semibold text-ink">{title}</p>
            <p className="text-[11px] leading-5 text-muted">{description}</p>
          </div>
        </div>
      )}
    </div>
  );
}
