/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  FileText,
  LoaderCircle,
  Search,
  X,
} from 'lucide-react';
import type { ToolOutputSlice } from '../../types';
import { formatToolOutputBytes } from '../../lib/toolOutputRef.ts';
import { cn, copyText } from '../../lib/utils';
import { Button, IconButton } from '../ui/Button';
import { useFocusTrap } from '../ui/useFocusTrap';
import { useOverlay } from '../ui/useOverlay';

export interface ToolOutputDrawerProps {
  open: boolean;
  outputId: string | null;
  initialMeta?: { totalLines?: number; totalBytes?: number };
  onClose: () => void;
  onLoad: (
    outputId: string,
    options?: { startLine?: number; maxLines?: number; query?: string },
  ) => Promise<ToolOutputSlice>;
}

const PAGE_SIZE = 200;

/**
 * Slide-over viewer for offloaded large Ja tool outputs supporting search and line pagination.
 *
 * Keeps horizontal scrolling scoped inside the monospace viewport so mobile and tablet drawers
 * stay overflow-free while preserving exact line numbering.
 *
 * @author kongweiguang
 */
export function ToolOutputDrawer({ open, outputId, initialMeta, onClose, onLoad }: ToolOutputDrawerProps) {
  const [slice, setSlice] = useState<ToolOutputSlice | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startLine, setStartLine] = useState(1);
  const [queryInput, setQueryInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [copied, setCopied] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const copyTimerRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  const onLoadRef = useRef(onLoad);
  const titleId = useId();
  onCloseRef.current = onClose;
  onLoadRef.current = onLoad;

  const isVisible = open && Boolean(outputId);
  const overlayId = useOverlay(isVisible, () => onCloseRef.current(), { capture: true });
  useFocusTrap(isVisible, panelRef, overlayId);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!isVisible) return;
    setStartLine(1);
    setQueryInput('');
    setActiveQuery('');
    setSlice(null);
    setError(null);
    setCopied(false);
  }, [isVisible, outputId]);

  useEffect(() => {
    if (!isVisible || !outputId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    onLoadRef.current(outputId, {
      startLine,
      maxLines: PAGE_SIZE,
      ...(activeQuery ? { query: activeQuery } : {}),
    })
      .then((result) => {
        if (cancelled) return;
        setSlice(result);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '加载完整工具输出失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [isVisible, outputId, startLine, activeQuery, reloadTick]);

  useEffect(() => {
    if (!isVisible) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isVisible]);

  if (!isVisible || !outputId || typeof document === 'undefined') return null;

  const totalLines = slice?.totalLines ?? initialMeta?.totalLines;
  const totalBytes = slice?.totalBytes ?? initialMeta?.totalBytes;
  const formattedBytes = formatToolOutputBytes(totalBytes);
  const rangeStart = slice?.startLine ?? startLine;
  const rangeEnd = slice?.endLine ?? rangeStart;
  const canPrev = startLine > 1 && !loading;
  const canNext = Boolean(slice && (slice.truncated || (totalLines !== undefined && slice.endLine < totalLines))) && !loading;

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = queryInput.trim();
    setStartLine(1);
    setActiveQuery(trimmed);
    setReloadTick((t) => t + 1);
  }

  function handleClearSearch(): void {
    setQueryInput('');
    setStartLine(1);
    setActiveQuery('');
    setReloadTick((t) => t + 1);
  }

  async function handleCopy(): Promise<void> {
    if (!slice?.content) return;
    try {
      await copyText(slice.content);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      setError('复制失败，请手动选中内容复制');
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[85] flex justify-end" data-modal-root>
      <button
        type="button"
        className="absolute inset-0 cursor-default bg-black/35 backdrop-blur-[2px]"
        onClick={onClose}
        aria-label="关闭完整输出查看器"
        tabIndex={-1}
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative flex h-full w-full max-w-[720px] animate-drawer-in flex-col border-l border-line bg-surface shadow-float focus:outline-none"
      >
        <header className="flex items-start gap-3 border-b border-line px-4 py-3.5 sm:px-5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
            <FileText className="h-[18px] w-[18px]" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-sm font-semibold text-ink">完整工具输出</h2>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-faint">
              <span className="max-w-[260px] truncate" title={outputId}>{outputId}</span>
              {totalLines !== undefined && <span>· {totalLines.toLocaleString()} 行</span>}
              {formattedBytes && <span>· {formattedBytes}</span>}
            </p>
          </div>
          <IconButton label="关闭" onClick={onClose}>
            <X className="h-[18px] w-[18px]" />
          </IconButton>
        </header>

        <div className="flex flex-wrap items-center gap-2 border-b border-line/80 bg-subtle/40 px-4 py-2.5 sm:px-5">
          <form onSubmit={handleSearchSubmit} className="flex min-w-0 flex-1 items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
              <input
                type="search"
                value={queryInput}
                onChange={(event) => setQueryInput(event.target.value)}
                placeholder="搜索关键词（Enter 查询）…"
                aria-label="在工具输出中搜索"
                className="h-8 w-full rounded-lg border border-line bg-surface pl-8 pr-7 text-xs text-ink outline-none placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/15"
              />
              {queryInput && (
                <button
                  type="button"
                  onClick={handleClearSearch}
                  aria-label="清除搜索"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-ink"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <Button type="submit" size="xs" variant="secondary" disabled={loading}>
              查找
            </Button>
          </form>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void handleCopy()}
            disabled={!slice?.content || loading}
            className={cn(copied && 'text-success')}
          >
            {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            {copied ? '已复制本页' : '复制本页'}
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-subtle/20 p-4 sm:p-5">
          {loading && !slice ? (
            <div className="flex h-48 items-center justify-center gap-2 text-xs text-muted" role="status">
              <LoaderCircle className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
              正在加载工具输出…
            </div>
          ) : error ? (
            <div role="alert" className="rounded-xl border border-danger/25 bg-danger/[0.06] p-4 text-xs text-danger">
              <div className="flex items-start gap-2">
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">读取失败</p>
                  <p className="mt-1 break-words leading-5">{error}</p>
                </div>
              </div>
              <Button type="button" size="xs" variant="secondary" className="mt-3" onClick={() => setReloadTick((t) => t + 1)}>
                重试
              </Button>
            </div>
          ) : slice && slice.content.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line bg-surface p-8 text-center text-xs text-faint">
              {activeQuery ? `未找到匹配「${activeQuery}」的内容` : '输出内容为空'}
            </div>
          ) : slice ? (
            <div className="relative overflow-hidden rounded-xl border border-line/80 bg-surface">
              {loading && (
                <div className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-md border border-line bg-surface/95 px-2 py-0.5 text-[10px] text-muted shadow-sm">
                  <LoaderCircle className="h-3 w-3 animate-spin text-accent" aria-hidden="true" />
                  刷新中…
                </div>
              )}
              <pre className="overflow-x-auto p-3.5 font-mono text-[11px] leading-5 text-ink select-text">
                {slice.content}
              </pre>
            </div>
          ) : null}
        </div>

        <footer className="safe-bottom flex flex-wrap items-center justify-between gap-2 border-t border-line bg-subtle/40 px-4 py-3 text-[11px] text-muted sm:px-5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono tabular-nums">
            {slice ? (
              <>
                <span>第 {rangeStart}–{rangeEnd} 行{totalLines !== undefined ? ` / 共 ${totalLines.toLocaleString()} 行` : ''}</span>
                {activeQuery && (
                  <span className="rounded bg-accent/10 px-1.5 py-0.5 font-sans text-[10px] font-medium text-accent">
                    命中 {slice.totalMatches} 处
                  </span>
                )}
              </>
            ) : (
              <span>—</span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={!canPrev}
              onClick={() => setStartLine((prev) => Math.max(1, prev - PAGE_SIZE))}
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              上一页
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={!canNext}
              onClick={() => setStartLine((prev) => (slice ? slice.endLine + 1 : prev + PAGE_SIZE))}
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </footer>
      </aside>
    </div>,
    document.body,
  );
}
