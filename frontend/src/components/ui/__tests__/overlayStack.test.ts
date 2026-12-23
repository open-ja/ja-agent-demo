/* SPDX-License-Identifier: Apache-2.0 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasOpenOverlay,
  isTopOverlay,
  peekOverlay,
  popOverlay,
  pushOverlay,
  resetOverlayStack,
} from '../overlayStack.ts';

test('overlayStack enforces LIFO topmost ownership and clean dismissal', () => {
  resetOverlayStack();
  assert.equal(hasOpenOverlay(), false);
  assert.equal(peekOverlay(), null);

  pushOverlay('sidebar');
  assert.equal(hasOpenOverlay(), true);
  assert.equal(isTopOverlay('sidebar'), true);

  pushOverlay('popover');
  assert.equal(isTopOverlay('sidebar'), false);
  assert.equal(isTopOverlay('popover'), true);

  pushOverlay('modal');
  assert.equal(peekOverlay(), 'modal');
  assert.equal(isTopOverlay('popover'), false);

  popOverlay('modal');
  assert.equal(isTopOverlay('popover'), true);

  // Re-pushing moves an existing ID to the top instead of duplicating.
  pushOverlay('sidebar');
  assert.equal(peekOverlay(), 'sidebar');
  popOverlay('sidebar');
  assert.equal(peekOverlay(), 'popover');

  popOverlay('popover');
  assert.equal(hasOpenOverlay(), false);
});
