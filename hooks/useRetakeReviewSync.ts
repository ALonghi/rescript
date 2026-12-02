"use client";

import { useEffect } from "react";
import { selectRetakeSuggestions, useEditorStore } from "@/lib/store";
import { getRetakeSuggestions, type RetakeSuggestion } from "@/lib/retakes";
import type { Word } from "@/lib/types";
import {
  historyStep,
  retakeAtOrAfter,
  returnedRetake,
} from "@/components/retakes/reviewModel";

type EditorState = ReturnType<typeof useEditorStore.getState>;

/**
 * Visible suggestions of an earlier state. Not `selectRetakeSuggestions`: its
 * one-entry memo would then hold the old state, and components reading the
 * current one would get a fresh array for an unchanged store.
 */
function visibleIn(words: Word[], dismissed: string[]): RetakeSuggestion[] {
  const all = getRetakeSuggestions(words);
  if (dismissed.length === 0) return all;
  const hidden = new Set(dismissed);
  return all.filter((r) => !hidden.has(r.id));
}

/**
 * Keeps the open review focused on something sensible. The store already
 * moves focus on accept and dismiss; this covers everything else:
 * - an undo or redo that brings suggestions back, or "show skipped", focuses
 *   the first one that came back, so undoing a cut lands on it again;
 * - when the focused suggestion goes away any other way (its words cut by
 *   hand, re-detection after an edit nearby), focus moves to the next one in
 *   its place.
 */
export function useRetakeReviewSync(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    /** The focused suggestion as last seen, to find "the next one in its place". */
    let last: RetakeSuggestion | null = null;

    const sync = (state: EditorState, prev: EditorState | null) => {
      if (!state.retakeReview.open) return;
      const visible = selectRetakeSuggestions(state);
      const activeId = state.retakeReview.activeId;
      const cameBack =
        prev !== null &&
        (historyStep(prev, state) !== null ||
          state.dismissedRetakeIds.length < prev.dismissedRetakeIds.length);
      if (cameBack) {
        const back = returnedRetake(visibleIn(prev.words, prev.dismissedRetakeIds), visible);
        if (back) {
          last = back;
          if (back.id !== activeId) state.setActiveRetake(back.id);
          return;
        }
      }
      const active = activeId ? visible.find((r) => r.id === activeId) : undefined;
      if (active) {
        last = active;
        return;
      }
      const next = retakeAtOrAfter(visible, last?.cutStart ?? 0);
      if (next) state.setActiveRetake(next.id);
    };

    sync(useEditorStore.getState(), null);
    return useEditorStore.subscribe((state, prev) => {
      if (
        state.words === prev.words &&
        state.dismissedRetakeIds === prev.dismissedRetakeIds &&
        state.retakeReview === prev.retakeReview
      ) {
        return;
      }
      sync(state, prev);
    });
  }, [enabled]);
}
