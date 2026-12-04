/**
 * The insertions slice of the editor store: pauses and copies added to the
 * edit (lib/insertions.ts), the one selected, and the actions that add,
 * resize, re-trim, split, join and remove them. They're edits: undoable
 * (part of every snapshot), saved, and a drag that resizes one is one undo
 * step. The history carries the markers and the playhead inside one that
 * changes (lib/store/history.ts): out of one that's gone, within one that's
 * shorter, in a copy re-trimmed on the second of the recording they mark,
 * and into the half of a split (lib/insertionSplit.ts) that plays it.
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import { carryRange, intoPieces, type Carry } from "../insertionCarry";
import {
  clampPauseDuration,
  DEFAULT_PAUSE_S,
  insertAt,
  isCopy,
  MIN_COPY_S,
  normalizeInsertions,
  withRange,
} from "../insertions";
import { joinInsertions, splitInsertion } from "../insertionSplit";
import { carryMarkers } from "../markers";
import { coversInsertion, insertionRange, type TrackAnchor } from "../trackRange";
import type { Insertion, Marker } from "../types";
import { commitEdit, gestureOrigin, type EditLabel } from "./history";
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
   * one already there (pause `into`, when given: the half of a split one the
   * playhead is in), and select it. Returns its id (null when `at` isn't a
   * usable time). One undo step, or part of the open gesture's.
   */
  addPause: (at: number, duration?: number, into?: number) => number | null;
  /** Set a pause's length, snapped and clamped to the limits. */
  setPauseDuration: (id: number, duration: number) => void;
  /**
   * Set what copy `id` plays: original [start, end] (a drag on its edge, one
   * undo step inside a gesture). Kept inside the recording, at least
   * `MIN_COPY_S` long.
   */
  setCopySource: (id: number, start: number, end: number) => void;
  /**
   * Split pause or copy `id` `offset` seconds into it, as S splits a clip:
   * two halves that play what it did (lib/insertionSplit.ts). One undo step;
   * the playhead and markers stay where they were. A copy selected whole is
   * its first half after, as a split clip's first part stays selected.
   * Returns whether it split (not within the shortest a half can be of its
   * ends).
   */
  splitInsertion: (id: number, offset: number) => boolean;
  /** Join a split's halves back into one: `secondId` into `firstId`, the one it plays right after. One undo step. */
  joinInsertions: (firstId: number, secondId: number) => boolean;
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

/**
 * The slice's state for a project opened from the library (older saves have
 * none). Its copies are kept inside the media (`normalizeInsertions`).
 */
export function insertionsStateFromProject(record: { insertions?: unknown; duration?: number }): typeof INSERTIONS_INITIAL {
  const insertions = normalizeInsertions(record.insertions, record.duration);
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
  // A drag that comes back to where it started is dropped as a no-op by the
  // history, which gives it back the arrays it started from.
  const commit = (
    get: () => EditorState,
    set: (partial: Partial<EditorState>) => void,
    insertions: Insertion[],
    label: EditLabel,
    extra: Partial<EditorState> = {},
    carry?: Carry
  ) => {
    set(commitEdit(get(), { insertions, ...extra }, label, carry));
    onChange();
  };

  return (set, get) => ({
    ...INSERTIONS_INITIAL,
    addPause: (at, duration = DEFAULT_PAUSE_S, into) => {
      const s = get();
      if (!Number.isFinite(at) || at < 0 || (s.duration > 0 && at > s.duration)) return null;
      // A pause already there grows (a copy there is left as it is: the pause goes after it).
      const there = s.insertions.find(
        (i) => i.fill.kind === "pause" && (into !== undefined ? i.id === into : Math.abs(i.at - at) < SAME_POINT_S)
      );
      if (there) {
        const grown = clampPauseDuration(there.duration + duration);
        // Already as long as a pause gets: selected, and nothing to undo.
        if (grown === there.duration) set(select(there.id));
        else commit(get, set, s.insertions.map((i) => (i === there ? { ...i, duration: grown } : i)), "history.addPause", select(there.id));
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
      const now = withRange(target, { start: lo, end: hi });
      const insertions = s.insertions.map((i) => (i.id === id ? now : i));
      const markers = draggedMarkers(s, now, insertions);
      // Selected whole (a drag on its edge selects it), it stays selected whole as it grows.
      const whole = s.timeRange && coversInsertion(s.timeRange, target) ? { timeRange: insertionRange(now) } : {};
      commit(get, set, insertions, "history.trimClip", { ...(markers ? { markers } : {}), ...whole });
    },
    splitInsertion: (id, offset) => {
      const s = get();
      const was = s.insertions.find((i) => i.id === id);
      const split = was ? splitInsertion(s.insertions, id, offset, s.nextInsertionId) : null;
      if (!was || !split) return false;
      // A copy selected whole: its first half, as a split clip's first part stays selected; any other range, the same stretch.
      const range = s.timeRange;
      const timeRange = range && coversInsertion(range, was) ? insertionRange(split.halves[0]) : range && carryRange(range, split.carry);
      commit(
        get,
        set,
        split.insertions,
        isCopy(was) ? "history.splitCopy" : "history.splitPause",
        { nextInsertionId: s.nextInsertionId + 1, ...(timeRange !== range ? { timeRange } : {}) },
        split.carry
      );
      return true;
    },
    joinInsertions: (firstId, secondId) => {
      const s = get();
      const join = joinInsertions(s.insertions, firstId, secondId);
      if (!join) return false;
      // As joining clips lets go of the clip selected: a selection in either half goes.
      const inHalves = (a: TrackAnchor) => a.kind === "insert" && (a.id === firstId || a.id === secondId);
      const range = s.timeRange;
      commit(
        get,
        set,
        join.insertions,
        isCopy(join.joined) ? "history.joinCopies" : "history.joinPauses",
        {
          ...(range && (inHalves(range.from) || inHalves(range.to)) ? { timeRange: null, selectedWordIds: [] } : {}),
          ...(s.selectedInsertionId === firstId || s.selectedInsertionId === secondId ? { selectedInsertionId: null } : {}),
        },
        join.carry
      );
      return true;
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

/**
 * The markers inside copy `now` while a drag on its edge re-trims it: each on
 * the second of the recording it marked when the drag began (at the edge
 * while that's trimmed past it), so a drag that goes back puts them back (and
 * is dropped as a no-op). Undefined outside a drag, or with none inside it
 * when it began: the history then carries them a step at a time, as it does
 * the playhead (lib/insertionCarry.ts `editCarry`).
 */
function draggedMarkers(s: EditorState, now: Insertion, insertions: Insertion[]): Marker[] | undefined {
  const origin = gestureOrigin(s);
  const first = origin?.insertions.find((i) => i.id === now.id);
  const begun = new Map(origin?.markers.filter((m) => m.insertion === now.id).map((m) => [m.id, m] as const));
  // Every marker inside it now was inside it when the drag began (a drag on its edge can't add one).
  if (!first || !isCopy(first) || begun.size === 0 || s.markers.some((m) => m.insertion === now.id && !begun.has(m.id))) {
    return undefined;
  }
  const asBegun = s.markers.map((m) => (m.insertion === now.id ? (begun.get(m.id) ?? m) : m));
  return carryMarkers(asBegun, (id, offset) => (id === now.id ? intoPieces(first, [now])(offset) : undefined), insertions);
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
