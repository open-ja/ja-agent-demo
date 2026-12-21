import type { DraftAttachment } from '../../types';
import { AttachmentItem, formatFileSize, isDraftAttachment } from './AttachmentItem';

export interface AttachmentTrayProps {
  attachments: DraftAttachment[];
  onRemove: (id: string) => void;
  onPreview: (item: DraftAttachment) => void;
  /** Optional bulk clear keeps the frozen three-prop contract while enabling one-click cleanup. */
  onClearAll?: () => void;
}

/**
 * Staged attachments sit directly above the textarea so users can review thumbnails, total size,
 * and per-item removal before sending without leaving the composer.
 */
export function AttachmentTray({ attachments, onRemove, onPreview, onClearAll }: AttachmentTrayProps) {
  if (attachments.length === 0) return null;
  const totalSize = attachments.reduce((sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0), 0);

  function handleClearAll(): void {
    if (onClearAll) {
      onClearAll();
      return;
    }
    // Fall back to individual removals so consumers using only the three-prop contract still clear safely.
    for (const item of [...attachments]) onRemove(item.id);
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5" aria-label="已选择的附件">
        {attachments.map((item) => (
          <AttachmentItem
            key={item.id}
            item={item}
            onRemove={onRemove}
            onPreview={(target) => {
              if (isDraftAttachment(target)) onPreview(target);
            }}
          />
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] leading-4 text-faint">
        <span className="tabular-nums">已选择 {attachments.length} 个附件 · {formatFileSize(totalSize)}</span>
        {attachments.length > 1 && (
          <button
            type="button"
            onClick={handleClearAll}
            className="rounded-md px-1 text-[11px] font-medium text-muted underline-offset-2 transition-colors hover:text-danger hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            清除全部
          </button>
        )}
      </div>
    </div>
  );
}
