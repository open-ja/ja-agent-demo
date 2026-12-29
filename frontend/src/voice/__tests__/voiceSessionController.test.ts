/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionState, ParticipantKind, RoomEvent, Track, TrackEvent } from 'livekit-client';
import type {
  LocalAudioTrack,
  RemoteAudioTrack,
  RemoteParticipant,
  RemoteTrackPublication,
  RemoteVideoTrack,
  TextStreamReader,
} from 'livekit-client';
import {
  VoiceSessionController,
  isLocalTrackCapturing,
} from '../VoiceSessionController.ts';
import type { VoiceAudioContextLike, VoiceRoomLike } from '../VoiceSessionController.ts';
import type { VoiceApiClient } from '../voiceApi.ts';
import type { CreateVoiceSessionResponse } from '../voiceTypes.ts';

/**
 * Deterministic unit tests for `VoiceSessionController`:
 * - State machine transitions (`idle -> connecting -> active -> recovering -> ending -> idle`)
 * - Cancel during connecting + DELETE cleanup
 * - Graceful mic-denied & non-secure-context fallback to text-only
 * - `sendText` via `lk.chat` with fallback to `POST /say`, plus `POST /interrupt`
 * - `lk.agent.state`, `lk.transcription`, and `ja.voice.event` handling
 * - StrictMode double-mount safety & idempotent `end()` teardown
 *
 * @author kongweiguang
 */

const encoder = new TextEncoder();

interface MockTrackControl {
  track: LocalAudioTrack;
  stopped: boolean;
  muted: boolean;
  readyState: MediaStreamTrackState;
  triggerEnded: () => void;
  restartWithNewMediaTrack: (newId?: string) => MediaStreamTrack;
}

function createMockMediaStreamTrack(
  id: string,
  stateRef: { readyState: MediaStreamTrackState; enabled: boolean },
  endedListeners: Set<() => void>,
): MediaStreamTrack {
  return {
    id,
    get enabled() {
      return stateRef.enabled;
    },
    set enabled(value: boolean) {
      stateRef.enabled = value;
    },
    get readyState() {
      return stateRef.readyState;
    },
    addEventListener: (event: string, fn: () => void) => {
      if (event === 'ended') endedListeners.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      if (event === 'ended') endedListeners.delete(fn);
    },
  } as unknown as MediaStreamTrack;
}

function createMockLocalAudioTrack(trackSid = 'TR_LOCAL_MIC'): MockTrackControl {
  const endedListeners = new Set<() => void>();
  const restartedListeners = new Set<() => void>();
  const stateRef: { readyState: MediaStreamTrackState; enabled: boolean } = {
    readyState: 'live',
    enabled: true,
  };
  let currentMediaTrack = createMockMediaStreamTrack(`mst-${trackSid}-1`, stateRef, endedListeners);

  const control: MockTrackControl = {
    stopped: false,
    muted: false,
    get readyState() {
      return stateRef.readyState;
    },
    set readyState(val: MediaStreamTrackState) {
      stateRef.readyState = val;
    },
    triggerEnded: () => {
      stateRef.readyState = 'ended';
      for (const listener of Array.from(endedListeners)) listener();
    },
    restartWithNewMediaTrack: (newId = `mst-${trackSid}-restarted`) => {
      stateRef.readyState = 'live';
      stateRef.enabled = true;
      currentMediaTrack = createMockMediaStreamTrack(newId, stateRef, endedListeners);
      for (const listener of Array.from(restartedListeners)) listener();
      return currentMediaTrack;
    },
    track: null as unknown as LocalAudioTrack,
  };

  control.track = {
    sid: trackSid,
    get isMuted() {
      return control.muted;
    },
    get mediaStreamTrack() {
      return currentMediaTrack;
    },
    stop: () => {
      control.stopped = true;
      stateRef.readyState = 'ended';
    },
    on: (event: TrackEvent, fn: () => void) => {
      if (event === TrackEvent.Restarted) restartedListeners.add(fn);
    },
    off: (event: TrackEvent, fn: () => void) => {
      if (event === TrackEvent.Restarted) restartedListeners.delete(fn);
    },
  } as unknown as LocalAudioTrack;

  return control;
}

class MockRoom implements VoiceRoomLike {
  state: ConnectionState = ConnectionState.Disconnected;
  canPlaybackAudio = true;
  remoteParticipants = new Map<string, RemoteParticipant>();
  disconnectedCount = 0;
  startAudioCount = 0;
  sentTexts: Array<{ text: string; topic?: string }> = [];
  failSendText = false;
  failPublishTrack = false;
  sendTextHook: ((text: string, options?: { topic?: string }) => Promise<void>) | null = null;
  activeAudioInputId = 'default';
  switchDeviceCalls: string[] = [];
  switchDeviceHandler: ((deviceId: string) => Promise<boolean>) | null = null;
  publishedTracks: LocalAudioTrack[] = [];

  private listeners = new Map<RoomEvent, Set<(...args: any[]) => void>>();
  private textHandlers = new Map<
    string,
    (reader: TextStreamReader, participantInfo: { identity: string }) => void | Promise<void>
  >();
  private micPub: { audioTrack?: LocalAudioTrack; track?: LocalAudioTrack; trackSid?: string } | undefined;

  localParticipant = {
    identity: 'ja-user-1',
    audioTrackPublications: new Map<
      string,
      { track?: LocalAudioTrack; audioTrack?: LocalAudioTrack; trackSid?: string }
    >(),
    getTrackPublication: (source: Track.Source) =>
      source === Track.Source.Microphone ? this.micPub : undefined,
    publishTrack: async (track: LocalAudioTrack) => {
      if (this.failPublishTrack) {
        throw new Error('publishTrack failed');
      }
      this.publishedTracks.push(track);
      const pub = { track, audioTrack: track, trackSid: 'TR_LOCAL_MIC' };
      this.micPub = pub;
      this.localParticipant.audioTrackPublications.set('TR_LOCAL_MIC', pub);
      this.emit(RoomEvent.LocalTrackPublished, pub, this.localParticipant);
      return pub;
    },
    unpublishTrack: async () => {
      const prev = this.micPub;
      this.micPub = undefined;
      this.localParticipant.audioTrackPublications.clear();
      this.emit(RoomEvent.LocalTrackUnpublished, prev);
    },
    setMicrophoneEnabled: async (enabled: boolean) => {
      if (this.micPub?.audioTrack) {
        (this.micPub.audioTrack as unknown as { mediaStreamTrack: { enabled: boolean } }).mediaStreamTrack.enabled =
          enabled;
      }
      this.emit(enabled ? RoomEvent.TrackUnmuted : RoomEvent.TrackMuted);
    },
    sendText: async (text: string, options?: { topic?: string }) => {
      if (this.sendTextHook) {
        await this.sendTextHook(text, options);
        return;
      }
      if (this.failSendText) throw new Error('data stream unavailable');
      this.sentTexts.push({ text, topic: options?.topic });
    },
  };

  getActiveDevice(kind: MediaDeviceKind): string | undefined {
    return kind === 'audioinput' ? this.activeAudioInputId : undefined;
  }

  async switchActiveDevice(kind: MediaDeviceKind, deviceId: string): Promise<boolean> {
    if (kind !== 'audioinput') return true;
    this.switchDeviceCalls.push(deviceId);
    if (this.switchDeviceHandler) {
      const ok = await this.switchDeviceHandler(deviceId);
      if (ok) this.activeAudioInputId = deviceId;
      return ok;
    }
    this.activeAudioInputId = deviceId;
    return true;
  }

  async connect(): Promise<void> {
    this.state = ConnectionState.Connected;
  }

  async disconnect(): Promise<void> {
    this.disconnectedCount += 1;
    this.state = ConnectionState.Disconnected;
  }

  async startAudio(): Promise<void> {
    this.startAudioCount += 1;
    this.canPlaybackAudio = true;
  }

  registerTextStreamHandler(
    topic: string,
    handler: (reader: TextStreamReader, participantInfo: { identity: string }) => void | Promise<void>,
  ): void {
    this.textHandlers.set(topic, handler);
  }

  unregisterTextStreamHandler(topic: string): void {
    this.textHandlers.delete(topic);
  }

  on(event: RoomEvent, listener: (...args: any[]) => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }

  off(event: RoomEvent, listener: (...args: any[]) => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: RoomEvent, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      fn(...args);
    }
  }

  async emitTextStream(
    topic: string,
    chunks: string[],
    participantIdentity: string,
    attributes: Record<string, string>,
    timestamp = 1000,
  ): Promise<void> {
    const handler = this.textHandlers.get(topic);
    if (!handler) throw new Error(`No handler registered for topic ${topic}`);
    const reader = {
      info: {
        id: attributes['lk.segment_id'] ?? 'stream-1',
        topic,
        timestamp,
        attributes,
      },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          yield chunk;
        }
      },
    } as unknown as TextStreamReader;
    await handler(reader, { identity: participantIdentity });
  }
}

function createAgentParticipant(
  identity = 'ja-voice-agent',
  state = 'listening',
): RemoteParticipant {
  return {
    identity,
    kind: ParticipantKind.AGENT,
    attributes: { 'lk.agent.state': state },
    trackPublications: new Map(),
  } as unknown as RemoteParticipant;
}

function createMockSession(id = 'vs_01'): CreateVoiceSessionResponse {
  return {
    voiceSessionId: id,
    roomName: `ja-voice-${id}`,
    serverUrl: 'ws://127.0.0.1:7880',
    participantToken: 'jwt-token',
    participantIdentity: 'ja-user-1',
    agentIdentity: 'ja-voice-agent',
    profileId: 'voice-assistant',
    state: 'CONNECTING',
    expiresAt: '2026-12-29T13:35:00Z',
  };
}

function createMockAudioContext(): VoiceAudioContextLike & { closed: boolean; resumed: boolean } {
  const ctx = {
    state: 'suspended' as AudioContextState,
    closed: false,
    resumed: false,
    resume: async () => {
      ctx.resumed = true;
      ctx.state = 'running';
    },
    close: async () => {
      ctx.closed = true;
      ctx.state = 'closed';
    },
  };
  return ctx;
}

function createMockApi(overrides: Partial<VoiceApiClient> = {}) {
  const calls = {
    created: 0,
    deleted: [] as string[],
    interrupted: [] as string[],
    said: [] as Array<{ id: string; text: string; mode?: string }>,
  };

  const api: VoiceApiClient = {
    getStatus: async () => ({
      enabled: true,
      ready: true,
      livekit: { configured: true, reachable: true, url: 'ws://127.0.0.1:7880' },
      speech: {
        sttConfigured: true,
        ttsConfigured: true,
        reachable: true,
        sttModel: 'paraformer-streaming',
        ttsModel: 'cosyvoice3-0.5b',
        ttsVoice: 'default',
      },
      pipeline: { vad: 'silero-v5', eot: 'smart-turn-v3', profileId: 'voice-assistant' },
      activeSessions: 0,
      maxConcurrentSessions: 4,
      issues: [],
    }),
    createSession: async () => {
      calls.created += 1;
      return createMockSession(`vs_${calls.created}`);
    },
    getSession: async (id) => ({
      voiceSessionId: id,
      roomName: `ja-voice-${id}`,
      state: 'ACTIVE',
      agentState: 'listening',
      createdAt: '2026-12-29T13:20:00Z',
      lastActivityAt: '2026-12-29T13:21:00Z',
      errorMessage: null,
    }),
    interruptSession: async (id) => {
      calls.interrupted.push(id);
      return { voiceSessionId: id, interrupted: true };
    },
    say: async (id, req) => {
      calls.said.push({ id, text: req.text, mode: req.mode });
      return { voiceSessionId: id, accepted: true, mode: req.mode ?? 'chat' };
    },
    deleteSession: async (id) => {
      calls.deleted.push(id);
    },
    ...overrides,
  };

  return { api, calls };
}

test('full lifecycle: start -> active -> lk.agent.state -> transcription -> ja.voice.event -> interrupt -> end cleanup', async () => {
  const room = new MockRoom();
  const agent = createAgentParticipant('ja-voice-agent', 'listening');
  room.remoteParticipants.set(agent.identity, agent);

  const micControl = createMockLocalAudioTrack();
  const audioCtx = createMockAudioContext();
  const { api, calls } = createMockApi();

  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createLocalAudioTrack: async () => micControl.track,
    createAudioContext: () => audioCtx,
    listAudioInputs: async () => [{ deviceId: 'mic-1', label: '内置麦克风' }],
    isSecureContext: () => true,
  });

  assert.equal(controller.getSnapshot().phase, 'idle');

  await controller.start(true);
  assert.equal(controller.getSnapshot().phase, 'active');
  assert.equal(controller.getSnapshot().agentState, 'listening');
  assert.equal(controller.getSnapshot().microphoneCapturing, true);
  assert.equal(controller.getSnapshot().voiceSessionId, 'vs_1');
  assert.equal(audioCtx.resumed, true);

  // Agent switches to speaking
  (agent.attributes as Record<string, string>)['lk.agent.state'] = 'speaking';
  room.emit(RoomEvent.ParticipantAttributesChanged, { 'lk.agent.state': 'speaking' }, agent);
  assert.equal(controller.getSnapshot().agentState, 'speaking');

  // Incoming streaming transcription chunks
  await room.emitTextStream('lk.transcription', ['你好，', '今天天气不错。'], 'ja-voice-agent', {
    'lk.segment_id': 'seg-agent-1',
    'lk.transcription_final': 'false',
  });
  assert.equal(controller.getSnapshot().transcript.length, 1);
  assert.equal(controller.getSnapshot().transcript[0].text, '你好，今天天气不错。');
  assert.equal(controller.getSnapshot().transcript[0].isFinal, true);

  // Incoming ja.voice.event tool execution
  room.emit(
    RoomEvent.DataReceived,
    encoder.encode(
      JSON.stringify({
        v: 1,
        type: 'tool.start',
        toolCallId: 'tc_1',
        toolName: 'system_time',
        summary: '读取系统时间',
      }),
    ),
    agent,
    undefined,
    'ja.voice.event',
  );
  assert.equal(controller.getSnapshot().toolActivities.length, 1);
  assert.equal(controller.getSnapshot().toolActivities[0].toolName, 'system_time');

  // Interrupt call routes to backend POST /interrupt
  await controller.interrupt();
  assert.deepEqual(calls.interrupted, ['vs_1']);

  // Send text over lk.chat, then test fallback to POST /say when lk.chat fails
  await controller.sendText('现在几点了');
  assert.equal(room.sentTexts.length, 1);
  assert.deepEqual(room.sentTexts[0], { text: '现在几点了', topic: 'lk.chat' });

  room.failSendText = true;
  await controller.sendText('备用路径发送');
  assert.equal(calls.said.length, 1);
  assert.deepEqual(calls.said[0], { id: 'vs_1', text: '备用路径发送', mode: 'chat' });

  // End is idempotent and releases all resources + deletes backend session once
  await Promise.all([controller.end(), controller.end()]);
  assert.equal(controller.getSnapshot().phase, 'idle');
  assert.equal(controller.getSnapshot().microphoneCapturing, false);
  assert.equal(micControl.stopped, true);
  assert.equal(room.disconnectedCount, 1);
  assert.equal(audioCtx.closed, true);
  assert.deepEqual(calls.deleted, ['vs_1']);
});

test('graceful fallback to text-only when microphone permission is denied', async () => {
  const room = new MockRoom();
  const agent = createAgentParticipant('ja-voice-agent', 'listening');
  room.remoteParticipants.set(agent.identity, agent);
  const { api } = createMockApi();

  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createLocalAudioTrack: async () => {
      const err = new Error('Permission denied');
      err.name = 'NotAllowedError';
      throw err;
    },
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  await controller.start(true);
  const snap = controller.getSnapshot();
  assert.equal(snap.phase, 'active');
  assert.equal(snap.microphoneFailed, true);
  assert.equal(snap.microphoneCapturing, false);
  assert.equal(snap.notices.length, 1);
  assert.match(snap.notices[0].message, /文字模式/);

  await controller.end();
});

test('cancel while waiting for agent aborts cleanly and deletes backend voice session', async () => {
  const room = new MockRoom(); // No agent joins yet
  const audioCtx = createMockAudioContext();
  const { api, calls } = createMockApi();

  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createAudioContext: () => audioCtx,
    listAudioInputs: async () => [],
    isSecureContext: () => true,
    agentJoinTimeoutMs: 5_000,
  });

  const startPromise = controller.start(false);
  // Wait a tick until createSession & room.connect have completed and we are waiting for agent
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(controller.getSnapshot().phase, 'connecting');
  assert.equal(controller.getSnapshot().voiceSessionId, 'vs_1');

  await controller.cancel();
  await startPromise;

  assert.equal(controller.getSnapshot().phase, 'idle');
  assert.equal(room.disconnectedCount, 1);
  assert.equal(audioCtx.closed, true);
  assert.deepEqual(calls.deleted, ['vs_1']);
});

test('StrictMode double-mount keeps active session alive, real unmount tears it down', async () => {
  const room = new MockRoom();
  room.remoteParticipants.set('ja-voice-agent', createAgentParticipant());
  const { api, calls } = createMockApi();

  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  // Simulate React StrictMode mount -> unmount -> immediate remount before microtask flushes
  const unmount1 = controller.mount();
  await controller.start(false);
  assert.equal(controller.getSnapshot().phase, 'active');

  unmount1();
  const unmount2 = controller.mount();
  await Promise.resolve();
  assert.equal(controller.getSnapshot().phase, 'active');
  assert.equal(calls.deleted.length, 0);

  // Real unmount
  unmount2();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(controller.getSnapshot().phase, 'idle');
  assert.deepEqual(calls.deleted, ['vs_1']);
});

test('isLocalTrackCapturing checks real mediaStreamTrack.readyState === live', () => {
  const control = createMockLocalAudioTrack();
  assert.equal(isLocalTrackCapturing(control.track), true);

  control.muted = true;
  assert.equal(isLocalTrackCapturing(control.track), false);

  control.muted = false;
  control.triggerEnded();
  assert.equal(isLocalTrackCapturing(control.track), false);
});

test('user interim + final lk.transcription streams with same segment_id replace without duplicating prefixes', async () => {
  const room = new MockRoom();
  const agent = createAgentParticipant('ja-voice-agent', 'listening');
  room.remoteParticipants.set(agent.identity, agent);

  const { api } = createMockApi();
  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  await controller.start(false);

  // User interim snapshot (livekit-agents-java TranscriptPublisher deltaStreaming=false sends full text per stream)
  await room.emitTextStream('lk.transcription', ['今天'], 'ja-user-1', {
    'lk.segment_id': 'SG_user_1',
    'lk.transcription_final': 'false',
  });
  assert.equal(controller.getSnapshot().transcript.length, 1);
  assert.equal(controller.getSnapshot().transcript[0].role, 'user');
  assert.equal(controller.getSnapshot().transcript[0].text, '今天');
  assert.equal(controller.getSnapshot().transcript[0].isFinal, false);

  // User final snapshot sharing same segment_id must replace, not concatenate to "今天今天天气怎么样"
  await room.emitTextStream('lk.transcription', ['今天天气怎么样'], 'ja-user-1', {
    'lk.segment_id': 'SG_user_1',
    'lk.transcription_final': 'true',
  });
  assert.equal(controller.getSnapshot().transcript.length, 1);
  assert.equal(controller.getSnapshot().transcript[0].text, '今天天气怎么样');
  assert.equal(controller.getSnapshot().transcript[0].isFinal, true);

  await controller.end();
});

test('withMicrophone=false -> toggleMic publish -> mute -> unmute -> track ended -> re-enable', async () => {
  const room = new MockRoom();
  const agent = createAgentParticipant('ja-voice-agent', 'listening');
  room.remoteParticipants.set(agent.identity, agent);

  const track1 = createMockLocalAudioTrack('TR_MIC_1');
  const track2 = createMockLocalAudioTrack('TR_MIC_2');
  let createCalls = 0;

  const { api } = createMockApi();
  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createLocalAudioTrack: async () => {
      createCalls += 1;
      return createCalls === 1 ? track1.track : track2.track;
    },
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [{ deviceId: 'mic-1', label: '内置麦克风' }],
    isSecureContext: () => true,
  });

  await controller.start(false);
  assert.equal(controller.getSnapshot().phase, 'active');
  assert.equal(controller.getSnapshot().microphoneCapturing, false);
  assert.equal(controller.getSnapshot().localMediaStreamTrack, null);

  // Publish mic on first toggleMic()
  await controller.toggleMic();
  assert.equal(controller.getSnapshot().microphoneCapturing, true);
  assert.equal(controller.getSnapshot().localAudioTrack, track1.track);
  assert.equal(controller.getSnapshot().localMediaStreamTrack, track1.track.mediaStreamTrack);

  // Mute
  await controller.toggleMic();
  assert.equal(controller.getSnapshot().microphoneCapturing, false);

  // Unmute
  await controller.toggleMic();
  assert.equal(controller.getSnapshot().microphoneCapturing, true);

  // Hardware track ends unexpectedly (e.g. headset unplugged)
  track1.triggerEnded();
  assert.equal(controller.getSnapshot().microphoneCapturing, false);

  // Re-enabling cleans up ended track1 and publishes fresh track2
  await controller.toggleMic();
  assert.equal(track1.stopped, true);
  assert.equal(controller.getSnapshot().microphoneCapturing, true);
  assert.equal(controller.getSnapshot().localAudioTrack, track2.track);
  assert.equal(controller.getSnapshot().localMediaStreamTrack, track2.track.mediaStreamTrack);

  await controller.end();
  assert.equal(track2.stopped, true);
});

test('tryPublishInitialMicrophone stops track on publishTrack failure and on cancel during pending permission', async () => {
  // Part A: publishTrack throws -> track.stop() is called and controller falls back to text-only
  const roomA = new MockRoom();
  roomA.failPublishTrack = true;
  roomA.remoteParticipants.set('ja-voice-agent', createAgentParticipant());
  const failedPublishTrack = createMockLocalAudioTrack('TR_FAIL_PUB');

  const controllerA = new VoiceSessionController({
    api: createMockApi().api,
    createRoom: () => roomA,
    createLocalAudioTrack: async () => failedPublishTrack.track,
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  await controllerA.start(true);
  assert.equal(controllerA.getSnapshot().phase, 'active');
  assert.equal(controllerA.getSnapshot().microphoneFailed, true);
  assert.equal(controllerA.getSnapshot().localAudioTrack, null);
  assert.equal(controllerA.getSnapshot().localMediaStreamTrack, null);
  assert.equal(failedPublishTrack.stopped, true);
  await controllerA.end();

  // Part B: user cancels while permission dialog is pending, then clicks "Allow" later -> late track stopped immediately
  const roomB = new MockRoom();
  roomB.remoteParticipants.set('ja-voice-agent', createAgentParticipant());
  let resolvePermission!: (track: LocalAudioTrack) => void;
  const lateTrack = createMockLocalAudioTrack('TR_LATE_ALLOW');

  const controllerB = new VoiceSessionController({
    api: createMockApi().api,
    createRoom: () => roomB,
    createLocalAudioTrack: () =>
      new Promise<LocalAudioTrack>((resolve) => {
        resolvePermission = resolve;
      }),
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  const startPromise = controllerB.start(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(controllerB.getSnapshot().phase, 'connecting');

  await controllerB.cancel();
  await startPromise;
  assert.equal(controllerB.getSnapshot().phase, 'idle');

  // Now simulate user clicking "Allow" after cancellation
  resolvePermission(lateTrack.track);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(lateTrack.stopped, true);
});

test('switchMicDevice handles success, failure rollback, and TrackEvent.Restarted updating localMediaStreamTrack', async () => {
  const room = new MockRoom();
  room.remoteParticipants.set('ja-voice-agent', createAgentParticipant());
  const mic = createMockLocalAudioTrack('TR_SWITCH');

  const controller = new VoiceSessionController({
    api: createMockApi().api,
    createRoom: () => room,
    createLocalAudioTrack: async () => mic.track,
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [
      { deviceId: 'mic-a', label: '内置麦克风' },
      { deviceId: 'mic-b', label: 'USB 麦克风' },
      { deviceId: 'mic-bad', label: '故障设备' },
    ],
    isSecureContext: () => true,
  });

  await controller.start(true);
  const initialMediaTrack = controller.getSnapshot().localMediaStreamTrack;
  assert.ok(initialMediaTrack);

  // Switch succeeds and TrackEvent.Restarted swaps mediaStreamTrack in place on the same LocalAudioTrack
  room.switchDeviceHandler = async (deviceId) => {
    if (deviceId === 'mic-b') {
      mic.restartWithNewMediaTrack('mst-usb-mic');
      return true;
    }
    if (deviceId === 'mic-bad') {
      throw new Error('NotReadableError');
    }
    return true;
  };

  await controller.switchMicDevice('mic-b');
  assert.equal(controller.getSnapshot().activeAudioInputId, 'mic-b');
  const restartedMediaTrack = controller.getSnapshot().localMediaStreamTrack;
  assert.notEqual(restartedMediaTrack, initialMediaTrack);
  assert.equal(restartedMediaTrack?.id, 'mst-usb-mic');

  // Switch failure rolls back to previous device ('mic-b') and keeps activeAudioInputId unchanged
  room.switchDeviceCalls = [];
  await controller.switchMicDevice('mic-bad');
  assert.deepEqual(room.switchDeviceCalls, ['mic-bad', 'mic-b']);
  assert.equal(controller.getSnapshot().activeAudioInputId, 'mic-b');
  assert.equal(controller.getSnapshot().notices.length, 1);

  await controller.end();
});

test('sendText deduplicates fast echoed lk.transcription with >5s clock skew and rolls back on failure', async () => {
  const room = new MockRoom();
  room.remoteParticipants.set('ja-voice-agent', createAgentParticipant());

  let failSay = false;
  const { api } = createMockApi({
    say: async (id, req) => {
      if (failSay) throw new Error('network error');
      return { voiceSessionId: id, accepted: true, mode: req.mode ?? 'chat' };
    },
  });

  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  await controller.start(false);

  // Simulate server echoing lk.transcription BEFORE room.localParticipant.sendText resolves,
  // with a server timestamp skewed by +90 seconds relative to Date.now().
  room.sendTextHook = async (text) => {
    await room.emitTextStream(
      'lk.transcription',
      [text],
      'ja-user-1',
      {
        'lk.segment_id': 'SG_server_echo',
        'lk.transcription_final': 'true',
      },
      Date.now() + 90_000,
    );
  };

  await controller.sendText('你好数字人');
  assert.equal(controller.getSnapshot().transcript.length, 1);
  assert.equal(controller.getSnapshot().transcript[0].segmentId, 'SG_server_echo');
  assert.equal(controller.getSnapshot().transcript[0].text, '你好数字人');

  // Now fail both lk.chat and POST /say -> optimistic entry must be rolled back
  room.sendTextHook = null;
  room.failSendText = true;
  failSay = true;

  await assert.rejects(() => controller.sendText('这条会失败'), /network error/);
  assert.equal(controller.getSnapshot().transcript.length, 1);
  assert.equal(controller.getSnapshot().transcript[0].text, '你好数字人');

  await controller.end();
});

test('RoomEvent.Disconnected during connecting phase fails immediately without waiting for timeout', async () => {
  const room = new MockRoom(); // No agent joins -> stays in connecting waiting for agent
  const { api, calls } = createMockApi();

  const controller = new VoiceSessionController({
    api,
    createRoom: () => room,
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
    connectTimeoutMs: 25_000,
    agentJoinTimeoutMs: 20_000,
  });

  const startedAt = Date.now();
  const startPromise = controller.start(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(controller.getSnapshot().phase, 'connecting');

  // Emit disconnect while waiting for agent
  room.state = ConnectionState.Disconnected;
  room.emit(RoomEvent.Disconnected);

  await startPromise;
  await new Promise((resolve) => setTimeout(resolve, 20));

  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_000, `Expected immediate failure, took ${elapsedMs}ms`);
  assert.equal(controller.getSnapshot().phase, 'idle');
  assert.ok(controller.getSnapshot().error);
  assert.deepEqual(calls.deleted, ['vs_1']);
});

test('interrupt synchronously mutes attached audio elements and restores unmuted in finally', async () => {
  const room = new MockRoom();
  const agent = createAgentParticipant('ja-voice-agent', 'speaking');
  room.remoteParticipants.set(agent.identity, agent);

  const createdAudioEls: Array<{
    autoplay: boolean;
    muted: boolean;
    style: Record<string, string>;
    srcObject: unknown;
    setAttribute: () => void;
    play: () => Promise<void>;
    pause: () => void;
    remove: () => void;
  }> = [];

  const originalDocument = globalThis.document;
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => {
      assert.equal(tag, 'audio');
      const el = {
        autoplay: false,
        muted: false,
        style: {},
        srcObject: null,
        setAttribute: () => undefined,
        play: async () => undefined,
        pause: () => undefined,
        remove: () => undefined,
      };
      createdAudioEls.push(el);
      return el;
    },
    body: {
      appendChild: () => undefined,
    },
  };

  try {
    const resolvers: Array<() => void> = [];
    const { api } = createMockApi({
      interruptSession: (id) =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ voiceSessionId: id, interrupted: true }));
        }),
    });

    const controller = new VoiceSessionController({
      api,
      createRoom: () => room,
      createAudioContext: () => createMockAudioContext(),
      listAudioInputs: async () => [],
      isSecureContext: () => true,
    });

    await controller.start(false);

    const fakeRemoteMediaTrack = { id: 'mst-remote-1', readyState: 'live' } as MediaStreamTrack;
    const remoteAudioTrack = {
      kind: Track.Kind.Audio,
      mediaStreamTrack: fakeRemoteMediaTrack,
      attach: () => undefined,
      detach: () => undefined,
    } as unknown as RemoteAudioTrack;

    room.emit(
      RoomEvent.TrackSubscribed,
      remoteAudioTrack,
      {} as RemoteTrackPublication,
      agent,
    );

    assert.equal(createdAudioEls.length, 1);
    assert.equal(createdAudioEls[0].muted, false);
    assert.equal(controller.getSnapshot().remoteMediaStreamTrack, fakeRemoteMediaTrack);

    // Overlapping interrupt calls: first completes while second is still in flight -> must stay muted until latest finishes
    const p1 = controller.interrupt();
    assert.equal(createdAudioEls[0].muted, true);

    const p2 = controller.interrupt();
    assert.equal(createdAudioEls[0].muted, true);

    resolvers[0]();
    await p1;
    assert.equal(createdAudioEls[0].muted, true);

    resolvers[1]();
    await p2;
    assert.equal(createdAudioEls[0].muted, false);

    await controller.end();
  } finally {
    (globalThis as unknown as { document: unknown }).document = originalDocument;
  }
});

test('getAudioContext exposes shared browser AudioContext and unlockAudio lazily creates and resumes it', async () => {
  const room = new MockRoom();
  room.remoteParticipants.set('ja-voice-agent', createAgentParticipant());

  let createCount = 0;
  const fakeBrowserCtx = {
    state: 'suspended' as AudioContextState,
    resumed: false,
    closed: false,
    createMediaStreamSource: () => ({}),
    resume: async () => {
      fakeBrowserCtx.resumed = true;
      fakeBrowserCtx.state = 'running';
    },
    close: async () => {
      fakeBrowserCtx.closed = true;
      fakeBrowserCtx.state = 'closed';
    },
  };

  const controller = new VoiceSessionController({
    api: createMockApi().api,
    createRoom: () => room,
    createAudioContext: () => {
      createCount += 1;
      // Simulate initial creation returning null, then succeeding on unlockAudio()
      return createCount === 1 ? null : fakeBrowserCtx;
    },
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  await controller.start(false);
  assert.equal(controller.getAudioContext(), null);

  let notifications = 0;
  const unsub = controller.subscribe(() => {
    notifications += 1;
  });

  await controller.unlockAudio();
  unsub();

  assert.equal(controller.getAudioContext(), fakeBrowserCtx as unknown as AudioContext);
  assert.equal(fakeBrowserCtx.resumed, true);
  assert.ok(notifications >= 1);

  await controller.end();
  assert.equal(fakeBrowserCtx.closed, true);
  assert.equal(controller.getAudioContext(), null);
});

test('syncExistingRoomState attaches pre-published VideoTrack and AudioTrack from lk.publish_on_behalf avatar worker', async () => {
  const room = new MockRoom();
  const agent = createAgentParticipant('ja-voice-agent', 'listening');
  room.remoteParticipants.set(agent.identity, agent);

  const fakeRemoteMediaTrack = { id: 'mst-avatar-audio-1', readyState: 'live' } as MediaStreamTrack;
  const avatarAudioTrack = {
    kind: Track.Kind.Audio,
    mediaStreamTrack: fakeRemoteMediaTrack,
    attach: () => undefined,
    detach: () => undefined,
  } as unknown as RemoteAudioTrack;
  const avatarVideoTrack = {
    kind: Track.Kind.Video,
    attach: () => undefined,
    detach: () => undefined,
  } as unknown as RemoteVideoTrack;

  const avatarWorker = {
    identity: 'remote-avatar-worker',
    kind: ParticipantKind.STANDARD,
    attributes: { 'lk.publish_on_behalf': 'ja-voice-agent' },
    trackPublications: new Map([
      ['TR_AVATAR_AUDIO', { track: avatarAudioTrack }],
      ['TR_AVATAR_VIDEO', { track: avatarVideoTrack }],
    ]),
  } as unknown as RemoteParticipant;
  room.remoteParticipants.set(avatarWorker.identity, avatarWorker);

  const controller = new VoiceSessionController({
    api: createMockApi().api,
    createRoom: () => room,
    createAudioContext: () => createMockAudioContext(),
    listAudioInputs: async () => [],
    isSecureContext: () => true,
  });

  await controller.start(false);

  assert.equal(controller.getSnapshot().phase, 'active');
  assert.equal(controller.getSnapshot().remoteVideoTrack, avatarVideoTrack);
  assert.equal(controller.getSnapshot().remoteAudioTrack, avatarAudioTrack);
  assert.equal(controller.getSnapshot().remoteMediaStreamTrack, fakeRemoteMediaTrack);

  // Unsubscribing the remote video track clears remoteVideoTrack so the stage degrades cleanly.
  room.emit(RoomEvent.TrackUnsubscribed, avatarVideoTrack);
  assert.equal(controller.getSnapshot().remoteVideoTrack, null);

  await controller.end();
});
