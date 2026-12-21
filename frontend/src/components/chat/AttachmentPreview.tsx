import { useEffect, useState } from 'react';
import { CircleAlert, Download, ExternalLink, LoaderCircle, ZoomIn, ZoomOut } from 'lucide-react';
import type { AttachmentMeta, DraftAttachment } from '../../types';
import { cn, isSafeAttachmentUrl } from '../../lib/utils';
import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';
import {
  attachmentModalityLabel,
  attachmentName,
  formatFileSize,
  isDraftAttachment,
} from './AttachmentItem';

export interface AttachmentPreviewProps {
  open: boolean;
  item?: DraftAttachment | AttachmentMeta | null;
  onClose: () => void;
}

const linkButtonClass = 'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-3 text-xs font-medium text-ink shadow-sm transition-all duration-150 hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface';

/**
 * Reuses the shared Modal for both local Object URL drafts and persisted attachment endpoints.
 * Text bodies are always fetched as plain text and rendered inside <pre> to avoid HTML injection.
 * PDF previews are isolated: only canonical same-origin URLs are embedded, with an explicit
 * download/open-in-new-tab fallback always available.
 */
export function AttachmentPreview({ open, item, onClose }: AttachmentPreviewProps) {
  const [zoomed, setZoomed] = useState(false);
  const [mediaFailed, setMediaFailed] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [textContent, setTextContent] = useState('');
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);
  const [textReloadToken, setTextReloadToken] = useState(0);

  const itemName = item ? attachmentName(item) : '';
  const isText = item?.modality === 'TEXT_DOCUMENT';
  const rawPreviewUrl = item?.previewUrl;
  // P2-05: centralized canonical validator shared with AttachmentItem thumbnails.
  const safePreviewUrl = isSafeAttachmentUrl(rawPreviewUrl) ? rawPreviewUrl : null;
  const urlRejected = Boolean(rawPreviewUrl) && !safePreviewUrl;

  useEffect(() => {
    setZoomed(false);
    setMediaFailed(false);
  }, [open, item]);

  // Draft images/PDFs normally arrive with an Object URL, but create a temporary one if a caller
  // only staged the File; revoke it on close/switch so Blob memory never leaks.
  useEffect(() => {
    if (!open || !item || isText || item.previewUrl || !isDraftAttachment(item) || !item.file) {
      setObjectUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(item.file);
    setObjectUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [open, item, isText]);

  useEffect(() => {
    if (!open || !item || item.modality !== 'TEXT_DOCUMENT') {
      setTextContent('');
      setTextError(null);
      setTextLoading(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setTextContent('');
    setTextError(null);
    setTextLoading(true);

    const load = async (): Promise<void> => {
      try {
        if (isDraftAttachment(item) && item.file && typeof item.file.text === 'function') {
          const value = await item.file.text();
          if (!cancelled) setTextContent(value);
        } else if (item.previewUrl && isSafeAttachmentUrl(item.previewUrl)) {
          const response = await fetch(item.previewUrl, {
            signal: controller.signal,
            credentials: 'same-origin',
            headers: { Accept: 'text/plain, text/markdown, text/csv, application/json, */*' },
          });
          if (!response.ok) throw new Error(`无法加载文本附件（HTTP ${response.status}）`);
          // P2-05: content-type guard — only render known safe text types.
          const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
          const isSafeText = contentType.startsWith('text/')
            || contentType.includes('application/json')
            || contentType.includes('application/octet-stream');
          if (!isSafeText) throw new Error(`不安全的文本内容类型：${contentType || 'unknown'}`);
          const value = await response.text();
          if (!cancelled) setTextContent(value);
        } else {
          throw new Error('缺少可读取的文本附件内容');
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setTextError(error instanceof Error ? error.message : '无法读取文本附件');
      } finally {
        if (!cancelled) setTextLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, item, textReloadToken]);

  const mediaUrl = item && !isText ? (safePreviewUrl ?? objectUrl) : null;
  const description = item
    ? `${attachmentModalityLabel(item.modality)} · ${formatFileSize(item.sizeBytes)}${isDraftAttachment(item) ? ' · 待发送草稿' : ''}`
    : undefined;

  let body = null;
  if (item) {
    if (item.modality === 'TEXT_DOCUMENT') {
      if (textLoading) {
        body = (
          <div className="flex min-h-[220px] items-center justify-center gap-2 text-xs text-muted" role="status">
            <LoaderCircle className="h-4 w-4 animate-spin text-accent" /> 正在读取文本附件…
          </div>
        );
      } else if (textError) {
        body = (
          <div role="alert" className="flex min-h-[180px] flex-col items-center justify-center gap-2 rounded-xl border border-danger/20 bg-danger/5 p-4 text-center text-xs leading-5 text-danger">
            <CircleAlert className="h-5 w-5" />
            <span className="break-words">{textError}</span>
            <Button type="button" size="sm" variant="secondary" className="mt-1" onClick={() => setTextReloadToken((current) => current + 1)}>
              重试
            </Button>
          </div>
        );
      } else {
        body = (
          <pre className="max-h-[62vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-line bg-subtle/50 p-4 font-mono text-xs leading-6 text-ink">
            {textContent || '（空文件）'}
          </pre>
        );
      }
    } else if (item.modality === 'PDF') {
      body = mediaUrl ? (
        <div className="space-y-2">
          {/* P2-05: PDF is isolated via sandboxed iframe with strict allow-list; no scripts. */}
          <div className="overflow-hidden rounded-xl border border-line bg-white">
            <iframe
              title={`PDF 预览：${itemName}`}
              src={mediaUrl}
              sandbox=""
              referrerPolicy="no-referrer"
              className="h-[64vh] min-h-[320px] w-full border-0"
            />
          </div>
          <p className="text-[11px] leading-5 text-faint">
            PDF 在沙箱中隔离渲染。若浏览器无法内嵌预览，请使用下方“新标签打开”或“下载”。
          </p>
        </div>
      ) : (
        <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-xl border border-line bg-subtle/40 p-4 text-center text-xs text-muted">
          <CircleAlert className="h-5 w-5 text-warning" />
          {urlRejected
            ? '预览地址未通过安全校验，已阻止渲染。'
            : '无法生成 PDF 预览地址，请关闭后重新选择附件。'}
        </div>
      );
    } else if (item.modality === 'IMAGE') {
      if (!mediaUrl || mediaFailed) {
        body = (
          <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-xl border border-line bg-subtle/40 p-4 text-center text-xs text-muted">
            <CircleAlert className="h-5 w-5 text-warning" />
            图片预览加载失败，可尝试使用下方链接在新标签页打开。
          </div>
        );
      } else {
        body = (
          <div className="max-h-[68vh] overflow-auto rounded-xl border border-line bg-subtle/40 p-3">
            <img
              src={mediaUrl}
              alt={itemName}
              onError={() => setMediaFailed(true)}
              className={cn(
                'mx-auto block rounded-lg shadow-sm transition-[width] duration-200',
                zoomed ? 'w-[160%] max-w-none cursor-zoom-out' : 'max-h-[64vh] max-w-full cursor-zoom-in object-contain',
              )}
              onClick={() => setZoomed((current) => !current)}
            />
          </div>
        );
      }
    } else {
      body = (
        <div className="flex min-h-[180px] flex-col items-center justify-center gap-2 rounded-xl border border-line bg-subtle/40 p-4 text-center text-xs text-muted">
          <CircleAlert className="h-5 w-5 text-warning" />
          暂不支持预览该类型的附件。
        </div>
      );
    }
  }

  const footer = item ? (
    <>
      {item.modality === 'IMAGE' && mediaUrl && !mediaFailed && (
        <Button type="button" variant="secondary" size="sm" onClick={() => setZoomed((current) => !current)}>
          {zoomed ? <ZoomOut className="h-3.5 w-3.5" /> : <ZoomIn className="h-3.5 w-3.5" />}
          {zoomed ? '适应窗口' : '放大查看'}
        </Button>
      )}
      {item.modality === 'IMAGE' && mediaUrl && (
        <a href={mediaUrl} target="_blank" rel="noreferrer noopener" className={linkButtonClass}>
          <ExternalLink className="h-3.5 w-3.5" /> 新标签打开
        </a>
      )}
      {item.modality === 'PDF' && mediaUrl && (
        <>
          <a href={mediaUrl} target="_blank" rel="noreferrer noopener" className={linkButtonClass}>
            <ExternalLink className="h-3.5 w-3.5" /> 新标签打开
          </a>
          <a href={mediaUrl} download={itemName || undefined} className={linkButtonClass}>
            <Download className="h-3.5 w-3.5" /> 下载
          </a>
        </>
      )}
      {item.modality === 'TEXT_DOCUMENT' && safePreviewUrl && (
        <a href={safePreviewUrl} target="_blank" rel="noreferrer noopener" className={linkButtonClass}>
          <ExternalLink className="h-3.5 w-3.5" /> 新标签打开
        </a>
      )}
      <Button type="button" variant="secondary" size="sm" onClick={onClose}>关闭</Button>
    </>
  ) : undefined;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={itemName || '附件预览'}
      description={description}
      size="xl"
      footer={footer}
    >
      {body}
    </Modal>
  );
}
