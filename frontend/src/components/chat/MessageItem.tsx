import { useEffect, useRef, useState } from 'react';
import { Check, Copy, GitBranch } from 'lucide-react';
import type { ChatMessage } from '../../types';
import { cn, copyText } from '../../lib/utils';
import { useToast } from '../ui/ToastProvider';
import { BrandMark } from '../ui/BrandMark';
import { MarkdownView } from './MarkdownView';
import { ThinkingBlock } from './ThinkingBlock';
import { ToolCallCard } from './ToolCallCard';
import { CompactionCard } from './CompactionCard';

interface MessageItemProps {
  message: ChatMessage;
  branchDisabled: boolean;
  onBranch: (entryId: string) => Promise<boolean>;
}

function messageTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : '';
}

/** Persistent messages expose copy/branch on hover and keyboard focus; ephemeral frames cannot be branched. */
export function MessageItem({ message, branchDisabled, onBranch }: MessageItemProps) {
  const { pushToast } = useToast();
  const [copied, setCopied] = useState(false);
  const [branching, setBranching] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const canBranch = !message.entryId.startsWith('stream-') && !message.entryId.startsWith('local-') && !branchDisabled;

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  async function handleCopy(): Promise<void> {
    try {
      await copyText(message.text ?? '');
      setCopied(true);
      pushToast({ variant: 'success', title: '消息已复制', description: '内容已写入剪贴板' });
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch (error) {
      pushToast({ variant: 'error', title: '复制失败', description: error instanceof Error ? error.message : '请手动选择文本复制' });
    }
  }

  async function handleBranch(): Promise<void> {
    if (!canBranch || branching) return;
    setBranching(true);
    await onBranch(message.entryId);
    setBranching(false);
  }

  if (message.compaction || message.type.toLowerCase().includes('compact')) {
    return message.compaction ? <CompactionCard compaction={message.compaction} /> : null;
  }

  if (message.role === 'tool' || message.type === 'tool') {
    return (
      <div className="ml-0 sm:ml-11">
        <ToolCallCard call={{
          id: message.toolCallId ?? message.entryId,
          name: message.toolName ?? 'tool',
          result: message.text,
          isError: message.isError,
          durationMillis: message.durationMillis,
          status: message.isError ? 'error' : 'success',
        }} />
      </div>
    );
  }

  if (message.role === 'system') {
    return (
      <div className="rounded-xl border border-line/70 bg-subtle/60 px-4 py-3 text-xs leading-6 text-muted">
        <MarkdownView content={message.text ?? ''} />
      </div>
    );
  }

  if (message.role === 'user') {
    return (
      <article className="group flex animate-fade-slide flex-col items-end" aria-label="用户消息">
        <div className={cn(
          'max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-[#4f46e5] px-4 py-3 text-[14px] leading-6 text-white shadow-sm sm:max-w-[78%]',
          message.pending && 'opacity-75',
        )}>
          {message.text}
        </div>
        <div className="mt-1.5 flex min-h-7 items-center gap-1 pr-1 text-[10px] text-faint opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          {message.pending && <span className="mr-1">发送中…</span>}
          <span className="mr-1">{messageTime(message.createdAt)}</span>
          {message.text && (
            <button type="button" onClick={() => void handleCopy()} className="flex h-7 items-center gap-1 rounded-lg px-2 transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label="复制用户消息">
              {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />} 复制
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleBranch()}
            disabled={!canBranch || branching}
            className="flex h-7 items-center gap-1 rounded-lg px-2 transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-40"
            aria-label="从此用户消息分叉"
            title={branchDisabled ? '运行结束后可分叉' : 'Branch here'}
          >
            <GitBranch className={cn('h-3.5 w-3.5', branching && 'animate-soft-pulse')} /> 从此分叉
          </button>
        </div>
      </article>
    );
  }

  const hasContent = Boolean(message.text || message.thinking || message.toolCalls?.length);
  return (
    <article className="group flex animate-fade-slide gap-3 sm:gap-4" aria-label="助手消息">
      <BrandMark className="mt-0.5 h-8 w-8 rounded-[10px] [&>svg]:h-5 [&>svg]:w-5" />
      <div className="min-w-0 flex-1">
        <header className="mb-2 flex h-8 items-center gap-2">
          <span className="text-xs font-semibold text-ink">Ja Assistant</span>
          {message.streaming && (
            <span className="flex items-center gap-1.5 rounded-md bg-accent/8 px-1.5 py-0.5 text-[10px] font-medium text-accent" role="status">
              <span className="h-1 w-1 animate-soft-pulse rounded-full bg-accent" /> 正在生成
            </span>
          )}
          <span className="font-mono text-[10px] text-faint">{messageTime(message.createdAt)}</span>
        </header>

        {message.thinking && <ThinkingBlock thinking={message.thinking} active={Boolean(message.streaming && !message.text)} />}
        {message.toolCalls?.map((call) => <ToolCallCard key={call.id} call={call} />)}
        {message.text && (
          <div className="relative">
            <MarkdownView content={message.text} />
            {message.streaming && <span className="ml-1 inline-block h-4 w-[2px] animate-soft-pulse bg-accent align-middle" aria-hidden="true" />}
          </div>
        )}
        {!hasContent && message.streaming && (
          <div className="flex h-8 items-center gap-1.5 text-faint" role="status" aria-label="等待模型输出">
            {[0, 1, 2].map((item) => <span key={item} className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" style={{ animationDelay: `${item * 160}ms` }} />)
            }
          </div>
        )}

        <div className="mt-2 flex min-h-7 items-center gap-1 text-[10px] text-faint opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          {message.text && (
            <button type="button" onClick={() => void handleCopy()} className="flex h-7 items-center gap-1 rounded-lg px-2 transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label="复制助手消息">
              {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />} {copied ? '已复制' : '复制'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleBranch()}
            disabled={!canBranch || branching}
            className="flex h-7 items-center gap-1 rounded-lg px-2 transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-40"
            aria-label="从此助手消息分叉"
            title={branchDisabled ? '运行结束后可分叉' : 'Branch here'}
          >
            <GitBranch className={cn('h-3.5 w-3.5', branching && 'animate-soft-pulse')} /> 从此分叉
          </button>
          {!canBranch && !message.entryId.startsWith('stream-') && !message.entryId.startsWith('local-') && <span className="ml-1">运行结束后可分叉</span>}
        </div>
      </div>
    </article>
  );
}
