/* SPDX-License-Identifier: Apache-2.0 */

/**
 * Shared LIFO overlay stack so Escape always dismisses only the topmost open surface
 * (modal, drawer, popover, mobile sidebar, responsive inspector) and never falls through
 * to cancel an active agent run.
 *
 * Kept pure and DOM-free so Node's native TS test runner executes it directly.
 *
 * @author kongweiguang
 */

const stack: string[] = [];

/** Registers an overlay ID at the top of the stack (moving it up if already present). */
export function pushOverlay(id: string): void {
  const existingIndex = stack.indexOf(id);
  if (existingIndex !== -1) stack.splice(existingIndex, 1);
  stack.push(id);
}

/** Removes an overlay ID from the stack when closed or unmounted. */
export function popOverlay(id: string): void {
  const existingIndex = stack.indexOf(id);
  if (existingIndex !== -1) stack.splice(existingIndex, 1);
}

/** Returns true only when `id` is the topmost currently open overlay. */
export function isTopOverlay(id: string): boolean {
  return stack.length > 0 && stack[stack.length - 1] === id;
}

/** Returns true while any overlay surface is open and owns Escape. */
export function hasOpenOverlay(): boolean {
  return stack.length > 0;
}

/** Returns the current topmost overlay ID, or null when no overlay is open. */
export function peekOverlay(): string | null {
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

/** Clears the overlay stack (intended for isolated unit tests). */
export function resetOverlayStack(): void {
  stack.length = 0;
}
