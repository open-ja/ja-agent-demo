import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  CircleAlert,
  ListPlus,
  Navigation,
  Square,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { ComposerMode } from '../../types';
import { cn, storageGet, storageSet } from '../../lib/utils';
import { Button } from '../ui/Button';

interface ComposerProps {
  submitting: boolean;
  onSubmit: (text: string, mode?: ComposerMode) => Promise<boolean>;
}

const connectionLabels = {
  idle: '等待输入',
  connecting: '正在建立实时连接',
  connected: '实时连接正常',
  reconnecting: '断线重连中 · 保留事件序号',
  closed: '运行已结束',
  error: '实时连接异常',
};

/** The textarea stays editable during runs; only the submit intent changes between run and steer modes. */
export function Composer({ submitting, onSubmit }: ComposerProps) {
  const { isRunning, activeRunId, connection, streamError, abortRun, selectedSessionId, pendingDraft } = useStudio();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<ComposerMode>(() => storageGet('ja-studio-composer-mode') === 'follow-up' ? 'follow-up' : 'steer');
  const [stopping, setStopping] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 168)}px`;
  }, [text]);

  useEffect(() => storageSet('ja-studio-composer-mode', mode), [mode]);

  useEffect(() => {
    if (!pendingDraft) return;
    setText((current) => current || pendingDraft);
  }, [pendingDraft, selectedSessionId]);

  async function handleSubmit(): Promise<void> {
    if (!text.trim() || submitting || stopping) return;
    const success = await onSubmit(text, isRunning ? mode : undefined);
    if (success) {
      setText('');
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }

  async function handleAbort(): Promise<void> {
    if (!activeRunId || stopping) return;
    setStopping(true);
    await abortRun();
    setStopping(false);
  }

  useEffect(() => {
    if (!isRunning) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      void handleAbort();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRunning, activeRunId, stopping]);

  return (
    <div className="safe-bottom relative z-10 shrink-0 bg-gradient-to-t from-surface via-surface to-surface/0 px-3 pt-5 sm:px-6">
      <div className="mx-auto w-full max-w-[860px]">
        {streamError && (
          <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-danger/20 bg-danger/5 px-3 py-2 text-xs leading-5 text-danger">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{streamError}</span>
          </div>
        )}
        {isRunning && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
            <div className="flex items-center rounded-xl border border-line bg-subtle p-1" role="group" aria-label="运行中消息模式">
              <button
                type="button"
                onClick={() => setMode('steer')}
                aria-pressed={mode === 'steer'}
                className={cn(
                  'flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  mode === 'steer' ? 'bg-surface text-accent shadow-sm' : 'text-muted hover:text-ink',
                )}
              >
                <Navigation className="h-3.5 w-3.5" />
                Steer 即时引导
              </button>
              <button
                type="button"
                onClick={() => setMode('follow-up')}
                aria-pressed={mode === 'follow-up'}
                className={cn(
                  'flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  mode === 'follow-up' ? 'bg-surface text-accent shadow-sm' : 'text-muted hover:text-ink',
                )}
              >
                <ListPlus className="h-3.5 w-3.5" />
                Follow-up 排队
              </button>
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-faint" role="status">
              <span className={cn('h-1.5 w-1.5 rounded-full', connection === 'connected' ? 'bg-success' : connection === 'error' ? 'bg-danger' : 'animate-soft-pulse bg-warning')} />
              {connectionLabels[connection]}
            </div>
          </div>
        )}
        <div className={cn(
          'rounded-2xl border bg-surface p-2 shadow-soft transition-colors focus-within:border-accent/45 focus-within:ring-4 focus-within:ring-accent/[0.06]',
          isRunning ? 'border-accent/30' : 'border-line',
        )}>
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void handleSubmit();
              }
            }}
            rows={1}
            aria-label="消息内容"
            placeholder={isRunning
              ? mode === 'steer' ? '输入即时引导，当前工具轮结束后注入…' : '输入后续任务，当前回复结束后执行…'
              : selectedSessionId ? '输入消息，让 Ja 开始工作…' : '输入第一条消息，自动创建会话…'}
            className="max-h-[168px] min-h-[46px] w-full resize-none overflow-y-auto bg-transparent px-3 py-2.5 text-[15px] leading-6 text-ink outline-none placeholder:text-faint"
          />
          <div className="flex items-end justify-between gap-3 px-1 pb-0.5">
            <div className="hidden min-w-0 flex-1 pb-2 text-[10px] leading-4 text-faint sm:block">
              <span className="font-medium text-muted">Enter</span> 发送 · <span className="font-medium text-muted">Shift + Enter</span> 换行
              {isRunning && <span className="ml-2 text-accent/80">{mode === 'steer' ? '工具轮后注入' : '回复后继续'}</span>}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {isRunning && (
                <Button variant="danger" size="sm" className="h-9 px-3" onClick={() => void handleAbort()} loading={stopping} disabled={!activeRunId}>
                  {!stopping && <Square className="h-3 w-3 fill-current" />}
                  停止 <kbd className="ml-1 hidden rounded border border-danger/20 px-1 font-sans text-[9px] sm:inline">Esc</kbd>
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                className="h-9 min-w-[76px] px-3"
                onClick={() => void handleSubmit()}
                loading={submitting}
                disabled={!text.trim() || stopping}
                aria-label={isRunning ? mode === 'steer' ? '提交即时引导' : '提交排队任务' : '发送消息'}
              >
                {!submitting && (isRunning
                  ? mode === 'steer' ? <Navigation className="h-4 w-4" /> : <ListPlus className="h-4 w-4" />
                  : <ArrowUp className="h-4 w-4" />)}
                {isRunning ? mode === 'steer' ? '引导' : '排队' : '发送'}
              </Button>
            </div>
          </div>
        </div>
        <p className="mt-2 text-center text-[10px] leading-4 text-faint">内容将发送至当前配置的模型服务 · API Key 仅保存在服务端</p>
      </div>
    </div>
  );
}
