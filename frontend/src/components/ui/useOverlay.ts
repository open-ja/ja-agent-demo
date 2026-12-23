/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useId, useRef } from 'react';
import { isTopOverlay, popOverlay, pushOverlay } from './overlayStack.ts';

export interface UseOverlayOptions {
  /** Overrides dismissability (e.g., while submitting); Escape is still consumed when top. */
  canDismiss?: boolean;
  /** Runs the capture-phase Escape listener so nested surfaces dismiss deterministically. */
  capture?: boolean;
}

/**
 * Registers a React overlay surface on the shared LIFO overlay stack and handles Escape
 * exclusively when this surface is the topmost open overlay.
 *
 * @author kongweiguang
 */
export function useOverlay(
  open: boolean,
  onClose: () => void,
  options: UseOverlayOptions = {},
): string {
  const id = useId();
  const onCloseRef = useRef(onClose);
  const canDismissRef = useRef(options.canDismiss ?? true);
  onCloseRef.current = onClose;
  canDismissRef.current = options.canDismiss ?? true;
  const capture = options.capture ?? true;

  useEffect(() => {
    if (!open) return;
    pushOverlay(id);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (!isTopOverlay(id)) return;
      event.preventDefault();
      event.stopPropagation();
      if (canDismissRef.current) {
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown, capture);
    return () => {
      document.removeEventListener('keydown', onKeyDown, capture);
      popOverlay(id);
    };
  }, [open, id, capture]);

  return id;
}
