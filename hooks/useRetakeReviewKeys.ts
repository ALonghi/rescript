"use client";

import { useEffect, useRef } from "react";
import { useEditorStore } from "@/lib/store";
import { behindModal } from "@/lib/editMenu";
import { isTypingTarget } from "@/lib/keyboard";
import {
  retakeKeyAction,
  type RetakeKeyAction,
  type RetakeKeyTarget,
} from "@/components/retakes/reviewModel";

const REVIEW = "[data-retake-review]";
/** Widgets that own their keys: other popups, and controls driven by arrows. */
const KEY_OWNERS = [
  '[role="menu"]',
  '[role="dialog"]',
  '[role="listbox"]',
  '[role="slider"]',
  '[role="separator"]',
  '[role="tablist"]',
  '[role="radiogroup"]',
].join(", ");
const CONTROLS = 'button, a[href], [role="button"], select, summary';
const OPEN_POPUPS =
  '[role="menu"]:not([hidden]), [role="dialog"]:not([hidden]), [role="listbox"]:not([hidden])';

function keyTarget(target: EventTarget | null): RetakeKeyTarget {
  if (isTypingTarget(target)) return "typing";
  if (!(target instanceof Element)) return "other";
  const inReview = target.closest(REVIEW) !== null;
  if (!inReview && target.closest(KEY_OWNERS)) return "popup";
  if (target.closest(CONTROLS)) return "control";
  return inReview ? "review" : "other";
}

/** Whether a menu or dialog other than the review is showing. */
function otherPopupOpen(): boolean {
  for (const el of document.querySelectorAll(OPEN_POPUPS)) {
    if (!el.closest(REVIEW)) return true;
  }
  return false;
}

/**
 * The review's keyboard shortcuts (decided by `retakeKeyAction`), live while
 * `enabled`. Listens on the document in the bubble phase, after the editor's
 * capture-phase shortcuts, so Space, S, ⌘Z and Delete on a selection keep
 * doing what they always do; text fields and other popups keep their keys.
 * D and P are the editor's too (duplicate, add a pause): while the review is
 * open the editor leaves them to it (components/editorKeys.ts).
 */
export function useRetakeReviewKeys(
  enabled: boolean,
  handlers: Record<RetakeKeyAction, () => void>
): void {
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const s = useEditorStore.getState();
      // A modal dialog has the keyboard, even with focus left on the page behind it.
      if (behindModal(s.exportOpen) || s.status !== "ready") return;
      const action = retakeKeyAction(e, {
        target: keyTarget(e.target),
        hasSelection: s.selectedWordIds.length > 0,
        popupOpen: e.key === "Escape" && otherPopupOpen(),
      });
      if (!action) return;
      e.preventDefault();
      handlersRef.current[action]();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
