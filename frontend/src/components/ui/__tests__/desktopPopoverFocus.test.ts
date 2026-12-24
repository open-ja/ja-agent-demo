/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldRestoreDesktopPopoverFocus } from '../useFocusTrap.ts';

const body = {} as unknown as Element;
const activeInsidePanel = {} as unknown as Element;
const activeOutsidePanel = {} as unknown as Element;
const panel = {
  contains: (element: Node | null) => element === activeInsidePanel,
} as Pick<HTMLElement, 'contains'>;

test('desktop popover restores trigger focus for Escape and panel or body focus', () => {
  assert.equal(shouldRestoreDesktopPopoverFocus({
    activeElement: activeOutsidePanel,
    panel,
    body,
    dismissedWithEscape: true,
    outsideFocusableTarget: false,
  }), true);
  assert.equal(shouldRestoreDesktopPopoverFocus({
    activeElement: activeInsidePanel,
    panel,
    body,
    dismissedWithEscape: false,
    outsideFocusableTarget: false,
  }), true);
  assert.equal(shouldRestoreDesktopPopoverFocus({
    activeElement: body,
    panel,
    body,
    dismissedWithEscape: false,
    outsideFocusableTarget: false,
  }), true);
  assert.equal(shouldRestoreDesktopPopoverFocus({
    activeElement: null,
    panel,
    body,
    dismissedWithEscape: false,
    outsideFocusableTarget: false,
  }), true);
});

test('desktop popover does not steal focus from an outside focusable click', () => {
  assert.equal(shouldRestoreDesktopPopoverFocus({
    activeElement: activeInsidePanel,
    panel,
    body,
    dismissedWithEscape: false,
    outsideFocusableTarget: true,
  }), false);
  assert.equal(shouldRestoreDesktopPopoverFocus({
    activeElement: activeOutsidePanel,
    panel,
    body,
    dismissedWithEscape: false,
    outsideFocusableTarget: false,
  }), false);
});
