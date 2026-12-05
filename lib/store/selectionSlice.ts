/**
 * The selection slice of the editor store: what's selected on the timeline
 * and in the transcript — a clip, a cut, words, or a range of the track
 * (lib/trackRange.ts) — and how they follow each other:
 * - words selected in the transcript are a range on the timeline, from the
 *   first word's start to the last one's end;
 * - a range set on the timeline selects, in the transcript, the words it
 *   takes in whole;
 * - a clip, a cut, a pause, a marker or a range (words are one) is each its
 *   own kind of selection: selecting one lets go of the others, so what the
 *   keys act on is what shows as selected.
 * The pause and marker selections live with them (insertionsSlice,
 * markersSlice).
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import { selectTrackClock } from "../editPlan";
import { baseRange, rangeParts, rangeTrack, wordsCovered, type TrackRange } from "../trackRange";

export interface SelectionSlice {
  /** Selected timeline clip index, or null. */
  selectedClipIndex: number | null;
  /**
   * Selected cut-range index (from `getCutRanges`), or null.
   * Used to restore a deleted clip / silence section from the timeline.
   */
  selectedCutIndex: number | null;
  /**
   * Words selected in the transcript or the timeline wordbar. Shared so both
   * views highlight the same selection and the same shortcuts apply.
   */
  selectedWordIds: number[];
  /** The range selected on the timeline (or the words selected, as one), or null. */
  timeRange: TrackRange | null;
  setSelectedClipIndex: (index: number | null) => void;
  setSelectedCutIndex: (index: number | null) => void;
  setSelectedWords: (ids: number[]) => void;
  /** Select a range of the track (null clears it); the transcript selects the words it takes in. */
  setTimeRange: (range: TrackRange | null) => void;
}

/** No selection: a fresh project, an undo, a transcript replaced. */
export const SELECTION_CLEARED: Pick<
  SelectionSlice,
  "selectedClipIndex" | "selectedCutIndex" | "selectedWordIds" | "timeRange"
> = {
  selectedClipIndex: null,
  selectedCutIndex: null,
  selectedWordIds: [],
  timeRange: null,
};

/**
 * A clip selected, on its own: any cut, pause, range, words or marker
 * selection goes, so ⌫ and D act on the clip that shows as selected. Null
 * leaves the others as they are.
 */
export function clipSelection(selectedClipIndex: number | null): Partial<EditorState> {
  if (selectedClipIndex == null) return { selectedClipIndex };
  return {
    selectedClipIndex,
    selectedCutIndex: null,
    selectedInsertionId: null,
    timeRange: null,
    selectedWordIds: [],
    selectedMarkerId: null,
  };
}

/** The range a word selection is: first word's start to last word's end (null for none). */
export function wordSelectionRange(words: EditorState["words"], ids: readonly number[]): TrackRange | null {
  if (ids.length === 0) return null;
  const set = new Set(ids);
  let start = Infinity;
  let end = -Infinity;
  for (const w of words) {
    if (!set.has(w.id)) continue;
    start = Math.min(start, w.start);
    end = Math.max(end, w.end);
  }
  return end > start ? baseRange({ start, end }, true) : null;
}

export const createSelectionSlice: StateCreator<EditorState, [], [], SelectionSlice> = (set, get) => ({
  ...SELECTION_CLEARED,
  setSelectedClipIndex: (selectedClipIndex) => set(clipSelection(selectedClipIndex)),
  setSelectedCutIndex: (selectedCutIndex) =>
    set({
      selectedCutIndex,
      ...(selectedCutIndex != null
        ? { selectedClipIndex: null, selectedInsertionId: null, timeRange: null, selectedWordIds: [], selectedMarkerId: null }
        : {}),
    }),
  setSelectedWords: (selectedWordIds) =>
    set({
      selectedWordIds,
      timeRange: wordSelectionRange(get().words, selectedWordIds),
      // Words selected (in the transcript, or a chip clicked on the timeline) are a range, on its own.
      ...(selectedWordIds.length > 0
        ? { selectedClipIndex: null, selectedCutIndex: null, selectedInsertionId: null, selectedMarkerId: null }
        : {}),
    }),
  setTimeRange: (timeRange) => {
    if (!timeRange) {
      set({ timeRange: null, selectedWordIds: [] });
      return;
    }
    const s = get();
    const clock = selectTrackClock(s);
    const track = rangeTrack(clock, timeRange);
    const covered = track ? wordsCovered(s.words, rangeParts(clock, track.start, track.end).base) : [];
    set({
      timeRange,
      selectedWordIds: covered,
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedInsertionId: null,
      selectedMarkerId: null,
    });
  },
});
