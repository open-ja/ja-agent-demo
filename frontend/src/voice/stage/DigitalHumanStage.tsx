/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleAlert, LoaderCircle, Sparkles, Wrench } from 'lucide-react';
import type { RemoteVideoTrack } from 'livekit-client';
import type {
  AgentVoiceState,
  AvatarCue,
  VoicePhase,
  VoiceToolActivity,
} from '../voiceTypes.ts';
import { useAudioAnalyser } from '../useAudioAnalyser.ts';
import { resolveStageKind } from './StageRenderer.ts';
import type { StageVisualMode } from './StageRenderer.ts';
import { AuraStage } from './AuraStage.tsx';
import { BarStage } from './BarStage.tsx';
import { cn } from '../../lib/utils';

export interface DigitalHumanStageProps {
  phase: VoicePhase;
  agentState: AgentVoiceState;
  preferredMode: StageVisualMode;
  webglSupported: boolean;
  onWebGLUnavailable: () => void;
  theme: 'light' | 'dark';
  reducedMotion: boolean;
  audioContext: AudioContext | null;
  remoteMediaStreamTrack: MediaStreamTrack | null;
  localMediaStreamTrack: MediaStreamTrack | null;
  remoteVideoTrack: RemoteVideoTrack | null;
  toolActivities: readonly VoiceToolActivity[];
  latestAvatarCue: AvatarCue | null;
  microphoneCapturing: boolean;
}

const DEFAULT_VIDEO_ASPECT_RATIO = 3 / 4;

/**
 * Clamps incoming video aspect ratio to a balanced theatrical range so portrait (9:16 / 3:4),
 * square (1:1), and landscape (16:9) avatars frame cleanly without collapsing into a sliver.
 */
function clampVideoAspectRatio(width: number, height: number): number | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return Math.min(1.8, Math.max(0.5, width / height));
}

function getVideoRingTone(agentState: AgentVoiceState): {
  frameClass: string;
  haloClass: string;
  pulseHalo: boolean;
} {
  switch (agentState) {
    case 'speaking':
      return {
        frameClass:
          'border-cyan/60 ring-2 ring-cyan/35 shadow-[0_0_44px_rgb(var(--cyan)/0.28)]',
        haloClass: 'border-cyan/45',
        pulseHalo: true,
      };
    case 'thinking':
      return {
        frameClass:
          'border-accent/55 ring-2 ring-accent/30 shadow-[0_0_38px_rgb(var(--accent)/0.26)]',
        haloClass: 'border-accent/35',
        pulseHalo: false,
      };
    case 'listening':
      return {
        frameClass:
          'border-success/45 ring-2 ring-success/20 shadow-[0_0_28px_rgb(var(--success)/0.16)]',
        haloClass: 'border-success/25',
        pulseHalo: false,
      };
    case 'error':
      return {
        frameClass:
          'border-danger/50 ring-2 ring-danger/25 shadow-[0_0_28px_rgb(var(--danger)/0.18)]',
        haloClass: 'border-danger/30',
        pulseHalo: false,
      };
    default:
      return {
        frameClass: 'border-line/80 ring-1 ring-line/40 shadow-float',
        haloClass: 'border-line/30',
        pulseHalo: false,
      };
  }
}

interface StatusPresentation {
  label: string;
  sublabel: string;
  toneClass: string;
  dotClass: string;
  spinning?: boolean;
}

function getStatusPresentation(
  phase: VoicePhase,
  agentState: AgentVoiceState,
  microphoneCapturing: boolean,
): StatusPresentation {
  if (phase === 'ending') {
    return {
      label: '正在结束对话',
      sublabel: '正在释放麦克风与语音房间…',
      toneClass: 'border-line bg-surface/80 text-muted',
      dotClass: 'bg-faint',
      spinning: true,
    };
  }
  if (phase === 'recovering') {
    return {
      label: '正在恢复连接',
      sublabel: '网络出现波动，正在自动重连…',
      toneClass: 'border-warning/30 bg-warning/10 text-warning',
      dotClass: 'bg-warning',
      spinning: true,
    };
  }
  if (phase === 'connecting' || agentState === 'connecting' || agentState === 'initializing') {
    return {
      label: '正在连接数字人',
      sublabel: '正在建立 LiveKit 实时通道并唤醒 Ja Agent…',
      toneClass: 'border-warning/30 bg-warning/10 text-warning',
      dotClass: 'bg-warning',
      spinning: true,
    };
  }
  if (agentState === 'speaking') {
    return {
      label: '正在说话',
      sublabel: '随时开口或点击下方打断按钮即可插话',
      toneClass: 'border-cyan/30 bg-cyan/10 text-cyan',
      dotClass: 'bg-cyan animate-soft-pulse',
    };
  }
  if (agentState === 'thinking') {
    return {
      label: '正在思考',
      sublabel: '正在推理并组织自然口语回答…',
      toneClass: 'border-accent/30 bg-accent/10 text-accent',
      dotClass: 'bg-accent',
      spinning: true,
    };
  }
  if (agentState === 'listening') {
    return {
      label: '正在倾听',
      sublabel: microphoneCapturing ? '请直接说话，也可以在下方输入文字' : '麦克风已关闭 · 可开启麦克风或输入文字',
      toneClass: 'border-success/30 bg-success/10 text-success',
      dotClass: 'bg-success animate-soft-pulse',
    };
  }
  if (agentState === 'error') {
    return {
      label: '连接异常',
      sublabel: '请检查下方错误提示后重新连接',
      toneClass: 'border-danger/30 bg-danger/10 text-danger',
      dotClass: 'bg-danger',
    };
  }
  return {
    label: '准备就绪',
    sublabel: '点击下方开始实时语音对话，或以文字方式连接',
    toneClass: 'border-line/80 bg-surface/80 text-muted',
    dotClass: 'bg-accent/70',
  };
}

/**
 * Orchestrates the central Digital Human visual stage:
 * - Owns the 30fps `useAudioAnalyser` subscription on the controller's shared `AudioContext`
 *   so visualizer frames stay isolated from the surrounding workspace and transcript drawer.
 * - Automatically attaches and fades in any remote `VideoTrack` (future server-side video avatar).
 * - Otherwise renders `AuraStage` or `BarStage` according to `resolveStageKind`.
 * - Surfaces live agent state and Ja `@JaTool` execution pills cleanly without clutter.
 *
 * @author kongweiguang
 */
export function DigitalHumanStage({
  phase,
  agentState,
  preferredMode,
  webglSupported,
  onWebGLUnavailable,
  theme,
  reducedMotion,
  audioContext,
  remoteMediaStreamTrack,
  localMediaStreamTrack,
  remoteVideoTrack,
  toolActivities,
  latestAvatarCue,
  microphoneCapturing,
}: DigitalHumanStageProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [videoAspectRatio, setVideoAspectRatio] = useState<number | null>(null);

  const audioFrame = useAudioAnalyser({
    audioContext,
    remoteMediaStreamTrack,
    localMediaStreamTrack,
    agentState,
    active: phase === 'active' || phase === 'recovering',
    reducedMotion,
    bandCount: 7,
  });

  const selection = resolveStageKind({
    preferredMode,
    hasRemoteVideo: Boolean(remoteVideoTrack),
    webglSupported,
    reducedMotion,
  });

  useEffect(() => {
    setVideoReady(false);
    setVideoAspectRatio(null);
    const el = videoRef.current;
    if (!remoteVideoTrack || !el) return;
    remoteVideoTrack.attach(el);
    // Recover immediately if the attached MediaStreamTrack already has decoded frames.
    const measured = clampVideoAspectRatio(el.videoWidth, el.videoHeight);
    if (measured) setVideoAspectRatio(measured);
    if (el.readyState >= 2) setVideoReady(true);
    return () => {
      remoteVideoTrack.detach(el);
    };
  }, [remoteVideoTrack]);

  const status = getStatusPresentation(phase, agentState, microphoneCapturing);
  const recentTools = toolActivities.slice(-3);
  const resolvedAspect = videoAspectRatio ?? DEFAULT_VIDEO_ASPECT_RATIO;
  const isLandscapeVideo = resolvedAspect > 1.1;
  const videoRing = getVideoRingTone(agentState);

  const ambientGlow =
    agentState === 'speaking'
      ? 'bg-cyan/[0.12] dark:bg-cyan/[0.15]'
      : agentState === 'thinking'
        ? 'bg-accent/[0.14] dark:bg-accent/[0.18]'
        : agentState === 'error'
          ? 'bg-danger/[0.12]'
          : agentState === 'connecting' || agentState === 'initializing'
            ? 'bg-warning/[0.10]'
            : 'bg-accent/[0.08] dark:bg-accent/[0.12]';

  return (
    <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-6 sm:px-8">
      {/* Subtle state-synchronized radial backdrop */}
      <div
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute left-1/2 top-1/2 h-[380px] w-[380px] -translate-x-1/2 -translate-y-1/2 rounded-full blur-[90px] transition-colors duration-700 sm:h-[460px] sm:w-[460px]',
          ambientGlow,
        )}
      />

      {/* Pluggable visual stage surface (Remote VideoTrack > Aura / Bar; future Live2D/3D slot) */}
      <div
        className="relative z-10 flex items-center justify-center"
        data-stage-kind={selection.kind}
        data-stage-reason={selection.reason}
        data-avatar-cue={latestAvatarCue ?? undefined}
      >
        {selection.kind === 'remote-video' ? (
          <div className="relative animate-fade-slide">
            {/* Subtle state-reactive outer aura ring behind the video card */}
            <div
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute -inset-1.5 rounded-[28px] border transition-all duration-500',
                videoRing.haloClass,
                videoRing.pulseHalo && !reducedMotion && 'animate-soft-pulse',
              )}
            />
            <div
              style={{ aspectRatio: String(resolvedAspect) }}
              className={cn(
                'relative max-h-[400px] max-w-[92vw] overflow-hidden rounded-3xl border bg-surface/90 shadow-float transition-[border-color,box-shadow] duration-500 sm:max-h-[460px]',
                isLandscapeVideo
                  ? 'w-[min(92vw,540px)]'
                  : 'h-[min(48dvh,400px)] w-auto sm:h-[min(54dvh,460px)]',
                videoRing.frameClass,
              )}
            >
              {/* Soft aura & spinner backdrop prevents a black flash before the first decoded frame */}
              <div
                aria-hidden={videoReady}
                className={cn(
                  'pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-gradient-to-b from-surface via-subtle/80 to-surface transition-opacity duration-500 ease-studio',
                  videoReady ? 'opacity-0' : 'opacity-100',
                )}
              >
                <div className="relative flex h-16 w-16 items-center justify-center rounded-full border border-accent/25 bg-accent/10 shadow-soft">
                  <div
                    className={cn(
                      'absolute inset-0 rounded-full bg-cyan/15 blur-md',
                      !reducedMotion && 'animate-soft-pulse',
                    )}
                  />
                  <LoaderCircle className="relative h-6 w-6 animate-spin text-accent" aria-hidden="true" />
                </div>
                <span className="text-[11px] font-medium text-muted">正在加载数字人画面…</span>
              </div>

              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                onLoadedMetadata={(event) => {
                  const { videoWidth, videoHeight } = event.currentTarget;
                  const ratio = clampVideoAspectRatio(videoWidth, videoHeight);
                  if (ratio) setVideoAspectRatio(ratio);
                }}
                onLoadedData={() => setVideoReady(true)}
                className={cn(
                  'relative h-full w-full object-cover object-top transition-opacity duration-500 ease-studio',
                  videoReady ? 'opacity-100' : 'opacity-0',
                )}
              />
            </div>
          </div>
        ) : selection.kind === 'aura' ? (
          <AuraStage
            agentState={agentState}
            audioLevel={audioFrame.level}
            theme={theme}
            reducedMotion={reducedMotion}
            onWebGLUnavailable={onWebGLUnavailable}
          />
        ) : (
          <div className="flex h-[260px] w-[260px] items-center justify-center rounded-full border border-line/60 bg-surface/55 shadow-soft backdrop-blur-md sm:h-[300px] sm:w-[300px]">
            <BarStage
              agentState={agentState}
              frequencyBands={audioFrame.bands}
              audioLevel={audioFrame.level}
              reducedMotion={reducedMotion}
            />
          </div>
        )}
      </div>

      {/* Status pill & concise guidance */}
      <div className="relative z-10 mt-5 flex flex-col items-center text-center">
        <div
          role="status"
          aria-live="polite"
          className={cn(
            'inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-semibold shadow-sm backdrop-blur-md transition-colors duration-300',
            status.toneClass,
          )}
        >
          {status.spinning ? (
            <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <span className={cn('h-2 w-2 rounded-full', status.dotClass)} aria-hidden="true" />
          )}
          <span>{status.label}</span>
        </div>

        {phase === 'idle' && (
          <div className="mt-4 max-w-md space-y-1.5">
            <h1 className="text-balance text-xl font-semibold tracking-[-0.02em] text-ink sm:text-2xl">
              Ja 实时数字人语音
            </h1>
            <p className="text-pretty text-xs leading-5 text-muted sm:text-[13px]">
              全双工实时语音对话 · 支持随时插话打断、工具调用与文字混用
            </p>
            <div className="pt-1">
              <span
                title="舞台已预留远端视频轨与 Live2D/3D 渲染槽位，当前使用实时声波可视化"
                className="inline-flex items-center gap-1.5 rounded-full border border-line/70 bg-subtle/60 px-2.5 py-0.5 text-[11px] text-faint"
              >
                <Sparkles className="h-3 w-3 text-accent" aria-hidden="true" />
                <span>数字人形象槽位已就绪</span>
              </span>
            </div>
          </div>
        )}

        {phase !== 'idle' && (
          <p className="mt-2.5 max-w-sm text-xs text-muted">{status.sublabel}</p>
        )}
      </div>

      {/* Live Ja tool activity capsules pushed over `ja.voice.event` (hidden while idle so welcome hero stays clean) */}
      {phase !== 'idle' && recentTools.length > 0 && (
        <div
          aria-label="工具执行状态"
          className="relative z-10 mt-5 flex max-w-xl flex-wrap items-center justify-center gap-2"
        >
          {recentTools.map((tool) => (
            <div
              key={tool.toolCallId}
              title={tool.summary ?? tool.toolName}
              className={cn(
                'inline-flex animate-fade-slide items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium shadow-sm backdrop-blur-md',
                tool.status === 'running' && 'border-accent/30 bg-accent/10 text-accent',
                tool.status === 'succeeded' && 'border-success/25 bg-surface/85 text-ink',
                tool.status === 'failed' && 'border-danger/30 bg-danger/10 text-danger',
              )}
            >
              {tool.status === 'running' ? (
                <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : tool.status === 'failed' ? (
                <CircleAlert className="h-3 w-3 text-danger" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-3 w-3 text-success" aria-hidden="true" />
              )}
              <Wrench className="h-3 w-3 opacity-65" aria-hidden="true" />
              <code className="font-mono text-[11px]">{tool.toolName}</code>
              {tool.summary && (
                <span className="max-w-[160px] truncate text-muted">· {tool.summary}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
