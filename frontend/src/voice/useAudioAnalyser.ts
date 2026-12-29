/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import type { LocalAudioTrack, RemoteAudioTrack } from 'livekit-client';
import type { AgentVoiceState } from './voiceTypes.ts';

export interface UseAudioAnalyserOptions {
  /** Shared gesture-unlocked AudioContext owned by VoiceSessionController; never closed by this hook. */
  audioContext?: AudioContext | null;
  remoteMediaStreamTrack?: MediaStreamTrack | null;
  localMediaStreamTrack?: MediaStreamTrack | null;
  remoteAudioTrack?: RemoteAudioTrack | null;
  localAudioTrack?: LocalAudioTrack | null;
  agentState: AgentVoiceState;
  active: boolean;
  reducedMotion: boolean;
  bandCount?: number;
}

export interface AudioAnalyserFrame {
  /** Normalized per-band amplitudes in [0, 1], symmetrically weighted for visualizer stages. */
  bands: readonly number[];
  /** Smoothed overall RMS energy in [0, 1]. */
  level: number;
}

const DEFAULT_BAND_COUNT = 7;

function createZeroBands(count: number): number[] {
  return new Array<number>(count).fill(0);
}

/**
 * Samples real-time audio spectrum off the active LiveKit `MediaStreamTrack` using a
 * silent WebAudio `AnalyserNode` branch (never routed to `destination`, so remote speech
 * is never duplicated).
 *
 * Reuses the controller's single gesture-unlocked `AudioContext` when provided (tearing down
 * only the `MediaStreamAudioSourceNode` -> `AnalyserNode` pair on track switches) and listens
 * for `statechange` so unlocking via `unlockAudio()` immediately wakes the visualizer.
 *
 * @author kongweiguang
 */
export function useAudioAnalyser({
  audioContext,
  remoteMediaStreamTrack,
  localMediaStreamTrack,
  remoteAudioTrack,
  localAudioTrack,
  agentState,
  active,
  reducedMotion,
  bandCount = DEFAULT_BAND_COUNT,
}: UseAudioAnalyserOptions): AudioAnalyserFrame {
  const [frame, setFrame] = useState<AudioAnalyserFrame>(() => ({
    bands: createZeroBands(bandCount),
    level: 0,
  }));
  const smoothedBandsRef = useRef<number[]>(createZeroBands(bandCount));
  const smoothedLevelRef = useRef(0);

  // Pick the raw MediaStreamTrack corresponding to who currently has the floor:
  // remote agent audio while speaking/thinking, local mic while listening.
  // Accepting raw MediaStreamTracks directly ensures TrackEvent.Restarted (device switch)
  // rebinds the analyser even though the LiveKit LocalAudioTrack wrapper reference is unchanged.
  const resolvedRemote = remoteMediaStreamTrack ?? remoteAudioTrack?.mediaStreamTrack ?? null;
  const resolvedLocal = localMediaStreamTrack ?? localAudioTrack?.mediaStreamTrack ?? null;
  const mediaStreamTrack =
    agentState === 'listening'
      ? (resolvedLocal ?? resolvedRemote)
      : (resolvedRemote ?? resolvedLocal);

  useEffect(() => {
    smoothedBandsRef.current = createZeroBands(bandCount);
    smoothedLevelRef.current = 0;

    if (!active || reducedMotion || !mediaStreamTrack || mediaStreamTrack.readyState !== 'live') {
      setFrame({ bands: createZeroBands(bandCount), level: 0 });
      return;
    }

    const hasExternalContext = audioContext !== undefined;
    let ctx: AudioContext | null = null;
    let ownedContext = false;

    if (hasExternalContext) {
      if (!audioContext || audioContext.state === 'closed') {
        setFrame({ bands: createZeroBands(bandCount), level: 0 });
        return;
      }
      ctx = audioContext;
    } else {
      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (!AudioCtx) return;
      try {
        ctx = new AudioCtx();
        ownedContext = true;
      } catch {
        return;
      }
    }

    let source: MediaStreamAudioSourceNode | null = null;
    let analyser: AnalyserNode | null = null;
    let rafId = 0;
    let cancelled = false;
    let lastEmit = 0;

    try {
      const stream = new MediaStream([mediaStreamTrack]);
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      analyser.minDecibels = -85;
      analyser.maxDecibels = -18;
      // Intentionally do NOT connect analyser to ctx.destination to avoid double audio playback.
      source.connect(analyser);
    } catch {
      try {
        source?.disconnect();
      } catch {
        // Ignore cleanup errors.
      }
      try {
        analyser?.disconnect();
      } catch {
        // Ignore cleanup errors.
      }
      if (ownedContext && ctx.state !== 'closed') {
        void ctx.close().catch(() => undefined);
      }
      return;
    }

    const freqData = new Uint8Array(analyser.frequencyBinCount);
    const timeData = new Uint8Array(analyser.fftSize);

    const tick = (now: number) => {
      if (cancelled || !ctx || ctx.state !== 'running') {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(tick);

      if (typeof document !== 'undefined' && document.hidden) return;
      // Throttle React state updates to ~30fps while keeping smooth attack/decay interpolation.
      if (now - lastEmit < 32) return;
      lastEmit = now;

      if (!analyser) return;
      analyser.getByteFrequencyData(freqData);
      analyser.getByteTimeDomainData(timeData);

      let sumSquares = 0;
      for (let i = 0; i < timeData.length; i += 1) {
        const centered = (timeData[i] - 128) / 128;
        sumSquares += centered * centered;
      }
      const rms = Math.sqrt(sumSquares / timeData.length);
      const rawLevel = Math.min(1, rms * 3.4);
      const nextLevel =
        rawLevel > smoothedLevelRef.current
          ? smoothedLevelRef.current * 0.45 + rawLevel * 0.55
          : smoothedLevelRef.current * 0.8 + rawLevel * 0.2;
      smoothedLevelRef.current = nextLevel < 0.004 ? 0 : nextLevel;

      // Map voice-relevant bins (roughly 120Hz–4.2kHz at 48kHz / 256 FFT -> bins 1..28) across bands.
      const startBin = 1;
      const endBin = Math.min(freqData.length - 1, 28);
      const span = Math.max(1, endBin - startBin);
      const nextBands = new Array<number>(bandCount);

      for (let b = 0; b < bandCount; b += 1) {
        const lo = startBin + Math.floor((b / bandCount) * span);
        const hi = Math.max(lo + 1, startBin + Math.floor(((b + 1) / bandCount) * span));
        let peak = 0;
        for (let bin = lo; bin < hi && bin < freqData.length; bin += 1) {
          if (freqData[bin] > peak) peak = freqData[bin];
        }
        const normalized = Math.min(1, (peak / 255) * 1.15);
        const prev = smoothedBandsRef.current[b] ?? 0;
        const smoothed =
          normalized > prev ? prev * 0.42 + normalized * 0.58 : prev * 0.78 + normalized * 0.22;
        nextBands[b] = smoothed < 0.01 ? 0 : smoothed;
      }
      smoothedBandsRef.current = nextBands;

      setFrame({
        bands: nextBands,
        level: smoothedLevelRef.current,
      });
    };

    const startLoopIfRunning = () => {
      if (cancelled || !ctx || ctx.state !== 'running' || rafId !== 0) return;
      rafId = requestAnimationFrame(tick);
    };

    const handleStateChange = () => {
      if (cancelled || !ctx) return;
      if (ctx.state === 'running') {
        startLoopIfRunning();
      } else if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    if (typeof ctx.addEventListener === 'function') {
      ctx.addEventListener('statechange', handleStateChange);
    }

    if (ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          startLoopIfRunning();
        })
        .catch(() => undefined);
    } else if (ctx.state === 'running') {
      startLoopIfRunning();
    }

    return () => {
      cancelled = true;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (ctx && typeof ctx.removeEventListener === 'function') {
        ctx.removeEventListener('statechange', handleStateChange);
      }
      try {
        source?.disconnect();
      } catch {
        // Ignore disconnect errors on cleanup.
      }
      try {
        analyser?.disconnect();
      } catch {
        // Ignore disconnect errors on cleanup.
      }
      if (ownedContext && ctx && ctx.state !== 'closed') {
        void ctx.close().catch(() => undefined);
      }
    };
  }, [active, reducedMotion, audioContext, mediaStreamTrack, bandCount]);

  return frame;
}
