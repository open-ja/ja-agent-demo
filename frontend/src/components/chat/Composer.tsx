import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent } from 'react';
import {
  Archive,
  ArrowUp,
  CircleAlert,
  FlaskConical,
  ListPlus,
  LoaderCircle,
  Navigation,
  Paperclip,
  Pause,
  Play,
  Square,
  X,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { ComposerMode, DraftAttachment, OutputMode } from '../../types';
import { findUnsupportedAttachments, resolveAttachmentPolicy } from '../../lib/attachmentValidation';
import { isCompactSlashPrefix, parseCompactSlashCommand } from '../../lib/contextBudget';
import { cn, storageGet, storageSet } from '../../lib/utils';
import { hasOpenOverlay } from '../ui/overlayStack.ts';
import { useToast } from '../ui/ToastProvider';
import { Button, IconButton } from '../ui/Button';
import { AttachmentTray } from './AttachmentTray';
import { AttachmentPreview } from './AttachmentPreview';
import { ContextBudgetMeter } from './ContextBudgetMeter';
import { OutputContractPicker } from './OutputContractPicker';
import { ProfilePicker } from './ProfilePicker';
import { RunBudgetIndicator } from './RunBudgetIndicator';

export interface ComposerSubmitOptions {
  files?: File[];
  outputMode?: OutputMode;
  outputContractId?: string | null;
  outputStrategy?: string;
}

interface ComposerProps {
  /** False while hidden behind another workspace mode so global shortcuts stay inert. */
  active?: boolean;
  submitting: boolean;
  /** Existing two-argument callers stay valid; new callers forward staged files and contract options. */
  onSubmit: (text: string, mode?: ComposerMode, options?: ComposerSubmitOptions) => Promise<boolean>;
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
export function Composer({ active = true, submitting, onSubmit }: ComposerProps) {
  const {
    config,
    isRunning,
    isPaused,
    activeRunId,
    suspendedRunId,
    isWaitingApproval,
    canMutateSession,
    interactionState,
    isCompacting,
    messages,
    correctionStatus,
    connection,
    streamError,
    abortRun,
    pauseRun,
    resumeRun,
    compactSession,
    selectedSessionId,
    draftText,
    setDraftText,
    attachments,
    outputContracts,
    selectedOutputMode,
    selectedOutputContractId,
    selectedOutputStrategy,
    setSelectedOutputContract,
    setSelectedOutputPolicy,
    profiles,
    selectedProfileId,
    setSelectedProfileId,
    drillOutcomeUnknown,
    setDrillOutcomeUnknown,
    runBudget,
  } = useStudio();
  const { pushToast } = useToast();
  const isCancelRequested = interactionState.kind === 'cancel_requested';
  const attachmentPolicy = resolveAttachmentPolicy(config?.modelCapabilities);
  const unsupportedStaged = findUnsupportedAttachments(attachments.attachments, config?.modelCapabilities);
  // P1-05: text drafts are session-scoped via the provider, not component-level state.
  // Switching sessions preserves each session's own draft text.
  const text = draftText;
  const setText = setDraftText;
  const [mode, setMode] = useState<ComposerMode>(() => storageGet('ja-studio-composer-mode') === 'follow-up' ? 'follow-up' : 'steer');
  const [stopping, setStopping] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [previewItem, setPreviewItem] = useState<DraftAttachment | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeProfile = profiles.find((item) => item.id === selectedProfileId) ?? profiles[0] ?? null;
  const profileDefaultContractName = activeProfile?.defaultOutputContractId
    ? (outputContracts.find((c) => c.id === activeProfile.defaultOutputContractId)?.name ?? activeProfile.defaultOutputContractId)
    : null;
  const effectiveOutputMode: OutputMode = selectedOutputContractId
    ? 'CONTRACT'
    : selectedOutputMode;

  function handleOutputModeChange(nextMode: OutputMode, contractId: string | null, strategy?: string): void {
    setSelectedOutputPolicy(nextMode, contractId, strategy);
  }

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 168)}px`;
  }, [text]);

  useEffect(() => storageSet('ja-studio-composer-mode', mode), [mode]);

  // Draft previews belong to one session's staged files; close them when the workspace switches.
  useEffect(() => {
    setPreviewItem(null);
  }, [selectedSessionId]);

  /** Intercepts `/compact` locally before normal chat submission; keeps draft intact when blocked. */
  async function handleSubmit(): Promise<void> {
    const parsedCompact = parseCompactSlashCommand(text);
    if (parsedCompact.isCompact) {
      if (!selectedSessionId || messages.length === 0) {
        pushToast({ variant: 'info', title: '暂无需压缩', description: '请先开始对话，有可压缩历史后再使用 /compact' });
        return;
      }
      if (isWaitingApproval || isPaused || isCancelRequested) {
        pushToast({
          variant: 'info',
          title: `${interactionState.headerLabel}，暂不能压缩`,
          description: `${interactionState.composerBanner ?? '请先完成当前等待事项'}；指令已保留`,
        });
        return;
      }
      if (isRunning) {
        pushToast({ variant: 'info', title: '运行中暂不能压缩', description: '请等待当前回复结束后再执行 /compact；指令已保留' });
        return;
      }
      if (isCompacting) {
        pushToast({ variant: 'info', title: '正在压缩上下文', description: '请等待本次压缩完成' });
        return;
      }
      const submittedDraft = text;
      const outcome = await compactSession(parsedCompact.customInstructions);
      // Clear the slash command draft ONLY when compaction actually applied and user didn't edit it.
      if (outcome.status === 'APPLIED' && textareaRef.current?.value === submittedDraft) {
        setText('');
      }
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }

    const trimmed = text.trim();
    const staged = attachments.attachments;
    const hasUnsupported = !isRunning && unsupportedStaged.length > 0;
    const canSubmit = isRunning ? trimmed.length > 0 : (trimmed.length > 0 || staged.length > 0) && !hasUnsupported;
    if (!canSubmit || submitting || stopping || isPaused || isWaitingApproval || isCancelRequested || isCompacting) return;

    // Steer/follow-up endpoints are text-only; new runs always carry explicit 3-way outputMode.
    const sendStrategy = effectiveOutputMode === 'CONTRACT'
      ? selectedOutputStrategy
      : effectiveOutputMode === 'PROFILE_DEFAULT'
        && Boolean(activeProfile?.defaultOutputContractId)
        && selectedOutputStrategy !== 'AUTO'
        ? selectedOutputStrategy
        : undefined;
    const options: ComposerSubmitOptions | undefined = !isRunning
      ? {
        ...(staged.length > 0 ? { files: staged.map((item) => item.file) } : {}),
        outputMode: effectiveOutputMode,
        outputContractId: effectiveOutputMode === 'CONTRACT' ? selectedOutputContractId : null,
        ...(sendStrategy ? { outputStrategy: sendStrategy } : {}),
      }
      : undefined;
    const success = options
      ? await onSubmit(text, isRunning ? mode : undefined, options)
      : await onSubmit(text, isRunning ? mode : undefined);
    if (success) {
      // P1-05: StudioProvider is the SOLE owner of text and attachment settlement — it clears
      // the draft only when the submitted revision is still current, preserving text typed
      // while the request was in flight. No duplicate setText('')/cleanup here.
      setPreviewItem(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }

  async function handlePauseToggle(): Promise<void> {
    if (pausing) return;
    setPausing(true);
    try {
      if (interactionState.canResume) await resumeRun();
      else if (interactionState.canPause) await pauseRun();
    } finally {
      setPausing(false);
    }
  }

  /** Aborts a live run or a suspended approval wait; finally resets loading so errors cannot lock the control. */
  async function handleAbort(): Promise<void> {
    if (stopping || !interactionState.canCancel) return;
    setStopping(true);
    try {
      await abortRun();
    } finally {
      setStopping(false);
    }
  }

  useEffect(() => {
    if (!active || !interactionState.canCancel) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) return;
      if (event.isComposing || event.keyCode === 229) return;
      // Never cancel an active run while any overlay (modal, drawer, popover, mobile drawer) is open
      // or when an inline editor (input/select/contenteditable) owns Escape.
      if (hasOpenOverlay()) return;
      const target = event.target as HTMLElement | null;
      if (target && target !== textareaRef.current) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      }
      event.preventDefault();
      void handleAbort();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, interactionState.canCancel, activeRunId, suspendedRunId, stopping]);

  /** Accepts picker files and clears the native value so selecting the same file twice still fires change. */
  function handleFileChange(event: ChangeEvent<HTMLInputElement>): void {
    // P1-05: apply identical submission-disabled eligibility to picker, paste AND drag/drop.
    if (attachDisabled || !attachmentPolicy.supportsAttachments) {
      event.target.value = '';
      return;
    }
    const files = event.target.files;
    if (files && files.length > 0) attachments.addFiles(files);
    event.target.value = '';
  }

  /** Clipboard images are staged directly; plain text paste remains available when both formats exist. */
  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    // P1-05: identical eligibility rules for paste as picker and drag/drop.
    if (attachDisabled) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files: File[] = [];
    if (clipboard.files && clipboard.files.length > 0) {
      files.push(...Array.from(clipboard.files));
    } else if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    if (!clipboard.getData('text/plain')) event.preventDefault();
    attachments.addFiles(files);
  }

  function handlePreviewAttachment(item: DraftAttachment): void {
    setPreviewItem(item);
  }

  /** Closing an open preview avoids pointing at an Object URL that removeAttachment is about to revoke. */
  function handleRemoveAttachment(id: string): void {
    if (previewItem?.id === id) setPreviewItem(null);
    attachments.removeAttachment(id);
  }

  function handleClearAllAttachments(): void {
    setPreviewItem(null);
    attachments.clearAttachments();
  }

  const isCompactDraft = isCompactSlashPrefix(text);
  const compactBlocked = !canMutateSession || !selectedSessionId || messages.length === 0;
  const attachDisabled = !canMutateSession || submitting || stopping;
  const pickerDisabled = attachDisabled || !attachmentPolicy.supportsAttachments;
  const hasUnsupportedStaged = !isRunning && unsupportedStaged.length > 0;
  const submitDisabled = isCompactDraft
    ? stopping || isPaused || isCompacting || isCancelRequested
    : stopping
      || isPaused
      || isWaitingApproval
      || isCancelRequested
      || isCompacting
      || submitting
      || hasUnsupportedStaged
      || !(isRunning ? text.trim().length > 0 : text.trim().length > 0 || attachments.attachments.length > 0);

  return (
    <div className="safe-bottom relative z-10 shrink-0 bg-gradient-to-t from-surface via-surface to-surface/0 px-3 pt-5 sm:px-6">
      <div className="mx-auto w-full max-w-[860px]">
        {streamError && (
          <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-danger/20 bg-danger/5 px-3 py-2 text-xs leading-5 text-danger">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{streamError}</span>
          </div>
        )}
        {interactionState.composerBanner && (
          <div
            role="alert"
            className={cn(
              'mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs leading-5',
              interactionState.tone === 'danger' && 'border-danger/30 bg-danger/[0.08] text-danger',
              interactionState.tone === 'warning' && 'border-warning/30 bg-warning/[0.08] text-warning',
              interactionState.tone === 'accent' && 'border-accent/25 bg-accent/[0.08] text-accent',
              interactionState.tone === 'neutral' && 'border-line bg-subtle text-muted',
              interactionState.tone === 'success' && 'border-success/25 bg-success/[0.08] text-success',
            )}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              {isCancelRequested
                ? <LoaderCircle className="mt-0.5 h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />}
              <span className="min-w-0 flex-1">
                {interactionState.composerBanner}
                {(interactionState.kind === 'awaiting_approval' || interactionState.kind === 'awaiting_input') && (
                  <span className="ml-1.5 text-[11px] opacity-85">（取消本次运行将直接终止整次任务，而非仅收起卡片）</span>
                )}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {interactionState.canResume && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="h-7 px-2.5 text-[11px]"
                  onClick={() => void handlePauseToggle()}
                  loading={pausing}
                  disabled={pausing}
                >
                  {!pausing && <Play className="h-3 w-3" aria-hidden="true" />}
                  继续
                </Button>
              )}
              {interactionState.canCancel && (
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  className="h-7 px-2.5 text-[11px]"
                  onClick={() => void handleAbort()}
                  loading={stopping}
                  disabled={stopping}
                  title="终止本次运行（不会保留当前等待状态）"
                >
                  取消本次运行
                </Button>
              )}
            </div>
          </div>
        )}
        {correctionStatus != null && (
          <div className="mb-2 flex items-center px-1" role="status" aria-live="polite">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/20 bg-accent/[0.07] px-2.5 py-1 text-[11px] font-medium text-accent">
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              {correctionStatus.trim() ? correctionStatus : '正在校验并重新生成结构化结果…'}
            </span>
          </div>
        )}
        {hasUnsupportedStaged && (
          <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/[0.07] px-3 py-2 text-xs leading-5 text-warning">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <p className="min-w-0 flex-1 break-words">
              当前模型不支持已添加的附件（{unsupportedStaged.map((item) => `「${item.name}」`).join('、')}），请移除后再发送，或在设置中切换支持多模态的模型 / Demo 模式。
            </p>
          </div>
        )}
        {attachments.errors.length > 0 && (
          <div role="alert" className="mb-2 flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/[0.07] px-3 py-2 text-xs leading-5 text-warning">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1 space-y-0.5">
              {attachments.errors.map((message, index) => (
                <p key={`${index}-${message}`} className="break-words">{message}</p>
              ))}
            </div>
            <button
              type="button"
              onClick={attachments.clearErrors}
              aria-label="关闭附件提示"
              className="rounded-md p-0.5 text-warning/80 transition-colors hover:bg-warning/10 hover:text-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {isRunning && !isWaitingApproval && !isCancelRequested && (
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
          isWaitingApproval
            ? interactionState.tone === 'danger'
              ? 'border-danger/35'
              : interactionState.tone === 'accent'
                ? 'border-accent/35'
                : 'border-warning/35'
            : isRunning ? 'border-accent/30' : 'border-line',
        )}>
          {isCompactDraft && (
            <div className="mb-1 flex items-center px-1.5 pt-1" role="status">
              <span className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium',
                compactBlocked
                  ? 'border-warning/25 bg-warning/[0.07] text-warning'
                  : 'border-accent/20 bg-accent/[0.07] text-accent',
              )}>
                {isCompacting ? <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Archive className="h-3 w-3" aria-hidden="true" />}
                {isCompacting
                  ? '正在压缩上下文…'
                  : isRunning || isWaitingApproval
                    ? '运行或审批结束后可执行 /compact（不会作为聊天消息发送）'
                    : 'Enter 立即压缩当前上下文（可附带聚焦指令）'}
              </span>
            </div>
          )}
          {attachments.attachments.length > 0 && (
            <div className="px-1.5 pb-1 pt-1">
              <AttachmentTray
                attachments={attachments.attachments}
                onRemove={handleRemoveAttachment}
                onPreview={handlePreviewAttachment}
                onClearAll={handleClearAllAttachments}
              />
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onPaste={handlePaste}
            onKeyDown={(event) => {
              if (event.key === 'Enter'
                && !event.shiftKey
                && !event.nativeEvent.isComposing
                && event.nativeEvent.keyCode !== 229) {
                event.preventDefault();
                void handleSubmit();
              }
            }}
            rows={1}
            aria-label="消息内容"
            placeholder={isWaitingApproval || isCancelRequested || isPaused
              ? interactionState.composerPlaceholder
              : isRunning
                ? mode === 'steer' ? '输入即时引导，当前工具轮结束后注入…' : '输入后续任务，当前回复结束后执行…'
                : interactionState.composerPlaceholder}
            className="max-h-[168px] min-h-[46px] w-full resize-none overflow-y-auto bg-transparent px-3 py-2.5 text-[15px] leading-6 text-ink outline-none placeholder:text-faint"
          />
          <div className="flex flex-col gap-2 px-1 pb-0.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={attachmentPolicy.acceptAttribute}
                onChange={handleFileChange}
                disabled={pickerDisabled}
                tabIndex={-1}
                aria-hidden="true"
                className="hidden"
              />
              <IconButton
                type="button"
                label={attachmentPolicy.pickerLabel}
                onClick={() => fileInputRef.current?.click()}
                disabled={pickerDisabled}
              >
                <Paperclip className="h-4 w-4" />
              </IconButton>
              {!isRunning && !isPaused && !isWaitingApproval && profiles.length > 0 && (
                <ProfilePicker
                  profiles={profiles}
                  selectedId={selectedProfileId}
                  onChange={setSelectedProfileId}
                  disabled={submitting}
                />
              )}
              {!isRunning && !isPaused && !isWaitingApproval && (
                <OutputContractPicker
                  contracts={outputContracts}
                  selectedId={selectedOutputContractId}
                  strategy={selectedOutputStrategy}
                  outputMode={effectiveOutputMode}
                  profileDefaultContractName={profileDefaultContractName}
                  onChange={setSelectedOutputContract}
                  onOutputModeChange={handleOutputModeChange}
                />
              )}
              {!isRunning && !isPaused && !isWaitingApproval && config?.mode === 'demo' && (
                <button
                  type="button"
                  aria-pressed={drillOutcomeUnknown}
                  onClick={() => setDrillOutcomeUnknown(!drillOutcomeUnknown)}
                  title={drillOutcomeUnknown
                    ? '已开启故障演练：下次发送将模拟执行结果未知（点击取消）'
                    : 'Demo 演练：开启后下次发送将模拟工具执行结果未知，用于体验人工核对恢复流程'}
                  className={cn(
                    'inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    drillOutcomeUnknown
                      ? 'border-warning/40 bg-warning/[0.12] text-warning hover:bg-warning/[0.18]'
                      : 'border-transparent text-muted hover:bg-subtle hover:text-ink',
                  )}
                >
                  <FlaskConical className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="whitespace-nowrap">故障演练</span>
                  {drillOutcomeUnknown && (
                    <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />
                  )}
                </button>
              )}
              <div className="hidden min-w-0 truncate pb-0.5 text-[10px] leading-4 text-faint sm:block">
                <span className="font-medium text-muted">Enter</span> 发送 · <span className="font-medium text-muted">Shift + Enter</span> 换行
                {isRunning && <span className="ml-2 text-accent/80">{mode === 'steer' ? '工具轮后注入' : '回复后继续'}</span>}
              </div>
            </div>
            <div className="flex shrink-0 items-center justify-between gap-2 sm:ml-auto sm:justify-end">
              <div className="flex min-w-0 items-center gap-2">
                <RunBudgetIndicator budget={runBudget} placement="composer" className="shrink-0 whitespace-nowrap sm:hidden" />
                <ContextBudgetMeter />
              </div>
              <div className="flex shrink-0 items-center gap-2">
              {isRunning && interactionState.canPause && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-9 px-2.5 sm:hidden"
                  onClick={() => void handlePauseToggle()}
                  loading={pausing}
                  disabled={pausing}
                  aria-label="暂停运行"
                >
                  {!pausing && <Pause className="h-3.5 w-3.5" aria-hidden="true" />}
                </Button>
              )}
              {isRunning && (
                <Button
                  type="button"
                  variant={isCancelRequested ? 'secondary' : 'danger'}
                  size="sm"
                  className="h-9 min-w-[88px] px-3"
                  onClick={() => void handleAbort()}
                  loading={stopping || isCancelRequested}
                  disabled={(!activeRunId && !suspendedRunId) || stopping || isCancelRequested}
                >
                  {!(stopping || isCancelRequested) && <Square className="h-3 w-3 fill-current" />}
                  {isCancelRequested ? '正在取消…' : (
                    <>停止 <kbd className="ml-1 hidden rounded border border-danger/20 px-1 font-sans text-[9px] sm:inline">Esc</kbd></>
                  )}
                </Button>
              )}
              <Button
                type="button"
                variant="primary"
                size="sm"
                className="h-9 min-w-[76px] px-3"
                onClick={() => void handleSubmit()}
                loading={isCompactDraft ? isCompacting : submitting}
                disabled={submitDisabled}
                aria-label={isCompactDraft
                  ? '执行上下文压缩'
                  : isWaitingApproval ? `${interactionState.headerLabel}期间不可发送` : isRunning ? mode === 'steer' ? '提交即时引导' : '提交排队任务' : '发送消息'}
              >
                {isCompactDraft ? (
                  <>
                    {!isCompacting && <Archive className="h-4 w-4" />}
                    压缩
                  </>
                ) : (
                  <>
                    {!submitting && (isRunning
                      ? mode === 'steer' ? <Navigation className="h-4 w-4" /> : <ListPlus className="h-4 w-4" />
                      : <ArrowUp className="h-4 w-4" />)}
                    {isRunning ? mode === 'steer' ? '引导' : '排队' : '发送'}
                  </>
                )}
              </Button>
              </div>
            </div>
          </div>
        </div>
        <p className="mt-2 text-center text-[10px] leading-4 text-faint">内容将发送至当前配置的模型服务 · API Key 仅保存在服务端</p>
      </div>
      <AttachmentPreview
        open={Boolean(previewItem)}
        item={previewItem}
        onClose={() => setPreviewItem(null)}
      />
    </div>
  );
}
