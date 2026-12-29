/* SPDX-License-Identifier: Apache-2.0 */
import type { VoiceTranscriptEntry, VoiceTranscriptRole } from './voiceTypes.ts';

const MAX_TRANSCRIPT_ENTRIES = 200;

export interface TranscriptMergeInput {
  segmentId: string;
  role: VoiceTranscriptRole;
  text: string;
  mode: 'delta' | 'replace';
  isFinal: boolean;
  timestampMs?: number;
  /** Local client arrival timestamp for deduplicating echoed chat turns despite clock skew. */
  arrivedAtMs?: number;
  participantIdentity?: string;
  transcribedTrackId?: string;
  source?: VoiceTranscriptEntry['source'];
}

/**
 * Infers speaker role for an incoming `lk.transcription` stream or legacy transcription packet.
 * LiveKit agents publish user ASR transcripts under the user's identity (or with
 * `lk.transcribed_track_id` referencing the user's microphone track), while assistant
 * speech transcriptions carry the agent identity and no local mic track reference.
 *
 * @author kongweiguang
 */
export function inferTranscriptRole(params: {
  participantIdentity?: string;
  localParticipantIdentity?: string;
  agentIdentity?: string | null;
  attributes?: Record<string, string>;
  localTrackIds?: ReadonlySet<string>;
}): VoiceTranscriptRole {
  const { participantIdentity, localParticipantIdentity, agentIdentity, attributes, localTrackIds } = params;
  const transcribedTrackId = attributes?.['lk.transcribed_track_id'];
  if (transcribedTrackId && localTrackIds?.has(transcribedTrackId)) {
    return 'user';
  }
  if (participantIdentity && localParticipantIdentity && participantIdentity === localParticipantIdentity) {
    return 'user';
  }
  if (participantIdentity && agentIdentity && participantIdentity === agentIdentity) {
    return 'assistant';
  }
  // When an agent transcribes user audio on behalf of the user without matching localTrackIds,
  // `lk.transcribed_track_id` is still populated for user STT whereas TTS often omits it or maps to agent track.
  if (attributes?.['lk.transcription_sender'] === 'user') {
    return 'user';
  }
  return 'assistant';
}

/**
 * Parses `lk.transcription_final` attribute cleanly across string/boolean encodings.
 */
export function parseTranscriptionFinal(attributes?: Record<string, string>): boolean {
  const raw = attributes?.['lk.transcription_final'];
  if (!raw) return false;
  return raw === 'true' || raw === '1';
}

function normalizeComparableText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Pure, order-preserving merger for LiveKit `lk.transcription` streaming chunks and chat turns.
 *
 * Design invariants:
 * - Updates an existing segment in place by `segmentId`, preserving first-seen chronological order.
 * - Supports both streaming incremental chunks (`mode: 'delta'` from `TextStreamReader`) and
 *   full-segment snapshots (`mode: 'replace'` from finalization or `TranscriptionReceived`).
 * - Deduplicates when a final snapshot repeats the exact text already streamed for the same segment,
 *   or when an echoed user transcription matches a just-sent optimistic `lk.chat` message.
 * - Caps total history at `MAX_TRANSCRIPT_ENTRIES` to keep long voice sessions bounded in memory.
 */
export function mergeTranscriptEntry(
  entries: readonly VoiceTranscriptEntry[],
  input: TranscriptMergeInput,
): VoiceTranscriptEntry[] {
  const segmentId = input.segmentId.trim();
  if (!segmentId) return [...entries];

  const arrivedAtMs = input.arrivedAtMs ?? Date.now();
  const timestampMs = input.timestampMs ?? arrivedAtMs;
  const source = input.source ?? 'transcription';
  const existingIndex = entries.findIndex((item) => item.segmentId === segmentId);

  if (existingIndex >= 0) {
    const existing = entries[existingIndex];
    let nextText = existing.text;

    if (input.mode === 'delta') {
      if (input.text.length > 0) {
        // Guard against duplicate replay of the same complete final payload.
        if (input.isFinal && existing.isFinal && normalizeComparableText(existing.text) === normalizeComparableText(input.text)) {
          nextText = existing.text;
        } else {
          nextText = existing.text + input.text;
        }
      }
    } else if (input.text.trim().length > 0) {
      nextText = input.text;
    }

    const nextIsFinal = existing.isFinal || input.isFinal;
    if (
      nextText === existing.text &&
      nextIsFinal === existing.isFinal &&
      existing.role === input.role
    ) {
      return [...entries];
    }

    const updated: VoiceTranscriptEntry = {
      ...existing,
      role: input.role,
      text: nextText,
      isFinal: nextIsFinal,
      participantIdentity: input.participantIdentity ?? existing.participantIdentity,
      transcribedTrackId: input.transcribedTrackId ?? existing.transcribedTrackId,
    };

    const next = entries.slice();
    next[existingIndex] = updated;
    return next;
  }

  // Ignore empty non-final placeholder chunks before any visible text arrives.
  if (!input.text.trim()) {
    return [...entries];
  }

  // Symmetrically deduplicate echoed user transcriptions against recent local chat turns
  // using local client arrival times so >5s server/client clock skew or fast echoes never duplicate bubbles.
  if (input.role === 'user' && (source === 'transcription' || source === 'chat')) {
    const counterpartSource: VoiceTranscriptEntry['source'] =
      source === 'transcription' ? 'chat' : 'transcription';
    const normalizedIncoming = normalizeComparableText(input.text);
    const recentMatchIndex = findRecentMatchingUserEntry(
      entries,
      counterpartSource,
      normalizedIncoming,
      arrivedAtMs,
    );
    if (recentMatchIndex >= 0) {
      const existing = entries[recentMatchIndex];
      const next = entries.slice();
      next[recentMatchIndex] = {
        ...existing,
        // Prefer the server-assigned transcription segmentId so later interim/final updates still match.
        segmentId: source === 'transcription' ? segmentId : existing.segmentId,
        isFinal: existing.isFinal || input.isFinal,
        arrivedAtMs: existing.arrivedAtMs ?? arrivedAtMs,
        transcribedTrackId: input.transcribedTrackId ?? existing.transcribedTrackId,
      };
      return next;
    }
  }

  const created: VoiceTranscriptEntry = {
    id: `${source}:${segmentId}`,
    segmentId,
    role: input.role,
    text: input.text,
    isFinal: input.isFinal,
    timestampMs,
    arrivedAtMs,
    participantIdentity: input.participantIdentity,
    transcribedTrackId: input.transcribedTrackId,
    source,
  };

  const next = [...entries, created];
  if (next.length > MAX_TRANSCRIPT_ENTRIES) {
    return next.slice(next.length - MAX_TRANSCRIPT_ENTRIES);
  }
  return next;
}

function findRecentMatchingUserEntry(
  entries: readonly VoiceTranscriptEntry[],
  expectedSource: VoiceTranscriptEntry['source'],
  normalizedText: string,
  arrivedAtMs: number,
): number {
  for (let i = entries.length - 1; i >= Math.max(0, entries.length - 6); i -= 1) {
    const entry = entries[i];
    if (entry.source !== expectedSource || entry.role !== 'user') continue;
    const entryArrivalMs = entry.arrivedAtMs ?? entry.timestampMs;
    if (Math.abs(arrivedAtMs - entryArrivalMs) > 5_000) continue;
    if (normalizeComparableText(entry.text) === normalizedText) {
      return i;
    }
  }
  return -1;
}

/**
 * Removes an optimistic segment by `segmentId` (for example, when text delivery fails and rolls back).
 */
export function removeTranscriptSegment(
  entries: readonly VoiceTranscriptEntry[],
  segmentId: string,
): VoiceTranscriptEntry[] {
  const index = entries.findIndex((item) => item.segmentId === segmentId);
  if (index < 0) return [...entries];
  const next = entries.slice();
  next.splice(index, 1);
  return next;
}

/**
 * Marks a streaming segment as final when its `TextStreamReader` finishes cleanly.
 */
export function finalizeTranscriptSegment(
  entries: readonly VoiceTranscriptEntry[],
  segmentId: string,
): VoiceTranscriptEntry[] {
  const index = entries.findIndex((item) => item.segmentId === segmentId);
  if (index < 0 || entries[index].isFinal) return [...entries];
  const next = entries.slice();
  next[index] = { ...entries[index], isFinal: true };
  return next;
}
