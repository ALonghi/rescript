/**
 * Undo/redo for the editor store, as pure functions: each takes the state and
 * returns the update to apply (or null for "nothing to do"), so the store's
 * actions stay one line and this bookkeeping is tested without zustand.
 * Hides the snapshot cap, gesture coalescing (one undo step per drag),
 * dropping a gesture that changed nothing, and clearing the selection.
 */
import type { EditSnapshot } from "../types";

/**
 * How many undo steps to keep.
 *
 * Snapshots share structure with the live state, but every edit replaces the
 * words array wholesale, so each entry pins a distinct copy — on an hour-long
 * transcript that is a few megabytes per step. Unbounded, a long editing
 * session grows without limit and never gives any of it back. A hundred steps
 * is far more than anyone walks back through interactively.
 */
export const MAX_UNDO_STEPS = 100;

/** The store state history reads: the snapshot fields plus the stacks. */
export interface HistoryState extends EditSnapshot {
  past: EditSnapshot[];
  future: EditSnapshot[];
  gestureActive: boolean;
}

/** Selection an undo or redo clears: it may point at things that no longer exist. */
const CLEARED_SELECTION = {
  selectedClipIndex: null,
  selectedCutIndex: null,
  selectedWordIds: [] as number[],
  selectedInsertionId: null,
};

/** Append to the undo stack, dropping the oldest entries past the cap. */
export function pushHistory(past: EditSnapshot[], entry: EditSnapshot): EditSnapshot[] {
  const next = [...past, entry];
  return next.length > MAX_UNDO_STEPS ? next.slice(next.length - MAX_UNDO_STEPS) : next;
}

export function snapshotOf(s: EditSnapshot): EditSnapshot {
  return {
    words: s.words,
    speakers: s.speakers,
    manualCuts: s.manualCuts,
    sceneBoundaries: s.sceneBoundaries,
    volumeRegions: s.volumeRegions,
    insertions: s.insertions,
  };
}

export function snapshotsEqual(a: EditSnapshot, b: EditSnapshot): boolean {
  return (
    a.words === b.words &&
    a.speakers === b.speakers &&
    a.manualCuts === b.manualCuts &&
    a.sceneBoundaries === b.sceneBoundaries &&
    a.volumeRegions === b.volumeRegions &&
    a.insertions === b.insertions
  );
}

/**
 * An edit: `next` plus the undo entry for the state before it. During a
 * gesture the entry `beginGesture` pushed already covers it.
 */
export function commitEdit<T extends object>(
  s: HistoryState,
  next: T
): T & Pick<HistoryState, "future"> & Partial<Pick<HistoryState, "past">> {
  return s.gestureActive
    ? { future: [], ...next }
    : { past: pushHistory(s.past, snapshotOf(s)), future: [], ...next };
}

export function undoEdit(s: HistoryState) {
  if (s.past.length === 0) return null;
  return {
    ...s.past[s.past.length - 1],
    past: s.past.slice(0, -1),
    future: [snapshotOf(s), ...s.future],
    ...CLEARED_SELECTION,
    gestureActive: false,
  };
}

export function redoEdit(s: HistoryState) {
  if (s.future.length === 0) return null;
  return {
    ...s.future[0],
    future: s.future.slice(1),
    past: pushHistory(s.past, snapshotOf(s)),
    ...CLEARED_SELECTION,
    gestureActive: false,
  };
}

/** Start a drag: one undo entry now, which the drag's edits then coalesce into. */
export function beginGestureEdit(s: HistoryState) {
  if (s.gestureActive) return null;
  return { gestureActive: true, past: pushHistory(s.past, snapshotOf(s)), future: [] };
}

/**
 * End a drag. `changed` is false when it ended where it started; its undo
 * entry is dropped then, and there's nothing to save.
 */
export function endGestureEdit(s: HistoryState) {
  if (!s.gestureActive) return null;
  const last = s.past[s.past.length - 1];
  if (last && snapshotsEqual(last, snapshotOf(s))) {
    return { update: { gestureActive: false, past: s.past.slice(0, -1) }, changed: false };
  }
  return { update: { gestureActive: false }, changed: true };
}
