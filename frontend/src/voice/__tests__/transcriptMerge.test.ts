/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  finalizeTranscriptSegment,
  inferTranscriptRole,
  mergeTranscriptEntry,
  parseTranscriptionFinal,
  removeTranscriptSegment,
} from '../transcriptMerge.ts';
import type { VoiceTranscriptEntry } from '../voiceTypes.ts';

/**
 * Unit tests for LiveKit `lk.transcription` streaming chunk merging, deduplication,
 * chronological ordering, and role inference.
 *
 * @author kongweiguang
 */

test('mergeTranscriptEntry accumulates streaming delta chunks by segmentId in order', () => {
  let entries: VoiceTranscriptEntry[] = [];

  entries = mergeTranscriptEntry(entries, {
    segmentId: 'seg-1',
    role: 'assistant',
    text: '你好，',
    mode: 'delta',
    isFinal: false,
    timestampMs: 1000,
  });
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'seg-1',
    role: 'assistant',
    text: '我是 Ja 语音助手。',
    mode: 'delta',
    isFinal: false,
    timestampMs: 1050,
  });
  entries = finalizeTranscriptSegment(entries, 'seg-1');

  assert.equal(entries.length, 1);
  assert.equal(entries[0].segmentId, 'seg-1');
  assert.equal(entries[0].role, 'assistant');
  assert.equal(entries[0].text, '你好，我是 Ja 语音助手。');
  assert.equal(entries[0].isFinal, true);
  assert.equal(entries[0].timestampMs, 1000);
});

test('mergeTranscriptEntry updates existing segment in place without disturbing order', () => {
  let entries: VoiceTranscriptEntry[] = [];

  entries = mergeTranscriptEntry(entries, {
    segmentId: 'user-1',
    role: 'user',
    text: '今天几号',
    mode: 'replace',
    isFinal: false,
    timestampMs: 1000,
  });
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'agent-1',
    role: 'assistant',
    text: '让我查一下',
    mode: 'delta',
    isFinal: false,
    timestampMs: 1200,
  });
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'user-1',
    role: 'user',
    text: '今天几号？',
    mode: 'replace',
    isFinal: true,
    timestampMs: 1300,
  });

  assert.equal(entries.length, 2);
  assert.equal(entries[0].segmentId, 'user-1');
  assert.equal(entries[0].text, '今天几号？');
  assert.equal(entries[0].isFinal, true);
  assert.equal(entries[1].segmentId, 'agent-1');
});

test('mergeTranscriptEntry deduplicates immediate transcription echo of local chat send', () => {
  let entries: VoiceTranscriptEntry[] = [];

  entries = mergeTranscriptEntry(entries, {
    segmentId: 'chat_abc',
    role: 'user',
    text: '帮我算一下 23 * 19',
    mode: 'replace',
    isFinal: true,
    timestampMs: 5000,
    source: 'chat',
  });

  entries = mergeTranscriptEntry(entries, {
    segmentId: 'lk-seg-77',
    role: 'user',
    text: '帮我算一下 23 * 19',
    mode: 'replace',
    isFinal: true,
    timestampMs: 5800,
    source: 'transcription',
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].segmentId, 'lk-seg-77');
  assert.equal(entries[0].text, '帮我算一下 23 * 19');
});

test('mergeTranscriptEntry ignores empty whitespace chunks and duplicate final replay', () => {
  let entries: VoiceTranscriptEntry[] = [];

  entries = mergeTranscriptEntry(entries, {
    segmentId: 'empty-1',
    role: 'assistant',
    text: '   ',
    mode: 'delta',
    isFinal: false,
  });
  assert.equal(entries.length, 0);

  entries = mergeTranscriptEntry(entries, {
    segmentId: 'seg-dup',
    role: 'assistant',
    text: '已查询完成',
    mode: 'delta',
    isFinal: true,
  });
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'seg-dup',
    role: 'assistant',
    text: '已查询完成',
    mode: 'delta',
    isFinal: true,
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, '已查询完成');
});

test('inferTranscriptRole and parseTranscriptionFinal distinguish user vs assistant accurately', () => {
  const localTracks = new Set(['TR_MIC_1']);

  assert.equal(
    inferTranscriptRole({
      participantIdentity: 'ja-voice-agent',
      localParticipantIdentity: 'ja-user-1',
      agentIdentity: 'ja-voice-agent',
      attributes: { 'lk.transcribed_track_id': 'TR_MIC_1' },
      localTrackIds: localTracks,
    }),
    'user',
  );

  assert.equal(
    inferTranscriptRole({
      participantIdentity: 'ja-user-1',
      localParticipantIdentity: 'ja-user-1',
      agentIdentity: 'ja-voice-agent',
    }),
    'user',
  );

  assert.equal(
    inferTranscriptRole({
      participantIdentity: 'ja-voice-agent',
      localParticipantIdentity: 'ja-user-1',
      agentIdentity: 'ja-voice-agent',
    }),
    'assistant',
  );

  assert.equal(parseTranscriptionFinal({ 'lk.transcription_final': 'true' }), true);
  assert.equal(parseTranscriptionFinal({ 'lk.transcription_final': '1' }), true);
  assert.equal(parseTranscriptionFinal({ 'lk.transcription_final': 'false' }), false);
  assert.equal(parseTranscriptionFinal(undefined), false);
});

test('mergeTranscriptEntry deduplicates symmetrically despite >5s server/client timestamp skew', () => {
  // Case 1: chat arrives first, echoed transcription has server clock 60s ahead
  let entries: VoiceTranscriptEntry[] = [];
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'chat_1',
    role: 'user',
    text: '帮我查一下今天的日程',
    mode: 'replace',
    isFinal: true,
    timestampMs: 1_000_000,
    arrivedAtMs: 2_000,
    source: 'chat',
  });
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'lk_seg_echo_1',
    role: 'user',
    text: '帮我查一下今天的日程',
    mode: 'replace',
    isFinal: true,
    timestampMs: 1_060_000, // 60s clock skew
    arrivedAtMs: 2_400, // arrived 400ms later locally
    source: 'transcription',
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].segmentId, 'lk_seg_echo_1');

  // Case 2: transcription arrives BEFORE chat (reverse order) with 60s clock skew
  let reverseEntries: VoiceTranscriptEntry[] = [];
  reverseEntries = mergeTranscriptEntry(reverseEntries, {
    segmentId: 'lk_seg_echo_2',
    role: 'user',
    text: '明早九点提醒我开会',
    mode: 'replace',
    isFinal: true,
    timestampMs: 2_060_000,
    arrivedAtMs: 5_000,
    source: 'transcription',
  });
  reverseEntries = mergeTranscriptEntry(reverseEntries, {
    segmentId: 'chat_2',
    role: 'user',
    text: '明早九点提醒我开会',
    mode: 'replace',
    isFinal: true,
    timestampMs: 2_000_000,
    arrivedAtMs: 5_200,
    source: 'chat',
  });
  assert.equal(reverseEntries.length, 1);
  assert.equal(reverseEntries[0].segmentId, 'lk_seg_echo_2');

  // Case 3: identical text sent >5s apart locally stays two distinct bubbles
  reverseEntries = mergeTranscriptEntry(reverseEntries, {
    segmentId: 'chat_3',
    role: 'user',
    text: '明早九点提醒我开会',
    mode: 'replace',
    isFinal: true,
    timestampMs: 2_010_000,
    arrivedAtMs: 12_000,
    source: 'chat',
  });
  assert.equal(reverseEntries.length, 2);
});

test('removeTranscriptSegment rolls back an optimistic entry by segmentId', () => {
  let entries: VoiceTranscriptEntry[] = [];
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'chat_keep',
    role: 'user',
    text: '保留消息',
    mode: 'replace',
    isFinal: true,
    source: 'chat',
  });
  entries = mergeTranscriptEntry(entries, {
    segmentId: 'chat_rollback',
    role: 'user',
    text: '发送失败的消息',
    mode: 'replace',
    isFinal: true,
    source: 'chat',
  });

  const next = removeTranscriptSegment(entries, 'chat_rollback');
  assert.equal(next.length, 1);
  assert.equal(next[0].segmentId, 'chat_keep');
});
