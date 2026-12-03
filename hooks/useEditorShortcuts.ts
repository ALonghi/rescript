"use client";

import { useEffect } from "react";
import { editorKeyAction } from "@/components/editorKeys";
import { runClipAction } from "@/components/timeline/clipActions";
import { isInModalDialog, isTypingTarget } from "@/lib/keyboard";
import { useEditorStore } from "@/lib/store";

/**
 * The editor's keyboard shortcuts (components/editorKeys.ts says which key
 * does what), listened for on the whole document while the editor is up.
 * Hides where a key press belongs:
 * - typing in a field, an open menu (Space picks its item, S mustn't edit
 *   the transcript behind it) and a modal dialog keep their keys;
 * - a popup panel keeps everything but the transport keys, and one marked
 *   `data-own-space` keeps Space for its focused control;
 * - the open retake review keeps its own keys (D, P) wherever they're
 *   pressed: its listener (hooks/useRetakeReviewKeys.ts) runs after this one;
 * - the capture phase, so Space is the editor's before a focused button
 *   turns it into a click (a double toggle that looked like the key "didn't
 *   work").
 * A key is only taken (default prevented) when it did something; the
 * repeats of one held down always are (`held`), so they reach nothing else.
 */
export function useEditorShortcuts(): void {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      const popup = e.target instanceof Element ? e.target.closest('[role="menu"], [role="dialog"]') : null;
      if (popup?.getAttribute("role") === "menu") return;
      if (isInModalDialog(e.target)) return;
      const onControl = e.target instanceof Element && !!e.target.closest("button, a[href], select, [role='button']");
      const s = useEditorStore.getState();
      const action = editorKeyAction(e, {
        inPopup: popup != null,
        ownSpace: !!popup?.hasAttribute("data-own-space"),
        onControl,
        review: s.retakeReview.open,
      });
      if (!action) return;
      switch (action.kind) {
        case "held":
          // The press did what it does; its repeats do nothing, here or on a focused button.
          e.preventDefault();
          e.stopPropagation();
          return;
        case "play":
          if (!s.videoEl || s.exportOpen) return;
          e.preventDefault();
          e.stopPropagation();
          s.togglePlayback();
          return;
        case "rate":
          if (!s.videoEl || s.exportOpen) return;
          e.preventDefault();
          s.stepPlaybackRate(action.direction);
          return;
        case "undo":
        case "redo":
          e.preventDefault();
          if (action.kind === "redo") s.redo();
          else s.undo();
          return;
        case "rename-marker":
          if (s.exportOpen || s.selectedMarkerId === null) return;
          e.preventDefault();
          s.editMarkerName(s.selectedMarkerId);
          return;
        case "clip":
          if (s.exportOpen || !runClipAction(action.action, s)) return;
          e.preventDefault();
          if (action.action === "delete") e.stopPropagation();
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, []);
}
