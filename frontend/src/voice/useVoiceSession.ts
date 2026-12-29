/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { VoiceSessionController } from './VoiceSessionController.ts';
import type {
  CreateVoiceSessionRequest,
  VoiceSessionSnapshot,
} from './voiceTypes.ts';

export interface UseVoiceSessionReturn {
  snapshot: VoiceSessionSnapshot;
  audioContext: AudioContext | null;
  getAudioContext: () => AudioContext | null;
  start: (withMicrophone?: boolean, options?: CreateVoiceSessionRequest) => Promise<void>;
  cancel: () => Promise<void>;
  end: () => Promise<void>;
  sendText: (text: string) => Promise<void>;
  interrupt: () => Promise<void>;
  toggleMic: () => Promise<void>;
  switchMicDevice: (deviceId: string) => Promise<void>;
  unlockAudio: () => Promise<void>;
  refreshAudioDevices: () => Promise<void>;
  clearError: () => void;
  dismissNotice: (id: string) => void;
  clearTranscript: () => void;
}

/**
 * React binding for `VoiceSessionController`. Allocates one controller per Digital Human
 * workspace mount, registers StrictMode-safe cleanup, and subscribes without tearing.
 *
 * @author kongweiguang
 */
export function useVoiceSession(): UseVoiceSessionReturn {
  const controller = useMemo(() => new VoiceSessionController(), []);

  useEffect(() => controller.mount(), [controller]);

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  return useMemo(
    () => ({
      snapshot,
      audioContext: controller.getAudioContext(),
      getAudioContext: controller.getAudioContext,
      start: controller.start,
      cancel: controller.cancel,
      end: controller.end,
      sendText: controller.sendText,
      interrupt: controller.interrupt,
      toggleMic: controller.toggleMic,
      switchMicDevice: controller.switchMicDevice,
      unlockAudio: controller.unlockAudio,
      refreshAudioDevices: controller.refreshAudioDevices,
      clearError: controller.clearError,
      dismissNotice: controller.dismissNotice,
      clearTranscript: controller.clearTranscript,
    }),
    [controller, snapshot],
  );
}
