/* SPDX-License-Identifier: Apache-2.0 */

/**
 * Pluggable stage renderer contracts for the Digital Human workspace.
 *
 * Current phase implements high-craft audio visualizers (`aura`, `bar`) plus automatic
 * server-rendered remote video playback (`remote-video`). Future client-rendered models
 * (e.g. Live2D / 3D) can extend `ResolvedStageKind` and `resolveStageKind` cleanly without
 * refactoring `VoiceSessionController` or `DigitalHumanWorkspace`.
 *
 * @author kongweiguang
 */

export type StageVisualMode = 'aura' | 'bar';

export type ResolvedStageKind = StageVisualMode | 'remote-video';

export type StageSelectionReason =
  | 'remote-video-track'
  | 'reduced-motion-fallback'
  | 'webgl-unavailable-fallback'
  | 'user-selected';

export interface StageSelectionInput {
  preferredMode: StageVisualMode;
  hasRemoteVideo: boolean;
  webglSupported: boolean;
  reducedMotion: boolean;
}

export interface StageSelectionResult {
  kind: ResolvedStageKind;
  reason: StageSelectionReason;
  reducedMotion: boolean;
}

/**
 * Deterministic stage renderer selection policy:
 * 1. Remote video track (e.g., future MuseTalk/Wav2Lip/LiveTalking server video) always wins.
 * 2. Under `prefers-reduced-motion: reduce`, `aura` degrades gracefully to calm `bar` mode.
 * 3. When WebGL is unavailable or context is lost, `aura` falls back cleanly to `bar`.
 * 4. Otherwise honors the user's chosen `preferredMode`.
 */
export function resolveStageKind(input: StageSelectionInput): StageSelectionResult {
  if (input.hasRemoteVideo) {
    return {
      kind: 'remote-video',
      reason: 'remote-video-track',
      reducedMotion: input.reducedMotion,
    };
  }

  if (input.preferredMode === 'aura' && input.reducedMotion) {
    return {
      kind: 'bar',
      reason: 'reduced-motion-fallback',
      reducedMotion: true,
    };
  }

  if (input.preferredMode === 'aura' && !input.webglSupported) {
    return {
      kind: 'bar',
      reason: 'webgl-unavailable-fallback',
      reducedMotion: input.reducedMotion,
    };
  }

  return {
    kind: input.preferredMode,
    reason: 'user-selected',
    reducedMotion: input.reducedMotion,
  };
}

/**
 * Probes WebGL availability using the same context attributes as `AuraStage` and immediately
 * releases the temporary probe context via `WEBGL_lose_context` to prevent context leaks.
 */
export function detectWebGLSupport(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'default',
    });
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}
