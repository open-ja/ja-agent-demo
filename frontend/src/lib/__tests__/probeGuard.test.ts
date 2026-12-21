import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isProbeResultCurrent, resolveProbeResult } from '../probeGuard.ts';

/**
 * 10.5: Stale connection-probe revision guard tests.
 *
 * These import DIRECTLY from the production module `probeGuard.ts` — zero duplicated logic.
 * When the form revision advances while a probe is in flight, BOTH the inline result AND the
 * toast must be suppressed.
 */

test('10.5: probe result is current when revision has not advanced', () => {
  assert.equal(isProbeResultCurrent(5, 5), true);
});

test('10.5: probe result is stale when revision advanced', () => {
  assert.equal(isProbeResultCurrent(5, 6), false);
  assert.equal(isProbeResultCurrent(5, 10), false);
});

test('10.5: resolveProbeResult returns the value when current', () => {
  const result = { ok: true, latencyMs: 42, model: 'test', reply: 'hi' };
  assert.equal(resolveProbeResult(3, 3, result), result);
});

test('10.5: resolveProbeResult returns undefined when stale (inline result suppressed)', () => {
  const result = { ok: true, latencyMs: 42, model: 'test', reply: 'hi' };
  assert.equal(resolveProbeResult(3, 4, result), undefined);
});

test('10.5: resolveProbeResult suppresses error values when stale (toast suppressed)', () => {
  const error = new Error('connection failed');
  assert.equal(resolveProbeResult(3, 3, error), error);
  assert.equal(resolveProbeResult(3, 7, error), undefined);
});

test('10.5: simulate full stale-probe flow — form edit during flight discards both inline + toast', () => {
  // Probe starts at revision 0.
  const reqRevision = 0;
  let currentRevision = 0;
  let inlineResult: unknown = null;
  let toastShown = false;

  // User edits the form while the probe is in flight → revision bumps.
  currentRevision += 1;

  // Probe completes. Both inline result and toast go through resolveProbeResult.
  const probeResult = { ok: true, latencyMs: 100, model: 'm', reply: 'r' };
  const appliedInline = resolveProbeResult(reqRevision, currentRevision, probeResult);
  if (appliedInline !== undefined) {
    inlineResult = appliedInline;
    toastShown = true;
  }

  assert.equal(inlineResult, null, 'stale inline result must be discarded');
  assert.equal(toastShown, false, 'stale toast must be suppressed');
});

test('10.5: simulate current-probe flow — no form edit means result is applied', () => {
  const reqRevision = 0;
  const currentRevision = 0;
  const probeResult = { ok: true, latencyMs: 100, model: 'm', reply: 'r' };
  const applied = resolveProbeResult(reqRevision, currentRevision, probeResult);
  assert.equal(applied, probeResult);
});
