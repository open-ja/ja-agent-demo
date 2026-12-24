import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareDualCursor,
  formatDualCursor,
  isStreamGapEvent,
  normalizeDualCursor,
  parseDualCursor,
  resolveLastEventId,
} from '../dualCursor.ts';

test('parseDualCursor parses canonical journalCursor:epoch:liveSeq tokens', () => {
  const parsed = parseDualCursor('12:boot-epoch-1:47');
  assert.deepEqual(parsed, {
    journalCursor: 12,
    epoch: 'boot-epoch-1',
    liveSeq: 47,
    raw: '12:boot-epoch-1:47',
  });
  assert.equal(parseDualCursor('42'), null);
  assert.equal(parseDualCursor(''), null);
  assert.equal(parseDualCursor('abc:ep:1'), null);
  assert.equal(parseDualCursor('1::2'), null);
  for (const token of ['1:e:', '1e3:e:2', '0x10:e:3', '1 :e:2', '1:e: 2']) {
    assert.equal(parseDualCursor(token), null, `${token} must use decimal digits without internal whitespace`);
  }
});

test('formatDualCursor normalizes negative or non-finite values safely', () => {
  assert.equal(formatDualCursor(5.9, 'ep-2', 9.2), '5:ep-2:9');
  assert.equal(formatDualCursor(-1, ' ', Number.NaN), '0:0:0');
});

test('compareDualCursor detects advance, duplicate, and epoch-changed transitions', () => {
  assert.equal(compareDualCursor('5:ep-1:10', '5:ep-1:10'), 'duplicate');
  assert.equal(compareDualCursor('5:ep-1:10', '5:ep-1:9'), 'duplicate');
  assert.equal(compareDualCursor('5:ep-1:10', '4:ep-1:99'), 'duplicate');
  assert.equal(compareDualCursor('5:ep-1:10', '5:ep-1:11'), 'advance');
  assert.equal(compareDualCursor('5:ep-1:10', '6:ep-1:0'), 'advance');
  assert.equal(compareDualCursor('5:ep-1:10', '1:ep-2:0'), 'epoch-changed');
  assert.equal(compareDualCursor(null, '1:ep-1:0'), 'advance');
});

test('normalizeDualCursor aligns numeric wire cursors and string dual cursors', () => {
  assert.equal(normalizeDualCursor('12:ep-1:4', 'ep-2'), '12:ep-1:4');
  assert.equal(normalizeDualCursor(' 7:ep-1:0 '), '7:ep-1:0');
  assert.equal(normalizeDualCursor(0, 'ep-1'), '0:ep-1:0');
  assert.equal(normalizeDualCursor(42, 'ep-1'), '42:ep-1:0');
  assert.equal(normalizeDualCursor(42.9, 'ep-1'), '42:ep-1:0');
  assert.equal(normalizeDualCursor('42', 'ep-1'), '42:ep-1:0');
  assert.equal(normalizeDualCursor(42, null), null);
  assert.equal(normalizeDualCursor('42', ''), null);
  assert.equal(normalizeDualCursor(-1, 'ep-1'), null);
  assert.equal(normalizeDualCursor(Number.NaN, 'ep-1'), null);
  assert.equal(normalizeDualCursor(null, 'ep-1'), null);
  assert.equal(normalizeDualCursor(undefined, 'ep-1'), null);
  assert.equal(normalizeDualCursor('invalid', 'ep-1'), null);
});

test('isStreamGapEvent recognizes canonical stream.gap only', () => {
  assert.equal(isStreamGapEvent('stream.gap'), true);
  assert.equal(isStreamGapEvent('STREAM.GAP'), true);
  assert.equal(isStreamGapEvent('stream_gap'), false);
  assert.equal(isStreamGapEvent('run.started'), false);
});

test('resolveLastEventId prefers canonical dual cursor over numeric fallback', () => {
  assert.equal(resolveLastEventId('3:ep-1:8', 'ep-1', 2), '3:ep-1:8');
  assert.equal(resolveLastEventId(null, 'ep-1', 7), '0:ep-1:7');
  assert.equal(resolveLastEventId(null, null, 7), '7');
});
