import { useEffect, useState } from 'react';
import { FileCode, FileText, X } from 'lucide-react';
import type { AttachmentMeta, AttachmentModality, DraftAttachment } from '../../types';
import { cn, isSafeAttachmentUrl } from '../../lib/utils';

export interface AttachmentItemProps {
  item: DraftAttachment | AttachmentMeta;
  onRemove?: (id: string) => void;
  onPreview?: (item: DraftAttachment | AttachmentMeta) => void;
}

/** Draft attachments carry `file`/`id`; persisted metadata carries `attachmentId`/`fileName`. */
export function isDraftAttachment(item: DraftAttachment | AttachmentMeta): item is DraftAttachment {
  return 'file' in item || ('id' in item && !('attachmentId' in item));
}

export function attachmentId(item: DraftAttachment | AttachmentMeta): string {
  return isDraftAttachment(item) ? item.id : item.attachmentId;
}

export function attachmentName(item: DraftAttachment | AttachmentMeta): string {
  return isDraftAttachment(item) ? item.name : item.fileName;
}

export function attachmentModalityLabel(modality: AttachmentModality): string {
  switch (modality) {
    case 'IMAGE':
      return '图片';
    case 'PDF':
      return 'PDF';
    case 'TEXT_DOCUMENT':
      return '文本';
    default:
      return '附件';
  }
}

/** Compact, human-readable byte labels keep chips and tray summaries aligned. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, '')} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1).replace(/\.0$/, '')} GB`;
}

function isCodeLike(name: string, mimeType: string): boolean {
  const lowered = `${name} ${mimeType}`.toLowerCase();
  return lowered.includes('json') || lowered.includes('csv') || lowered.includes('xml') || lowered.includes('yaml') || lowered.includes('yml');
}

/**
 * One compact chip covers staged drafts and persisted message attachments without changing
 * call-site data shapes; remove/preview handlers stay optional for read-only usage.
 */
export function AttachmentItem({ item, onRemove, onPreview }: AttachmentItemProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const id = attachmentId(item);
  const name = attachmentName(item);
  const isDraft = isDraftAttachment(item);
  const previewUrl = item.previewUrl;
  // P2-05: thumbnails validate previewUrl through the same centralized canonical URL validator
  // as the preview modal — raw persisted URLs are never rendered unvalidated.
  const safePreviewUrl = isSafeAttachmentUrl(previewUrl) ? previewUrl : undefined;
  const isImage = item.modality === 'IMAGE';
  const showThumbnail = isImage && Boolean(safePreviewUrl) && !imageFailed;

  useEffect(() => {
    setImageFailed(false);
  }, [previewUrl]);

  const badgeTone = item.modality === 'PDF'
    ? 'border-danger/15 bg-danger/[0.07] text-danger'
    : 'border-accent/15 bg-accent/[0.07] text-accent';
  const BadgeIcon = item.modality === 'TEXT_DOCUMENT' && isCodeLike(name, item.mimeType) ? FileCode : FileText;

  return (
    <div
      className={cn(
        'group inline-flex max-w-full items-center rounded-xl border border-line bg-surface p-1 shadow-sm transition-colors hover:border-accent/30',
        isDraft && 'bg-surface/95',
      )}
      data-attachment-id={id}
    >
      <button
        type="button"
        onClick={() => onPreview?.(item)}
        disabled={!onPreview}
        title={name}
        aria-label={`预览附件 ${name}`}
        className="flex min-w-0 items-center gap-2 rounded-lg p-0.5 pr-1.5 text-left transition-colors hover:bg-subtle/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default disabled:hover:bg-transparent"
      >
        {showThumbnail ? (
          <img
            src={safePreviewUrl}
            alt={name}
            loading="lazy"
            draggable={false}
            onError={() => setImageFailed(true)}
            className="h-10 w-10 shrink-0 rounded-lg border border-line/60 object-cover"
          />
        ) : (
          <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border', badgeTone)}>
            <BadgeIcon className="h-[18px] w-[18px]" aria-hidden="true" />
          </span>
        )}
        <span className="min-w-0">
          <span className="block max-w-[168px] truncate text-xs font-medium leading-4 text-ink">{name}</span>
          <span className="mt-1 flex items-center gap-1 text-[10px] leading-3 text-faint">
            <span className="shrink-0">{attachmentModalityLabel(item.modality)}</span>
            <span aria-hidden="true">·</span>
            <span className="shrink-0 tabular-nums">{formatFileSize(item.sizeBytes)}</span>
          </span>
        </span>
      </button>
      {onRemove && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onRemove(id);
          }}
          aria-label={`移除附件 ${name}`}
          title="移除附件"
          className="ml-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-danger/10 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
