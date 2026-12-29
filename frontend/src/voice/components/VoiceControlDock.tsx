/* SPDX-License-Identifier: Apache-2.0 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronUp,
  Hand,
  LoaderCircle,
  MessageSquareText,
  Mic,
  MicOff,
  PhoneOff,
  RefreshCw,
  SendHorizontal,
  Volume2,
  X,
} from 'lucide-react';
import type {
  AgentVoiceState,
  AudioInputDevice,
  VoicePhase,
  VoiceStatusResponse,
} from '../voiceTypes.ts';
import { cn } from '../../lib/utils';
import { Button, IconButton } from '../../components/ui/Button';
import { Popover } from '../../components/ui/Popover';

export interface VoiceControlDockProps {
  phase: VoicePhase;
  agentState: AgentVoiceState;
  microphoneCapturing: boolean;
  microphoneBusy: boolean;
  audioPlaybackBlocked: boolean;
  sendingText: boolean;
  interrupting: boolean;
  audioInputDevices: readonly AudioInputDevice[];
  activeAudioInputId: string;
  transcriptOpen: boolean;
  transcriptCount: number;
  serviceStatus: VoiceStatusResponse | null;
  statusLoading: boolean;
  statusError: string | null;
  onRefreshStatus: () => void;
  onStartVoice: () => void;
  onStartTextOnly: () => void;
  onCancel: () => void;
  onEnd: () => void;
  onToggleMic: () => void;
  onSwitchMicDevice: (deviceId: string) => void;
  onSendText: (text: string) => Promise<void>;
  onInterrupt: () => void;
  onUnlockAudio: () => void;
  onToggleTranscript: () => void;
}

/**
 * Floating bottom control dock for the Digital Human workspace.
 * Adapts cleanly across idle, connecting, active, recovering, and ending phases with
 * real hardware mic state, IME-safe composer, contextual barge-in interrupt, and
 * autoplay-blocked audio unlock.
 *
 * @author kongweiguang
 */
export function VoiceControlDock({
  phase,
  agentState,
  microphoneCapturing,
  microphoneBusy,
  audioPlaybackBlocked,
  sendingText,
  interrupting,
  audioInputDevices,
  activeAudioInputId,
  transcriptOpen,
  transcriptCount,
  serviceStatus,
  statusLoading,
  statusError,
  onRefreshStatus,
  onStartVoice,
  onStartTextOnly,
  onCancel,
  onEnd,
  onToggleMic,
  onSwitchMicDevice,
  onSendText,
  onInterrupt,
  onUnlockAudio,
  onToggleTranscript,
}: VoiceControlDockProps) {
  const [draft, setDraft] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);

  const composingRef = useRef(false);
  const sendingRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const deviceButtonRef = useRef<HTMLButtonElement>(null);

  const resizeInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = '40px';
    el.style.height = `${Math.min(112, el.scrollHeight)}px`;
  }, []);

  useLayoutEffect(() => {
    resizeInput();
  }, [draft, phase, resizeInput]);

  useEffect(() => {
    if (phase !== 'active' && phase !== 'recovering') {
      setDeviceMenuOpen(false);
      setSendError(null);
    }
  }, [phase]);

  async function handleSubmit(): Promise<void> {
    const trimmed = draft.trim();
    if (!trimmed || phase !== 'active' || sendingText || sendingRef.current) return;
    sendingRef.current = true;
    setSendError(null);
    const submittedDraft = draft;
    try {
      await onSendText(trimmed);
      setDraft((current) => (current === submittedDraft ? '' : current));
    } catch (error) {
      setSendError(error instanceof Error && error.message ? error.message : '发送失败，内容已保留');
    } finally {
      sendingRef.current = false;
      inputRef.current?.focus();
    }
  }

  const canInterrupt =
    phase === 'active' && (agentState === 'speaking' || agentState === 'thinking');
  const serviceDisabled = serviceStatus?.enabled === false;
  const startDisabled =
    serviceDisabled ||
    (serviceStatus != null && !serviceStatus.ready) ||
    (statusLoading && !serviceStatus);
  const startDisabledTitle =
    statusLoading && !serviceStatus
      ? '正在检测语音服务状态…'
      : serviceDisabled
        ? '服务端未启用语音功能'
        : serviceStatus != null && !serviceStatus.ready
          ? '语音服务尚未就绪，请先查看诊断提示并重新检测'
          : undefined;
  const hasSelectableAudioDevices =
    audioInputDevices.length > 0 && audioInputDevices.some((device) => Boolean(device.deviceId));
  const hasBlockingIssues = Boolean(
    statusError ||
      (serviceStatus && (!serviceStatus.ready || serviceStatus.issues.some((item) => item.severity === 'error'))),
  );

  return (
    <div className="safe-bottom relative z-20 mx-auto w-full max-w-[780px] shrink-0 px-3 pt-2 sm:px-6">
      {/* Browser autoplay policy unlock banner */}
      {audioPlaybackBlocked && (phase === 'active' || phase === 'recovering') && (
        <div className="mb-2.5 flex items-center justify-center">
          <button
            type="button"
            onClick={onUnlockAudio}
            className="inline-flex animate-toast-in items-center gap-2 rounded-full border border-warning/35 bg-warning/15 px-4 py-2 text-xs font-semibold text-warning shadow-soft backdrop-blur-md transition hover:bg-warning/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Volume2 className="h-4 w-4" aria-hidden="true" />
            <span>浏览器拦截了语音播报 · 点击开启声音</span>
          </button>
        </div>
      )}

      {/* Idle phase: health diagnostic strip + Start CTA */}
      {phase === 'idle' && (
        <div className="flex flex-col items-center gap-3">
          {/* Compact service health strip */}
          <div
            className={cn(
              'w-full max-w-[600px] rounded-2xl border px-3.5 py-2.5 text-xs backdrop-blur-md transition-colors',
              statusLoading && !serviceStatus
                ? 'border-line/70 bg-surface/75 text-muted'
                : hasBlockingIssues
                  ? 'border-warning/35 bg-warning/[0.08] text-ink'
                  : 'border-line/80 bg-surface/80 text-muted',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {statusLoading && !serviceStatus ? (
                  <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden="true" />
                ) : hasBlockingIssues ? (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
                )}
                <span className="truncate font-medium text-ink">
                  {statusLoading && !serviceStatus
                    ? '正在检测 LiveKit 与语音引擎状态…'
                    : statusError
                      ? '语音状态检查失败'
                      : serviceStatus?.ready
                        ? `LiveKit · 语音管线就绪（${serviceStatus.pipeline.profileId ?? 'voice-assistant'}）`
                        : '语音服务尚未完全就绪'}
                </span>
              </div>
              <Button
                variant="ghost"
                size="xs"
                loading={statusLoading}
                onClick={onRefreshStatus}
                className="shrink-0"
              >
                {!statusLoading && <RefreshCw className="h-3 w-3" aria-hidden="true" />}
                重新检测
              </Button>
            </div>

            {statusError && (
              <p className="mt-1.5 text-[11px] leading-5 text-muted">{statusError}</p>
            )}

            {serviceStatus && serviceStatus.issues.length > 0 && (
              <ul className="mt-2 space-y-1.5 border-t border-line/60 pt-2">
                {serviceStatus.issues.map((issue) => (
                  <li key={`${issue.code}-${issue.message}`} className="text-[11px] leading-5">
                    <span
                      className={cn(
                        'font-medium',
                        issue.severity === 'error' ? 'text-danger' : 'text-warning',
                      )}
                    >
                      {issue.message}
                    </span>
                    {issue.hint && <span className="text-muted"> — {issue.hint}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Primary launch controls */}
          <div className="glass-panel flex flex-wrap items-center justify-center gap-2.5 rounded-[24px] border border-line/80 p-2.5 shadow-float">
            <Button
              variant="primary"
              size="md"
              disabled={startDisabled}
              title={startDisabledTitle}
              onClick={onStartVoice}
              className="h-11 rounded-2xl px-6 text-sm font-semibold shadow-sm"
            >
              <Mic className="h-4 w-4" aria-hidden="true" />
              开始语音对话
            </Button>
            <Button
              variant="secondary"
              size="md"
              disabled={startDisabled}
              title={startDisabledTitle}
              onClick={onStartTextOnly}
              className="h-11 rounded-2xl px-4 text-sm"
            >
              <MessageSquareText className="h-4 w-4 text-muted" aria-hidden="true" />
              仅文字连接
            </Button>
            {transcriptCount > 0 && (
              <Button
                variant="ghost"
                size="md"
                onClick={onToggleTranscript}
                className="h-11 rounded-2xl px-3.5 text-xs"
              >
                <MessageSquareText className="h-4 w-4" aria-hidden="true" />
                {transcriptOpen ? '收起记录' : `查看记录 (${transcriptCount})`}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Connecting phase */}
      {phase === 'connecting' && (
        <div className="flex justify-center">
          <div className="glass-panel flex items-center gap-3 rounded-full border border-line/80 py-2.5 pl-4 pr-2.5 shadow-float">
            <LoaderCircle className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
            <span className="text-xs font-medium text-ink">正在连接 LiveKit 房间并唤醒智能体…</span>
            <Button variant="secondary" size="sm" onClick={onCancel} className="rounded-full">
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              取消连接
            </Button>
          </div>
        </div>
      )}

      {/* Active / Recovering / Ending phase */}
      {(phase === 'active' || phase === 'recovering' || phase === 'ending') && (
        <div className="space-y-2">
          {sendError && (
            <div
              role="alert"
              className="mx-auto flex max-w-[640px] items-center justify-between gap-2 rounded-xl border border-danger/25 bg-danger/[0.08] px-3 py-1.5 text-xs text-danger"
            >
              <span className="truncate">{sendError}</span>
              <button
                type="button"
                onClick={() => setSendError(null)}
                aria-label="关闭发送提示"
                className="rounded p-0.5 hover:bg-danger/10"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Balanced 2-row dock on <640px (full-width composer above justify-between action bar);
              flattens cleanly into a single horizontal dock on >=640px via `sm:contents`. */}
          <div className="glass-panel flex flex-col gap-2 rounded-[26px] border border-line/80 p-2 shadow-float sm:flex-row sm:items-end">
            {/* IME-safe auto-expanding text input */}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void handleSubmit();
              }}
              className="order-1 flex min-w-0 flex-1 items-end gap-1.5 rounded-2xl border border-line/70 bg-surface/90 py-1 pl-3.5 pr-1.5 focus-within:border-accent/40 focus-within:ring-2 focus-within:ring-accent/15 sm:order-2 sm:min-w-[180px]"
            >
              <textarea
                ref={inputRef}
                rows={1}
                value={draft}
                disabled={phase !== 'active'}
                style={{ transitionProperty: 'none' }}
                placeholder={
                  microphoneCapturing ? '可以直接说话，或打字发送…' : '输入文字发送给数字人…'
                }
                aria-label="文字消息输入"
                onChange={(event) => setDraft(event.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing &&
                    !composingRef.current &&
                    event.keyCode !== 229
                  ) {
                    event.preventDefault();
                    void handleSubmit();
                  }
                }}
                className="max-h-[112px] min-h-[38px] w-full resize-none bg-transparent py-2 text-[13px] leading-5 text-ink outline-none placeholder:text-faint disabled:opacity-50"
              />
              <IconButton
                type="submit"
                label={sendError ? '重试发送' : '发送文字消息'}
                variant={draft.trim() ? 'primary' : 'default'}
                size="sm"
                disabled={phase !== 'active' || sendingText || !draft.trim()}
                className="mb-0.5 shrink-0 rounded-xl"
              >
                {sendingText ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <SendHorizontal className="h-4 w-4" aria-hidden="true" />
                )}
              </IconButton>
            </form>

            <div className="order-2 flex items-center justify-between gap-2 sm:contents">
              {/* Microphone toggle + device selector group */}
              <div className="flex shrink-0 items-center rounded-2xl border border-line/80 bg-subtle/75 p-0.5 sm:order-1">
                <button
                  type="button"
                  onClick={onToggleMic}
                  disabled={phase !== 'active' || microphoneBusy}
                  aria-pressed={microphoneCapturing}
                  aria-label={microphoneCapturing ? '关闭麦克风' : '开启麦克风'}
                  title={microphoneCapturing ? '麦克风已开启（点击静音）' : '麦克风已关闭（点击开启）'}
                  className={cn(
                    'inline-flex h-10 items-center gap-1.5 rounded-[14px] px-3 text-xs font-semibold transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-45',
                    microphoneCapturing
                      ? 'bg-[rgb(var(--accent-solid))] text-[rgb(var(--on-accent-solid))] shadow-sm'
                      : 'text-muted hover:bg-surface hover:text-ink',
                  )}
                >
                  {microphoneBusy ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : microphoneCapturing ? (
                    <Mic className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <MicOff className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span className="hidden sm:inline">
                    {microphoneBusy ? '切换中' : microphoneCapturing ? '收音中' : '已静音'}
                  </span>
                </button>

                <button
                  ref={deviceButtonRef}
                  type="button"
                  disabled={phase !== 'active' || microphoneBusy}
                  onClick={() => setDeviceMenuOpen((current) => !current)}
                  aria-label="选择麦克风设备"
                  aria-haspopup="menu"
                  aria-expanded={deviceMenuOpen}
                  title="选择麦克风设备"
                  className="inline-flex h-10 w-7 items-center justify-center rounded-[12px] text-muted transition hover:bg-surface hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-40"
                >
                  <ChevronUp
                    className={cn(
                      'h-3.5 w-3.5 transition-transform duration-150',
                      deviceMenuOpen && 'rotate-180',
                    )}
                    aria-hidden="true"
                  />
                </button>
              </div>

              {/* Right action buttons: contextual Interrupt, Transcript toggle, End Call */}
              <div className="flex shrink-0 items-center gap-1.5 sm:order-3">
                {canInterrupt && (
                  <Button
                    variant="warning"
                    size="sm"
                    loading={interrupting}
                    disabled={interrupting}
                    onClick={onInterrupt}
                    aria-label="打断当前回答"
                    title="立即打断当前播报或思考"
                    className="h-10 rounded-2xl px-3 text-xs font-semibold"
                  >
                    {!interrupting && <Hand className="h-3.5 w-3.5" aria-hidden="true" />}
                    <span>打断</span>
                  </Button>
                )}

                <button
                  type="button"
                  onClick={onToggleTranscript}
                  aria-label={transcriptOpen ? '收起实时字幕' : '展开实时字幕'}
                  aria-expanded={transcriptOpen}
                  aria-controls="voice-transcript-panel"
                  title={transcriptOpen ? '收起实时字幕' : '展开实时字幕'}
                  className={cn(
                    'relative inline-flex h-10 w-10 items-center justify-center rounded-2xl border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    transcriptOpen
                      ? 'border-accent/30 bg-accent/10 text-accent'
                      : 'border-line/80 bg-surface/80 text-muted hover:bg-subtle hover:text-ink',
                  )}
                >
                  <MessageSquareText className="h-4 w-4" aria-hidden="true" />
                  {transcriptCount > 0 && !transcriptOpen && (
                    <span className="absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[rgb(var(--accent-solid))] px-1 font-mono text-[9px] font-bold text-[rgb(var(--on-accent-solid))]">
                      {transcriptCount > 99 ? '99+' : transcriptCount}
                    </span>
                  )}
                </button>

                <Button
                  variant="danger"
                  size="sm"
                  loading={phase === 'ending'}
                  disabled={phase === 'ending'}
                  onClick={onEnd}
                  aria-label="结束语音对话"
                  className="h-10 rounded-2xl border-danger/30 bg-danger/10 px-3.5 text-xs font-semibold text-danger hover:bg-danger/15"
                >
                  {phase !== 'ending' && <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />}
                  <span>结束</span>
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Microphone device selector popover */}
      <Popover
        open={deviceMenuOpen && phase === 'active'}
        onClose={() => setDeviceMenuOpen(false)}
        anchorRef={deviceButtonRef}
        role="menu"
        ariaLabel="麦克风设备选择"
        preferredPlacement="top"
        align="start"
        widthPx={280}
        className="p-2"
      >
        <div className="space-y-1">
          <div className="px-2.5 py-1.5 text-[11px] font-semibold text-faint">麦克风设备</div>
          {!hasSelectableAudioDevices ? (
            <p className="px-2.5 py-2 text-xs text-muted">
              未检测到可切换的麦克风设备，请先授予浏览器麦克风权限。
            </p>
          ) : (
            audioInputDevices.map((device, index) => {
              const selected =
                device.deviceId === activeAudioInputId ||
                (activeAudioInputId === 'default' && index === 0);
              return (
                <button
                  key={device.deviceId || `mic-${index}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  disabled={!device.deviceId}
                  onClick={() => {
                    setDeviceMenuOpen(false);
                    if (device.deviceId) onSwitchMicDevice(device.deviceId);
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-45',
                    selected ? 'bg-accent/10 font-medium text-accent' : 'text-ink',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{device.label}</span>
                  {selected && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                </button>
              );
            })
          )}
        </div>
      </Popover>
    </div>
  );
}
