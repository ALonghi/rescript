/**
 * Undo/redo for the editor store, as pure functions: each takes the state and
 * returns the update to apply (or null for "nothing to do"), so the store's
 * actions stay one line and this bookkeeping is tested without zustand.
 * Hides the snapshot cap, gesture coalescing (one undo step per drag),
 * dropping an edit or a gesture that changed nothing (a drag that changes
 * nothing leaves redo as it was), clearing the selection, carrying what's
 * inside a pause or copy an edit changes — the markers and the playhead
 * together, where the edit's carry takes them (lib/insertionCarry.ts): out of
 * one that's gone, within one that got shorter, on the second a copy plays
 * (every edit and every undo goes through here) — and each step's name
 * ("Split Clip", "Add Pause"), which the undo and redo buttons and the
 * desktop Edit menu show.
 *
 * Names: an edit names itself (`commitEdit`'s label), unless it runs inside
 * {@link labelled}, whose name wins — "Remove Silences" is many cuts, but one
 * step called that. A drag's step takes the name of the first edit it makes.
 */
import type { MessageKey } from "../i18n/messages/en";
import { editCarry, type Carry } from "../insertionCarry";
import { anchoredMarkers, carryMarkers } from "../markers";
import { playheadAfterEdit, type Playhead } from "../sequencePlayback";
import type { EditSnapshot, Insertion } from "../types";

/** An undo step's name: a `history.*` message. */
export type EditLabel = Extract<MessageKey, `history.${string}`>;

/** What an undo step needs: the state to go back to, and what it's called. */
export interface HistoryEntry extends EditSnapshot {
  label: EditLabel;
  /**
   * A drag's entry, once its first change took the redo steps away: those
   * steps, back should the drag end where it began.
   */
  heldRedo?: HistoryEntry[];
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

/** The undo stack within the cap: the oldest entries past it dropped. */
function capped(past: HistoryEntry[]): HistoryEntry[] {
  return past.length > MAX_UNDO_STEPS ? past.slice(past.length - MAX_UNDO_STEPS) : past;
}

/** Append to the undo stack, dropping the oldest entries past the cap. */
export function pushHistory(past: HistoryEntry[], entry: HistoryEntry): HistoryEntry[] {
  return capped([...past, entry]);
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

/** The fields an undo step takes back: every one of `EditSnapshot`'s (a new one not listed here doesn't compile). */
const SNAPSHOT_FIELDS = Object.keys({
  words: 0,
  speakers: 0,
  manualCuts: 0,
  sceneBoundaries: 0,
  volumeRegions: 0,
  insertions: 0,
  speedRegions: 0,
  markers: 0,
} satisfies Record<keyof EditSnapshot, 0>) as ReadonlyArray<keyof EditSnapshot>;

export function snapshotsEqual(a: EditSnapshot, b: EditSnapshot): boolean {
  return SNAPSHOT_FIELDS.every((key) => a[key] === b[key]);
}

/** Where the drag under way began (the undo entry it pushed), or null when there's none. */
export function gestureOrigin(s: Pick<HistoryState, "gestureActive" | "past">): EditSnapshot | null {
  return s.gestureActive ? (s.past[s.past.length - 1] ?? null) : null;
}

/**
 * Whether two snapshot values say the same thing: arrays and plain objects
 * member by member (an absent member and an undefined one alike), anything
 * else by identity. Identity first: an edit keeps the members it leaves alone
 * (a word-edge drag replaces one word of thousands), so only the members that
 * aren't the same object are compared further.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !sameValue(a[i], b[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  for (const key of Object.keys(x)) if (!sameValue(x[key], y[key])) return false;
  for (const key of Object.keys(y)) if (!(key in x) && y[key] !== undefined) return false;
  return true;
}

/**
 * `next` without what it leaves as it is: a snapshot field that says what the
 * state already does keeps the state's own array, so nothing derived from it
 * is worked out again. In a drag, one back to what it was when the drag began
 * takes that array again, so a drag that ends where it began is dropped as a
 * no-op. `changed`: whether there's anything for an undo step to take back.
 */
function settle<T extends object>(s: HistoryState, next: T): { edit: Partial<T>; changed: boolean } {
  const origin = gestureOrigin(s);
  const edit = { ...next } as Record<string, unknown>;
  let changed = false;
  for (const key of SNAPSHOT_FIELDS) {
    if (!(key in edit)) continue;
    let value = edit[key];
    if (origin && value !== origin[key] && sameValue(value, origin[key])) value = origin[key];
    const same = value === s[key] || sameValue(value, s[key]);
    if (same && (value === s[key] || value !== origin?.[key])) {
      delete edit[key];
      continue;
    }
    edit[key] = value;
    if (!same) changed = true;
  }
  return { edit: edit as Partial<T>, changed };
}

/**
 * Where the points inside the pauses and copies go when the insertions change
 * from the state's to `next`: where the edit's own `carry` says, else by the
 * rules every edit follows (lib/insertionCarry.ts `editCarry`). Null when they
 * don't change.
 */
function movesOf(s: HistoryState, next: readonly Insertion[] | undefined, carry?: Carry): Carry | null {
  return next && next !== s.insertions ? editCarry(s.insertions, next, carry) : null;
}

/**
 * `next` with the markers inside the pauses and copies it changes where
 * `moves` takes them (lib/markers.ts). Markers the edit sets itself are where
 * it put them, unless that's inside one that's gone.
 */
function keepMarkers<T extends object>(s: HistoryState, next: T, moves: Carry): T {
  const { insertions = s.insertions, markers } = next as Partial<EditSnapshot>;
  const kept = markers ? anchoredMarkers(markers, insertions) : carryMarkers(s.markers, moves, insertions);
  return kept === (markers ?? s.markers) ? next : { ...next, markers: kept };
}

/** The playhead update for insertions changing to `next`: where `moves` takes it, as it takes the markers (none when it stands). */
function keepPlayhead(s: HistoryState, next: readonly Insertion[] | undefined, moves: Carry | null): Partial<Playhead> {
  if (!next || !moves || !s.insertPlayhead) return {};
  const head = { currentTime: s.currentTime ?? 0, insertPlayhead: s.insertPlayhead };
  return playheadAfterEdit(head, s.insertions, next, moves) ?? {};
}

/** What an edit sets: what it changes, the stacks, and the markers and playhead it keeps valid. */
export type CommittedEdit<T> = Partial<T> &
  Partial<Pick<HistoryState, "past" | "future">> &
  Partial<Pick<EditSnapshot, "markers">> &
  Partial<Playhead>;

/**
 * An edit called `label`: `next` plus the undo entry for the state before it.
 * `carry` says where what was inside the pauses and copies it splits, trims,
 * re-speeds or moves went (lib/insertionCarry.ts); the markers and the
 * playhead go there together. During a gesture the entry `beginGesture`
 * pushed already covers it; the gesture's first change names that entry and
 * takes the redo steps away, held with it in case the gesture ends where it
 * began. One that changes nothing an undo would take back (the same content,
 * if not the same arrays) makes no step, and leaves redo as it was; the rest
 * of it (a selection) still applies.
 */
export function commitEdit<T extends object>(
  s: HistoryState,
  next: T,
  label: EditLabel,
  carry?: Carry
): CommittedEdit<T> {
  const name = outerLabel ?? label;
  const moves = movesOf(s, (next as Partial<EditSnapshot>).insertions, carry);
  const { edit, changed } = settle(s, moves ? keepMarkers(s, next, moves) : next);
  const update = { ...edit, ...keepPlayhead(s, (edit as Partial<EditSnapshot>).insertions, moves) };
  if (!changed) return update;
  if (!s.gestureActive) return { past: pushHistory(s.past, entryOf(s, name)), future: [], ...update };
  const top = s.past[s.past.length - 1];
  if (!top) return { future: [], ...update };
  const named = top.label === UNNAMED ? name : top.label;
  if (named === top.label && s.future.length === 0) return update;
  const held = s.future.length > 0 ? { heldRedo: s.future } : {};
  return { past: [...s.past.slice(0, -1), { ...top, label: named, ...held }], future: [], ...update };
}

/** Back to the state before the last step. A drag under way is over first, as its end would close it. */
export function undoEdit(s: HistoryState) {
  const { past, future } = s.gestureActive ? closedGesture(s) : s;
  const entry = past[past.length - 1];
  if (!entry) return null;
  const snapshot = snapshotOf(entry);
  return {
    ...snapshot,
    past: past.slice(0, -1),
    future: [entryOf(s, entry.label), ...future],
    ...CLEARED_SELECTION,
    ...keepPlayhead(s, snapshot.insertions, movesOf(s, snapshot.insertions)),
    gestureActive: false,
  };
}

/** The step undo took back, again. A drag under way is over first, as its end would close it. */
export function redoEdit(s: HistoryState) {
  const { past, future } = s.gestureActive ? closedGesture(s) : s;
  const entry = future[0];
  if (!entry) return null;
  const snapshot = snapshotOf(entry);
  return {
    ...snapshot,
    future: future.slice(1),
    past: pushHistory(past, entryOf(s, entry.label)),
    ...CLEARED_SELECTION,
    ...keepPlayhead(s, snapshot.insertions, movesOf(s, snapshot.insertions)),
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
 * (named by the first of them, unless `label` names it now). Redo stays as it
 * is until the drag changes something, and the stack may run one over the cap
 * until it ends: a press that changes nothing takes nothing away.
 */
export function beginGestureEdit(s: HistoryState, label: EditLabel = UNNAMED) {
  if (s.gestureActive) return null;
  return { gestureActive: true, past: [...s.past, entryOf(s, outerLabel ?? label)] };
}

/**
 * The stacks once the drag under way is over. One that ended where it began
 * leaves no step: its entry goes, and the redo steps its first change took
 * away come back. Otherwise its entry is the step, those redo steps are gone
 * for good, and the stack is back within the cap. `changed`: whether it made
 * a step.
 */
function closedGesture(s: HistoryState): { past: HistoryEntry[]; future: HistoryEntry[]; changed: boolean } {
  const last = s.past[s.past.length - 1];
  if (!last) return { past: s.past, future: s.future, changed: false };
  const { heldRedo, ...entry } = last;
  if (snapshotsEqual(last, snapshotOf(s))) {
    return { past: s.past.slice(0, -1), future: heldRedo ?? s.future, changed: false };
  }
  return { past: capped(heldRedo ? [...s.past.slice(0, -1), entry] : s.past), future: s.future, changed: true };
}

/**
 * End a drag. `changed` is false when it ended where it started; its undo
 * entry is dropped then, redo is as it was before it, and there's nothing to
 * save.
 */
export function endGestureEdit(s: HistoryState) {
  if (!s.gestureActive) return null;
  const { past, future, changed } = closedGesture(s);
  return { update: { gestureActive: false, past, future }, changed };
}
