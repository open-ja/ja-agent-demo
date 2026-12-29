/* SPDX-License-Identifier: Apache-2.0 */
import {
  ConnectionState,
  ParticipantKind,
  Room,
  RoomEvent,
  Track,
  TrackEvent,
  createLocalAudioTrack,
} from 'livekit-client';
import type {
  LocalAudioTrack,
  LocalTrack,
  Participant,
  RemoteAudioTrack,
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  RemoteVideoTrack,
  RoomOptions,
  TextStreamReader,
  TranscriptionSegment,
} from 'livekit-client';
import { voiceApi } from './voiceApi.ts';
import type { VoiceApiClient } from './voiceApi.ts';
import {
  finalizeTranscriptSegment,
  inferTranscriptRole,
  mergeTranscriptEntry,
  parseTranscriptionFinal,
  removeTranscriptSegment,
} from './transcriptMerge.ts';
import { applyVoiceEventToToolActivities, parseJaVoiceEvent } from './voiceEventParser.ts';
import type {
  AgentVoiceState,
  AudioInputDevice,
  CreateVoiceSessionRequest,
  CreateVoiceSessionResponse,
  VoiceNotice,
  VoiceSessionSnapshot,
} from './voiceTypes.ts';

const DEFAULT_CONNECT_TIMEOUT_MS = 25_000;
const DEFAULT_AGENT_JOIN_TIMEOUT_MS = 20_000;
const DEFAULT_RECOVERY_TIMEOUT_MS = 25_000;
const MAX_NOTICES = 4;

/**
 * Polyfill `crypto.randomUUID` on non-secure LAN HTTP origins where livekit-client internals
 * still expect it for RPC / data stream IDs. Falls back safely if `getRandomValues` is absent.
 */
function ensureRandomUuidPolyfill(): void {
  if (typeof crypto === 'undefined' || typeof crypto.randomUUID === 'function') return;
  crypto.randomUUID = (() => {
    const bytes = new Uint8Array(16);
    if (typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }) as Crypto['randomUUID'];
}

ensureRandomUuidPolyfill();

function createId(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}_${random}`;
}

/**
 * Converts browser media device exceptions into actionable Chinese guidance without leaking
 * low-level URLs, tokens, or browser internals.
 */
export function formatMicrophoneError(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (/NotAllowed|PermissionDenied/i.test(name)) {
    return '麦克风权限被拒绝，已自动切换为文字模式。允许权限后可随时开启麦克风。';
  }
  if (/NotFound|DevicesNotFound/i.test(name)) {
    return '未检测到可用麦克风设备，已自动切换为文字模式。';
  }
  if (/NotReadable|TrackStartError/i.test(name)) {
    return '麦克风可能被其他应用占用，已自动切换为文字模式。';
  }
  return '麦克风暂不可用，已自动切换为文字模式，你可以随时重试开启。';
}

/** True only when the underlying MediaStreamTrack is genuinely live and unmuted. */
export function isLocalTrackCapturing(track?: LocalAudioTrack | null): boolean {
  return Boolean(
    track &&
      !track.isMuted &&
      track.mediaStreamTrack &&
      track.mediaStreamTrack.enabled &&
      track.mediaStreamTrack.readyState === 'live',
  );
}

function normalizeAgentState(raw: string | undefined): AgentVoiceState | null {
  switch (raw) {
    case 'initializing':
    case 'listening':
    case 'thinking':
    case 'speaking':
      return raw;
    default:
      return null;
  }
}

function isAgentParticipant(participant: RemoteParticipant, expectedAgentIdentity: string | null): boolean {
  if (participant.attributes && 'lk.publish_on_behalf' in participant.attributes) {
    return false;
  }
  if (participant.kind === ParticipantKind.AGENT) {
    return true;
  }
  if (expectedAgentIdentity && participant.identity === expectedAgentIdentity) {
    return true;
  }
  return false;
}

/** Minimal Room contract used by VoiceAttempt so unit tests can inject deterministic mock rooms. */
export interface VoiceRoomLike {
  state: ConnectionState;
  canPlaybackAudio: boolean;
  localParticipant: {
    identity: string;
    audioTrackPublications: Map<string, { track?: LocalTrack; audioTrack?: LocalAudioTrack; trackSid?: string }>;
    getTrackPublication: (source: Track.Source) => { audioTrack?: LocalAudioTrack; track?: LocalTrack } | undefined;
    publishTrack: (track: LocalAudioTrack, options?: { source?: Track.Source }) => Promise<unknown>;
    unpublishTrack: (track: LocalAudioTrack) => Promise<unknown>;
    setMicrophoneEnabled: (enabled: boolean) => Promise<unknown>;
    sendText?: (text: string, options?: { topic?: string }) => Promise<unknown>;
  };
  remoteParticipants: Map<string, RemoteParticipant>;
  connect: (url: string, token: string) => Promise<void>;
  disconnect: (stopTracks?: boolean) => Promise<void>;
  startAudio: () => Promise<void>;
  getActiveDevice?: (kind: MediaDeviceKind) => string | undefined;
  switchActiveDevice?: (kind: MediaDeviceKind, deviceId: string) => Promise<boolean>;
  registerTextStreamHandler?: (
    topic: string,
    handler: (reader: TextStreamReader, participantInfo: { identity: string }) => void | Promise<void>,
  ) => void;
  unregisterTextStreamHandler?: (topic: string) => void;
  on: (event: RoomEvent, listener: (...args: any[]) => void) => unknown;
  off: (event: RoomEvent, listener: (...args: any[]) => void) => unknown;
}

export interface VoiceAudioContextLike {
  state: AudioContextState;
  resume: () => Promise<void>;
  close: () => Promise<void>;
}

export interface VoiceControllerDeps {
  api?: VoiceApiClient;
  createRoom?: (options?: RoomOptions) => VoiceRoomLike;
  createLocalAudioTrack?: (options?: {
    deviceId?: string;
    echoCancellation?: boolean;
    noiseSuppression?: boolean;
    autoGainControl?: boolean;
  }) => Promise<LocalAudioTrack>;
  createAudioContext?: () => VoiceAudioContextLike | null;
  listAudioInputs?: () => Promise<AudioInputDevice[]>;
  isSecureContext?: () => boolean;
  connectTimeoutMs?: number;
  agentJoinTimeoutMs?: number;
  recoveryTimeoutMs?: number;
}

function defaultCreateAudioContext(): VoiceAudioContextLike | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    return new AudioCtx();
  } catch {
    return null;
  }
}

async function defaultListAudioInputs(): Promise<AudioInputDevice[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((device) => device.kind === 'audioinput')
      .map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || (device.deviceId === 'default' ? '系统默认麦克风' : `麦克风 ${index + 1}`),
      }));
  } catch {
    return [];
  }
}

function defaultIsSecureContext(): boolean {
  return typeof window === 'undefined' || window.isSecureContext !== false;
}

function createInitialSnapshot(): VoiceSessionSnapshot {
  return {
    phase: 'idle',
    agentState: 'disconnected',
    voiceSessionId: null,
    roomName: null,
    profileId: null,
    error: null,
    microphoneCapturing: false,
    microphoneFailed: false,
    microphoneBusy: false,
    audioPlaybackBlocked: false,
    sendingText: false,
    interrupting: false,
    audioInputDevices: [],
    activeAudioInputId: 'default',
    transcript: [],
    toolActivities: [],
    notices: [],
    latestAvatarCue: null,
    remoteAudioTrack: null,
    remoteMediaStreamTrack: null,
    remoteVideoTrack: null,
    localAudioTrack: null,
    localMediaStreamTrack: null,
    attemptId: 0,
  };
}

/**
 * Single-owner LiveKit voice session controller backed by `useSyncExternalStore`.
 *
 * Design invariants:
 * - Each `start()` allocates one monotonically numbered `VoiceAttempt` that exclusively owns
 *   its backend `voiceSessionId`, LiveKit `Room`, `AudioContext`, local mic track, remote
 *   audio DOM elements, and AbortController.
 * - Stale async callbacks from a previous or cancelled attempt can never mutate the snapshot
 *   of a newer attempt.
 * - `mount()` is React StrictMode safe via microtask-deferred refcount teardown, and also
 *   registers a `pagehide` keepalive DELETE so closing the tab reclaims the backend room.
 * - `end()` is idempotent and always releases hardware mic tracks, disconnects the room,
 *   closes the AudioContext, and sends `DELETE /api/v1/voice/sessions/{id}`.
 *
 * @author kongweiguang
 */
export class VoiceSessionController {
  private readonly api: VoiceApiClient;
  private readonly createRoom: (options?: RoomOptions) => VoiceRoomLike;
  private readonly createLocalAudioTrackFn: NonNullable<VoiceControllerDeps['createLocalAudioTrack']>;
  private readonly createAudioContextFn: () => VoiceAudioContextLike | null;
  private readonly listAudioInputsFn: () => Promise<AudioInputDevice[]>;
  private readonly isSecureContextFn: () => boolean;
  private readonly connectTimeoutMs: number;
  private readonly agentJoinTimeoutMs: number;
  private readonly recoveryTimeoutMs: number;

  private readonly listeners = new Set<() => void>();
  private snapshot: VoiceSessionSnapshot = createInitialSnapshot();
  private attempt: VoiceAttempt | null = null;
  private serial = 0;
  private mounts = 0;
  private unloadBound = false;

  constructor(deps: VoiceControllerDeps = {}) {
    this.api = deps.api ?? voiceApi;
    this.createRoom = deps.createRoom ?? ((options) => new Room(options) as unknown as VoiceRoomLike);
    this.createLocalAudioTrackFn = deps.createLocalAudioTrack ?? createLocalAudioTrack;
    this.createAudioContextFn = deps.createAudioContext ?? defaultCreateAudioContext;
    this.listAudioInputsFn = deps.listAudioInputs ?? defaultListAudioInputs;
    this.isSecureContextFn = deps.isSecureContext ?? defaultIsSecureContext;
    this.connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.agentJoinTimeoutMs = deps.agentJoinTimeoutMs ?? DEFAULT_AGENT_JOIN_TIMEOUT_MS;
    this.recoveryTimeoutMs = deps.recoveryTimeoutMs ?? DEFAULT_RECOVERY_TIMEOUT_MS;
  }

  getSnapshot = (): VoiceSessionSnapshot => this.snapshot;

  /**
   * Returns the active attempt's single gesture-unlocked browser `AudioContext` so downstream
   * visualizers can reuse it instead of allocating separate contexts per track switch.
   */
  getAudioContext = (): AudioContext | null => {
    const ctx = this.attempt?.getAudioContext() ?? null;
    if (!ctx) return null;
    return typeof (ctx as AudioContext).createMediaStreamSource === 'function'
      ? (ctx as AudioContext)
      : null;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * StrictMode-safe mount lifecycle hook. A simulated unmount/remount within the same microtask
   * keeps the active call alive; a real unmount tears down the call and releases the backend room.
   */
  mount = (): (() => void) => {
    this.mounts += 1;
    this.bindUnloadHandlers();
    void this.refreshAudioDevices();
    return () => {
      this.mounts = Math.max(0, this.mounts - 1);
      queueMicrotask(() => {
        if (this.mounts === 0) {
          this.unbindUnloadHandlers();
          void this.end();
        }
      });
    };
  };

  /**
   * Starts an isolated LiveKit voice attempt.
   */
  start = async (
    withMicrophone = true,
    options: CreateVoiceSessionRequest = {},
  ): Promise<void> => {
    if (this.attempt) return;

    const attemptId = ++this.serial;
    const audioContext = this.createAudioContextFn();
    // Unlock audio context synchronously inside the user click turn whenever possible.
    if (audioContext) {
      void audioContext.resume().catch(() => undefined);
    }

    const attempt = new VoiceAttempt({
      id: attemptId,
      owner: this,
      api: this.api,
      createRoom: this.createRoom,
      createLocalAudioTrack: this.createLocalAudioTrackFn,
      createAudioContext: this.createAudioContextFn,
      listAudioInputs: this.listAudioInputsFn,
      isSecureContext: this.isSecureContextFn,
      audioContext,
      withMicrophone,
      options,
      connectTimeoutMs: this.connectTimeoutMs,
      agentJoinTimeoutMs: this.agentJoinTimeoutMs,
      recoveryTimeoutMs: this.recoveryTimeoutMs,
    });

    this.attempt = attempt;
    this.patch({
      phase: 'connecting',
      agentState: 'connecting',
      voiceSessionId: null,
      roomName: null,
      profileId: null,
      error: null,
      microphoneCapturing: false,
      microphoneFailed: false,
      microphoneBusy: false,
      audioPlaybackBlocked: false,
      sendingText: false,
      interrupting: false,
      toolActivities: [],
      notices: [],
      latestAvatarCue: null,
      remoteAudioTrack: null,
      remoteMediaStreamTrack: null,
      remoteVideoTrack: null,
      localAudioTrack: null,
      localMediaStreamTrack: null,
      attemptId,
    });

    await attempt.start();
  };

  cancel = (): Promise<void> => this.end();

  end = (): Promise<void> => {
    if (!this.attempt) return Promise.resolve();
    return this.attempt.close();
  };

  sendText = async (rawText: string): Promise<void> => {
    const text = rawText.trim();
    if (!text) return;
    if (!this.attempt || this.snapshot.phase !== 'active') {
      throw new Error('语音连接尚未就绪，暂时无法发送消息');
    }
    await this.attempt.sendText(text);
  };

  interrupt = async (): Promise<void> => {
    if (!this.attempt || (this.snapshot.phase !== 'active' && this.snapshot.phase !== 'recovering')) {
      return;
    }
    await this.attempt.interrupt();
  };

  toggleMic = async (): Promise<void> => {
    if (!this.attempt) return;
    await this.attempt.toggleMic();
  };

  switchMicDevice = async (deviceId: string): Promise<void> => {
    if (!this.attempt) return;
    await this.attempt.switchMicDevice(deviceId);
  };

  unlockAudio = async (): Promise<void> => {
    if (!this.attempt) return;
    await this.attempt.unlockAudio();
  };

  refreshAudioDevices = async (): Promise<void> => {
    const devices = await this.listAudioInputsFn();
    this.patch({ audioInputDevices: devices });
  };

  clearError = (): void => {
    this.patch({ error: null });
  };

  dismissNotice = (id: string): void => {
    this.patch({
      notices: this.snapshot.notices.filter((item) => item.id !== id),
    });
  };

  clearTranscript = (): void => {
    this.patch({ transcript: [] });
  };

  /** Internal helper called only by the currently active attempt. */
  patchFromAttempt(attempt: VoiceAttempt, change: Partial<VoiceSessionSnapshot>): void {
    if (this.attempt !== attempt) return;
    this.patch(change);
  }

  /** Internal helper for functional updates scoped strictly to the current attempt. */
  updateFromAttempt(
    attempt: VoiceAttempt,
    updater: (current: VoiceSessionSnapshot) => Partial<VoiceSessionSnapshot>,
  ): void {
    if (this.attempt !== attempt) return;
    this.patch(updater(this.snapshot));
  }

  /** Re-emits a fresh snapshot reference when `unlockAudio()` lazily creates an `AudioContext`. */
  notifyAudioContextChanged(attempt: VoiceAttempt): void {
    if (this.attempt !== attempt) return;
    this.snapshot = { ...this.snapshot };
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Releases ownership once attempt teardown finishes while preserving transcript & error for reading. */
  releaseAttempt(attempt: VoiceAttempt): void {
    if (this.attempt !== attempt) return;
    this.attempt = null;
    this.patch({
      phase: 'idle',
      agentState: this.snapshot.error ? 'error' : 'disconnected',
      voiceSessionId: null,
      roomName: null,
      microphoneCapturing: false,
      microphoneBusy: false,
      audioPlaybackBlocked: false,
      sendingText: false,
      interrupting: false,
      remoteAudioTrack: null,
      remoteMediaStreamTrack: null,
      remoteVideoTrack: null,
      localAudioTrack: null,
      localMediaStreamTrack: null,
    });
  }

  private patch(change: Partial<VoiceSessionSnapshot>): void {
    let changed = false;
    for (const [key, value] of Object.entries(change)) {
      if (!Object.is(this.snapshot[key as keyof VoiceSessionSnapshot], value)) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private handlePageHide = (): void => {
    this.attempt?.sendKeepaliveDelete();
  };

  private bindUnloadHandlers(): void {
    if (this.unloadBound || typeof window === 'undefined') return;
    this.unloadBound = true;
    // Rely solely on `pagehide` (not `beforeunload`) to preserve browser BFCache and avoid
    // terminating active sessions on cancelled navigations or file downloads.
    window.addEventListener('pagehide', this.handlePageHide);
  }

  private unbindUnloadHandlers(): void {
    if (!this.unloadBound || typeof window === 'undefined') return;
    this.unloadBound = false;
    window.removeEventListener('pagehide', this.handlePageHide);
  }
}

interface VoiceAttemptConfig {
  id: number;
  owner: VoiceSessionController;
  api: VoiceApiClient;
  createRoom: (options?: RoomOptions) => VoiceRoomLike;
  createLocalAudioTrack: NonNullable<VoiceControllerDeps['createLocalAudioTrack']>;
  createAudioContext: () => VoiceAudioContextLike | null;
  listAudioInputs: () => Promise<AudioInputDevice[]>;
  isSecureContext: () => boolean;
  audioContext: VoiceAudioContextLike | null;
  withMicrophone: boolean;
  options: CreateVoiceSessionRequest;
  connectTimeoutMs: number;
  agentJoinTimeoutMs: number;
  recoveryTimeoutMs: number;
}

class VoiceAttempt {
  readonly id: number;
  private readonly cfg: VoiceAttemptConfig;
  private readonly abortController = new AbortController();

  private audioContext: VoiceAudioContextLike | null;
  private room: VoiceRoomLike | null = null;
  private sessionInfo: CreateVoiceSessionResponse | null = null;
  private agentParticipant: RemoteParticipant | null = null;
  private localMicTrack: LocalAudioTrack | null = null;
  private readonly stoppedTracks = new Set<LocalTrack>();
  private readonly attachedAudioEls = new Map<RemoteAudioTrack, HTMLAudioElement>();
  private readonly localTrackIds = new Set<string>();
  private trackCleanupFn: (() => void) | null = null;

  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private agentWaitResolve: ((participant: RemoteParticipant) => void) | null = null;
  private agentWaitReject: ((error: Error) => void) | null = null;

  private roomConnected = false;
  private active = false;
  private micOpInFlight = false;
  private interruptSeq = 0;
  private deleteSent = false;
  private closePromise: Promise<void> | null = null;
  private listenersBound = false;

  constructor(cfg: VoiceAttemptConfig) {
    this.id = cfg.id;
    this.cfg = cfg;
    this.audioContext = cfg.audioContext;
  }

  getAudioContext(): VoiceAudioContextLike | null {
    return this.audioContext;
  }

  async start(): Promise<void> {
    const signal = this.abortController.signal;

    this.connectTimer = setTimeout(() => {
      if (!this.active && !signal.aborted) {
        this.fail('连接语音服务超时，请检查 LiveKit 与语音引擎状态后重试。');
      }
    }, this.cfg.connectTimeoutMs);

    try {
      const session = await this.cfg.api.createSession(this.cfg.options, signal);
      this.sessionInfo = session;
      if (signal.aborted) {
        this.deleteRemoteSession(false);
        return;
      }

      this.cfg.owner.patchFromAttempt(this, {
        voiceSessionId: session.voiceSessionId,
        roomName: session.roomName,
        profileId: session.profileId,
      });

      const room = this.cfg.createRoom({
        adaptiveStream: true,
        dynacast: true,
      });
      this.room = room;
      this.bindRoomEvents(room);

      await this.raceWithAbort(room.connect(session.serverUrl, session.participantToken), signal);
      if (signal.aborted) return;
      this.roomConnected = true;

      this.cfg.owner.patchFromAttempt(this, {
        audioPlaybackBlocked: room.canPlaybackAudio === false,
      });

      // Scan participants & tracks that might already exist in the room immediately after connect.
      this.syncExistingRoomState(room);

      if (this.cfg.withMicrophone) {
        await this.tryPublishInitialMicrophone(room, signal);
        if (signal.aborted) return;
      }

      // Refresh audio input labels once permissions (if requested) are granted.
      void this.refreshDevices(room);

      // Wait for agent participant to enter the room.
      const agent = await this.waitForAgent(room, signal);
      if (signal.aborted) return;

      this.agentParticipant = agent;
      const initialAgentState =
        normalizeAgentState(agent.attributes?.['lk.agent.state']) ?? 'listening';

      this.clearConnectTimer();
      this.active = true;
      this.cfg.owner.patchFromAttempt(this, {
        phase: 'active',
        agentState: initialAgentState,
      });
    } catch (error) {
      if (signal.aborted) return;
      const message =
        error instanceof Error && error.message
          ? error.message
          : '无法建立数字人语音连接，请稍后重试。';
      this.fail(message);
    }
  }

  /**
   * Sends a user text turn over `lk.chat` (falling back to `POST /say`). Inserts the optimistic
   * chat bubble before awaiting network delivery so fast server echoes deduplicate in place
   * without misordering, and rolls back the optimistic bubble if both transports fail.
   */
  async sendText(text: string): Promise<void> {
    if (this.abortController.signal.aborted || !this.active || !this.room || !this.sessionInfo) {
      throw new Error('语音连接尚未就绪');
    }

    const segmentId = createId('chat');
    const nowMs = Date.now();

    this.cfg.owner.updateFromAttempt(this, (current) => ({
      sendingText: true,
      transcript: mergeTranscriptEntry(current.transcript, {
        segmentId,
        role: 'user',
        text,
        mode: 'replace',
        isFinal: true,
        timestampMs: nowMs,
        arrivedAtMs: nowMs,
        participantIdentity: this.sessionInfo?.participantIdentity,
        source: 'chat',
      }),
    }));

    try {
      let delivered = false;
      if (typeof this.room.localParticipant.sendText === 'function') {
        try {
          await this.room.localParticipant.sendText(text, { topic: 'lk.chat' });
          delivered = true;
        } catch {
          delivered = false;
        }
      }

      if (!delivered) {
        await this.cfg.api.say(
          this.sessionInfo.voiceSessionId,
          { text, mode: 'chat' },
          this.abortController.signal,
        );
      }
    } catch (error) {
      if (!this.abortController.signal.aborted) {
        this.cfg.owner.updateFromAttempt(this, (current) => ({
          transcript: removeTranscriptSegment(current.transcript, segmentId),
        }));
      }
      throw error;
    } finally {
      this.cfg.owner.patchFromAttempt(this, { sendingText: false });
    }
  }

  /**
   * Triggers barge-in interruption. Mutes all locally attached remote audio elements synchronously
   * for 0ms perceived silence and tracks a sequence number so overlapping calls never unmute early.
   */
  async interrupt(): Promise<void> {
    if (this.abortController.signal.aborted || !this.sessionInfo) return;
    const seq = ++this.interruptSeq;
    for (const el of this.attachedAudioEls.values()) {
      el.muted = true;
    }
    this.cfg.owner.patchFromAttempt(this, { interrupting: true });
    try {
      await this.cfg.api.interruptSession(
        this.sessionInfo.voiceSessionId,
        this.abortController.signal,
      );
    } catch (error) {
      if (!this.abortController.signal.aborted) {
        this.pushNotice(
          'warning',
          '打断请求未完成',
          error instanceof Error ? error.message : '请稍后再试',
        );
      }
    } finally {
      if (this.interruptSeq === seq) {
        for (const el of this.attachedAudioEls.values()) {
          el.muted = false;
        }
        this.cfg.owner.patchFromAttempt(this, { interrupting: false });
      }
    }
  }

  async toggleMic(): Promise<void> {
    if (
      this.abortController.signal.aborted ||
      !this.room ||
      this.room.state !== ConnectionState.Connected ||
      this.micOpInFlight
    ) {
      return;
    }

    if (!this.cfg.isSecureContext()) {
      this.cfg.owner.patchFromAttempt(this, { microphoneFailed: true });
      this.pushNotice(
        'warning',
        '当前环境不支持麦克风采集',
        '浏览器仅在 HTTPS 或 localhost 安全上下文允许麦克风权限，请继续使用文字输入。',
      );
      return;
    }

    this.micOpInFlight = true;
    this.cfg.owner.patchFromAttempt(this, { microphoneBusy: true });

    try {
      const current = this.getPublishedMicTrack(this.room);
      if (current && current.mediaStreamTrack?.readyState === 'live') {
        const nextEnabled = !isLocalTrackCapturing(current);
        await this.room.localParticipant.setMicrophoneEnabled(nextEnabled);
        this.syncMicCaptureState(this.room);
      } else {
        await this.cleanupEndedMicTrack(this.room);
        if (this.abortController.signal.aborted || this.room.state !== ConnectionState.Connected) {
          return;
        }
        const preferredDevice =
          this.room.getActiveDevice?.('audioinput') ||
          this.cfg.owner.getSnapshot().activeAudioInputId ||
          undefined;
        const trackPromise = this.cfg.createLocalAudioTrack({
          deviceId: preferredDevice && preferredDevice !== 'default' ? preferredDevice : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        });
        void trackPromise.then(
          (lateTrack) => {
            if (this.abortController.signal.aborted || this.room?.state !== ConnectionState.Connected) {
              this.stopLocalTrack(lateTrack);
            }
          },
          () => undefined,
        );
        const track = await this.raceWithAbort(trackPromise, this.abortController.signal);
        if (this.abortController.signal.aborted || this.room.state !== ConnectionState.Connected) {
          this.stopLocalTrack(track);
          return;
        }
        try {
          this.localMicTrack = track;
          await this.raceWithAbort(
            this.room.localParticipant.publishTrack(track, { source: Track.Source.Microphone }),
            this.abortController.signal,
          );
          if (this.abortController.signal.aborted || this.room.state !== ConnectionState.Connected) {
            this.stopLocalTrack(track);
            if (this.localMicTrack === track) this.localMicTrack = null;
            return;
          }
          this.bindLocalTrackListeners(track);
          this.cfg.owner.patchFromAttempt(this, { microphoneFailed: false });
          this.syncMicCaptureState(this.room);
          void this.refreshDevices(this.room);
        } catch (publishError) {
          this.stopLocalTrack(track);
          if (this.localMicTrack === track) {
            this.localMicTrack = null;
          }
          throw publishError;
        }
      }
    } catch (error) {
      if (!this.abortController.signal.aborted) {
        this.cfg.owner.patchFromAttempt(this, { microphoneFailed: true });
        this.pushNotice('warning', '麦克风切换失败', formatMicrophoneError(error));
        if (this.room) {
          await this.cleanupEndedMicTrack(this.room);
          this.syncMicCaptureState(this.room);
        }
      }
    } finally {
      this.micOpInFlight = false;
      this.cfg.owner.patchFromAttempt(this, { microphoneBusy: false });
    }
  }

  async switchMicDevice(deviceId: string): Promise<void> {
    if (
      this.abortController.signal.aborted ||
      !this.room ||
      this.room.state !== ConnectionState.Connected ||
      this.micOpInFlight
    ) {
      return;
    }

    this.micOpInFlight = true;
    this.cfg.owner.patchFromAttempt(this, { microphoneBusy: true });
    const previousDeviceId =
      this.room.getActiveDevice?.('audioinput') ||
      this.cfg.owner.getSnapshot().activeAudioInputId ||
      'default';

    try {
      if (typeof this.room.switchActiveDevice === 'function') {
        const switched = await this.room.switchActiveDevice('audioinput', deviceId);
        if (!switched) {
          throw new Error('未能切换到所选麦克风');
        }
      }
      this.cfg.owner.patchFromAttempt(this, {
        activeAudioInputId: deviceId,
        microphoneFailed: false,
      });
      this.syncMicCaptureState(this.room);
    } catch (error) {
      if (this.room && typeof this.room.switchActiveDevice === 'function') {
        try {
          await this.room.switchActiveDevice('audioinput', previousDeviceId);
        } catch {
          // Best-effort rollback if previous device is no longer connected.
        }
      }
      if (!this.abortController.signal.aborted) {
        this.pushNotice('warning', '麦克风设备切换失败', formatMicrophoneError(error));
      }
    } finally {
      this.micOpInFlight = false;
      this.cfg.owner.patchFromAttempt(this, { microphoneBusy: false });
    }
  }

  async unlockAudio(): Promise<void> {
    if (this.abortController.signal.aborted || !this.room) return;
    try {
      let createdContext = false;
      if (!this.audioContext || this.audioContext.state === 'closed') {
        this.audioContext = this.cfg.createAudioContext();
        createdContext = Boolean(this.audioContext);
      }
      if (this.audioContext && this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }
      if (createdContext) {
        this.cfg.owner.notifyAudioContextChanged(this);
      }
      await this.room.startAudio();
      for (const el of this.attachedAudioEls.values()) {
        await el.play().catch(() => undefined);
      }
      this.cfg.owner.patchFromAttempt(this, {
        audioPlaybackBlocked: this.room.canPlaybackAudio === false,
      });
    } catch {
      this.cfg.owner.patchFromAttempt(this, { audioPlaybackBlocked: true });
    }
  }

  /** Sends a best-effort keepalive DELETE when the browser tab is closing. */
  sendKeepaliveDelete(): void {
    if (this.deleteSent || !this.sessionInfo) return;
    this.deleteSent = true;
    void this.cfg.api.deleteSession(this.sessionInfo.voiceSessionId, { keepalive: true });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;

    this.abortController.abort();
    this.clearConnectTimer();
    this.clearRecoveryTimer();
    if (this.agentWaitReject) {
      this.agentWaitReject(new DOMException('连接已取消', 'AbortError'));
      this.agentWaitResolve = null;
      this.agentWaitReject = null;
    }

    this.active = false;
    this.stopAllLocalTracks();
    this.detachAllRemoteAudio();

    this.cfg.owner.patchFromAttempt(this, {
      phase: 'ending',
      microphoneCapturing: false,
      microphoneBusy: false,
    });

    this.closePromise = this.releaseResources();
    return this.closePromise;
  }

  private async releaseResources(): Promise<void> {
    try {
      if (this.room) {
        this.unbindRoomEvents(this.room);
        await this.room.disconnect(true).catch(() => undefined);
      }
    } finally {
      this.roomConnected = false;
      this.stopAllLocalTracks();
      this.detachAllRemoteAudio();
      if (this.audioContext && this.audioContext.state !== 'closed') {
        await this.audioContext.close().catch(() => undefined);
      }
      this.audioContext = null;
      await this.deleteRemoteSession(false);
      this.cfg.owner.releaseAttempt(this);
    }
  }

  private async deleteRemoteSession(keepalive: boolean): Promise<void> {
    if (this.deleteSent || !this.sessionInfo) return;
    this.deleteSent = true;
    await this.cfg.api
      .deleteSession(this.sessionInfo.voiceSessionId, { keepalive })
      .catch(() => undefined);
  }

  private fail(message: string): void {
    if (this.abortController.signal.aborted) return;
    this.cfg.owner.patchFromAttempt(this, {
      error: message,
      agentState: 'error',
    });
    void this.close();
  }

  private pushNotice(kind: VoiceNotice['kind'], title: string, message: string): void {
    if (this.abortController.signal.aborted) return;
    const notice: VoiceNotice = {
      id: createId('notice'),
      kind,
      title,
      message,
      timestampMs: Date.now(),
    };
    this.cfg.owner.updateFromAttempt(this, (current) => ({
      notices: [...current.notices, notice].slice(-MAX_NOTICES),
    }));
  }

  private async tryPublishInitialMicrophone(room: VoiceRoomLike, signal: AbortSignal): Promise<void> {
    if (!this.cfg.isSecureContext()) {
      this.cfg.owner.patchFromAttempt(this, { microphoneFailed: true });
      this.pushNotice(
        'warning',
        '已自动降级为文字连接',
        '当前页面非 HTTPS/localhost 安全上下文，浏览器不允许访问麦克风；你仍可实时聆听回复并打字交流。',
      );
      return;
    }

    try {
      const trackPromise = this.cfg.createLocalAudioTrack({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
      // Attach abort cleanup directly to the underlying promise so a late-granted mic permission
      // after cancel or timeout immediately releases the hardware capture device.
      void trackPromise.then(
        (lateTrack) => {
          if (signal.aborted) {
            this.stopLocalTrack(lateTrack);
          }
        },
        () => undefined,
      );

      const track = await this.raceWithAbort(trackPromise, signal);
      if (signal.aborted) {
        this.stopLocalTrack(track);
        return;
      }

      this.localMicTrack = track;
      try {
        await this.raceWithAbort(
          room.localParticipant.publishTrack(track, { source: Track.Source.Microphone }),
          signal,
        );
      } catch (publishError) {
        this.stopLocalTrack(track);
        if (this.localMicTrack === track) {
          this.localMicTrack = null;
        }
        throw publishError;
      }

      if (signal.aborted) {
        this.stopLocalTrack(track);
        if (this.localMicTrack === track) {
          this.localMicTrack = null;
        }
        return;
      }
      this.bindLocalTrackListeners(track);
      this.syncMicCaptureState(room);
    } catch (error) {
      if (signal.aborted) return;
      // Graceful fallback: microphone denial or publish failure must NOT kill the voice session.
      this.cfg.owner.patchFromAttempt(this, {
        microphoneFailed: true,
        microphoneCapturing: false,
        localAudioTrack: null,
        localMediaStreamTrack: null,
      });
      this.pushNotice('warning', '已自动切换为文字模式', formatMicrophoneError(error));
    }
  }

  private waitForAgent(room: VoiceRoomLike, signal: AbortSignal): Promise<RemoteParticipant> {
    const existing = this.findAgentParticipant(room);
    if (existing) return Promise.resolve(existing);

    return new Promise<RemoteParticipant>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('等待数字人智能体加入房间超时，请检查后端语音服务日志后重试。'));
      }, this.cfg.agentJoinTimeoutMs);

      const onAbort = () => {
        cleanup();
        reject(new DOMException('连接已取消', 'AbortError'));
      };

      const cleanup = () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        this.agentWaitResolve = null;
        this.agentWaitReject = null;
      };

      this.agentWaitResolve = (participant) => {
        cleanup();
        resolve(participant);
      };
      this.agentWaitReject = (error) => {
        cleanup();
        reject(error);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private findAgentParticipant(room: VoiceRoomLike): RemoteParticipant | null {
    const expectedIdentity = this.sessionInfo?.agentIdentity ?? null;
    for (const participant of room.remoteParticipants.values()) {
      if (isAgentParticipant(participant, expectedIdentity)) {
        return participant;
      }
    }
    return null;
  }

  /**
   * Synchronizes already-present remote participants immediately after `room.connect()`.
   * Scans both the primary agent and any delegate avatar workers carrying
   * `lk.publish_on_behalf = <agentIdentity>` (as well as other remote publishers once the
   * agent is present) so video/audio tracks published before browser join are never missed.
   */
  private syncExistingRoomState(room: VoiceRoomLike): void {
    const agent = this.findAgentParticipant(room);
    const expectedAgentIdentity = agent?.identity ?? this.sessionInfo?.agentIdentity ?? null;

    if (agent) {
      this.agentParticipant = agent;
      const state = normalizeAgentState(agent.attributes?.['lk.agent.state']);
      if (state) {
        this.cfg.owner.patchFromAttempt(this, { agentState: state });
      }
      this.syncParticipantTracks(agent);
    }

    for (const participant of room.remoteParticipants.values()) {
      if (participant === agent) continue;
      const publishOnBehalf = participant.attributes?.['lk.publish_on_behalf'];
      const isAgentDelegate = Boolean(
        publishOnBehalf && (!expectedAgentIdentity || publishOnBehalf === expectedAgentIdentity),
      );
      if (isAgentDelegate || agent) {
        this.syncParticipantTracks(participant);
      }
    }
  }

  private syncParticipantTracks(participant: RemoteParticipant): void {
    if (!participant.trackPublications) return;
    for (const pub of participant.trackPublications.values()) {
      if (pub.track) {
        this.handleTrackSubscribed(
          pub.track as RemoteTrack,
          pub as RemoteTrackPublication,
          participant,
        );
      }
    }
  }

  private bindRoomEvents(room: VoiceRoomLike): void {
    if (this.listenersBound) return;
    this.listenersBound = true;

    room.on(RoomEvent.ParticipantConnected, this.handleParticipantConnected);
    room.on(RoomEvent.ParticipantDisconnected, this.handleParticipantDisconnected);
    room.on(RoomEvent.ParticipantAttributesChanged, this.handleParticipantAttributesChanged);
    room.on(RoomEvent.TrackSubscribed, this.handleTrackSubscribed);
    room.on(RoomEvent.TrackUnsubscribed, this.handleTrackUnsubscribed);
    room.on(RoomEvent.DataReceived, this.handleDataReceived);
    room.on(RoomEvent.AudioPlaybackStatusChanged, this.handleAudioPlaybackStatusChanged);
    room.on(RoomEvent.ConnectionStateChanged, this.handleConnectionStateChanged);
    room.on(RoomEvent.Disconnected, this.handleRoomDisconnected);
    room.on(RoomEvent.LocalTrackPublished, this.handleLocalTrackChanged);
    room.on(RoomEvent.LocalTrackUnpublished, this.handleLocalTrackUnpublished);
    room.on(RoomEvent.TrackMuted, this.handleTrackMuteChanged);
    room.on(RoomEvent.TrackUnmuted, this.handleTrackMuteChanged);
    room.on(RoomEvent.MediaDevicesChanged, this.handleDevicesChanged);
    room.on(RoomEvent.ActiveDeviceChanged, this.handleActiveDeviceChanged);
    room.on(RoomEvent.TranscriptionReceived, this.handleLegacyTranscription);

    if (typeof room.registerTextStreamHandler === 'function') {
      try {
        room.registerTextStreamHandler('lk.transcription', this.handleTranscriptionStream);
      } catch {
        // Ignore if already registered on a test double.
      }
    }
  }

  private unbindRoomEvents(room: VoiceRoomLike): void {
    if (!this.listenersBound) return;
    this.listenersBound = false;

    room.off(RoomEvent.ParticipantConnected, this.handleParticipantConnected);
    room.off(RoomEvent.ParticipantDisconnected, this.handleParticipantDisconnected);
    room.off(RoomEvent.ParticipantAttributesChanged, this.handleParticipantAttributesChanged);
    room.off(RoomEvent.TrackSubscribed, this.handleTrackSubscribed);
    room.off(RoomEvent.TrackUnsubscribed, this.handleTrackUnsubscribed);
    room.off(RoomEvent.DataReceived, this.handleDataReceived);
    room.off(RoomEvent.AudioPlaybackStatusChanged, this.handleAudioPlaybackStatusChanged);
    room.off(RoomEvent.ConnectionStateChanged, this.handleConnectionStateChanged);
    room.off(RoomEvent.Disconnected, this.handleRoomDisconnected);
    room.off(RoomEvent.LocalTrackPublished, this.handleLocalTrackChanged);
    room.off(RoomEvent.LocalTrackUnpublished, this.handleLocalTrackUnpublished);
    room.off(RoomEvent.TrackMuted, this.handleTrackMuteChanged);
    room.off(RoomEvent.TrackUnmuted, this.handleTrackMuteChanged);
    room.off(RoomEvent.MediaDevicesChanged, this.handleDevicesChanged);
    room.off(RoomEvent.ActiveDeviceChanged, this.handleActiveDeviceChanged);
    room.off(RoomEvent.TranscriptionReceived, this.handleLegacyTranscription);

    if (typeof room.unregisterTextStreamHandler === 'function') {
      try {
        room.unregisterTextStreamHandler('lk.transcription');
      } catch {
        // Ignore cleanup errors on already-disconnected rooms.
      }
    }
  }

  private handleParticipantConnected = (participant: RemoteParticipant): void => {
    if (this.abortController.signal.aborted) return;
    if (!isAgentParticipant(participant, this.sessionInfo?.agentIdentity ?? null)) return;

    this.agentParticipant = participant;
    const state = normalizeAgentState(participant.attributes?.['lk.agent.state']);
    if (this.agentWaitResolve) {
      this.agentWaitResolve(participant);
    } else if (this.active) {
      this.clearRecoveryTimer();
      this.cfg.owner.patchFromAttempt(this, {
        phase: 'active',
        agentState: state ?? 'listening',
      });
    }
  };

  private handleParticipantDisconnected = (participant: RemoteParticipant): void => {
    if (this.abortController.signal.aborted) return;
    // Safety net: if an avatar worker drops abruptly without emitting TrackUnsubscribed first,
    // clear its video track so the stage degrades cleanly back to Aura/Bar.
    const currentVideo = this.cfg.owner.getSnapshot().remoteVideoTrack;
    if (currentVideo && participant.trackPublications) {
      for (const pub of participant.trackPublications.values()) {
        if (pub.track === currentVideo) {
          this.cfg.owner.patchFromAttempt(this, { remoteVideoTrack: null });
          break;
        }
      }
    }
    if (this.agentParticipant && participant.identity === this.agentParticipant.identity) {
      this.agentParticipant = null;
      if (this.active) {
        this.enterRecovering('数字人智能体暂时离线，正在尝试恢复连接…');
      }
    }
  };

  private handleParticipantAttributesChanged = (
    changedAttributes: Record<string, string>,
    participant: Participant,
  ): void => {
    if (this.abortController.signal.aborted) return;
    const nextState = normalizeAgentState(
      changedAttributes['lk.agent.state'] ?? participant.attributes?.['lk.agent.state'],
    );
    if (!nextState) return;
    const remote = participant as RemoteParticipant;
    if (
      this.agentParticipant?.identity === participant.identity ||
      isAgentParticipant(remote, this.sessionInfo?.agentIdentity ?? null)
    ) {
      this.agentParticipant = remote;
      this.cfg.owner.patchFromAttempt(this, { agentState: nextState });
    }
  };

  private handleTrackSubscribed = (
    track: RemoteTrack,
    _publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): void => {
    if (this.abortController.signal.aborted) return;
    if (track.kind === Track.Kind.Audio) {
      const audioTrack = track as RemoteAudioTrack;
      this.attachRemoteAudioTrack(audioTrack);
      this.syncRemoteAudioTrack(audioTrack);
    } else if (track.kind === Track.Kind.Video) {
      const videoTrack = track as RemoteVideoTrack;
      this.cfg.owner.patchFromAttempt(this, { remoteVideoTrack: videoTrack });
    }
    if (
      !this.agentParticipant &&
      isAgentParticipant(participant, this.sessionInfo?.agentIdentity ?? null)
    ) {
      this.agentParticipant = participant;
      this.agentWaitResolve?.(participant);
    }
  };

  private handleTrackUnsubscribed = (track: RemoteTrack): void => {
    if (track.kind === Track.Kind.Audio) {
      const audioTrack = track as RemoteAudioTrack;
      this.detachRemoteAudioTrack(audioTrack);
      if (this.cfg.owner.getSnapshot().remoteAudioTrack === audioTrack) {
        this.syncRemoteAudioTrack(null);
      }
    } else if (track.kind === Track.Kind.Video) {
      const videoTrack = track as RemoteVideoTrack;
      if (this.cfg.owner.getSnapshot().remoteVideoTrack === videoTrack) {
        this.cfg.owner.patchFromAttempt(this, { remoteVideoTrack: null });
      }
    }
  };

  /** Keeps both the LiveKit wrapper and raw `MediaStreamTrack` synchronized in the snapshot. */
  private syncRemoteAudioTrack(remoteAudio: RemoteAudioTrack | null): void {
    this.cfg.owner.patchFromAttempt(this, {
      remoteAudioTrack: remoteAudio,
      remoteMediaStreamTrack: remoteAudio?.mediaStreamTrack ?? null,
    });
  }

  private attachRemoteAudioTrack(track: RemoteAudioTrack): void {
    if (typeof document === 'undefined' || this.attachedAudioEls.has(track)) return;
    try {
      const audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      audioEl.setAttribute('playsinline', 'true');
      audioEl.setAttribute('data-ja-voice-audio', 'true');
      audioEl.style.display = 'none';
      document.body.appendChild(audioEl);
      track.attach(audioEl);
      this.attachedAudioEls.set(track, audioEl);
      const playPromise = audioEl.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err: unknown) => {
          const name = err instanceof Error ? err.name : '';
          if (name === 'NotAllowedError' || this.room?.canPlaybackAudio === false) {
            this.cfg.owner.patchFromAttempt(this, { audioPlaybackBlocked: true });
          }
        });
      }
    } catch {
      // Non-DOM test environment or detached track: ignore element attachment.
    }
  }

  private detachRemoteAudioTrack(track: RemoteAudioTrack): void {
    const audioEl = this.attachedAudioEls.get(track);
    if (!audioEl) return;
    this.attachedAudioEls.delete(track);
    try {
      track.detach(audioEl);
    } catch {
      // Ignore already detached tracks.
    }
    try {
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
    } catch {
      // Ignore DOM teardown errors.
    }
  }

  private detachAllRemoteAudio(): void {
    for (const track of Array.from(this.attachedAudioEls.keys())) {
      this.detachRemoteAudioTrack(track);
    }
  }

  private handleDataReceived = (
    payload: Uint8Array,
    _participant?: RemoteParticipant,
    _kind?: unknown,
    topic?: string,
  ): void => {
    if (this.abortController.signal.aborted) return;
    if (topic !== 'ja.voice.event') return;

    const event = parseJaVoiceEvent(payload);
    if (!event) return;

    if (event.type === 'tool.start' || event.type === 'tool.end') {
      this.cfg.owner.updateFromAttempt(this, (current) => ({
        toolActivities: applyVoiceEventToToolActivities(current.toolActivities, event),
      }));
    } else if (event.type === 'avatar.cue' && event.cue) {
      this.cfg.owner.patchFromAttempt(this, { latestAvatarCue: event.cue });
    } else if (event.type === 'run.suspended') {
      this.pushNotice(
        'suspended',
        '需要人工确认的操作已暂停',
        event.summary ?? '该操作需要审批或补充输入，请前往文本模式处理或换个问题继续语音交流。',
      );
    } else if (event.type === 'run.error') {
      this.pushNotice(
        'error',
        '本轮回答出现异常',
        event.summary ?? '智能体处理本轮请求时遇到错误，你可以重新提问。',
      );
    }
  };

  private handleTranscriptionStream = async (
    reader: TextStreamReader,
    participantInfo: { identity: string },
  ): Promise<void> => {
    if (this.abortController.signal.aborted) return;

    const info = reader.info;
    const attributes = info.attributes ?? {};
    const segmentId = attributes['lk.segment_id'] || info.id || createId('seg');
    const transcribedTrackId = attributes['lk.transcribed_track_id'];
    const initialFinal = parseTranscriptionFinal(attributes);
    const timestampMs =
      typeof info.timestamp === 'number' && info.timestamp > 0 ? info.timestamp : Date.now();

    const role = inferTranscriptRole({
      participantIdentity: participantInfo.identity,
      localParticipantIdentity:
        this.room?.localParticipant.identity ?? this.sessionInfo?.participantIdentity,
      agentIdentity: this.sessionInfo?.agentIdentity ?? this.agentParticipant?.identity ?? null,
      attributes,
      localTrackIds: this.localTrackIds,
    });

    try {
      // Accumulate within this single TextStreamReader and replace by segmentId so:
      // - Assistant delta streams (one stream per segmentId) stream smoothly token-by-token, and
      // - User interim/final snapshot streams (multiple sendText calls sharing one segmentId)
      //   replace prior interim text cleanly instead of duplicating prefixes.
      let streamText = '';
      for await (const chunk of reader) {
        if (this.abortController.signal.aborted) break;
        if (!chunk) continue;
        streamText += chunk;
        const chunkFinal = parseTranscriptionFinal(reader.info.attributes) || initialFinal;
        this.cfg.owner.updateFromAttempt(this, (current) => ({
          transcript: mergeTranscriptEntry(current.transcript, {
            segmentId,
            role,
            text: streamText,
            mode: 'replace',
            isFinal: chunkFinal,
            timestampMs,
            arrivedAtMs: Date.now(),
            participantIdentity: participantInfo.identity,
            transcribedTrackId,
            source: 'transcription',
          }),
        }));
      }
      if (!this.abortController.signal.aborted) {
        const finalOnClose =
          parseTranscriptionFinal(reader.info.attributes) || initialFinal || role === 'assistant';
        if (finalOnClose) {
          this.cfg.owner.updateFromAttempt(this, (current) => ({
            transcript: finalizeTranscriptSegment(current.transcript, segmentId),
          }));
        }
      }
    } catch {
      // Stream cancelled during barge-in or disconnect; keep text already received.
      if (!this.abortController.signal.aborted) {
        this.cfg.owner.updateFromAttempt(this, (current) => ({
          transcript: finalizeTranscriptSegment(current.transcript, segmentId),
        }));
      }
    }
  };

  private handleLegacyTranscription = (
    segments: TranscriptionSegment[],
    participant?: Participant,
  ): void => {
    if (this.abortController.signal.aborted || !Array.isArray(segments) || segments.length === 0) {
      return;
    }
    const role = inferTranscriptRole({
      participantIdentity: participant?.identity,
      localParticipantIdentity:
        this.room?.localParticipant.identity ?? this.sessionInfo?.participantIdentity,
      agentIdentity: this.sessionInfo?.agentIdentity ?? this.agentParticipant?.identity ?? null,
      localTrackIds: this.localTrackIds,
    });

    this.cfg.owner.updateFromAttempt(this, (current) => {
      let next = current.transcript;
      for (const seg of segments) {
        next = mergeTranscriptEntry(next, {
          segmentId: seg.id,
          role,
          text: seg.text,
          mode: 'replace',
          isFinal: Boolean(seg.final),
          timestampMs: seg.firstReceivedTime || Date.now(),
          arrivedAtMs: Date.now(),
          participantIdentity: participant?.identity,
          source: 'transcription',
        });
      }
      return { transcript: next };
    });
  };

  private handleAudioPlaybackStatusChanged = (): void => {
    if (this.abortController.signal.aborted || !this.room) return;
    this.cfg.owner.patchFromAttempt(this, {
      audioPlaybackBlocked: this.room.canPlaybackAudio === false,
    });
  };

  private handleConnectionStateChanged = (state: ConnectionState): void => {
    if (this.abortController.signal.aborted) return;
    if (!this.active) {
      if (this.roomConnected && state === ConnectionState.Disconnected) {
        const message = '语音房间在建立连接过程中意外断开，请重新连接。';
        this.agentWaitReject?.(new Error(message));
        this.fail(message);
      }
      return;
    }

    if (state === ConnectionState.Connected) {
      this.clearRecoveryTimer();
      this.cfg.owner.patchFromAttempt(this, { phase: 'active' });
    } else if (
      state === ConnectionState.Reconnecting ||
      state === ConnectionState.SignalReconnecting
    ) {
      this.enterRecovering('网络连接波动，正在尝试恢复语音通话…');
    } else if (state === ConnectionState.Disconnected) {
      this.fail('语音连接已断开，请重新连接。');
    }
  };

  private handleRoomDisconnected = (): void => {
    if (this.abortController.signal.aborted) return;
    if (this.active) {
      this.fail('语音通话已断开，可以随时重新连接。');
    } else if (this.roomConnected) {
      const message = '语音房间在建立连接过程中意外断开，请重新连接。';
      this.agentWaitReject?.(new Error(message));
      this.fail(message);
    }
  };

  private enterRecovering(timeoutMessage: string): void {
    this.cfg.owner.patchFromAttempt(this, { phase: 'recovering' });
    if (this.recoveryTimer) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (this.abortController.signal.aborted) return;
      if (this.room?.state === ConnectionState.Connected && this.agentParticipant) {
        this.cfg.owner.patchFromAttempt(this, { phase: 'active' });
        return;
      }
      this.fail(timeoutMessage);
    }, this.cfg.recoveryTimeoutMs);
  }

  private handleLocalTrackChanged = (): void => {
    if (this.abortController.signal.aborted || !this.room) return;
    this.syncMicCaptureState(this.room);
  };

  private handleLocalTrackUnpublished = (
    publication?: { track?: LocalTrack; audioTrack?: LocalAudioTrack },
  ): void => {
    if (this.abortController.signal.aborted || !this.room) return;
    const unpublishedTrack = publication?.audioTrack ?? publication?.track;
    if (
      this.localMicTrack &&
      (!unpublishedTrack || unpublishedTrack === this.localMicTrack) &&
      !this.room.localParticipant.getTrackPublication(Track.Source.Microphone)
    ) {
      this.localMicTrack = null;
    }
    this.syncMicCaptureState(this.room);
  };

  private handleTrackMuteChanged = (): void => {
    if (this.abortController.signal.aborted || !this.room) return;
    this.syncMicCaptureState(this.room);
  };

  private handleDevicesChanged = (): void => {
    if (this.abortController.signal.aborted || !this.room) return;
    void this.refreshDevices(this.room);
  };

  private handleActiveDeviceChanged = (kind: MediaDeviceKind, deviceId: string): void => {
    if (this.abortController.signal.aborted || kind !== 'audioinput') return;
    this.cfg.owner.patchFromAttempt(this, { activeAudioInputId: deviceId || 'default' });
  };

  private async refreshDevices(room: VoiceRoomLike): Promise<void> {
    const devices = await this.cfg.listAudioInputs();
    if (this.abortController.signal.aborted) return;
    const active = room.getActiveDevice?.('audioinput') || 'default';
    this.cfg.owner.patchFromAttempt(this, {
      audioInputDevices: devices,
      activeAudioInputId: active,
    });
  }

  private getPublishedMicTrack(room: VoiceRoomLike): LocalAudioTrack | undefined {
    const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    return pub?.audioTrack ?? this.localMicTrack ?? undefined;
  }

  private syncMicCaptureState(room: VoiceRoomLike): void {
    this.localTrackIds.clear();
    room.localParticipant.audioTrackPublications.forEach((pub) => {
      if (pub.trackSid) this.localTrackIds.add(pub.trackSid);
    });
    const track = this.getPublishedMicTrack(room) ?? null;
    if (track) {
      this.localMicTrack = track;
      this.bindLocalTrackListeners(track);
    } else {
      this.trackCleanupFn?.();
      this.trackCleanupFn = null;
      this.localMicTrack = null;
    }
    this.cfg.owner.patchFromAttempt(this, {
      microphoneCapturing: isLocalTrackCapturing(track),
      localAudioTrack: track,
      localMediaStreamTrack: track?.mediaStreamTrack ?? null,
    });
  }

  private bindLocalTrackListeners(track: LocalAudioTrack): void {
    this.trackCleanupFn?.();
    this.trackCleanupFn = null;
    const mediaTrack = track.mediaStreamTrack;
    const onTrackChange = () => {
      if (this.abortController.signal.aborted || !this.room) return;
      this.syncMicCaptureState(this.room);
    };
    if (mediaTrack && typeof mediaTrack.addEventListener === 'function') {
      mediaTrack.addEventListener('ended', onTrackChange);
    }
    if (typeof track.on === 'function') {
      track.on(TrackEvent.Restarted, onTrackChange);
    }
    this.trackCleanupFn = () => {
      if (mediaTrack && typeof mediaTrack.removeEventListener === 'function') {
        mediaTrack.removeEventListener('ended', onTrackChange);
      }
      if (typeof track.off === 'function') {
        track.off(TrackEvent.Restarted, onTrackChange);
      }
    };
  }

  private async cleanupEndedMicTrack(room: VoiceRoomLike): Promise<void> {
    const pubTrack = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack;
    const endedLocal =
      this.localMicTrack && this.localMicTrack.mediaStreamTrack?.readyState === 'ended'
        ? this.localMicTrack
        : null;
    if (endedLocal) {
      this.stopLocalTrack(endedLocal);
      this.localMicTrack = null;
    }
    if (!pubTrack || pubTrack.mediaStreamTrack?.readyState !== 'ended') return;
    this.stopLocalTrack(pubTrack);
    if (this.localMicTrack === pubTrack) {
      this.localMicTrack = null;
    }
    try {
      await room.localParticipant.unpublishTrack(pubTrack);
    } catch {
      // Ignore renegotiation errors when removing an already-ended hardware track.
    }
  }

  private stopLocalTrack(track: LocalTrack): void {
    if (this.stoppedTracks.has(track)) return;
    this.stoppedTracks.add(track);
    try {
      track.stop();
    } catch {
      // Ignore track stop failures during teardown.
    }
  }

  private stopAllLocalTracks(): void {
    this.trackCleanupFn?.();
    this.trackCleanupFn = null;
    if (this.localMicTrack) {
      this.stopLocalTrack(this.localMicTrack);
      this.localMicTrack = null;
    }
    this.room?.localParticipant.audioTrackPublications.forEach((pub) => {
      if (pub.track) this.stopLocalTrack(pub.track);
    });
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(new DOMException('连接已取消', 'AbortError'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('连接已取消', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }
}
