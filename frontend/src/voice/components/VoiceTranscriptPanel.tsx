/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  CheckCircle2,
  CircleAlert,
  LoaderCircle,
  MessageSquareText,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type { VoiceToolActivity, VoiceTranscriptEntry } from '../voiceTypes.ts';
import { cn } from '../../lib/utils';
import { IconButton } from '../../components/ui/Button';
import { useFocusTrap } from '../../components/ui/useFocusTrap';
import { useOverlay } from '../../components/ui/useOverlay';

export interface VoiceTranscriptPanelProps {
  open: boolean;
  onClose: () => void;
  entries: readonly VoiceTranscriptEntry[];
  toolActivities: readonly VoiceToolActivity[];
  canClear: boolean;
  onClear: () => void;
}

function formatClockTime(timestampMs: number): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(timestampMs);
  } catch {
    return '';
  }
}

/**
 * Collapsible glassmorphic transcript drawer:
 * - Desktop (`lg+`): docked right frosted panel.
 * - Mobile (`<lg`): bottom sheet overlay registered on the shared Escape stack.
 * Preserves reader scroll position when scrolled up and surfaces a floating "回到最新" pill.
 *
 * @author kongweiguang
 */
export function VoiceTranscriptPanel({
  open,
  onClose,
  entries,
  toolActivities,
  canClear,
  onClear,
}: VoiceTranscriptPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const stickToBottomRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const media = window.matchMedia('(min-width: 1024px)');
    const update = () => setIsDesktop(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const mobileSheetActive = open && !isDesktop;
  const overlayId = useOverlay(mobileSheetActive, onClose);
  useFocusTrap(mobileSheetActive, sheetRef, overlayId);

  const lastEntry = entries[entries.length - 1];
  const scrollSignature = `${entries.length}:${lastEntry?.text.length ?? 0}:${toolActivities.length}`;

  useEffect(() => {
    if (!open) return;
    const el = scrollRef.current;
    if (!el) return;
    if (stickToBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
      setShowJump(false);
    } else {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distance > 96) setShowJump(true);
    }
  }, [open, scrollSignature]);

  function scrollToLatest(): void {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setShowJump(false);
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  }

  if (!open) return null;

  const panelContent = (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-[56px] shrink-0 items-center justify-between gap-2 border-b border-line/80 px-4">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquareText className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <h2 className="truncate text-sm font-semibold text-ink">实时字幕与记录</h2>
          <span className="rounded-full bg-subtle px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-muted">
            {entries.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canClear && entries.length > 0 && (
            <IconButton label="清空字幕记录" size="sm" onClick={onClear}>
              <Trash2 className="h-3.5 w-3.5" />
            </IconButton>
          )}
          <IconButton label="收起字幕栏" size="sm" onClick={onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        </div>
      </header>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={(event) => {
            const el = event.currentTarget;
            const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
            stickToBottomRef.current = distance < 72;
            setShowJump(distance > 110);
          }}
          className="h-full overflow-y-auto overscroll-contain px-4 py-4"
        >
          {entries.length === 0 && toolActivities.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center px-4 py-12 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-line/80 bg-subtle/70 text-faint">
                <MessageSquareText className="h-5 w-5" aria-hidden="true" />
              </div>
              <p className="mt-3 text-xs font-medium text-ink">暂无实时字幕</p>
              <p className="mt-1 max-w-[220px] text-[11px] leading-5 text-faint">
                开始语音或文字对话后，语音转写、助手回答和工具执行记录会实时同步到这里。
              </p>
            </div>
          ) : (
            <div className="space-y-3.5">
              {entries.map((entry) => {
                const isUser = entry.role === 'user';
                return (
                  <article
                    key={entry.id}
                    className={cn(
                      'flex flex-col gap-1',
                      isUser ? 'items-end' : 'items-start',
                    )}
                  >
                    <div className="flex items-center gap-1.5 px-1 text-[10px] text-faint">
                      <span>{isUser ? '你' : 'Ja 数字人'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatClockTime(entry.timestampMs)}
                      </span>
                      {!entry.isFinal && (
                        <span className="inline-flex items-center gap-1 text-accent">
                          <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" />
                          实时
                        </span>
                      )}
                    </div>
                    <div
                      className={cn(
                        'max-w-[90%] rounded-2xl px-3.5 py-2.5 text-[13px] leading-6 shadow-sm',
                        isUser
                          ? 'rounded-tr-md bg-[rgb(var(--accent-solid))] text-[rgb(var(--on-accent-solid))]'
                          : 'rounded-tl-md border border-line/80 bg-surface text-ink',
                      )}
                    >
                      <p className="whitespace-pre-wrap break-words">
                        {entry.text}
                        {!entry.isFinal && (
                          <span
                            aria-hidden="true"
                            className="ml-1 inline-block h-3.5 w-1.5 translate-y-[2px] animate-pulse rounded-sm bg-current opacity-60"
                          />
                        )}
                      </p>
                    </div>
                  </article>
                );
              })}

              {toolActivities.length > 0 && (
                <div className="pt-1">
                  <div className="mb-1.5 px-1 text-[10px] font-medium text-faint">
                    工具执行记录
                  </div>
                  <div className="space-y-1.5">
                    {toolActivities.map((tool) => (
                      <div
                        key={tool.toolCallId}
                        className="flex items-start gap-2 rounded-xl border border-line/70 bg-subtle/60 px-3 py-2 text-[11px]"
                      >
                        {tool.status === 'running' ? (
                          <LoaderCircle
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                            aria-hidden="true"
                          />
                        ) : tool.status === 'failed' ? (
                          <CircleAlert
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger"
                            aria-hidden="true"
                          />
                        ) : (
                          <CheckCircle2
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success"
                            aria-hidden="true"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 font-mono font-medium text-ink">
                            <Wrench className="h-3 w-3 shrink-0 text-faint" aria-hidden="true" />
                            <span className="truncate">{tool.toolName}</span>
                          </div>
                          {tool.summary && (
                            <p className="mt-0.5 break-words text-muted">{tool.summary}</p>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {showJump && (
          <button
            type="button"
            onClick={scrollToLatest}
            className="absolute bottom-3 left-1/2 flex h-8 -translate-x-1/2 animate-toast-in items-center gap-1.5 rounded-full border border-line bg-surface/95 px-3 text-[11px] font-medium text-muted shadow-float backdrop-blur transition-colors hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
            回到最新
          </button>
        )}
      </div>
    </div>
  );

  if (isDesktop) {
    return (
      <aside
        id="voice-transcript-panel"
        aria-label="实时字幕与记录"
        className="glass-panel flex h-full w-[360px] shrink-0 animate-drawer-in flex-col border-l border-line/80"
      >
        {panelContent}
      </aside>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center lg:hidden">
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭字幕遮罩"
        className="absolute inset-0 bg-black/40 backdrop-blur-[2px]"
      />
      <aside
        ref={sheetRef}
        id="voice-transcript-panel"
        role="dialog"
        aria-modal="true"
        aria-label="实时字幕与记录"
        tabIndex={-1}
        className="glass-panel safe-bottom relative flex h-[74dvh] w-full animate-fade-slide flex-col rounded-t-3xl border-t border-line shadow-float focus:outline-none"
      >
        <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-line" aria-hidden="true" />
        {panelContent}
      </aside>
    </div>
  );
}
