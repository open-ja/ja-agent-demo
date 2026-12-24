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

/** Returns whether a candidate element is keyboard-focusable and currently visible.
 *
 * Excludes roving-tabindex controls (`tabIndex < 0`, which still match `button:not([disabled])`)
 * and elements hidden via CSS or responsive breakpoints such as `hidden lg:inline-flex`.
 *
 * @author kongweiguang
 */
function isElementFocusable(element: HTMLElement): boolean {
  if (element.tabIndex < 0) return false;
  if (element.getAttribute('aria-hidden') === 'true') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
  }
  return element.offsetParent !== null || element.getClientRects().length > 0;
}

/** Collects visible, tab-reachable elements inside the trap container in DOM order.
 *
 * @author kongweiguang
 */
export function getFocusableElements(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(focusableSelector)).filter(isElementFocusable);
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
      const first = getFocusableElements(panel)[0];
      (first ?? panel).focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || !isTopOverlay(overlayId)) return;
      const focusable = getFocusableElements(panel);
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
