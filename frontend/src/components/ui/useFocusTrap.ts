/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect } from 'react';
import type { RefObject } from 'react';
import { isTopOverlay } from './overlayStack.ts';

export const focusableSelector = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"]):not([disabled])',
].join(',');

/** Decides whether a desktop popover close should return focus to its trigger.
 *
 * @author kongweiguang
 */
export function shouldRestoreDesktopPopoverFocus(options: {
  activeElement: Element | null;
  panel: Pick<HTMLElement, 'contains'> | null;
  body: Element | null;
  dismissedWithEscape: boolean;
  outsideFocusableTarget: boolean;
}): boolean {
  if (options.dismissedWithEscape) return true;
  if (options.outsideFocusableTarget) return false;
  return options.activeElement === null
    || options.activeElement === options.body
    || Boolean(options.activeElement && options.panel?.contains(options.activeElement));
}

/** Keeps keyboard focus inside the topmost modal surface and restores its trigger on close.
 *
 * @author kongweiguang
 */
export function useFocusTrap(
  active: boolean,
  panelRef: RefObject<HTMLElement | null>,
  overlayId: string,
  restoreFocusRef?: RefObject<HTMLElement | null> | null,
): void {
  useEffect(() => {
    if (!active) return;
    const panel = panelRef.current;
    if (!panel) return;
    const returnFocus = restoreFocusRef === null
      ? null
      : restoreFocusRef?.current ?? document.activeElement as HTMLElement | null;
    const focusTimer = window.setTimeout(() => {
      const first = panel.querySelector<HTMLElement>(focusableSelector);
      (first ?? panel).focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || !isTopOverlay(overlayId)) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(focusableSelector));
      if (!focusable.length) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeElement = document.activeElement;
      if (event.shiftKey && (activeElement === first || !panel.contains(activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (activeElement === last || !panel.contains(activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown, true);
      if (returnFocus?.isConnected) returnFocus.focus();
    };
  }, [active, panelRef, overlayId, restoreFocusRef]);
}
