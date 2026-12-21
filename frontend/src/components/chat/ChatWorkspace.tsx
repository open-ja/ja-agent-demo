import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArrowDown,
  Blocks,
  CircleAlert,
  ListTree,
  LoaderCircle,
  Menu,
  Moon,
  RefreshCw,
  Settings2,
  Sun,
} from 'lucide-react';
import { GitBranch } from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { ComposerMode, InspectorTab } from '../../types';
import { cn } from '../../lib/utils';
import { useTheme } from '../ui/ThemeProvider';
import { Button, IconButton } from '../ui/Button';
import { Welcome } from './Welcome';
import { MessageItem } from './MessageItem';
import { Composer } from './Composer';

interface ChatWorkspaceProps {
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  onOpenInspector: (tab: InspectorTab) => void;
  onOpenMobileSidebar: () => void;
}

const inspectorTabs = [
  { id: 'tree' as const, label: 'Tree', icon: ListTree },
  { id: 'capabilities' as const, label: 'Capabilities', icon: Blocks },
  { id: 'settings' as const, label: 'Settings', icon: Settings2 },
];

/** The center workspace owns submission and scroll intent while the store owns authoritative run state. */
export function ChatWorkspace({ inspectorOpen, inspectorTab, onOpenInspector, onOpenMobileSidebar }: ChatWorkspaceProps) {
  const {
    sessionsLoading,
    selectedSessionId,
    selectedSession,
    detail,
    tree,
    messages,
    detailLoading,
    detailError,
    isRunning,
    connection,
    submit,
    branchTo,
    compactSession,
    refreshSession,
  } = useStudio();
  const { theme, toggleTheme } = useTheme();
  const [submitting, setSubmitting] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const title = detail?.title ?? selectedSession?.title ?? '新的会话';
  const tipEntryId = detail?.tipEntryId ?? tree?.tipEntryId ?? null;
  const nodes = tree?.nodes ?? [];
  const latestNode = nodes.reduce<typeof nodes[number] | undefined>((latest, node) =>
    !latest || new Date(node.createdAt).getTime() > new Date(latest.createdAt).getTime() ? node : latest,
  undefined);
  const branchView = Boolean(tipEntryId && (
    nodes.some((node) => node.parentId === tipEntryId)
    || (latestNode && latestNode.id !== tipEntryId && !latestNode.onActivePath)
    || (detail && tree && detail.tipEntryId !== tree.tipEntryId)
  ));
  const contentVersion = messages.map((message) =>
    `${message.entryId}:${message.text?.length ?? 0}:${message.thinking?.length ?? 0}:${message.toolCalls?.map((call) => `${call.id}-${call.status}-${call.progress?.length ?? 0}`).join(',')}`,
  ).join('|');

  function scrollToBottom(behavior: ScrollBehavior = 'smooth'): void {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    stickToBottomRef.current = true;
    setShowJump(false);
    const element = scrollRef.current;
    element?.scrollTo({ top: element.scrollHeight, behavior: reduced ? 'auto' : behavior });
  }

  async function handleSubmit(text: string, mode?: ComposerMode): Promise<boolean> {
    if (submitting) return false;
    setSubmitting(true);
    try {
      return await submit(text, mode);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCompact(): Promise<void> {
    if (compacting) return;
    setCompacting(true);
    await compactSession();
    setCompacting(false);
  }

  useEffect(() => {
    stickToBottomRef.current = true;
    setShowJump(false);
    const frame = requestAnimationFrame(() => scrollToBottom('auto'));
    return () => cancelAnimationFrame(frame);
  }, [selectedSessionId]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const element = scrollRef.current;
    element?.scrollTo({ top: element.scrollHeight, behavior: 'auto' });
  }, [contentVersion]);

  return (
    <section className="relative flex h-full min-w-0 flex-1 flex-col bg-surface" aria-label="对话工作区">
      <header className="glass-panel z-20 flex h-[68px] shrink-0 items-center gap-2 border-b border-line/80 px-3 sm:px-4">
        <IconButton label="打开会话栏" onClick={onOpenMobileSidebar} className="lg:hidden">
          <Menu className="h-5 w-5" />
        </IconButton>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold tracking-[-0.01em] text-ink" title={title}>{title}</h2>
            {branchView && (
              <span className="hidden shrink-0 items-center gap-1 rounded-md border border-accent/15 bg-accent/[0.07] px-1.5 py-0.5 text-[10px] font-medium text-accent sm:inline-flex" title="当前不在主干末尾，新消息将从当前 tip 继续">
                <GitBranch className="h-3 w-3" /> 分支视图
              </span>
            )}
            {connection === 'reconnecting' && (
              <span className="hidden shrink-0 items-center gap-1 text-[10px] text-warning md:inline-flex" role="status">
                <LoaderCircle className="h-3 w-3 animate-spin" /> 重连中
              </span>
            )}
            {connection === 'error' && <span className="hidden shrink-0 text-[10px] text-danger md:inline">连接异常</span>}
          </div>
          <p className="mt-0.5 truncate text-[10px] text-faint">
            {selectedSessionId ? `${messages.length} 条消息 · ${isRunning ? 'Agent 运行中' : '就绪'}` : '发送第一条消息以创建会话'}
          </p>
        </div>

        <Button
          variant="ghost"
          size="sm"
          onClick={() => void handleCompact()}
          loading={compacting}
          disabled={!selectedSessionId || isRunning || compacting || messages.length === 0}
          className="hidden md:inline-flex"
          title={isRunning ? '运行结束后可压缩上下文' : '手动压缩上下文'}
        >
          {!compacting && <Archive className="h-3.5 w-3.5" />}
          <span className="hidden xl:inline">压缩上下文</span>
        </Button>

        <div className="flex shrink-0 items-center rounded-xl bg-subtle/80 p-1" role="tablist" aria-label="右侧检查器">
          {inspectorTabs.map((tab) => {
            const Icon = tab.icon;
            const active = inspectorOpen && inspectorTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={`打开 ${tab.label}`}
                title={tab.label}
                onClick={() => onOpenInspector(tab.id)}
                className={cn(
                  'flex h-8 items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  active ? 'bg-surface text-accent shadow-sm' : 'text-muted hover:text-ink',
                )}
              >
                <Icon className="h-4 w-4" />
                <span className="hidden min-[1500px]:inline">{tab.label}</span>
              </button>
            );
          })}
        </div>
        <IconButton label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} onClick={toggleTheme}>
          {theme === 'dark' ? <Sun className="h-[18px] w-[18px]" /> : <Moon className="h-[18px] w-[18px]" />}
        </IconButton>
      </header>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={(event) => {
            const element = event.currentTarget;
            const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
            stickToBottomRef.current = distance < 96;
            setShowJump(distance > 140);
          }}
          className="h-full overflow-y-auto overscroll-contain"
        >
          {sessionsLoading && !selectedSessionId ? (
            <div className="flex h-full items-center justify-center gap-3 text-sm text-muted" role="status">
              <LoaderCircle className="h-5 w-5 animate-spin text-accent" /> 正在连接 Agent Runtime…
            </div>
          ) : detailLoading && !detail ? (
            <div className="mx-auto max-w-[860px] animate-pulse space-y-6 px-6 py-10" aria-label="正在加载会话">
              <div className="ml-auto h-20 w-2/3 rounded-2xl bg-subtle" />
              <div className="h-32 rounded-2xl bg-subtle/70" />
              <div className="h-24 rounded-2xl bg-subtle/70" />
            </div>
          ) : detailError && !detail ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="max-w-md rounded-2xl border border-danger/20 bg-danger/5 p-6 text-center">
                <CircleAlert className="mx-auto h-7 w-7 text-danger" />
                <h3 className="mt-3 text-sm font-semibold text-ink">会话加载失败</h3>
                <p className="mt-2 break-words text-xs leading-5 text-muted">{detailError}</p>
                <Button variant="secondary" size="sm" className="mt-4" onClick={() => void refreshSession()}>
                  <RefreshCw className="h-3.5 w-3.5" /> 重试
                </Button>
              </div>
            </div>
          ) : messages.length === 0 ? (
            <div className="flex min-h-full items-center justify-center px-4 py-6 sm:px-6">
              <Welcome disabled={submitting} onPrompt={(prompt) => void handleSubmit(prompt)} />
            </div>
          ) : (
            <div className="mx-auto max-w-[860px] space-y-7 px-4 py-7 sm:px-6 sm:py-9">
              {detailError && (
                <div className="flex items-center gap-2 rounded-xl border border-warning/20 bg-warning/5 px-3 py-2 text-xs text-warning" role="alert">
                  <CircleAlert className="h-4 w-4 shrink-0" />
                  <span className="min-w-0 flex-1">历史消息刷新失败，当前显示缓存内容。</span>
                  <button type="button" onClick={() => void refreshSession()} className="font-medium underline underline-offset-2">重试</button>
                </div>
              )}
              {messages.map((message) => (
                <MessageItem key={message.entryId} message={message} branchDisabled={isRunning} onBranch={branchTo} />
              ))}
              <div className="h-2" aria-hidden="true" />
            </div>
          )}
        </div>
        {showJump && (
          <button
            type="button"
            onClick={() => scrollToBottom()}
            className="absolute bottom-4 left-1/2 flex h-9 -translate-x-1/2 animate-toast-in items-center gap-2 rounded-full border border-line bg-surface/95 px-3.5 text-xs font-medium text-muted shadow-float backdrop-blur transition-colors hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowDown className="h-4 w-4" /> 回到底部
            {isRunning && <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" />}
          </button>
        )}
      </div>
      <Composer submitting={submitting} onSubmit={handleSubmit} />
    </section>
  );
}
