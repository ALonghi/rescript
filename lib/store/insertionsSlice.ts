/**
 * The insertions slice of the editor store: pauses and copies added to the
 * edit (lib/insertions.ts), the one selected, and the actions that add,
 * resize, re-trim and remove them. They're edits: undoable (part of every snapshot), saved, and a
 * drag that resizes one is one undo step. The history keeps the playhead out
 * of one that's gone, and within one that's shorter (lib/store/history.ts).
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import {
  clampPauseDuration,
  DEFAULT_PAUSE_S,
  insertAt,
  isCopy,
  MIN_COPY_S,
  normalizeInsertions,
  sameInsertions,
  withRange,
} from "../insertions";
import type { Insertion } from "../types";
import { commitEdit, type EditLabel } from "./history";
import type { PlaybackSlice } from "./playbackSlice";

/** Two pauses this close (original seconds) are at the same point: adding grows the one there. */
const SAME_POINT_S = 1e-3;

export interface InsertionsSlice {
  insertions: Insertion[];
  nextInsertionId: number;
  /** The pause selected on the timeline or in the transcript, or null. */
  selectedInsertionId: number | null;
  /**
   * Add a pause of `duration` seconds at `at` (original time), or lengthen the
   * one already there, and select it. Returns its id (null when `at` isn't a
   * usable time). One undo step, or part of the open gesture's.
   */
  addPause: (at: number, duration?: number) => number | null;
  /** Set a pause's length, snapped and clamped to the limits. */
  setPauseDuration: (id: number, duration: number) => void;
  /**
   * Set what copy `id` plays: original [start, end] (a drag on its edge, one
   * undo step inside a gesture). Kept inside the recording, at least
   * `MIN_COPY_S` long.
   */
  setCopySource: (id: number, start: number, end: number) => void;
  removeInsertion: (id: number) => void;
  /** Select a pause (null clears it); selecting one clears every other selection. */
  selectInsertion: (id: number | null) => void;
}

/**
 * The slice's state for a fresh project (spread by `loadVideo`, `setWords`,
 * `importWords`, `reset`): with none, the playhead can't be inside one.
 */
export const INSERTIONS_INITIAL: Pick<InsertionsSlice, "insertions" | "nextInsertionId" | "selectedInsertionId"> &
  Pick<PlaybackSlice, "insertPlayhead"> = {
  insertions: [],
  nextInsertionId: 1,
  selectedInsertionId: null,
  insertPlayhead: null,
};

/** The slice's state for a project opened from the library (older saves have none). */
export function insertionsStateFromProject(record: { insertions?: unknown }): typeof INSERTIONS_INITIAL {
  const insertions = normalizeInsertions(record.insertions);
  return {
    insertions,
    nextInsertionId: insertions.reduce((m, i) => Math.max(m, i.id), 0) + 1,
    selectedInsertionId: null,
    insertPlayhead: null,
  };
}

/** `onChange` runs after every edit (the store passes its autosave scheduler). */
export function createInsertionsSlice(
  onChange: () => void
): StateCreator<EditorState, [], [], InsertionsSlice> {
  const commit = (
    get: () => EditorState,
    set: (partial: Partial<EditorState>) => void,
    insertions: Insertion[],
    label: EditLabel,
    extra: Partial<EditorState> = {}
  ) => {
    const s = get();
    // A drag that comes back to where it started ends on the very array it
    // started from, so the history drops its gesture as a no-op.
    const start = s.gestureActive ? s.past[s.past.length - 1]?.insertions : undefined;
    const next = start && sameInsertions(start, insertions) ? start : insertions;
    set(commitEdit(s, { insertions: next, ...extra }, label));
    onChange();
  };

  return (set, get) => ({
    ...INSERTIONS_INITIAL,
    addPause: (at, duration = DEFAULT_PAUSE_S) => {
      const s = get();
      if (!Number.isFinite(at) || at < 0 || (s.duration > 0 && at > s.duration)) return null;
      // A pause already there grows (a copy there is left as it is: the pause goes after it).
      const there = s.insertions.find((i) => i.fill.kind === "pause" && Math.abs(i.at - at) < SAME_POINT_S);
      if (there) {
        const grown = clampPauseDuration(there.duration + duration);
        commit(get, set, s.insertions.map((i) => (i === there ? { ...i, duration: grown } : i)), "history.addPause", select(there.id));
        return there.id;
      }
      const id = s.nextInsertionId;
      const added: Insertion = { id, at, duration: clampPauseDuration(duration), fill: { kind: "pause" } };
      // Among those at its point, last: the order a move or a duplicate gave them stays.
      const insertions = insertAt(s.insertions, added);
      commit(get, set, insertions, "history.addPause", { nextInsertionId: id + 1, ...select(id) });
      return id;
    },
    setPauseDuration: (id, duration) => {
      const s = get();
      const target = s.insertions.find((i) => i.id === id);
      const next = clampPauseDuration(duration);
      if (!target || target.duration === next) return;
      commit(get, set, s.insertions.map((i) => (i.id === id ? { ...i, duration: next } : i)), "history.pauseLength");
    },
    setCopySource: (id, start, end) => {
      const s = get();
      const target = s.insertions.find((i) => i.id === id);
      if (!target || !isCopy(target)) return;
      const lo = Math.max(0, Math.min(start, end - MIN_COPY_S));
      const hi = Math.min(s.duration > 0 ? s.duration : Infinity, Math.max(end, lo + MIN_COPY_S));
      if (Math.abs(lo - target.fill.start) < 1e-6 && Math.abs(hi - target.fill.end) < 1e-6) return;
      commit(get, set, s.insertions.map((i) => (i.id === id ? withRange(i, { start: lo, end: hi }) : i)), "history.trimClip");
    },
    removeInsertion: (id) => {
      const s = get();
      const target = s.insertions.find((i) => i.id === id);
      if (!target) return;
      commit(
        get,
        set,
        s.insertions.filter((i) => i.id !== id),
        isCopy(target) ? "history.deleteRange" : "history.deletePause",
        s.selectedInsertionId === id ? { selectedInsertionId: null } : {}
      );
    },
    selectInsertion: (id) => set(id === null ? { selectedInsertionId: null } : select(id)),
  });
}

/** Selecting a pause: it alone. */
function select(id: number): Partial<EditorState> {
  return {
    selectedInsertionId: id,
    selectedClipIndex: null,
    selectedCutIndex: null,
    selectedWordIds: [],
    timeRange: null,
    selectedMarkerId: null,
  };
}
