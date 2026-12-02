"use client";

import { useCallback, useEffect, useId, type KeyboardEvent as ReactKeyboardEvent } from "react";

/** Tabbable controls in a panel (radio groups count once: their tab stop). */
const TABBABLE =
  'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex="0"]';

/**
 * Keyboard and focus behaviour of a panel that hangs off a chip in the
 * transcript bar (captions, audio):
 * - opening moves focus to the first match of `focusSelectors` in the panel;
 * - Escape closes it and hands focus back to the trigger, leaving the
 *   transcript selection behind it alone;
 * - tabbing off either end does the same (the panel is portaled to the end of
 *   the page, so tabbing on would land somewhere unrelated);
 * - in the desktop app, the title bar stops being a drag handle while it's
 *   open: the panel has no click-catching backdrop and a press on the drag
 *   strip never reaches the page, so that press couldn't close it otherwise
 *   (globals.css).
 * Returns the ids to wire the trigger, panel and title together.
 */
export function useAnchoredPanel({
  open,
  setOpen,
  focusSelectors,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Where focus goes on open: the first selector that matches, in order. */
  focusSelectors: readonly string[];
}) {
  const uid = useId();
  const triggerId = `${uid}-trigger`;
  const panelId = `${uid}-panel`;
  const titleId = `${uid}-title`;
  const focusKey = focusSelectors.join("\n");

  useEffect(() => {
    if (!open) return;
    const panel = document.getElementById(panelId);
    for (const selector of focusKey.split("\n")) {
      const target = panel?.querySelector<HTMLElement>(selector);
      if (target) {
        target.focus({ preventScroll: true });
        return;
      }
    }
  }, [open, panelId, focusKey]);

  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    root.setAttribute("data-drag-paused", "");
    return () => root.removeAttribute("data-drag-paused");
  }, [open]);

  // PopoverTrigger owns the button's ref; reach it by id for focus return.
  const close = useCallback(() => {
    setOpen(false);
    document.getElementById(triggerId)?.focus();
  }, [setOpen, triggerId]);

  const onPanelKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>) => {
      if (e.key === "Escape") {
        // Here rather than only in Popover, so focus goes back to the trigger
        // and the transcript selection behind the panel is left alone.
        e.stopPropagation();
        close();
        return;
      }
      if (e.key !== "Tab") return;
      const tabbable = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(TABBABLE)).filter(
        (el) => !el.closest("[inert]")
      );
      const edge = e.shiftKey ? tabbable[0] : tabbable[tabbable.length - 1];
      if (edge && document.activeElement === edge) {
        e.preventDefault();
        close();
      }
    },
    [close]
  );

  return { triggerId, panelId, titleId, close, onPanelKeyDown };
}
