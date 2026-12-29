/* SPDX-License-Identifier: Apache-2.0 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  CircleAlert,
  Info,
  LoaderCircle,
  MessageSquareText,
  Moon,
  RefreshCw,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import { voiceApi } from '../voiceApi.ts';
import type { VoiceStatusResponse } from '../voiceTypes.ts';
import { useVoiceSession } from '../useVoiceSession.ts';
import { detectWebGLSupport } from '../stage/StageRenderer.ts';
import type { StageVisualMode } from '../stage/StageRenderer.ts';
import { DigitalHumanStage } from '../stage/DigitalHumanStage.tsx';
import { VoiceTranscriptPanel } from './VoiceTranscriptPanel.tsx';
import { VoiceControlDock } from './VoiceControlDock.tsx';
import { cn, storageGet, storageSet } from '../../lib/utils';
import { BrandMark } from '../../components/ui/BrandMark';
import { Button, IconButton } from '../../components/ui/Button';
import { Popover } from '../../components/ui/Popover';
import { useTheme } from '../../components/ui/ThemeProvider';

export interface DigitalHumanWorkspaceProps {
  onExitVoiceMode: () => void;
}

const STAGE_PREF_KEY = 'ja-studio-voice-stage';

function readInitialStageMode(): StageVisualMode {
  return storageGet(STAGE_PREF_KEY) === 'bar' ? 'bar' : 'aura';
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  return reduced;
}

/**
 * Full-height immersive Digital Human voice workspace.
 * Completely independent from `StudioProvider` and text-chat sessions; unmounting
 * automatically stops local audio capture, disconnects LiveKit, and deletes the voice session.
 *
 * @author kongweiguang
 */
export function DigitalHumanWorkspace({ onExitVoiceMode }: DigitalHumanWorkspaceProps) {
  const { theme, toggleTheme } = useTheme();
  const reducedMotion = useReducedMotion();
  const voice = useVoiceSession();
  const { snapshot } = voice;

  const [visualMode, setVisualMode] = useState<StageVisualMode>(readInitialStageMode);
  const [webglSupported, setWebglSupported] = useState(() => detectWebGLSupport());
  const [transcriptOpen, setTranscriptOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1280 : false,
  );
  const [serviceStatus, setServiceStatus] = useState<VoiceStatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  const statusBadgeRef = useRef<HTMLButtonElement>(null);
  const prevPhaseRef = useRef(snapshot.phase);

  const fetchStatus = useCallback(async (signal?: AbortSignal) => {
    setStatusLoading(true);
    setStatusError(null);
    try {
      const result = await voiceApi.getStatus(signal);
      if (!signal?.aborted) {
        setServiceStatus(result);
      }
    } catch (error) {
      if (signal?.aborted) return;
      setStatusError(
        error instanceof Error && error.message
          ? error.message
          : '无法获取语音服务诊断信息，请确认后端已启动。',
      );
    } finally {
      if (!signal?.aborted) {
        setStatusLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchStatus(controller.signal);
    return () => controller.abort();
  }, [fetchStatus]);

  // Refresh active session count cleanly once a call returns to idle.
  useEffect(() => {
    if (prevPhaseRef.current !== 'idle' && snapshot.phase === 'idle') {
      void fetchStatus();
    }
    prevPhaseRef.current = snapshot.phase;
  }, [snapshot.phase, fetchStatus]);

  function selectVisualMode(mode: StageVisualMode): void {
    setVisualMode(mode);
    storageSet(STAGE_PREF_KEY, mode);
  }

  /**
   * Returns to text chat immediately without blocking on backend DELETE round-trips;
   * `voice.end()` stops hardware mic tracks and detaches remote audio synchronously first.
   */
  function handleExit(): void {
    void voice.end();
    onExitVoiceMode();
  }

  const isRemoteVideoActive = Boolean(snapshot.remoteVideoTrack);

  const auraUnavailableReason = isRemoteVideoActive
    ? '当前正在播放数字人实时视频'
    : reducedMotion
      ? '系统已开启“减少动态效果”，已自动切换为平稳声波模式'
      : !webglSupported
        ? '当前浏览器环境不支持 WebGL，已自动切换为声波模式'
        : null;
  const auraDisabled = Boolean(auraUnavailableReason);
  const effectiveVisualMode: StageVisualMode =
    reducedMotion || !webglSupported ? 'bar' : visualMode;

  const statusTone = statusLoading && !serviceStatus
    ? 'loading'
    : statusError || (serviceStatus && !serviceStatus.ready)
      ? 'warn'
      : 'ready';

  return (
    <div className="relative flex h-dvh w-full flex-col overflow-hidden bg-canvas text-ink">
      {/* Subtle dotted architectural texture consistent with Ja Studio */}
      <div className="studio-grid pointer-events-none absolute inset-0 opacity-70" aria-hidden="true" />

      {/* Top navigation & visual controls */}
      <header className="glass-panel relative z-30 flex h-[64px] shrink-0 items-center justify-between gap-3 border-b border-line/80 px-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <Button
            variant="secondary"
            size="sm"
            onClick={handleExit}
            className="h-9 rounded-xl px-2.5 sm:px-3"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">返回文本对话</span>
          </Button>

          <div className="h-5 w-px bg-line/80" aria-hidden="true" />

          <BrandMark className="h-8 w-8 rounded-[10px]" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-semibold tracking-[-0.02em] text-ink">
                Ja · 数字人模式
              </span>
              {snapshot.profileId && (
                <span className="hidden rounded-md border border-accent/20 bg-accent/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent md:inline">
                  {snapshot.profileId}
                </span>
              )}
            </div>
            <p className="hidden truncate font-mono text-[10px] tracking-[0.04em] text-faint sm:block">
              LiveKit Realtime Voice · Isolated Session
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {/* Aura / Bar visual switcher (muted & disabled while live video avatar is active) */}
          <div
            role="radiogroup"
            aria-label="舞台视觉样式"
            aria-disabled={isRemoteVideoActive}
            title={isRemoteVideoActive ? '当前正在播放数字人实时视频' : undefined}
            className={cn(
              'flex items-center rounded-xl border border-line/70 bg-subtle/80 p-0.5 transition-opacity',
              isRemoteVideoActive && 'opacity-50',
            )}
          >
            <button
              type="button"
              role="radio"
              aria-checked={!isRemoteVideoActive && effectiveVisualMode === 'aura'}
              disabled={auraDisabled}
              title={auraUnavailableReason ?? '切换为 WebGL 流体光晕舞台'}
              onClick={() => selectVisualMode('aura')}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-[10px] px-2.5 text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45',
                !isRemoteVideoActive && effectiveVisualMode === 'aura'
                  ? 'bg-surface text-accent shadow-sm'
                  : 'text-muted hover:text-ink',
              )}
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>光晕</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={!isRemoteVideoActive && effectiveVisualMode === 'bar'}
              disabled={isRemoteVideoActive}
              title={
                isRemoteVideoActive ? '当前正在播放数字人实时视频' : '切换为实时频谱声波舞台'
              }
              onClick={() => selectVisualMode('bar')}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-[10px] px-2.5 text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45',
                !isRemoteVideoActive && effectiveVisualMode === 'bar'
                  ? 'bg-surface text-accent shadow-sm'
                  : 'text-muted hover:text-ink',
              )}
            >
              <AudioLines className="h-3.5 w-3.5" aria-hidden="true" />
              <span>声波</span>
            </button>
          </div>

          {/* Service status badge */}
          <button
            ref={statusBadgeRef}
            type="button"
            onClick={() => setDiagnosticsOpen((current) => !current)}
            aria-label="查看语音服务状态"
            aria-haspopup="dialog"
            aria-expanded={diagnosticsOpen}
            className={cn(
              'hidden h-8 items-center gap-1.5 rounded-xl border px-2.5 text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent md:inline-flex',
              statusTone === 'ready' && 'border-success/25 bg-success/[0.08] text-success',
              statusTone === 'warn' && 'border-warning/30 bg-warning/10 text-warning',
              statusTone === 'loading' && 'border-line bg-surface/80 text-muted',
            )}
          >
            {statusTone === 'loading' ? (
              <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
            ) : (
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  statusTone === 'ready' ? 'bg-success animate-soft-pulse' : 'bg-warning',
                )}
                aria-hidden="true"
              />
            )}
            <span>
              {statusTone === 'loading'
                ? '检测中'
                : statusTone === 'ready'
                  ? '语音就绪'
                  : '待检查'}
            </span>
          </button>

          <IconButton
            label={transcriptOpen ? '收起实时字幕' : '展开实时字幕'}
            active={transcriptOpen}
            onClick={() => setTranscriptOpen((current) => !current)}
          >
            <MessageSquareText className="h-[18px] w-[18px]" />
          </IconButton>

          <IconButton
            label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? (
              <Sun className="h-[18px] w-[18px]" />
            ) : (
              <Moon className="h-[18px] w-[18px]" />
            )}
          </IconButton>
        </div>
      </header>

      {/* Main split: immersive stage + collapsible transcript drawer */}
      <div className="relative z-10 flex min-h-0 flex-1 overflow-hidden">
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Recoverable error & notice banners */}
          {(snapshot.error || snapshot.notices.length > 0) && (
            <div className="z-20 mx-auto flex w-full max-w-[680px] shrink-0 flex-col gap-2 px-4 pt-3">
              {snapshot.error && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/30 bg-danger/[0.08] px-4 py-2.5 text-xs text-danger shadow-sm backdrop-blur-md"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 break-words font-medium">{snapshot.error}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {snapshot.phase === 'idle' && (
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => void voice.start(true)}
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                        重新连接
                      </Button>
                    )}
                    <IconButton
                      label="关闭错误提示"
                      size="xs"
                      variant="danger-ghost"
                      onClick={voice.clearError}
                    >
                      <X className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                </div>
              )}

              {snapshot.notices.map((notice) => (
                <div
                  key={notice.id}
                  role={notice.kind === 'error' ? 'alert' : 'status'}
                  className={cn(
                    'flex items-start justify-between gap-2 rounded-2xl border px-4 py-2.5 text-xs shadow-sm backdrop-blur-md',
                    notice.kind === 'error' && 'border-danger/30 bg-danger/[0.08] text-danger',
                    (notice.kind === 'warning' || notice.kind === 'suspended') &&
                      'border-warning/30 bg-warning/[0.09] text-warning',
                    notice.kind === 'info' && 'border-accent/25 bg-accent/[0.08] text-accent',
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    {notice.kind === 'info' ? (
                      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold">{notice.title}</p>
                      <p className="mt-0.5 break-words text-[11px] opacity-90">{notice.message}</p>
                    </div>
                  </div>
                  <IconButton
                    label="关闭提示"
                    size="xs"
                    variant={notice.kind === 'error' ? 'danger-ghost' : 'warning-ghost'}
                    onClick={() => voice.dismissNotice(notice.id)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </IconButton>
                </div>
              ))}
            </div>
          )}

          <DigitalHumanStage
            phase={snapshot.phase}
            agentState={snapshot.agentState}
            preferredMode={visualMode}
            webglSupported={webglSupported}
            onWebGLUnavailable={() => setWebglSupported(false)}
            theme={theme}
            reducedMotion={reducedMotion}
            audioContext={voice.audioContext}
            remoteMediaStreamTrack={snapshot.remoteMediaStreamTrack}
            localMediaStreamTrack={snapshot.localMediaStreamTrack}
            remoteVideoTrack={snapshot.remoteVideoTrack}
            toolActivities={snapshot.toolActivities}
            latestAvatarCue={snapshot.latestAvatarCue}
            microphoneCapturing={snapshot.microphoneCapturing}
          />

          <VoiceControlDock
            phase={snapshot.phase}
            agentState={snapshot.agentState}
            microphoneCapturing={snapshot.microphoneCapturing}
            microphoneBusy={snapshot.microphoneBusy}
            audioPlaybackBlocked={snapshot.audioPlaybackBlocked}
            sendingText={snapshot.sendingText}
            interrupting={snapshot.interrupting}
            audioInputDevices={snapshot.audioInputDevices}
            activeAudioInputId={snapshot.activeAudioInputId}
            transcriptOpen={transcriptOpen}
            transcriptCount={snapshot.transcript.length}
            serviceStatus={serviceStatus}
            statusLoading={statusLoading}
            statusError={statusError}
            onRefreshStatus={() => void fetchStatus()}
            onStartVoice={() => void voice.start(true)}
            onStartTextOnly={() => void voice.start(false)}
            onCancel={() => void voice.cancel()}
            onEnd={() => void voice.end()}
            onToggleMic={() => void voice.toggleMic()}
            onSwitchMicDevice={(id) => void voice.switchMicDevice(id)}
            onSendText={voice.sendText}
            onInterrupt={() => void voice.interrupt()}
            onUnlockAudio={() => void voice.unlockAudio()}
            onToggleTranscript={() => setTranscriptOpen((current) => !current)}
          />
        </main>

        <VoiceTranscriptPanel
          open={transcriptOpen}
          onClose={() => setTranscriptOpen(false)}
          entries={snapshot.transcript}
          toolActivities={snapshot.toolActivities}
          canClear={snapshot.phase === 'idle'}
          onClear={voice.clearTranscript}
        />
      </div>

      {/* Pipeline diagnostics popover */}
      <Popover
        open={diagnosticsOpen}
        onClose={() => setDiagnosticsOpen(false)}
        anchorRef={statusBadgeRef}
        role="dialog"
        ariaLabel="语音服务诊断详情"
        preferredPlacement="bottom"
        align="end"
        widthPx={340}
      >
        <div className="space-y-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-ink">语音管线诊断</span>
            <Button
              variant="ghost"
              size="xs"
              loading={statusLoading}
              onClick={() => void fetchStatus()}
            >
              {!statusLoading && <RefreshCw className="h-3 w-3" aria-hidden="true" />}
              刷新
            </Button>
          </div>

          {statusError ? (
            <p className="rounded-xl border border-danger/25 bg-danger/5 p-2.5 text-danger">
              {statusError}
            </p>
          ) : serviceStatus ? (
            <div className="space-y-2 text-[11px]">
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-xl border border-line/70 bg-subtle/60 p-2.5">
                  <div className="text-faint">LiveKit SFU</div>
                  <div className="mt-1 font-medium text-ink">
                    {serviceStatus.livekit.reachable ? '在线可达' : '未连通'}
                  </div>
                  {serviceStatus.livekit.url && (
                    <div className="mt-0.5 truncate font-mono text-[10px] text-faint">
                      {serviceStatus.livekit.url}
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-line/70 bg-subtle/60 p-2.5">
                  <div className="text-faint">语音引擎 (STT/TTS)</div>
                  <div className="mt-1 font-medium text-ink">
                    {serviceStatus.speech.reachable ? '在线可达' : '未连通'}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10px] text-faint">
                    {serviceStatus.speech.ttsModel ?? 'cosyvoice3'}
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-line/70 bg-subtle/50 p-2.5">
                <div className="flex justify-between py-0.5">
                  <span className="text-faint">VAD / EOT</span>
                  <span className="font-mono text-ink">
                    {serviceStatus.pipeline.vad ?? '-'} · {serviceStatus.pipeline.eot ?? '-'}
                  </span>
                </div>
                <div className="flex justify-between py-0.5">
                  <span className="text-faint">STT 模型</span>
                  <span className="font-mono text-ink">
                    {serviceStatus.speech.sttModel ?? '-'}
                  </span>
                </div>
                <div className="flex justify-between py-0.5">
                  <span className="text-faint">当前活跃会话</span>
                  <span className="font-mono tabular-nums text-ink">
                    {serviceStatus.activeSessions} / {serviceStatus.maxConcurrentSessions}
                  </span>
                </div>
              </div>

              {serviceStatus.issues.length > 0 && (
                <div className="space-y-1.5 rounded-xl border border-warning/30 bg-warning/[0.08] p-2.5">
                  {serviceStatus.issues.map((issue) => (
                    <div key={issue.code}>
                      <div className="font-medium text-warning">{issue.message}</div>
                      {issue.hint && <div className="mt-0.5 text-muted">{issue.hint}</div>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <p className="text-muted">正在加载诊断信息…</p>
          )}
        </div>
      </Popover>
    </div>
  );
}

export default DigitalHumanWorkspace;
