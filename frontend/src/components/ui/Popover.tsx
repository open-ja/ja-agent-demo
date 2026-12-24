/* SPDX-License-Identifier: Apache-2.0 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/utils';
import { useOverlay } from './useOverlay';
import { focusableSelector, shouldRestoreDesktopPopoverFocus, useFocusTrap } from './useFocusTrap';

export interface PopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  id?: string;
  role?: 'dialog' | 'listbox' | 'menu';
  ariaLabel: string;
  preferredPlacement?: 'top' | 'bottom';
  align?: 'start' | 'end';
  /** Desired desktop width in px (clamped inside viewport margins). */
  widthPx?: number;
  className?: string;
  /** Renders as a sleek bottom sheet with backdrop on `<640px` mobile viewports. */
  mobileSheet?: boolean;
  restoreFocus?: boolean;
  children: ReactNode;
}

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;
const MOBILE_BREAKPOINT = 640;

interface FixedPosition {
  top: number;
  left: number;
  maxHeight: number;
  width: number;
}

function useIsMobileViewport(enabled: boolean): boolean {
  const [mobile, setMobile] = useState(() => (
    enabled && typeof window !== 'undefined' && window.innerWidth < MOBILE_BREAKPOINT
  ));

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setMobile(false);
      return;
    }
    const media = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
    const update = (): void => setMobile(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [enabled]);

  return mobile;
}

/**
 * Collision-aware portal popover clamped within the viewport on desktop and presented as a
 * bottom sheet on `<640px` mobile screens so composer/header controls never clip at 375px.
 *
 * @author kongweiguang
 */
export function Popover({
  open,
  onClose,
  anchorRef,
  id,
  role = 'dialog',
  ariaLabel,
  preferredPlacement = 'top',
  align = 'start',
  widthPx = 320,
  className,
  mobileSheet = true,
  restoreFocus = true,
  children,
}: PopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobileViewport(mobileSheet);
  const [position, setPosition] = useState<FixedPosition | null>(null);
  const desktopCloseReasonRef = useRef<'escape' | 'outside-focusable' | null>(null);
  const closeStateRef = useRef({ open, isMobile, restoreFocus });
  closeStateRef.current = { open, isMobile, restoreFocus };

  const dismiss = useCallback(() => {
    desktopCloseReasonRef.current = 'escape';
    onClose();
  }, [onClose]);

  const overlayId = useOverlay(open, dismiss, { capture: true });
  useFocusTrap(open && isMobile, panelRef, overlayId, restoreFocus ? anchorRef : null);

  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    desktopCloseReasonRef.current = null;
    return () => {
      const closeState = closeStateRef.current;
      const reason = desktopCloseReasonRef.current;
      desktopCloseReasonRef.current = null;
      if (closeState.isMobile || !closeState.restoreFocus) return;
      if (!shouldRestoreDesktopPopoverFocus({
        activeElement: document.activeElement,
        panel,
        body: document.body,
        dismissedWithEscape: reason === 'escape',
        outsideFocusableTarget: reason === 'outside-focusable',
      })) return;
      const anchor = anchorRef.current;
      if (anchor?.isConnected) anchor.focus();
    };
  }, [open, anchorRef]);

  const computePosition = useCallback(() => {
    if (!open || isMobile || !anchorRef.current) return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxAllowedWidth = Math.max(220, vw - VIEWPORT_MARGIN * 2);
    const width = Math.min(widthPx, maxAllowedWidth);

    const measuredHeight = panelRef.current?.scrollHeight ?? 320;
    const spaceAbove = Math.max(0, anchorRect.top - VIEWPORT_MARGIN - ANCHOR_GAP);
    const spaceBelow = Math.max(0, vh - anchorRect.bottom - VIEWPORT_MARGIN - ANCHOR_GAP);

    let placeTop = preferredPlacement === 'top';
    if (placeTop && spaceAbove < Math.min(measuredHeight, 220) && spaceBelow > spaceAbove) {
      placeTop = false;
    } else if (!placeTop && spaceBelow < Math.min(measuredHeight, 220) && spaceAbove > spaceBelow) {
      placeTop = true;
    }

    const maxHeight = Math.max(120, placeTop ? spaceAbove : spaceBelow);
    const renderedHeight = Math.min(measuredHeight, maxHeight);
    const top = placeTop
      ? Math.max(VIEWPORT_MARGIN, anchorRect.top - ANCHOR_GAP - renderedHeight)
      : Math.min(vh - VIEWPORT_MARGIN - Math.min(renderedHeight, maxHeight), anchorRect.bottom + ANCHOR_GAP);

    let left = align === 'end' ? anchorRect.right - width : anchorRect.left;
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - VIEWPORT_MARGIN - width));

    setPosition({ top, left, maxHeight, width });
  }, [open, isMobile, anchorRef, widthPx, preferredPlacement, align]);

  useLayoutEffect(() => {
    if (!open || isMobile) {
      setPosition(null);
      return;
    }
    computePosition();
    const raf = requestAnimationFrame(computePosition);
    return () => cancelAnimationFrame(raf);
  }, [open, isMobile, computePosition, children]);

  useEffect(() => {
    if (!open || isMobile) return;
    const onResizeOrScroll = (): void => computePosition();
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [open, isMobile, computePosition]);

  // Desktop outside-click dismissal (ignoring clicks inside the trigger or the portal panel).
  useEffect(() => {
    if (!open || isMobile) return;
    const handleOutside = (event: Event): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      const targetElement = target instanceof Element ? target : null;
      desktopCloseReasonRef.current = targetElement?.closest(focusableSelector)
        ? 'outside-focusable'
        : null;
      onClose();
    };
    document.addEventListener('pointerdown', handleOutside, true);
    return () => document.removeEventListener('pointerdown', handleOutside, true);
  }, [open, isMobile, onClose, anchorRef]);

  // Lock body scroll on mobile bottom sheet so background chat never scrolls underneath.
  useEffect(() => {
    if (!open || !isMobile) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [open, isMobile]);

  if (!open || typeof document === 'undefined') return null;

  if (isMobile) {
    return createPortal(
      <div className="fixed inset-0 z-[72] flex items-end justify-center sm:hidden" data-popover-sheet>
        <button
          type="button"
          className="absolute inset-0 cursor-default bg-black/40 backdrop-blur-[2px]"
          onClick={dismiss}
          aria-label={`关闭${ariaLabel}`}
          tabIndex={-1}
        />
        <div
          ref={panelRef}
          id={id}
          role={role}
          aria-label={ariaLabel}
          tabIndex={-1}
          className={cn(
            'safe-bottom relative max-h-[82dvh] w-full animate-fade-slide overflow-y-auto overscroll-contain rounded-t-2xl border-t border-line bg-surface p-4 shadow-float focus:outline-none',
            className,
          )}
        >
          <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-line" aria-hidden="true" />
          {children}
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      ref={panelRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      data-popover-root
      style={position ? {
        position: 'fixed',
        top: `${position.top}px`,
        left: `${position.left}px`,
        width: `${position.width}px`,
        maxHeight: `${position.maxHeight}px`,
      } : {
        position: 'fixed',
        top: '-9999px',
        left: '-9999px',
        width: `${widthPx}px`,
        visibility: 'hidden',
      }}
      className={cn(
        'z-[70] animate-fade-slide overflow-y-auto overscroll-contain rounded-2xl border border-line bg-surface p-4 shadow-float focus:outline-none',
        className,
      )}
    >
      {children}
    </div>,
    document.body,
  );
}
