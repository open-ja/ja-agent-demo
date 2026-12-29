import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, GitBranch } from 'lucide-react';
import type { AttachmentMeta, ChatMessage, ToolCall } from '../../types';
import type { ToolOutputRef } from '../../lib/toolOutputRef.ts';
import { cn, copyText } from '../../lib/utils';
import { useToast } from '../ui/ToastProvider';
import { BrandMark } from '../ui/BrandMark';
import { AttachmentItem } from './AttachmentItem';
import { MarkdownView } from './MarkdownView';
import { ThinkingBlock } from './ThinkingBlock';
import { ToolCallCard } from './ToolCallCard';
import { CompactionCard } from './CompactionCard';
import { StructuredOutputCard } from './StructuredOutputCard';

interface MessageItemProps {
  message: ChatMessage;
  branchDisabled: boolean;
  onBranch: (entryId: string) => Promise<boolean>;
  onPreviewAttachment: (item: AttachmentMeta) => void;
  onJumpToEntry?: (entryId: string) => void;
  onInspectOutcome?: (call: ToolCall) => void;
  onOpenToolOutput?: (ref: ToolOutputRef) => void;
}

function messageTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : '';
}

/** Detects a complete or fenced JSON document so structured results never duplicate raw JSON. */
function looksLikeStructuredJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!unfenced.startsWith('{') && !unfenced.startsWith('[')) return false;
  try {
    JSON.parse(unfenced);
    return true;
  } catch {
    return trimmed.startsWith('```');
  }
}

/** Guards against accidentally rendering raw Base64 data dumps as visible chat text. */
function isRawBase64Dump(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 96 || /\s/.test(trimmed)) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) && /[A-Z]/.test(trimmed) && /[a-z]/.test(trimmed);
}

/** Persistent messages expose copy/branch on hover and keyboard focus; ephemeral frames cannot be branched. */
export function MessageItem({ message, branchDisabled, onBranch, onPreviewAttachment, onJumpToEntry, onInspectOutcome, onOpenToolOutput }: MessageItemProps) {
  const { pushToast } = useToast();
  const [copied, setCopied] = useState(false);
  const [branching, setBranching] = useState(false);
  const [rawExpanded, setRawExpanded] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const canBranch = !message.entryId.startsWith('stream-') && !message.entryId.startsWith('local-') && !branchDisabled;

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  async function handleCopy(text: string): Promise<void> {
    if (!text.trim()) return;
    try {
      await copyText(text);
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
    return message.compaction ? <CompactionCard compaction={message.compaction} onJumpToEntry={onJumpToEntry} /> : null;
  }

  if (message.role === 'tool' || message.type === 'tool') {
    return (
      <div className="ml-0 sm:ml-11">
        <ToolCallCard
          toolCall={{
            id: message.toolCallId ?? message.entryId,
            name: message.toolName ?? 'tool',
            result: message.text,
            isError: message.isError,
            durationMillis: message.durationMillis,
            status: message.isError ? 'error' : 'success',
          }}
          onOpenToolOutput={onOpenToolOutput}
        />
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
    const userText = message.text ?? '';
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    return (
      <article className="group flex animate-fade-slide flex-col items-end" aria-label="用户消息">
        {attachments.length > 0 && (
          <div className="mb-1.5 flex max-w-[92%] flex-wrap justify-end gap-1.5 sm:max-w-[82%]" aria-label="消息附件">
            {attachments.map((item) => (
              <AttachmentItem
                key={item.attachmentId}
                item={item}
                onPreview={(picked) => {
                  if ('attachmentId' in picked) onPreviewAttachment(picked);
                }}
              />
            ))}
          </div>
        )}
        {(userText || attachments.length === 0) && (
          <div className={cn(
            'max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-[rgb(var(--accent-solid))] px-4 py-3 text-[14px] leading-6 text-[rgb(var(--on-accent-solid))] shadow-sm ring-1 ring-black/5 sm:max-w-[78%]',
            message.pending && 'opacity-75',
          )}>
            {userText}
          </div>
        )}
        <div className="mt-1.5 flex min-h-7 items-center gap-1 pr-1 text-[10px] text-faint opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          {message.pending && <span className="mr-1">发送中…</span>}
          <span className="mr-1">{messageTime(message.createdAt)}</span>
          {userText && (
            <button type="button" onClick={() => void handleCopy(userText)} className="flex h-7 items-center gap-1 rounded-lg px-2 transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label="复制用户消息">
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

  const assistantText = message.text ?? '';
  const structuredOutput = message.structuredOutput ?? null;
  const isEncodedLongText = Boolean(assistantText) && !(structuredOutput != null && looksLikeStructuredJson(assistantText)) && isRawBase64Dump(assistantText);
  const hideDuplicateJson = Boolean(assistantText) && structuredOutput != null && looksLikeStructuredJson(assistantText);
  const visibleText = (isEncodedLongText || hideDuplicateJson) ? '' : assistantText;
  const copyableText = isEncodedLongText ? assistantText : visibleText;
  const hasContent = Boolean(visibleText || isEncodedLongText || message.thinking || message.toolCalls?.length || structuredOutput);

  return (
    <article className="group flex animate-fade-slide gap-3 sm:gap-4" aria-label="助手消息">
      <BrandMark className="mt-0.5 h-8 w-8 rounded-[10px] [&>svg]:h-5 [&>svg]:w-5" />
      <div className="min-w-0 flex-1">
        <header className="mb-2 flex h-8 items-center gap-2">
          <span className="text-xs font-semibold text-ink">Ja Assistant</span>
          {message.streaming && (
            <span className="flex items-center gap-1.5 rounded-md bg-accent/[0.08] px-1.5 py-0.5 text-[10px] font-medium text-accent" role="status">
              <span className="h-1 w-1 animate-soft-pulse rounded-full bg-accent" /> 正在生成
            </span>
          )}
          <span className="font-mono text-[10px] text-faint">{messageTime(message.createdAt)}</span>
        </header>

        {message.thinking && <ThinkingBlock thinking={message.thinking} active={Boolean(message.streaming && !visibleText)} />}
        {message.toolCalls?.map((call) => (
          <ToolCallCard key={call.id} toolCall={call} onInspectOutcome={onInspectOutcome} onOpenToolOutput={onOpenToolOutput} />
        ))}
        {isEncodedLongText && (
          <div className="my-2 overflow-hidden rounded-xl border border-line bg-subtle/40">
            <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
              <button
                type="button"
                aria-expanded={rawExpanded}
                onClick={() => setRawExpanded((current) => !current)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-ink transition-colors hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {rawExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden="true" />
                )}
                <span className="truncate">
                  {rawExpanded ? '已展开长编码文本，点击收起' : `检测到长编码文本（${assistantText.length} 字符），点击展开查看`}
                </span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopy(assistantText)}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-line/80 bg-surface px-2 text-[11px] font-medium text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                aria-label="复制长编码文本"
              >
                {copied ? <Check className="h-3 w-3 text-success" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
                {copied ? '已复制' : '复制'}
              </button>
            </div>
            {rawExpanded && (
              <pre className="max-h-72 overflow-auto border-t border-line/70 bg-surface p-3 font-mono text-[11px] leading-5 text-ink break-all whitespace-pre-wrap select-all">
                {assistantText}
              </pre>
            )}
          </div>
        )}
        {visibleText && (
          <div className="relative">
            <MarkdownView content={visibleText} />
            {message.streaming && <span className="ml-1 inline-block h-4 w-[2px] animate-soft-pulse bg-accent align-middle" aria-hidden="true" />}
          </div>
        )}
        {structuredOutput && <StructuredOutputCard output={structuredOutput} />}
        {!hasContent && message.streaming && (
          <div className="flex h-8 items-center gap-1.5 text-faint" role="status" aria-label="等待模型输出">
            {[0, 1, 2].map((item) => <span key={item} className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" style={{ animationDelay: `${item * 160}ms` }} />)
            }
          </div>
        )}

        <div className="mt-2 flex min-h-7 items-center gap-1 text-[10px] text-faint opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          {copyableText && (
            <button type="button" onClick={() => void handleCopy(copyableText)} className="flex h-7 items-center gap-1 rounded-lg px-2 transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label="复制助手消息">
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
