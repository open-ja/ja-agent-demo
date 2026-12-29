/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  AudioLines,
  Blocks,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  GitBranch,
  HelpCircle,
  ListTree,
  LoaderCircle,
  Menu,
  Moon,
  MoreHorizontal,
  PanelRightOpen,
  Pause,
  Play,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sun,
  X,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { ToolOutputRef } from '../../lib/toolOutputRef.ts';
import type {
  AttachmentMeta,
  ChatMessage,
  ChildRun,
  ComposerMode,
  InspectorTab,
  OutputMode,
  SessionDetail,
  ToolCall,
} from '../../types';
import { resolveAttachmentPolicy } from '../../lib/attachmentValidation';
import { splitAtLatestCompactionBoundary } from '../../lib/contextBudget';
import { cn, copyText } from '../../lib/utils';
import { delegationDisabledReason, resolveDelegationParentRunId } from '../../lib/eligibleParentRun.ts';
import { useTheme } from '../ui/ThemeProvider';
import { Button, IconButton } from '../ui/Button';
import { Popover } from '../ui/Popover';
import { Welcome } from './Welcome';
import type { WelcomePromptOptions } from './Welcome';
import { MessageItem } from './MessageItem';
import { Composer } from './Composer';
import { AttachmentDropZone } from './AttachmentDropZone';
import { AttachmentPreview } from './AttachmentPreview';
import { SuspensionCard } from './SuspensionCard';
import { RunBudgetIndicator } from './RunBudgetIndicator';
import { LoopGuardNotice } from './LoopGuardNotice';
import { GuardrailNoticeBanner } from './GuardrailNoticeBanner';
import { ToolOutputDrawer } from './ToolOutputDrawer';
import { OutcomeRecoveryDrawer } from './OutcomeRecoveryDrawer';
import { ChildRunList } from './ChildRunList';
import type { ChildWaitTarget } from './ChildRunList';
import { SpawnChildDialog } from './SpawnChildDialog';

interface ChatWorkspaceProps {
  /** False while the text workspace is hidden behind Digital Human voice mode. */
  active?: boolean;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  onOpenInspector: (tab: InspectorTab) => void;
  onOpenMobileSidebar: () => void;
  onOpenVoiceMode?: () => void;
}

interface WorkspaceSubmitOptions {
  files?: File[];
  outputMode?: OutputMode;
  outputContractId?: string | null;
  outputStrategy?: string;
  source?: 'composer' | 'shortcut';
  consumeStagedAttachments?: boolean;
}

type SessionDetailWithDelegation = SessionDetail & {
  defaultChildProfileId?: string | null;
  childDelegationDisabledReason?: string | null;
};

const inspectorTabs = [
  { id: 'tree' as const, label: '会话树', icon: ListTree },
  { id: 'capabilities' as const, label: '能力', icon: Blocks },
  { id: 'metrics' as const, label: '指标', icon: Activity },
  { id: 'settings' as const, label: '设置', icon: Settings2 },
];

/**
 * Center workspace owns container-aware header ergonomics, unified scroll intent, recovery
 * banners (admission recovery, transport exhaustion, persistent terminal failure, child-session
 * return), and delegates authoritative run lifecycle state to `useStudio()`.
 *
 * @author kongweiguang
 */
export function ChatWorkspace({ active = true, inspectorOpen, inspectorTab, onOpenInspector, onOpenMobileSidebar, onOpenVoiceMode }: ChatWorkspaceProps) {
  const {
    sessionsLoading,
    selectedSessionId,
    selectedSession,
    detail,
    tree,
    messages,
    contentRevision,
    detailLoading,
    detailError,
    config,
    profiles,
    isRunning,
    isWaitingApproval,
    canMutateSession,
    interactionState,
    isCompacting,
    compacting,
    runBudget,
    suspension,
    unknownOutcomes,
    loopGuardNotices,
    guardrailNotices,
    dismissGuardrailNotice,
    forwardedSubRunEvents,
    streamGap,
    transportExhausted,
    pendingAdmissionRecovery,
    reconcilePendingAdmission,
    dismissPendingAdmission,
    terminalFailure,
    dismissTerminalFailure,
    openedChildSession,
    openChildSession,
    returnToParentSession,
    connection,
    setDraftText,
    submit,
    submitSuspensionItem,
    resolveUnknownOutcome,
    manualResync,
    refreshApprovals,
    abortRun,
    pauseRun,
    resumeRun,
    loadToolOutput,
    branchTo,
    compactSession,
    refreshSession,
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
  const [pauseBusy, setPauseBusy] = useState(false);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [reconcilingAdmission, setReconcilingAdmission] = useState(false);
  const [activeOutcomeIntentId, setActiveOutcomeIntentId] = useState<string | null>(null);
  const [activeToolOutput, setActiveToolOutput] = useState<ToolOutputRef | null>(null);
  const [previewAttachment, setPreviewAttachment] = useState<AttachmentMeta | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [showCompactedHistory, setShowCompactedHistory] = useState(false);
  const [highlightedEntryId, setHighlightedEntryId] = useState<string | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [failureCopied, setFailureCopied] = useState(false);
  const [workspaceWidth, setWorkspaceWidth] = useState(960);

  const sectionRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const stickToBottomRef = useRef(true);
  const highlightTimerRef = useRef<number | null>(null);
  const failureCopyTimerRef = useRef<number | null>(null);

  // Measure actual center-column width so 1280px desktop (with both sidebars open ≈ 614px)
  // collapses secondary header controls into the overflow menu while keeping title legible.
  useEffect(() => {
    const el = sectionRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = (): void => {
      const nextWidth = Math.round(el.getBoundingClientRect().width);
      if (nextWidth > 0) setWorkspaceWidth(nextWidth);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isTightHeader = workspaceWidth < 780;
  const isExtraTightHeader = workspaceWidth < 480;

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
  const authoritativeOutcomeUnknown = interactionState.kind === 'awaiting_reconciliation';
  const activeOutcome = authoritativeOutcomeUnknown && activeOutcomeIntentId
    ? unknownOutcomes.find((item) => item.intentId === activeOutcomeIntentId) ?? null
    : null;

  const detailExtended = detail as SessionDetailWithDelegation | undefined;
  const delegationParentRunId = resolveDelegationParentRunId(detail);
  const delegationReason = detailExtended?.childDelegationDisabledReason ?? delegationDisabledReason(detail);
  const defaultChildProfileId = detailExtended?.defaultChildProfileId ?? null;
  const delegationDisabled = !selectedSessionId || !delegationParentRunId;
  const compactDisabled = !selectedSessionId || !canMutateSession || messages.length === 0;

  const showReconnectBanner = connection === 'reconnecting' || streamGap || transportExhausted;
  // Single authoritative predicate shared by initial scroll, contentRevision scroll, and render.
  const showWelcome = messages.length === 0
    && !suspension
    && unknownOutcomes.length === 0
    && guardrailNotices.length === 0
    && children.length === 0
    && !isCompacting
    && !terminalFailure;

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

  async function handlePauseToggle(): Promise<void> {
    if (pauseBusy) return;
    setPauseBusy(true);
    try {
      if (interactionState.canResume) {
        await resumeRun();
      } else if (interactionState.canPause) {
        await pauseRun();
      }
    } finally {
      setPauseBusy(false);
    }
  }

  async function handleCompact(): Promise<void> {
    if (isCompacting || compacting || compactDisabled) return;
    setOverflowOpen(false);
    await compactSession();
  }

  async function handleReconcileAdmission(): Promise<void> {
    if (reconcilingAdmission) return;
    setReconcilingAdmission(true);
    try {
      await reconcilePendingAdmission();
    } finally {
      setReconcilingAdmission(false);
    }
  }

  async function handleCopyFailureDiagnostic(): Promise<void> {
    if (!terminalFailure) return;
    const diagnostic = [
      `runId: ${terminalFailure.runId}`,
      terminalFailure.errorCode ? `errorCode: ${terminalFailure.errorCode}` : null,
      `errorMessage: ${terminalFailure.errorMessage}`,
      `at: ${terminalFailure.at}`,
    ].filter(Boolean).join('\n');
    try {
      await copyText(diagnostic);
      setFailureCopied(true);
      if (failureCopyTimerRef.current !== null) window.clearTimeout(failureCopyTimerRef.current);
      failureCopyTimerRef.current = window.setTimeout(() => {
        failureCopyTimerRef.current = null;
        setFailureCopied(false);
      }, 1800);
    } catch {
      // Ignore clipboard failures; text remains selectable in the failure card.
    }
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

  useEffect(() => {
    if (!active) {
      setOverflowOpen(false);
    }
  }, [active]);

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    if (failureCopyTimerRef.current !== null) window.clearTimeout(failureCopyTimerRef.current);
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
    if (!authoritativeOutcomeUnknown) return;
    const matched = unknownOutcomes.find((item) =>
      (call.intentId && item.intentId === call.intentId)
      || item.toolCallId === call.id);
    if (matched) {
      setActiveOutcomeIntentId(matched.intentId);
    }
  }

  function handleOpenChild(child: ChildRun): void {
    openChildSession({
      childSessionId: child.childSessionId,
      parentSessionId: child.parentSessionId || selectedSessionId || '',
      parentRunId: child.parentRunId,
    });
  }

  function handleWaitChildren(target?: ChildWaitTarget): Promise<unknown> {
    return waitChildren(30, true, target ? {
      parentRunId: target.parentRunId,
      childRunIds: target.childRunIds,
    } : undefined);
  }

  useEffect(() => {
    setSpawnOpen(false);
    setActiveOutcomeIntentId(null);
    setActiveToolOutput(null);
    setPreviewAttachment(null);
    setShowCompactedHistory(false);
    setHighlightedEntryId(null);
    setOverflowOpen(false);
    setFailureCopied(false);
    stickToBottomRef.current = true;
    setShowJump(false);
    const frame = requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (!element) return;
      element.scrollTo({ top: showWelcome ? 0 : element.scrollHeight, behavior: 'auto' });
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedSessionId]);

  // Only auto-scroll while the reader is already pinned to the bottom.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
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
  }, [contentRevision, showWelcome]);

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
          branchDisabled={!canMutateSession}
          onBranch={branchTo}
          onPreviewAttachment={setPreviewAttachment}
          onJumpToEntry={handleJumpToEntry}
          onInspectOutcome={interactionState.kind === 'awaiting_reconciliation' ? handleInspectOutcome : undefined}
          onOpenToolOutput={setActiveToolOutput}
        />
      </div>
    );
  }

  return (
    <section ref={sectionRef} className="relative flex h-full min-w-0 flex-1 flex-col bg-surface" aria-label="对话工作区">
      <header className="glass-panel z-20 flex h-[68px] shrink-0 items-center gap-2 border-b border-line/80 px-3 sm:px-4">
        <IconButton label="打开会话栏" onClick={onOpenMobileSidebar} className="lg:hidden">
          <Menu className="h-5 w-5" />
        </IconButton>

        <div className="min-w-[100px] flex-1 sm:min-w-[120px]">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="min-w-0 truncate text-sm font-semibold tracking-[-0.01em] text-ink" title={title}>{title}</h2>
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
              ) : interactionState.kind === 'paused' ? (
                <Pause className="h-3 w-3" aria-hidden="true" />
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
            {!isTightHeader && isCompacting && (
              <span
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-accent/25 bg-accent/[0.08] px-2 py-0.5 text-[10px] font-medium leading-4 text-accent"
                role="status"
                aria-live="polite"
              >
                <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                正在压缩上下文…
              </span>
            )}
            {!isTightHeader && branchView && (
              <span className="hidden shrink-0 items-center gap-1 rounded-md border border-accent/15 bg-accent/[0.07] px-1.5 py-0.5 text-[10px] font-medium text-accent sm:inline-flex" title="当前不在主干末尾，新消息将从当前 tip 继续">
                <GitBranch className="h-3 w-3" /> 分支视图
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-[11px] text-faint">
            {selectedSessionId
              ? `${messages.length} 条消息${children.length > 0 ? ` · ${children.length} 个子任务` : ''}${isCompacting ? ' · 正在压缩上下文' : branchView ? ' · 分支视图' : ''}${connection === 'reconnecting' ? ' · 重连中' : transportExhausted ? ' · 连接已断开' : ''}`
              : '发送第一条消息以创建会话'}
          </p>
        </div>

        {!isExtraTightHeader && (interactionState.canPause || interactionState.canResume) && (
          <Button
            type="button"
            variant={interactionState.canResume ? 'primary' : 'secondary'}
            size="sm"
            className="h-8 shrink-0 px-2.5 text-[11px]"
            loading={pauseBusy}
            disabled={pauseBusy}
            onClick={() => void handlePauseToggle()}
            aria-label={interactionState.canResume ? '继续运行' : '暂停运行'}
            title={interactionState.canResume ? '恢复执行当前已暂停的运行' : '在下一安全边界暂停当前运行'}
          >
            {!pauseBusy && (interactionState.canResume
              ? <Play className="h-3.5 w-3.5" aria-hidden="true" />
              : <Pause className="h-3.5 w-3.5" aria-hidden="true" />)}
            <span>{interactionState.canResume ? '继续' : '暂停'}</span>
          </Button>
        )}

        {!isExtraTightHeader && (
          <RunBudgetIndicator budget={runBudget} placement="header" className="hidden sm:inline-flex" />
        )}

        {!isTightHeader && (
          <>
            {onOpenVoiceMode && (
              <Button
                variant="soft"
                size="sm"
                className="h-8 border border-accent/20 px-2.5"
                onClick={onOpenVoiceMode}
                title="切换到 LiveKit 实时语音数字人模式"
                aria-label="进入数字人模式"
              >
                <AudioLines className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden min-[1180px]:inline">数字人模式</span>
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleCompact()}
              loading={isCompacting}
              disabled={compactDisabled}
              title={isCompacting ? '正在压缩上下文…' : isRunning || isWaitingApproval ? '运行结束后可压缩上下文' : '手动压缩上下文（或在输入框输入 /compact）'}
              aria-label="压缩上下文"
            >
              {!isCompacting && <Archive className="h-3.5 w-3.5" />}
              <span className="hidden xl:inline">{isCompacting ? '压缩中…' : '压缩上下文'}</span>
            </Button>

            <Button
              variant="secondary"
              size="sm"
              className="h-8 px-2.5"
              onClick={() => setSpawnOpen(true)}
              disabled={delegationDisabled}
              title={delegationReason ?? '委派子任务'}
              aria-label="委派子任务"
            >
              <GitBranch className="h-3.5 w-3.5" />
              <span className="hidden min-[1180px]:inline">委派子任务</span>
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
          </>
        )}

        {isTightHeader && (
          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              label={inspectorOpen ? '关闭检查器' : '打开检查器'}
              active={inspectorOpen}
              onClick={() => onOpenInspector(inspectorTab)}
            >
              <PanelRightOpen className="h-[18px] w-[18px]" />
            </IconButton>
            <button
              ref={overflowTriggerRef}
              type="button"
              onClick={() => setOverflowOpen((current) => !current)}
              aria-label="更多操作"
              title="更多操作"
              aria-haspopup="menu"
              aria-expanded={overflowOpen}
              className={cn(
                'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-muted transition-all duration-150 hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                overflowOpen && 'bg-accent/10 text-accent',
              )}
            >
              <MoreHorizontal className="h-[18px] w-[18px]" />
            </button>
          </div>
        )}
      </header>

      <Popover
        open={overflowOpen && isTightHeader}
        onClose={() => setOverflowOpen(false)}
        anchorRef={overflowTriggerRef}
        role="menu"
        ariaLabel="工作区更多操作"
        preferredPlacement="bottom"
        align="end"
        widthPx={248}
        className="p-2"
      >
        <div className="space-y-1">
          <div className="px-2.5 py-1.5 text-[11px] font-semibold text-faint">快捷操作</div>
          {onOpenVoiceMode && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOverflowOpen(false);
                onOpenVoiceMode();
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-accent transition-colors hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <AudioLines className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">进入数字人语音模式</span>
            </button>
          )}
          {isExtraTightHeader && (interactionState.canPause || interactionState.canResume) && (
            <button
              type="button"
              role="menuitem"
              disabled={pauseBusy}
              onClick={() => {
                setOverflowOpen(false);
                void handlePauseToggle();
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45"
            >
              {pauseBusy
                ? <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-accent" aria-hidden="true" />
                : interactionState.canResume
                  ? <Play className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                  : <Pause className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />}
              <span className="min-w-0 flex-1 truncate">{interactionState.canResume ? '继续运行' : '暂停运行'}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            disabled={delegationDisabled}
            title={delegationReason ?? '委派子任务'}
            onClick={() => {
              setOverflowOpen(false);
              setSpawnOpen(true);
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            <GitBranch className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">委派子任务</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={compactDisabled}
            title={isCompacting ? '正在压缩上下文…' : '手动压缩上下文'}
            onClick={() => void handleCompact()}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            {isCompacting
              ? <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-accent" aria-hidden="true" />
              : <Archive className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />}
            <span className="min-w-0 flex-1 truncate">{isCompacting ? '正在压缩上下文…' : '手动压缩上下文'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOverflowOpen(false);
              toggleTheme();
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {theme === 'dark'
              ? <Sun className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
              : <Moon className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />}
            <span className="min-w-0 flex-1 truncate">{theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}</span>
          </button>

          <div className="my-1.5 border-t border-line/70" />
          <div className="px-2.5 py-1 text-[11px] font-semibold text-faint">检查器视图</div>
          <div className="grid grid-cols-2 gap-1 px-1 pb-1">
            {inspectorTabs.map((tab) => {
              const Icon = tab.icon;
              const active = inspectorOpen && inspectorTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowOpen(false);
                    onOpenInspector(tab.id);
                  }}
                  className={cn(
                    'flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    active ? 'bg-accent/10 text-accent' : 'text-muted hover:bg-subtle hover:text-ink',
                  )}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </Popover>

      {openedChildSession && (
        <div
          role="region"
          aria-label="独立子任务会话提示"
          className="z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-accent/20 bg-accent/[0.06] px-4 py-2 text-xs text-accent"
        >
          <span className="flex min-w-0 items-center gap-2">
            <GitBranch className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">
              正在查看独立子任务会话
              <span className="ml-1.5 hidden font-mono text-[11px] opacity-80 sm:inline">
                ({openedChildSession.childSessionId})
              </span>
            </span>
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={returnToParentSession}
            className="h-7 shrink-0 px-2.5 text-[11px]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            返回父会话
          </Button>
        </div>
      )}

      {pendingAdmissionRecovery && (
        <div
          role="alert"
          className="z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/[0.09] px-4 py-2.5 text-xs text-warning"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">提交结果待确认，请核对原操作状态</p>
              <p className="mt-0.5 truncate text-[11px] opacity-90">
                操作键 <code className="font-mono">{pendingAdmissionRecovery.operationKey}</code>
                {pendingAdmissionRecovery.errorMessage ? ` · ${pendingAdmissionRecovery.errorMessage}` : ''}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              loading={reconcilingAdmission || pendingAdmissionRecovery.status === 'CHECKING'}
              disabled={reconcilingAdmission || pendingAdmissionRecovery.status === 'CHECKING'}
              onClick={() => void handleReconcileAdmission()}
            >
              核对提交状态
            </Button>
            <IconButton
              label="忽略提交核对提示"
              size="xs"
              variant="warning-ghost"
              onClick={() => dismissPendingAdmission()}
            >
              <X className="h-3.5 w-3.5" />
            </IconButton>
          </div>
        </div>
      )}

      {showReconnectBanner && (
        <div
          role="status"
          aria-live="polite"
          className={cn(
            'z-10 flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-2 text-xs',
            transportExhausted
              ? 'border-danger/30 bg-danger/[0.08] text-danger'
              : 'border-warning/25 bg-warning/[0.08] text-warning',
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            {transportExhausted
              ? <CircleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              : <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />}
            <span className="min-w-0 truncate">
              {transportExhausted
                ? '连接重试已达上限，后台任务可能仍在运行'
                : streamGap
                  ? '检测到事件缺口，正在恢复连接并同步最新状态…'
                  : '正在恢复连接…'}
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
            <RefreshCw className={cn('h-3 w-3', resyncing && 'animate-spin')} aria-hidden="true" />
            {transportExhausted ? '立即重新连接/同步' : '立即同步'}
          </Button>
        </div>
      )}

      <AttachmentDropZone
        disabled={!canMutateSession || submitting}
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
            ) : showWelcome ? (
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
                {terminalFailure && (
                  <div
                    role="alert"
                    className="rounded-xl border border-danger/30 bg-danger/[0.06] px-4 py-3 text-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-start gap-2">
                        <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="font-semibold text-danger">上次运行已失败</p>
                            {terminalFailure.errorCode && (
                              <span className="rounded bg-danger/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-danger">
                                {terminalFailure.errorCode}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 break-words text-[12px] leading-5 text-ink select-text">
                            {terminalFailure.errorMessage}
                          </p>
                          <p className="mt-1 font-mono text-[10px] text-faint">
                            运行 {terminalFailure.runId}
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          onClick={() => void handleCopyFailureDiagnostic()}
                        >
                          {failureCopied ? <Check className="h-3 w-3 text-success" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
                          {failureCopied ? '已复制' : '复制诊断'}
                        </Button>
                        <IconButton
                          label="关闭失败提示"
                          size="xs"
                          variant="danger-ghost"
                          onClick={() => dismissTerminalFailure()}
                        >
                          <X className="h-3.5 w-3.5" />
                        </IconButton>
                      </div>
                    </div>
                  </div>
                )}
                {authoritativeOutcomeUnknown && unknownOutcomes.length > 0 && (
                  <div className="space-y-2">
                    {unknownOutcomes.map((item) => (
                      <div
                        key={item.intentId}
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/[0.06] px-4 py-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-danger">执行结果未知 · {item.toolName}</p>
                          <p className="mt-0.5 break-all font-mono text-[11px] text-danger/80">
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
                {!authoritativeOutcomeUnknown && interactionState.hasPendingOutcomeWarning && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/[0.08] px-4 py-2.5 text-xs text-warning"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 leading-5">
                      检测到 {interactionState.pendingOutcomeCount} 项工具执行结果待确认，当前运行仍在收口中，请等待进入核对状态后再人工处置。
                    </span>
                  </div>
                )}
                {guardrailNotices.length > 0 && (
                  <div className="space-y-2">
                    {guardrailNotices.map((notice, idx) => {
                      const isLocalInputBlock = notice.stage === 'INPUT' && notice.action === 'BLOCK';
                      return (
                        <GuardrailNoticeBanner
                          key={`${notice.stage}-${notice.guardrailName}-${notice.at}-${idx}`}
                          notice={notice}
                          onEditAndResend={(excerpt) => {
                            setDraftText(excerpt);
                            if (isLocalInputBlock) dismissGuardrailNotice(notice.at);
                          }}
                          onDismiss={isLocalInputBlock ? () => dismissGuardrailNotice(notice.at) : undefined}
                        />
                      );
                    })}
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
                    forwardedSubRunEvents={forwardedSubRunEvents}
                    onOpenSession={selectSession}
                    onOpenChildSession={handleOpenChild}
                    onSpawnClick={() => setSpawnOpen(true)}
                    spawnDisabled={delegationDisabled}
                    spawnDisabledReason={delegationReason}
                    onWaitChildren={handleWaitChildren}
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
              {interactionState.isBlocked && (
                <span
                  className={cn(
                    'h-1.5 w-1.5 animate-soft-pulse rounded-full',
                    interactionState.tone === 'danger'
                      ? 'bg-danger'
                      : interactionState.tone === 'accent'
                        ? 'bg-accent'
                        : 'bg-warning',
                  )}
                  title={interactionState.headerLabel}
                />
              )}
              {!interactionState.isBlocked && isRunning && (
                <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" title={interactionState.headerLabel} />
              )}
            </button>
          )}
        </div>
        <Composer active={active} submitting={submitting} onSubmit={handleSubmit} />
      </AttachmentDropZone>

      <SpawnChildDialog
        open={spawnOpen}
        profiles={profiles}
        defaultProfileId={defaultChildProfileId}
        onClose={() => setSpawnOpen(false)}
        onSubmit={handleSpawnChild}
      />
      <ToolOutputDrawer
        open={Boolean(activeToolOutput)}
        outputId={activeToolOutput?.outputId ?? null}
        initialMeta={activeToolOutput
          ? { totalLines: activeToolOutput.totalLines, totalBytes: activeToolOutput.totalBytes }
          : undefined}
        onClose={() => setActiveToolOutput(null)}
        onLoad={loadToolOutput}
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
