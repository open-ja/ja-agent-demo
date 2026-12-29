/* SPDX-License-Identifier: Apache-2.0 */
import type {
  AvatarCue,
  JaVoiceEvent,
  VoiceEventType,
  VoiceToolActivity,
  VoiceToolStatus,
} from './voiceTypes.ts';

/** Upper bound for incoming `ja.voice.event` DataPackets so malformed frames cannot stall the UI. */
export const MAX_VOICE_EVENT_BYTES = 32 * 1024;
const MAX_TOOL_ACTIVITIES = 12;

const VALID_EVENT_TYPES: ReadonlySet<string> = new Set<VoiceEventType>([
  'tool.start',
  'tool.end',
  'run.suspended',
  'run.error',
  'avatar.cue',
]);

const VALID_TOOL_STATUSES: ReadonlySet<string> = new Set<VoiceToolStatus>([
  'running',
  'succeeded',
  'failed',
]);

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function optionalBoundedString(value: unknown, maxLength = 240): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

/**
 * Defensively parses a `ja.voice.event` DataPacket payload.
 * Rejects oversized, non-JSON, wrong-version, or unknown-type payloads by returning `null`
 * so untrusted or future packets never crash an active voice conversation.
 *
 * @author kongweiguang
 */
export function parseJaVoiceEvent(
  payload: Uint8Array | string | null | undefined,
  nowMs: number = Date.now(),
): JaVoiceEvent | null {
  if (payload == null) return null;

  let rawText: string;
  if (typeof payload === 'string') {
    if (payload.length === 0 || payload.length > MAX_VOICE_EVENT_BYTES) return null;
    rawText = payload;
  } else {
    if (payload.byteLength === 0 || payload.byteLength > MAX_VOICE_EVENT_BYTES) return null;
    rawText = utf8Decoder.decode(payload);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (typeof record.type !== 'string' || !VALID_EVENT_TYPES.has(record.type)) {
    return null;
  }

  const type = record.type as VoiceEventType;
  const timestampMs =
    typeof record.timestampMs === 'number' && Number.isFinite(record.timestampMs) && record.timestampMs > 0
      ? Math.trunc(record.timestampMs)
      : nowMs;

  const statusRaw = typeof record.status === 'string' ? record.status : undefined;
  const status = statusRaw && VALID_TOOL_STATUSES.has(statusRaw) ? (statusRaw as VoiceToolStatus) : undefined;

  const event: JaVoiceEvent = {
    v: 1,
    type,
    timestampMs,
    turnId: optionalBoundedString(record.turnId, 128),
    toolCallId: optionalBoundedString(record.toolCallId, 128),
    toolName: optionalBoundedString(record.toolName, 128),
    status,
    summary: optionalBoundedString(record.summary, 300),
    cue: optionalBoundedString(record.cue, 64) as AvatarCue | undefined,
  };

  // Tool events require at least a toolName or toolCallId to be meaningful on the stage.
  if ((type === 'tool.start' || type === 'tool.end') && !event.toolName && !event.toolCallId) {
    return null;
  }
  if (type === 'avatar.cue' && !event.cue) {
    return null;
  }

  return event;
}

/**
 * Pure reducer that projects `tool.start` / `tool.end` events into bounded stage pills.
 */
export function applyVoiceEventToToolActivities(
  activities: readonly VoiceToolActivity[],
  event: JaVoiceEvent,
): VoiceToolActivity[] {
  if (event.type !== 'tool.start' && event.type !== 'tool.end') {
    return [...activities];
  }

  const toolCallId = event.toolCallId ?? `${event.turnId ?? 'turn'}:${event.toolName ?? 'tool'}`;
  const toolName = event.toolName ?? event.toolCallId ?? 'tool';
  const defaultStatus: VoiceToolStatus = event.type === 'tool.start' ? 'running' : 'succeeded';
  const status = event.status ?? defaultStatus;

  const existingIndex = activities.findIndex((item) => item.toolCallId === toolCallId);
  if (existingIndex >= 0) {
    const existing = activities[existingIndex];
    const next = activities.slice();
    next[existingIndex] = {
      ...existing,
      toolName: event.toolName ?? existing.toolName,
      status,
      summary: event.summary ?? existing.summary,
      updatedAtMs: event.timestampMs,
      turnId: event.turnId ?? existing.turnId,
    };
    return next;
  }

  const created: VoiceToolActivity = {
    toolCallId,
    toolName,
    status,
    summary: event.summary,
    startedAtMs: event.timestampMs,
    updatedAtMs: event.timestampMs,
    turnId: event.turnId,
  };

  const next = [...activities, created];
  return next.length > MAX_TOOL_ACTIVITIES ? next.slice(next.length - MAX_TOOL_ACTIVITIES) : next;
}
