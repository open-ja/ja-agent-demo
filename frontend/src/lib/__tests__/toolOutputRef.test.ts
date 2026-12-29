/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatToolOutputBytes,
  parseToolOutputPointer,
  parseToolOutputRef,
} from '../toolOutputRef.ts';

test('parseToolOutputPointer parses Ja OffloadingToolOutputProjector pointer text', () => {
  const text = [
    'line 1 header',
    '[full output offloaded: outputId=out-12345, totalBytes=102400, totalLines=3200; call read_tool_output to inspect specific lines or search]',
    'line 3200 footer',
  ].join('\n');

  const ref = parseToolOutputPointer(text);
  assert.ok(ref);
  assert.equal(ref.outputId, 'out-12345');
  assert.equal(ref.totalBytes, 102400);
  assert.equal(ref.totalLines, 3200);
  assert.equal(ref.previewText, text);
});

test('parseToolOutputPointer handles missing optional metrics and rejects non-pointers', () => {
  const minimal = parseToolOutputPointer('[full output offloaded: outputId=abc_99]');
  assert.deepEqual(minimal, {
    outputId: 'abc_99',
    previewText: '[full output offloaded: outputId=abc_99]',
  });

  assert.equal(parseToolOutputPointer('plain tool result without offload'), null);
  assert.equal(parseToolOutputPointer('[full output offloaded: totalBytes=100]'), null);
  assert.equal(parseToolOutputPointer(''), null);
});

test('parseToolOutputRef reads nested offload, details.offload, JSON strings, and flat objects', () => {
  const fromOffload = parseToolOutputRef({
    offload: { outputId: 'out-1', totalBytes: 65536, totalLines: 2100, reason: 'BYTE_LIMIT' },
  });
  assert.deepEqual(fromOffload, {
    outputId: 'out-1',
    totalBytes: 65536,
    totalLines: 2100,
    reason: 'BYTE_LIMIT',
  });

  const fromDetails = parseToolOutputRef({
    details: { offload: { outputId: 'out-2', totalBytes: 8192, totalLines: 400 } },
  });
  assert.deepEqual(fromDetails, {
    outputId: 'out-2',
    totalBytes: 8192,
    totalLines: 400,
  });

  const fromJsonString = parseToolOutputRef(JSON.stringify({
    offload: { outputId: 'out-3', totalBytes: '4096', totalLines: '120' },
  }));
  assert.equal(fromJsonString?.outputId, 'out-3');
  assert.equal(fromJsonString?.totalBytes, 4096);
  assert.equal(fromJsonString?.totalLines, 120);

  const fromPointer = parseToolOutputRef(
    'preview\n[full output offloaded: outputId=out-4, totalBytes=99999, totalLines=4500; call read_tool_output to inspect specific lines or search]',
  );
  assert.equal(fromPointer?.outputId, 'out-4');
  assert.equal(fromPointer?.totalBytes, 99999);
  assert.equal(fromPointer?.totalLines, 4500);

  assert.equal(parseToolOutputRef(null), null);
  assert.equal(parseToolOutputRef(undefined), null);
  assert.equal(parseToolOutputRef({ ok: true }), null);
  assert.equal(parseToolOutputRef('{not-json'), null);
});

test('formatToolOutputBytes formats B, KB, and MB compactly', () => {
  assert.equal(formatToolOutputBytes(undefined), null);
  assert.equal(formatToolOutputBytes(-1), null);
  assert.equal(formatToolOutputBytes(512), '512 B');
  assert.equal(formatToolOutputBytes(1536), '1.5 KB');
  assert.equal(formatToolOutputBytes(65536), '64 KB');
  assert.equal(formatToolOutputBytes(2 * 1024 * 1024), '2.0 MB');
});
