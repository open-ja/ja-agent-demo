/* SPDX-License-Identifier: Apache-2.0 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectWebGLSupport, resolveStageKind } from '../stage/StageRenderer.ts';

/**
 * Unit tests for deterministic Digital Human stage selection and fallback policies.
 *
 * @author kongweiguang
 */

test('resolveStageKind prioritizes remote-video whenever a remote VideoTrack is present', () => {
  const fromAura = resolveStageKind({
    preferredMode: 'aura',
    hasRemoteVideo: true,
    webglSupported: true,
    reducedMotion: false,
  });
  assert.deepEqual(fromAura, {
    kind: 'remote-video',
    reason: 'remote-video-track',
    reducedMotion: false,
  });

  const fromReducedMotion = resolveStageKind({
    preferredMode: 'bar',
    hasRemoteVideo: true,
    webglSupported: false,
    reducedMotion: true,
  });
  assert.deepEqual(fromReducedMotion, {
    kind: 'remote-video',
    reason: 'remote-video-track',
    reducedMotion: true,
  });
});

test('resolveStageKind falls back from aura to calm bar under prefers-reduced-motion', () => {
  const result = resolveStageKind({
    preferredMode: 'aura',
    hasRemoteVideo: false,
    webglSupported: true,
    reducedMotion: true,
  });
  assert.deepEqual(result, {
    kind: 'bar',
    reason: 'reduced-motion-fallback',
    reducedMotion: true,
  });
});

test('resolveStageKind falls back from aura to bar when WebGL is unavailable', () => {
  const result = resolveStageKind({
    preferredMode: 'aura',
    hasRemoteVideo: false,
    webglSupported: false,
    reducedMotion: false,
  });
  assert.deepEqual(result, {
    kind: 'bar',
    reason: 'webgl-unavailable-fallback',
    reducedMotion: false,
  });
});

test('resolveStageKind honors user-selected aura or bar when capabilities allow', () => {
  assert.deepEqual(
    resolveStageKind({
      preferredMode: 'aura',
      hasRemoteVideo: false,
      webglSupported: true,
      reducedMotion: false,
    }),
    {
      kind: 'aura',
      reason: 'user-selected',
      reducedMotion: false,
    },
  );

  assert.deepEqual(
    resolveStageKind({
      preferredMode: 'bar',
      hasRemoteVideo: false,
      webglSupported: true,
      reducedMotion: false,
    }),
    {
      kind: 'bar',
      reason: 'user-selected',
      reducedMotion: false,
    },
  );
});

test('detectWebGLSupport probes webgl with AuraStage attributes and immediately releases context', () => {
  const originalDocument = globalThis.document;
  let lost = false;
  let probedContextId = '';
  let probedAttrs: Record<string, unknown> | undefined;

  (globalThis as unknown as { document: unknown }).document = {
    createElement: () => ({
      getContext: (id: string, attrs?: Record<string, unknown>) => {
        probedContextId = id;
        probedAttrs = attrs;
        return {
          getExtension: (name: string) =>
            name === 'WEBGL_lose_context'
              ? {
                  loseContext: () => {
                    lost = true;
                  },
                }
              : null,
        };
      },
    }),
  };

  try {
    assert.equal(detectWebGLSupport(), true);
    assert.equal(probedContextId, 'webgl');
    assert.equal(probedAttrs?.alpha, true);
    assert.equal(probedAttrs?.antialias, true);
    assert.equal(lost, true);
  } finally {
    (globalThis as unknown as { document: unknown }).document = originalDocument;
  }
});
