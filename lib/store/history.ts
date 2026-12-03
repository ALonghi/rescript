/**
 * Undo/redo for the editor store, as pure functions: each takes the state and
 * returns the update to apply (or null for "nothing to do"), so the store's
 * actions stay one line and this bookkeeping is tested without zustand.
 * Hides the snapshot cap, gesture coalescing (one undo step per drag),
 * dropping a gesture that changed nothing, clearing the selection, keeping
 * the playhead out of a pause or copy that's gone (and within one that got
 * shorter: every edit and every undo goes through here), and each
 * step's name ("Split Clip", "Add Pause"), which the undo and redo buttons
 * and the desktop Edit menu show.
 *
 * Names: an edit names itself (`commitEdit`'s label), unless it runs inside
 * {@link labelled}, whose name wins — "Remove Silences" is many cuts, but one
 * step called that. A drag's step takes the name of the first edit it makes.
 */
import type { MessageKey } from "../i18n/messages/en";
import { playheadAfterEdit, type Playhead } from "../sequencePlayback";
import type { EditSnapshot, Insertion } from "../types";

/** An undo step's name: a `history.*` message. */
export type EditLabel = Extract<MessageKey, `history.${string}`>;

/** What an undo step needs: the state to go back to, and what it's called. */
export interface HistoryEntry extends EditSnapshot {
  label: EditLabel;
}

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

/** What a drag's step is called until its first edit names it. */
const UNNAMED: EditLabel = "history.edit";

/** The store state history reads: the snapshot fields plus the stacks (and the playhead, which edits keep valid). */
export interface HistoryState extends EditSnapshot, Partial<Playhead> {
  past: HistoryEntry[];
  future: HistoryEntry[];
  gestureActive: boolean;
}

/** Selection an undo or redo clears: it may point at things that no longer exist. */
const CLEARED_SELECTION = {
  selectedClipIndex: null,
  selectedCutIndex: null,
  selectedWordIds: [] as number[],
  selectedInsertionId: null,
  timeRange: null,
  selectedMarkerId: null,
  editingMarkerId: null,
};

let outerLabel: EditLabel | null = null;

/**
 * Run `edit` with every undo step it makes named `label` (the outermost
 * call's name wins). Returns what `edit` returns.
 */
export function labelled<T>(label: EditLabel, edit: () => T): T {
  const previous = outerLabel;
  outerLabel ??= label;
  try {
    return edit();
  } finally {
    outerLabel = previous;
  }
}

/** Append to the undo stack, dropping the oldest entries past the cap. */
export function pushHistory(past: HistoryEntry[], entry: HistoryEntry): HistoryEntry[] {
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
    speedRegions: s.speedRegions,
    markers: s.markers,
  };
}

function entryOf(s: EditSnapshot, label: EditLabel): HistoryEntry {
  return { ...snapshotOf(s), label };
}

export function snapshotsEqual(a: EditSnapshot, b: EditSnapshot): boolean {
  return (
    a.words === b.words &&
    a.speakers === b.speakers &&
    a.manualCuts === b.manualCuts &&
    a.sceneBoundaries === b.sceneBoundaries &&
    a.volumeRegions === b.volumeRegions &&
    a.insertions === b.insertions &&
    a.speedRegions === b.speedRegions &&
    a.markers === b.markers
  );
}

/** The playhead update for insertions changing to `next` (none when it stands). */
function keepPlayhead(s: HistoryState, next: readonly Insertion[] | undefined): Partial<Playhead> {
  if (!next || !s.insertPlayhead) return {};
  const head = { currentTime: s.currentTime ?? 0, insertPlayhead: s.insertPlayhead };
  return playheadAfterEdit(head, s.insertions, next) ?? {};
}

/**
 * An edit called `label`: `next` plus the undo entry for the state before it.
 * During a gesture the entry `beginGesture` pushed already covers it; the
 * gesture's first edit names that entry.
 */
export function commitEdit<T extends object>(
  s: HistoryState,
  next: T,
  label: EditLabel
): T & Pick<HistoryState, "future"> & Partial<Pick<HistoryState, "past">> & Partial<Playhead> {
  const name = outerLabel ?? label;
  const head = keepPlayhead(s, (next as Partial<EditSnapshot>).insertions);
  if (!s.gestureActive) return { past: pushHistory(s.past, entryOf(s, name)), future: [], ...next, ...head };
  const top = s.past[s.past.length - 1];
  if (top && top.label === UNNAMED && name !== UNNAMED) {
    return { past: [...s.past.slice(0, -1), { ...top, label: name }], future: [], ...next, ...head };
  }
  return { future: [], ...next, ...head };
}

export function undoEdit(s: HistoryState) {
  if (s.past.length === 0) return null;
  const entry = s.past[s.past.length - 1];
  const { label, ...snapshot } = entry;
  return {
    ...snapshot,
    past: s.past.slice(0, -1),
    future: [entryOf(s, label), ...s.future],
    ...CLEARED_SELECTION,
    ...keepPlayhead(s, snapshot.insertions),
    gestureActive: false,
  };
}

export function redoEdit(s: HistoryState) {
  if (s.future.length === 0) return null;
  const { label, ...snapshot } = s.future[0];
  return {
    ...snapshot,
    future: s.future.slice(1),
    past: pushHistory(s.past, entryOf(s, label)),
    ...CLEARED_SELECTION,
    ...keepPlayhead(s, snapshot.insertions),
    gestureActive: false,
  };
}

/** What undo would undo, and redo redo, by name (null when there's nothing). */
export function historyLabels(s: Pick<HistoryState, "past" | "future">): {
  undo: EditLabel | null;
  redo: EditLabel | null;
} {
  return { undo: s.past[s.past.length - 1]?.label ?? null, redo: s.future[0]?.label ?? null };
}

/**
 * Start a drag: one undo entry now, which the drag's edits then coalesce into
 * (named by the first of them, unless `label` names it now).
 */
export function beginGestureEdit(s: HistoryState, label: EditLabel = UNNAMED) {
  if (s.gestureActive) return null;
  return { gestureActive: true, past: pushHistory(s.past, entryOf(s, outerLabel ?? label)), future: [] };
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
