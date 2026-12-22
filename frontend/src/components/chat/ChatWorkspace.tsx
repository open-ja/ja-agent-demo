import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowDown,
  Blocks,
  ChevronDown,
  CircleAlert,
  GitBranch,
  HelpCircle,
  ListTree,
  LoaderCircle,
  Menu,
  Moon,
  PanelRightOpen,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sun,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { AttachmentMeta, ChatMessage, ChildRun, ComposerMode, InspectorTab, ToolCall } from '../../types';
import { resolveAttachmentPolicy } from '../../lib/attachmentValidation';
import { splitAtLatestCompactionBoundary } from '../../lib/contextBudget';
import { cn } from '../../lib/utils';
import { hasNonTerminalChildRuns, selectActiveParentRunId } from '../../lib/childRuns.ts';
import { delegationDisabledReason, resolveDelegationParentRunId } from '../../lib/eligibleParentRun.ts';
import { useTheme } from '../ui/ThemeProvider';
import { Button, IconButton } from '../ui/Button';
import { Welcome } from './Welcome';
import type { WelcomePromptOptions } from './Welcome';
import { MessageItem } from './MessageItem';
import { Composer } from './Composer';
import { AttachmentDropZone } from './AttachmentDropZone';
import { AttachmentPreview } from './AttachmentPreview';
import { SuspensionCard } from './SuspensionCard';
import { RunBudgetIndicator } from './RunBudgetIndicator';
import { LoopGuardNotice } from './LoopGuardNotice';
import { OutcomeRecoveryDrawer } from './OutcomeRecoveryDrawer';
import { ChildRunList } from './ChildRunList';
import { SpawnChildDialog } from './SpawnChildDialog';

interface ChatWorkspaceProps {
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  onOpenInspector: (tab: InspectorTab) => void;
  onOpenMobileSidebar: () => void;
}

interface WorkspaceSubmitOptions {
  files?: File[];
  outputContractId?: string | null;
  outputStrategy?: string;
  source?: 'composer' | 'shortcut';
}

const inspectorTabs = [
  { id: 'tree' as const, label: '会话树', icon: ListTree },
  { id: 'capabilities' as const, label: '能力', icon: Blocks },
  { id: 'metrics' as const, label: '指标', icon: Activity },
  { id: 'settings' as const, label: '设置', icon: Settings2 },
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
    config,
    profiles,
    isRunning,
    isWaitingApproval,
    interactionState,
    isCompacting,
    compacting,
    activeRunId,
    suspendedRunId,
    runBudget,
    suspension,
    unknownOutcomes,
    loopGuardNotices,
    streamGap,
    pendingApproval,
    connection,
    submit,
    submitSuspensionItem,
    resolveUnknownOutcome,
    manualResync,
    refreshApprovals,
    abortRun,
    branchTo,
    compactSession,
    refreshSession,
    refreshChildren,
    attachments,
    children,
    spawnChild,
    waitChildren,
    cancelChild,
    selectSession,
  } = useStudio();
  const { theme, toggleTheme } = useTheme();
  const attachmentPolicy = resolveAttachmentPolicy(config?.modelCapabilities);
  const [submitting, setSubmitting] = useState(false);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [activeOutcomeIntentId, setActiveOutcomeIntentId] = useState<string | null>(null);
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentMeta | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [showCompactedHistory, setShowCompactedHistory] = useState(false);
  const [highlightedEntryId, setHighlightedEntryId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const highlightTimerRef = useRef<number | null>(null);

  const title = detail?.title ?? selectedSession?.title ?? '新的会话';
  const branchTipId = tree?.tipEntryId ?? detail?.tipEntryId ?? null;
  const nodes = tree?.nodes ?? [];
  const latestNode = nodes.reduce<typeof nodes[number] | undefined>((latest, node) =>
    !latest || new Date(node.createdAt).getTime() > new Date(latest.createdAt).getTime() ? node : latest,
  undefined);
  const branchView = Boolean(branchTipId && (
    nodes.some((node) => node.parentId === branchTipId)
    || (latestNode && latestNode.id !== branchTipId && !latestNode.onActivePath)
  ));
  const activeOutcome = activeOutcomeIntentId
    ? unknownOutcomes.find((item) => item.intentId === activeOutcomeIntentId) ?? null
    : null;
  const showReconnectBanner = connection === 'reconnecting' || streamGap;
  const contentVersion = `${messages.map((message) =>
    `${message.entryId}:${message.text?.length ?? 0}:${message.thinking?.length ?? 0}:${message.toolCalls?.map((call) => `${call.id}-${call.status}-${call.progress?.length ?? 0}`).join(',')}:${message.structuredOutput?.runId ?? ''}:${message.attachments?.map((item) => item.attachmentId).join(',') ?? ''}`,
  ).join('|')}|suspension:${suspension ? `${suspension.batchId}:${suspension.revision}:${suspension.items.map((item) => `${item.itemId}-${item.state}`).join(',')}` : ''}|outcomes:${unknownOutcomes.map((o) => `${o.intentId}-${o.revision}-${o.state}`).join(',')}|lg:${loopGuardNotices.length}|children:${children.map((child) => `${child.childRunId}-${child.state}`).join(',')}`;

  function scrollToBottom(behavior: ScrollBehavior = 'smooth'): void {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    stickToBottomRef.current = true;
    setShowJump(false);
    const element = scrollRef.current;
    element?.scrollTo({ top: element.scrollHeight, behavior: reduced ? 'auto' : behavior });
  }

  async function handleSubmit(text: string, mode?: ComposerMode, options?: WorkspaceSubmitOptions): Promise<boolean> {
    if (submitting) return false;
    setSubmitting(true);
    try {
      return await submit(text, mode, options);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCompact(): Promise<void> {
    if (isCompacting || compacting) return;
    await compactSession();
  }

  /** Smoothly scrolls to an entry inside the conversation container and flashes a subtle ring. */
  function handleJumpToEntry(entryId: string): void {
    const container = scrollRef.current;
    if (!container || !entryId) return;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(entryId)
      : entryId.replace(/["\\]/g, '\\$&');
    const target = container.querySelector<HTMLElement>(`[data-entry-id="${escaped}"]`);
    if (!target) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    stickToBottomRef.current = false;
    target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    setHighlightedEntryId(entryId);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedEntryId(null);
    }, 1800);
  }

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
  }, []);

  /** Keeps the spawn dialog open on a recoverable failure instead of swallowing the user's draft. */
  async function handleSpawnChild(
    task: string,
    backgroundSummary?: string,
    inheritContext = true,
    profileId?: string,
  ): Promise<ChildRun | false> {
    const created = await spawnChild(task, backgroundSummary, inheritContext, profileId);
    return created ?? false;
  }

  async function handleManualResync(): Promise<void> {
    if (resyncing) return;
    setResyncing(true);
    try {
      await manualResync();
    } finally {
      setResyncing(false);
    }
  }

  function handleInspectOutcome(call: ToolCall): void {
    const matched = unknownOutcomes.find((item) =>
      (call.intentId && item.intentId === call.intentId)
      || item.toolCallId === call.id);
    if (matched) {
      setActiveOutcomeIntentId(matched.intentId);
    }
  }

  useEffect(() => {
    setSpawnOpen(false);
    setActiveOutcomeIntentId(null);
    setPreviewAttachment(null);
    setShowCompactedHistory(false);
    setHighlightedEntryId(null);
    stickToBottomRef.current = true;
    setShowJump(false);
    const frame = requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (!element) return;
      // UX: the empty Welcome hero must start at the TOP — scrolling to bottom would clip
      // the Ja logo and hero heading on shorter desktop viewports.
      const showWelcome = messages.length === 0 && !suspension && !pendingApproval && children.length === 0;
      element.scrollTo({ top: showWelcome ? 0 : element.scrollHeight, behavior: 'auto' });
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedSessionId]);

  // P2-06: periodically refresh non-terminal child runs while the workspace is visible.
  // The active parent is the run that actually owns non-terminal children (never children[0]),
  // and the interval key uses a ref for refreshChildren plus a boolean + parent runId — so the
  // polling timer is NOT torn down and recreated on every children-array identity change.
  const refreshChildrenRef = useRef(refreshChildren);
  refreshChildrenRef.current = refreshChildren;
  const hasNonTerminalChildren = hasNonTerminalChildRuns(children);
  const activeParentRunId = selectActiveParentRunId(children, activeRunId, suspendedRunId);
  // 10.5/P1-04: delegation eligibility + tooltip come from the shared production helper.
  const delegationParentRunId = resolveDelegationParentRunId(detail);
  const delegationReason = delegationDisabledReason(detail);

  useEffect(() => {
    if (!selectedSessionId || !hasNonTerminalChildren || !activeParentRunId) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshChildrenRef.current(selectedSessionId, activeParentRunId);
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [selectedSessionId, hasNonTerminalChildren, activeParentRunId]);

  // Only auto-scroll while the reader is already pinned to the bottom. Approval cards and child
  // runs appearing mid-history must never yank a user who scrolled up back down.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    // UX: never auto-scroll the empty Welcome state — pinning to the bottom hides the hero
    // top (logo + heading) whenever the quick cards overflow the viewport.
    const showWelcome = messages.length === 0 && !pendingApproval && children.length === 0;
    if (showWelcome) {
      if (element.scrollTop !== 0) element.scrollTo({ top: 0, behavior: 'auto' });
      setShowJump(false);
      return;
    }
    if (stickToBottomRef.current) {
      element.scrollTo({ top: element.scrollHeight, behavior: 'auto' });
      setShowJump(false);
      return;
    }
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distance > 140) setShowJump(true);
  }, [contentVersion]);

  const compactionBoundary = splitAtLatestCompactionBoundary(messages);

  function renderMessage(message: ChatMessage) {
    const highlighted = highlightedEntryId === message.entryId;
    return (
      <div
        key={message.entryId}
        data-entry-id={message.entryId}
        className={cn(
          'rounded-2xl transition-shadow duration-500',
          highlighted && 'ring-2 ring-accent/45 ring-offset-4 ring-offset-surface',
        )}
      >
        <MessageItem
          message={message}
          branchDisabled={isRunning || isWaitingApproval}
          onBranch={branchTo}
          onPreviewAttachment={setPreviewAttachment}
          onJumpToEntry={handleJumpToEntry}
          onInspectOutcome={handleInspectOutcome}
        />
      </div>
    );
  }

  return (
    <section className="relative flex h-full min-w-0 flex-1 flex-col bg-surface" aria-label="对话工作区">
      <header className="glass-panel z-20 flex h-[68px] shrink-0 items-center gap-2 border-b border-line/80 px-3 sm:px-4">
        <IconButton label="打开会话栏" onClick={onOpenMobileSidebar} className="lg:hidden">
          <Menu className="h-5 w-5" />
        </IconButton>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold tracking-[-0.01em] text-ink" title={title}>{title}</h2>
            <span
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold leading-4',
                interactionState.tone === 'danger' && 'border-danger/30 bg-danger/10 text-danger',
                interactionState.tone === 'warning' && 'border-warning/30 bg-warning/10 text-warning',
                interactionState.tone === 'accent' && 'border-accent/25 bg-accent/10 text-accent',
                interactionState.tone === 'success' && 'border-success/25 bg-success/10 text-success',
                interactionState.tone === 'neutral' && 'border-line/80 bg-subtle/70 text-muted',
              )}
              role="status"
              aria-live="polite"
              title={interactionState.headerTitle}
            >
              {interactionState.kind === 'awaiting_reconciliation' ? (
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              ) : interactionState.kind === 'awaiting_approval' ? (
                <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              ) : interactionState.kind === 'awaiting_input' ? (
                <HelpCircle className="h-3 w-3" aria-hidden="true" />
              ) : interactionState.kind === 'waiting_children' || interactionState.kind === 'cancel_requested' ? (
                <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : interactionState.kind === 'running' ? (
                <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" aria-hidden="true" />
              ) : interactionState.kind === 'completed' ? (
                <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
              ) : interactionState.kind === 'failed' ? (
                <span className="h-1.5 w-1.5 rounded-full bg-danger" aria-hidden="true" />
              ) : (
                <span className="h-1.5 w-1.5 rounded-full bg-faint/70" aria-hidden="true" />
              )}
              {interactionState.headerLabel}
            </span>
            {isCompacting && (
              <span
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-accent/25 bg-accent/[0.08] px-2 py-0.5 text-[10px] font-medium leading-4 text-accent"
                role="status"
                aria-live="polite"
              >
                <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                正在压缩上下文…
              </span>
            )}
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
            {selectedSessionId
              ? `${messages.length} 条消息${children.length > 0 ? ` · ${children.length} 个子任务` : ''} · ${interactionState.kind === 'cancel_requested' ? '正在取消' : interactionState.isBlocked ? interactionState.headerLabel : interactionState.kind === 'running' ? 'Agent 运行中' : '就绪'}`
              : '发送第一条消息以创建会话'}
          </p>
        </div>

        <RunBudgetIndicator budget={runBudget} placement="header" className="hidden sm:inline-flex" />

        <Button
          variant="ghost"
          size="sm"
          onClick={() => void handleCompact()}
          loading={isCompacting}
          disabled={!selectedSessionId || isRunning || isWaitingApproval || isCompacting || messages.length === 0}
          className="hidden md:inline-flex"
          title={isCompacting ? '正在压缩上下文…' : isRunning || isWaitingApproval ? '运行结束后可压缩上下文' : '手动压缩上下文（或在输入框输入 /compact）'}
        >
          {!isCompacting && <Archive className="h-3.5 w-3.5" />}
          <span className="hidden xl:inline">{isCompacting ? '压缩中…' : '压缩上下文'}</span>
        </Button>

        <Button
          variant="secondary"
          size="sm"
          className="hidden h-8 px-2.5 sm:inline-flex"
          onClick={() => setSpawnOpen(true)}
          disabled={!selectedSessionId || !delegationParentRunId}
          title={delegationReason ?? '委派子任务'}
          aria-label="委派子任务"
        >
          <GitBranch className="h-3.5 w-3.5" />
          <span className="hidden lg:inline">委派子任务</span>
        </Button>
        <IconButton
          label={delegationReason ?? '委派子任务'}
          className="sm:hidden"
          onClick={() => setSpawnOpen(true)}
          disabled={!selectedSessionId || !delegationParentRunId}
        >
          <GitBranch className="h-4 w-4" />
        </IconButton>

        <div className="hidden shrink-0 items-center rounded-xl bg-subtle/80 p-1 md:flex" role="tablist" aria-label="右侧检查器">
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
        <IconButton
          label={inspectorOpen ? '关闭检查器' : '打开检查器'}
          className="md:hidden"
          active={inspectorOpen}
          onClick={() => onOpenInspector(inspectorTab)}
        >
          <PanelRightOpen className="h-[18px] w-[18px]" />
        </IconButton>
        <IconButton label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} onClick={toggleTheme}>
          {theme === 'dark' ? <Sun className="h-[18px] w-[18px]" /> : <Moon className="h-[18px] w-[18px]" />}
        </IconButton>
      </header>

      {showReconnectBanner && (
        <div
          role="status"
          aria-live="polite"
          className="z-10 flex shrink-0 items-center justify-between gap-3 border-b border-warning/25 bg-warning/[0.08] px-4 py-2 text-xs text-warning"
        >
          <span className="flex min-w-0 items-center gap-2">
            <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span className="truncate">
              {streamGap ? '检测到事件缺口，正在恢复连接并同步最新状态…' : '正在恢复连接…'}
            </span>
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={resyncing}
            disabled={resyncing}
            onClick={() => void handleManualResync()}
            className="h-7 shrink-0 px-2.5 text-[11px]"
          >
            立即同步
          </Button>
        </div>
      )}

      <AttachmentDropZone
        disabled={isWaitingApproval || isRunning || submitting}
        onFiles={attachments.addFiles}
        title={attachmentPolicy.dropTitle}
        description={attachmentPolicy.formatSummary ? `支持 ${attachmentPolicy.formatSummary}` : '当前模型仅支持纯文本输入'}
        className="flex min-h-0 flex-1 flex-col"
      >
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
            ) : messages.length === 0 && !suspension && !pendingApproval && children.length === 0 ? (
              // UX: a plain flex column + `my-auto` on the hero avoids the justify-center
              // overflow clipping that hid the logo/heading on shorter desktop viewports.
              <div className="flex min-h-full flex-col px-4 py-6 sm:px-6">
                <Welcome
                  disabled={submitting}
                  onPrompt={(prompt, options?: WelcomePromptOptions) => void handleSubmit(prompt, undefined, options)}
                />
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
                {compactionBoundary ? (
                  <>
                    {compactionBoundary.archivedMessages.length > 0 && (
                      <div className="space-y-4">
                        <button
                          type="button"
                          onClick={() => setShowCompactedHistory((current) => !current)}
                          aria-expanded={showCompactedHistory}
                          className="mx-auto flex items-center gap-2 rounded-full border border-line/80 bg-subtle/60 px-3.5 py-1.5 text-[11px] font-medium text-muted transition-colors hover:border-accent/25 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <Archive className="h-3.5 w-3.5 text-faint" aria-hidden="true" />
                          <span>
                            已压缩的历史消息（{compactionBoundary.archivedMessages.length} 条）· {showCompactedHistory ? '点击收起' : '点击展开查看'}
                          </span>
                          <ChevronDown className={cn('h-3.5 w-3.5 text-faint transition-transform', showCompactedHistory && 'rotate-180')} aria-hidden="true" />
                        </button>
                        {showCompactedHistory && (
                          <div className="space-y-7 rounded-2xl border border-dashed border-line/80 bg-subtle/30 p-4 opacity-85 sm:p-5">
                            {compactionBoundary.archivedMessages.map(renderMessage)}
                          </div>
                        )}
                      </div>
                    )}
                    {renderMessage(compactionBoundary.boundaryMessage)}
                    {compactionBoundary.activeMessages.map(renderMessage)}
                  </>
                ) : (
                  messages.map(renderMessage)
                )}
                {isCompacting && (
                  <div className="flex justify-center" role="status" aria-live="polite">
                    <span className="inline-flex items-center gap-2 rounded-full border border-accent/20 bg-accent/[0.07] px-3.5 py-1.5 text-xs font-medium text-accent">
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      正在压缩上下文，保留关键信息与近期对话…
                    </span>
                  </div>
                )}
                {unknownOutcomes.length > 0 && (
                  <div className="space-y-2">
                    {unknownOutcomes.map((item) => (
                      <div
                        key={item.intentId}
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/[0.06] px-4 py-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-danger">执行结果未知 · {item.toolName}</p>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-danger/80">
                            {item.reconciliationHint ?? `执行键 ${item.executionKey} · 禁止自动重试，请先人工核对账本凭证`}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          onClick={() => setActiveOutcomeIntentId(item.intentId)}
                        >
                          需要核对执行结果
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                {loopGuardNotices.length > 0 && (
                  <div className="space-y-2">
                    {loopGuardNotices.map((notice, idx) => (
                      <LoopGuardNotice key={`${notice.turnIndex}-${notice.kind}-${idx}`} notice={notice} />
                    ))}
                  </div>
                )}
                {suspension && (
                  <div className="animate-fade-slide">
                    <SuspensionCard
                      batch={suspension}
                      onSubmitItem={submitSuspensionItem}
                      onExpired={refreshApprovals}
                      onAbort={abortRun}
                    />
                  </div>
                )}
                {children.length > 0 && (
                  <ChildRunList
                    children={children}
                    onOpenSession={selectSession}
                    onSpawnClick={() => setSpawnOpen(true)}
                    onWaitChildren={() => waitChildren(30, true)}
                    onCancelChild={cancelChild}
                  />
                )}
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
              {pendingApproval && <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-warning" title="有待审批事项" />}
              {isRunning && !pendingApproval && <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" />}
            </button>
          )}
        </div>
        <Composer submitting={submitting} onSubmit={handleSubmit} />
      </AttachmentDropZone>

      <SpawnChildDialog
        open={spawnOpen}
        profiles={profiles}
        onClose={() => setSpawnOpen(false)}
        onSubmit={handleSpawnChild}
      />
      <OutcomeRecoveryDrawer
        outcome={activeOutcome}
        onClose={() => setActiveOutcomeIntentId(null)}
        onResolve={resolveUnknownOutcome}
      />
      <AttachmentPreview
        open={Boolean(previewAttachment)}
        item={previewAttachment}
        onClose={() => setPreviewAttachment(null)}
      />
    </section>
  );
}
