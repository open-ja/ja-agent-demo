/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_VOICE_EVENT_BYTES,
  applyVoiceEventToToolActivities,
  parseJaVoiceEvent,
} from '../voiceEventParser.ts';
import type { VoiceToolActivity } from '../voiceTypes.ts';

const encoder = new TextEncoder();

/**
 * Unit tests for defensive `ja.voice.event` DataPacket parsing and tool activity projection.
 *
 * @author kongweiguang
 */

test('parseJaVoiceEvent parses valid v1 tool.start, tool.end, run.suspended, and avatar.cue events', () => {
  const startPayload = encoder.encode(
    JSON.stringify({
      v: 1,
      type: 'tool.start',
      turnId: 'run-42',
      timestampMs: 1735478400000,
      toolCallId: 'call_1',
      toolName: 'system_time',
      status: 'running',
      summary: '获取当前时间',
    }),
  );

  const parsedStart = parseJaVoiceEvent(startPayload);
  assert.ok(parsedStart);
  assert.equal(parsedStart.type, 'tool.start');
  assert.equal(parsedStart.toolName, 'system_time');
  assert.equal(parsedStart.status, 'running');
  assert.equal(parsedStart.summary, '获取当前时间');

  const cue = parseJaVoiceEvent(
    JSON.stringify({
      v: 1,
      type: 'avatar.cue',
      cue: 'nod',
    }),
    9999,
  );
  assert.ok(cue);
  assert.equal(cue.type, 'avatar.cue');
  assert.equal(cue.cue, 'nod');
  assert.equal(cue.timestampMs, 9999);

  const suspended = parseJaVoiceEvent(
    JSON.stringify({
      v: 1,
      type: 'run.suspended',
      summary: '需要人工审批退款',
    }),
  );
  assert.ok(suspended);
  assert.equal(suspended.type, 'run.suspended');
  assert.equal(suspended.summary, '需要人工审批退款');
});

test('parseJaVoiceEvent rejects malformed, unknown-version, unknown-type, and oversized payloads', () => {
  assert.equal(parseJaVoiceEvent(null), null);
  assert.equal(parseJaVoiceEvent(undefined), null);
  assert.equal(parseJaVoiceEvent(''), null);
  assert.equal(parseJaVoiceEvent(new Uint8Array(0)), null);
  assert.equal(parseJaVoiceEvent('{bad json'), null);
  assert.equal(parseJaVoiceEvent('[]'), null);
  assert.equal(parseJaVoiceEvent(JSON.stringify({ v: 2, type: 'tool.start', toolName: 'x' })), null);
  assert.equal(parseJaVoiceEvent(JSON.stringify({ v: 1, type: 'unknown.event' })), null);
  assert.equal(parseJaVoiceEvent(JSON.stringify({ v: 1, type: 'tool.start' })), null);
  assert.equal(parseJaVoiceEvent(JSON.stringify({ v: 1, type: 'avatar.cue' })), null);

  const oversized = new Uint8Array(MAX_VOICE_EVENT_BYTES + 16);
  oversized.fill(0x20);
  assert.equal(parseJaVoiceEvent(oversized), null);
});

test('applyVoiceEventToToolActivities tracks tool lifecycle updates in place', () => {
  let activities: VoiceToolActivity[] = [];

  const start = parseJaVoiceEvent(
    JSON.stringify({
      v: 1,
      type: 'tool.start',
      toolCallId: 'call_9',
      toolName: 'calculate',
      summary: '计算表达式',
      timestampMs: 1000,
    }),
  )!;
  activities = applyVoiceEventToToolActivities(activities, start);
  assert.equal(activities.length, 1);
  assert.equal(activities[0].status, 'running');
  assert.equal(activities[0].toolName, 'calculate');

  const end = parseJaVoiceEvent(
    JSON.stringify({
      v: 1,
      type: 'tool.end',
      toolCallId: 'call_9',
      toolName: 'calculate',
      status: 'succeeded',
      summary: '结果 437',
      timestampMs: 1450,
    }),
  )!;
  activities = applyVoiceEventToToolActivities(activities, end);
  assert.equal(activities.length, 1);
  assert.equal(activities[0].status, 'succeeded');
  assert.equal(activities[0].summary, '结果 437');
  assert.equal(activities[0].startedAtMs, 1000);
  assert.equal(activities[0].updatedAtMs, 1450);
});
