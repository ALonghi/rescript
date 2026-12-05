"use client";

import { useEffect } from "react";
import { editorKeyAction } from "@/components/editorKeys";
import { runClipAction } from "@/components/timeline/clipActions";
import { behindModal } from "@/lib/editMenu";
import { editorKeyPlace } from "@/lib/keyboard";
import { useEditorStore } from "@/lib/store";

/**
 * The editor's keyboard shortcuts (components/editorKeys.ts says which key
 * does what), listened for on the whole document while the editor is up.
 * Hides where a key press belongs (`editorKeyPlace`, lib/keyboard.ts):
 * - typing in a field and an open menu (Space picks its item, S mustn't
 *   edit the transcript behind it) keep their keys, and while a modal dialog
 *   is open none reach the editor, wherever focus is;
 * - a popup panel keeps everything but the transport keys, and one marked
 *   `data-own-space` keeps Space for its focused control;
 * - the open retake review keeps its own keys (D, P) wherever they're
 *   pressed: its listener (hooks/useRetakeReviewKeys.ts) runs after this one;
 * - the capture phase, so Space is the editor's before a focused button
 *   turns it into a click (a double toggle that looked like the key "didn't
 *   work").
 * A key is only taken (default prevented) when it did something; the
 * repeats of one held down always are (`held`), so they reach nothing else.
 * On macOS a key the page leaves alone goes on to the menu bar's key
 * equivalents, so taking each one acted on is also what keeps the Clip
 * menu's key from doing it a second time (electron/menu.ts).
 */
export function useEditorShortcuts(): void {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const s = useEditorStore.getState();
      const place = editorKeyPlace(e.target, behindModal(s.exportOpen));
      if (!place) return;
      const action = editorKeyAction(e, { ...place, review: s.retakeReview.open });
      if (!action) return;
      switch (action.kind) {
        case "held":
          // The press did what it does; its repeats do nothing, here or on a focused button.
          e.preventDefault();
          e.stopPropagation();
          return;
        case "play":
          if (!s.videoEl) return;
          e.preventDefault();
          e.stopPropagation();
          s.togglePlayback();
          return;
        case "rate":
          if (!s.videoEl) return;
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
          if (s.selectedMarkerId === null) return;
          e.preventDefault();
          s.editMarkerName(s.selectedMarkerId);
          return;
        case "clip":
          if (!runClipAction(action.action, s)) return;
          e.preventDefault();
          if (action.action === "delete") e.stopPropagation();
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, []);
}
