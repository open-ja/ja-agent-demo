/* SPDX-License-Identifier: Apache-2.0 */
import type { LocalAudioTrack, RemoteAudioTrack, RemoteVideoTrack } from 'livekit-client';

/**
 * Shared TypeScript contracts for Ja Agent Demo's LiveKit Digital Human Voice Mode.
 * Mirrors Section 4.1 (/api/v1/voice/*) and Section 4.2 (LiveKit room wire protocol)
 * of the design plan while keeping voice state completely isolated from text-chat types.
 *
 * @author kongweiguang
 */

export type VoiceIssueSeverity = 'error' | 'warning' | 'info' | (string & {});

export interface VoiceDiagnosticIssue {
  code: string;
  severity: VoiceIssueSeverity;
  message: string;
  hint?: string | null;
}

export interface VoiceLiveKitStatus {
  configured: boolean;
  reachable: boolean;
  url: string | null;
}

export interface VoiceSpeechStatus {
  sttConfigured: boolean;
  ttsConfigured: boolean;
  reachable: boolean;
  sttModel: string | null;
  ttsModel: string | null;
  ttsVoice: string | null;
}

export interface VoicePipelineStatus {
  vad: string | null;
  eot: string | null;
  profileId: string | null;
}

export interface VoiceStatusResponse {
  enabled: boolean;
  ready: boolean;
  livekit: VoiceLiveKitStatus;
  speech: VoiceSpeechStatus;
  pipeline: VoicePipelineStatus;
  activeSessions: number;
  maxConcurrentSessions: number;
  issues: VoiceDiagnosticIssue[];
}

export interface CreateVoiceSessionRequest {
  language?: string | null;
  voice?: string | null;
  greeting?: string | null;
  avatarId?: string | null;
}

export interface CreateVoiceSessionResponse {
  voiceSessionId: string;
  roomName: string;
  serverUrl: string;
  participantToken: string;
  participantIdentity: string;
  agentIdentity: string;
  profileId: string;
  state: string;
  expiresAt: string;
}

export interface VoiceSessionDetailResponse {
  voiceSessionId: string;
  roomName: string;
  state: string;
  agentState: string | null;
  createdAt: string;
  lastActivityAt: string;
  errorMessage: string | null;
}

export interface VoiceInterruptResponse {
  voiceSessionId: string;
  interrupted: boolean;
}

export type VoiceSayMode = 'chat' | 'echo';

export interface VoiceSayRequest {
  text: string;
  mode?: VoiceSayMode;
  interrupt?: boolean;
}

export interface VoiceSayResponse {
  voiceSessionId?: string;
  accepted?: boolean;
  mode?: VoiceSayMode | string;
}

export interface VoiceProblemDetail {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  instance?: string;
  code?: string;
  errorCode?: string;
  retryable?: boolean;
}

/** Connection lifecycle phase managed by VoiceSessionController. */
export type VoicePhase = 'idle' | 'connecting' | 'active' | 'recovering' | 'ending';

/** Agent state published via LiveKit `lk.agent.state` participant attribute plus local states. */
export type AgentVoiceState =
  | 'disconnected'
  | 'connecting'
  | 'initializing'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

export type VoiceEventType =
  | 'tool.start'
  | 'tool.end'
  | 'run.suspended'
  | 'run.error'
  | 'avatar.cue';

export type VoiceToolStatus = 'running' | 'succeeded' | 'failed';

export type AvatarCue = 'greeting' | 'thinking' | 'nod' | 'alert' | (string & {});

export interface JaVoiceEvent {
  v: 1;
  type: VoiceEventType;
  turnId?: string;
  timestampMs: number;
  toolCallId?: string;
  toolName?: string;
  status?: VoiceToolStatus;
  summary?: string;
  cue?: AvatarCue;
}

export type VoiceTranscriptRole = 'user' | 'assistant' | 'system';

export interface VoiceTranscriptEntry {
  id: string;
  segmentId: string;
  role: VoiceTranscriptRole;
  text: string;
  isFinal: boolean;
  timestampMs: number;
  /** Local monotonic wall-clock arrival time used for clock-skew-safe echo deduplication. */
  arrivedAtMs?: number;
  participantIdentity?: string;
  transcribedTrackId?: string;
  source: 'transcription' | 'chat';
}

export interface VoiceToolActivity {
  toolCallId: string;
  toolName: string;
  status: VoiceToolStatus;
  summary?: string;
  startedAtMs: number;
  updatedAtMs: number;
  turnId?: string;
}

export interface VoiceNotice {
  id: string;
  kind: 'suspended' | 'error' | 'warning' | 'info';
  title: string;
  message: string;
  timestampMs: number;
}

export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

/**
 * Immutable snapshot consumed via `useSyncExternalStore`. Keeping all live call state inside
 * one snapshot prevents torn reads across controls, stage, and transcript components.
 */
export interface VoiceSessionSnapshot {
  phase: VoicePhase;
  agentState: AgentVoiceState;
  voiceSessionId: string | null;
  roomName: string | null;
  profileId: string | null;
  error: string | null;
  microphoneCapturing: boolean;
  microphoneFailed: boolean;
  microphoneBusy: boolean;
  audioPlaybackBlocked: boolean;
  sendingText: boolean;
  interrupting: boolean;
  audioInputDevices: readonly AudioInputDevice[];
  activeAudioInputId: string;
  transcript: readonly VoiceTranscriptEntry[];
  toolActivities: readonly VoiceToolActivity[];
  notices: readonly VoiceNotice[];
  latestAvatarCue: AvatarCue | null;
  remoteAudioTrack: RemoteAudioTrack | null;
  remoteMediaStreamTrack: MediaStreamTrack | null;
  remoteVideoTrack: RemoteVideoTrack | null;
  localAudioTrack: LocalAudioTrack | null;
  localMediaStreamTrack: MediaStreamTrack | null;
  attemptId: number;
}
