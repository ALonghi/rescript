/**
 * The edits a range of the timeline can be given, as pure functions of the
 * edit state: delete, restore, volume, a pause after it, duplicate, move
 * (anywhere, or to the start), copy to the start, and speed. Each returns the
 * changed state (and what to select next), or null when it changes nothing;
 * the store applies one as one undo step (lib/store/rangeSlice.ts).
 *
 * A range can take in the recording's own media, cuts, pauses and copies
 * (lib/trackRange.ts says what). Copies of a section are insertions playing
 * a range of the original (lib/insertions.ts): duplicating plays what the
 * range plays again right after it — media at its speed, pauses — and
 * moving does the same at the target, then takes the range out where it was.
 * A command that splits, trims, re-speeds or moves a pause or copy says where
 * what was inside it went (its `carry`, lib/insertionCarry.ts); the history
 * takes the markers and the playhead there together.
 */
import { applyVolumeChange, type VolumeChange, type VolumeRegion } from "./audio/regions";
import { addManualCut, deleteWordsCoveredBy, restoreRangesResult } from "./edits";
import {
  carryEach,
  carryEither,
  intoPieces,
  movedCarry,
  pauseCarved,
  type Carry,
  type CarryOne,
} from "./insertionCarry";
import {
  clampPauseDuration,
  copyInsertion,
  DEFAULT_PAUSE_S,
  isCopy,
  MIN_COPY_S,
  MIN_PAUSE_S,
  pausePointNear,
  sameInsertions,
} from "./insertions";
import { clampRate, setSpeed } from "./speed";
import {
  anchorEdited,
  playedBetween,
  rangeParts,
  rangeScene,
  rangeSoundSpans,
  rangeTrack,
  type PlayedPart,
  type Placement,
  type RangeParts,
  type RangeScene,
  type TrackRange,
} from "./trackRange";
import type { Insertion, ManualCut, SceneBoundary, SpeedRegion, TimeRange, Word } from "./types";

const EPS = 1e-6;

/** The edit state range commands read and change. */
export interface RangeEditState {
  words: Word[];
  manualCuts: ManualCut[];
  sceneBoundaries: SceneBoundary[];
  insertions: Insertion[];
  speedRegions: SpeedRegion[];
  volumeRegions: VolumeRegion[];
  duration: number;
  nextManualCutId: number;
  nextInsertionId: number;
  nextSpeedRegionId: number;
  nextVolumeRegionId: number;
}

/**
 * A command's result: the changed fields, the range to select afterwards
 * (null: none), and, when it splits, trims, re-speeds or moves a pause or
 * copy, where what was inside it went (lib/store/history.ts `commitEdit`
 * takes the markers and the playhead there).
 */
export type RangeEdit = Partial<RangeEditState> & { select?: TrackRange | null; carry?: Carry };

/** A range resolved against the edit. */
interface Resolved {
  scene: RangeScene;
  parts: RangeParts;
  /** Edited seconds of its ends. */
  e0: number;
  e1: number;
}

function resolve(s: RangeEditState, range: TrackRange): Resolved | null {
  const scene = rangeScene(s);
  const track = rangeTrack(scene.clock, range);
  if (!track) return null;
  const parts = rangeParts(scene.clock, track.start, track.end);
  const ends = [anchorEdited(scene, range.from), anchorEdited(scene, range.to)];
  if (ends[0] === null || ends[1] === null) return null;
  return { scene, parts, e0: Math.min(ends[0], ends[1]), e1: Math.max(ends[0], ends[1]) };
}

/**
 * `list` with `items` put in at `place`, in order: right after the insertion
 * it names (or before the one it names), else among those at its anchor.
 */
function insertAll(list: readonly Insertion[], items: Insertion[], place: Placement): Insertion[] {
  if (items.length === 0) return [...list];
  const out = [...list];
  let pos: number;
  const after = place.afterId === null ? -1 : out.findIndex((i) => i.id === place.afterId);
  const before = place.beforeId === null ? -1 : out.findIndex((i) => i.id === place.beforeId);
  if (after >= 0) pos = after + 1;
  else if (before >= 0) pos = before;
  else {
    pos = 0;
    while (pos < out.length && out[pos].at <= place.at + EPS) pos++;
  }
  out.splice(pos, 0, ...items.map((i) => ({ ...i, at: place.at })));
  return out;
}

/**
 * Insertions for what plays in a range: copies of its media at their speed,
 * and its pauses. `byPart[k]` is what `parts[k]` became (null: too short to keep).
 */
function copiesOf(parts: readonly PlayedPart[], firstId: number): { items: Insertion[]; byPart: (Insertion | null)[] } {
  const items: Insertion[] = [];
  let id = firstId;
  const byPart = parts.map((p): Insertion | null => {
    const made: Insertion | null =
      p.kind === "media"
        ? p.end - p.start >= MIN_COPY_S - EPS
          ? copyInsertion(id, 0, { start: p.start, end: p.end }, p.rate)
          : null
        : p.seconds >= MIN_PAUSE_S - EPS
          ? { id, at: 0, duration: clampPauseDuration(p.seconds), fill: { kind: "pause" } }
          : null;
    if (made) {
      items.push(made);
      id++;
    }
    return made;
  });
  return { items, byPart };
}

/**
 * Take [from, to] (seconds into it) out of an insertion: a copy keeps what's
 * either side (two copies when the middle goes), a pause gets shorter; none
 * left when it's all taken. `nextId` gives the second half of a split copy;
 * `carry` says where what was inside it went.
 */
function carveInsertion(i: Insertion, from: number, to: number, nextId: number): { kept: Insertion[]; nextId: number; carry: CarryOne } {
  if (!isCopy(i)) {
    const left = i.duration - (to - from);
    const kept = left >= MIN_PAUSE_S - EPS ? { ...i, duration: clampPauseDuration(left) } : null;
    return { kept: kept ? [kept] : [], nextId, carry: pauseCarved(i, from, to, kept) };
  }
  const { start, rate } = i.fill;
  const at = (offset: number) => start + offset * rate;
  const kept: Insertion[] = [];
  let id = nextId;
  if (from > EPS && at(from) - start >= MIN_COPY_S) kept.push(copyInsertion(i.id, i.at, { start, end: at(from) }, rate));
  if (to < i.duration - EPS && i.fill.end - at(to) >= MIN_COPY_S) {
    kept.push(copyInsertion(kept.length > 0 ? id++ : i.id, i.at, { start: at(to), end: i.fill.end }, rate));
  }
  return { kept, nextId: id, carry: intoPieces(i, kept) };
}

/** The insertions with the covered parts of `parts.inserts` taken out, and where what was inside those went. */
function withoutCovered(s: RangeEditState, parts: RangeParts): { insertions: Insertion[]; nextInsertionId: number; carry: Carry } {
  let nextId = s.nextInsertionId;
  const covered = new Map(parts.inserts.map((c) => [c.span.insertion.id, c]));
  const insertions: Insertion[] = [];
  const carried = new Map<number, CarryOne>();
  for (const i of s.insertions) {
    const c = covered.get(i.id);
    if (!c) {
      insertions.push(i);
      continue;
    }
    if (c.whole) {
      carried.set(i.id, () => null);
      continue;
    }
    const carved = carveInsertion(i, c.from, c.to, nextId);
    nextId = carved.nextId;
    insertions.push(...carved.kept);
    carried.set(i.id, carved.carry);
  }
  return { insertions, nextInsertionId: nextId, carry: carryEach(carried) };
}

/**
 * Cut the recording's own stretch of a range (and the words inside it).
 * Nothing when it's all cut already (`cuts`: the edit's): that would only be
 * an undo step that does nothing.
 */
function cutBase(
  s: RangeEditState,
  cuts: readonly TimeRange[],
  base: TimeRange | null
): Pick<RangeEditState, "words" | "manualCuts" | "nextManualCutId"> {
  const unchanged = { words: s.words, manualCuts: s.manualCuts, nextManualCutId: s.nextManualCutId };
  if (!base || base.end - base.start < 1e-4) return unchanged;
  if (cuts.some((c) => c.start <= base.start + EPS && c.end >= base.end - EPS)) return unchanged;
  const added = addManualCut(s.manualCuts, base.start, base.end, s.nextManualCutId);
  return { words: deleteWordsCoveredBy(s.words, base.start, base.end), manualCuts: added.cuts, nextManualCutId: added.nextId };
}

/** Delete: the range's media cut, its pauses and copies (or the parts of them it covers) taken out. */
export function deleteRange(s: RangeEditState, range: TrackRange): RangeEdit | null {
  const r = resolve(s, range);
  if (!r) return null;
  const base = cutBase(s, r.scene.cuts, r.parts.base);
  const { insertions, nextInsertionId, carry } = withoutCovered(s, r.parts);
  const changed = base.manualCuts !== s.manualCuts || base.words !== s.words || !sameInsertions(insertions, s.insertions);
  if (!changed) return null;
  return { ...base, insertions, nextInsertionId, carry, select: null };
}

/** Restore: whatever's cut inside the range comes back. */
export function restoreRange(s: RangeEditState, range: TrackRange): RangeEdit | null {
  const r = resolve(s, range);
  const base = r?.parts.base;
  // Nothing cut in it: nothing to restore (and no empty undo step).
  if (!base || !r.scene.cuts.some((c) => c.end > base.start + EPS && c.start < base.end - EPS)) return null;
  const result = restoreRangesResult(s.words, s.manualCuts, [base], s.nextManualCutId);
  if (!result) return null;
  return { words: result.words, manualCuts: result.manualCuts, nextManualCutId: result.nextCutId };
}

/**
 * What the range sounds like: the stretches of the recording a volume change
 * over it changes — its own, and what the copies in it play (lib/trackRange.ts
 * `rangeSoundSpans`). None for a range whose ends are gone.
 */
export function rangeSound(s: RangeEditState, range: TrackRange): TimeRange[] {
  const r = resolve(s, range);
  return r ? rangeSoundSpans(r.parts) : [];
}

/**
 * Volume, mute or bleep over the range: on the recording's stretch, and on
 * what the copies in it play — a copy sounds like its source (a section
 * bleeped stays bleeped wherever it plays).
 */
export function rangeVolume(s: RangeEditState, range: TrackRange, change: VolumeChange): RangeEdit | null {
  const spans = rangeSound(s, range);
  if (spans.length === 0) return null;
  const next = applyVolumeChange(s.volumeRegions, spans, change, s.nextVolumeRegionId);
  // Already at that level (a muted range muted again): nothing to undo.
  if (next.regions === s.volumeRegions) return null;
  return { volumeRegions: next.regions, nextVolumeRegionId: next.nextId };
}

/** A pause of `seconds` right after the range (snapped out of a word when it ends inside one). */
export function pauseAfterRange(s: RangeEditState, range: TrackRange, seconds = DEFAULT_PAUSE_S): RangeEdit | null {
  const r = resolve(s, range);
  if (!r) return null;
  const place = snapped(r.parts.after, s.words, r.parts.after.afterId === null && r.parts.after.beforeId === null);
  const id = s.nextInsertionId;
  const pause: Insertion = { id, at: place.at, duration: clampPauseDuration(seconds), fill: { kind: "pause" } };
  return { insertions: insertAll(s.insertions, [pause], place), nextInsertionId: id + 1 };
}

/** A placement moved out of a word to its nearer edge, when it sits on the recording rather than by an insertion. */
function snapped(place: Placement, words: readonly Word[], free: boolean): Placement {
  return free ? { ...place, at: pausePointNear(place.at, words) } : place;
}

/** Duplicate: what the range plays, played again right after it. Selects the copy. */
export function duplicateRange(s: RangeEditState, range: TrackRange): RangeEdit | null {
  const r = resolve(s, range);
  if (!r) return null;
  const copies = copiesOf(playedBetween(r.scene.sequence, r.e0, r.e1), s.nextInsertionId).items;
  if (copies.length === 0) return null;
  const insertions = insertAll(s.insertions, copies, r.parts.after);
  return {
    insertions,
    nextInsertionId: s.nextInsertionId + copies.length,
    select: selection(copies),
  };
}

/** The range over a run of new insertions, first to last. */
function selection(items: readonly Insertion[]): TrackRange {
  const first = items[0];
  const last = items[items.length - 1];
  return { from: { kind: "insert", id: first.id, offset: 0 }, to: { kind: "insert", id: last.id, offset: last.duration } };
}

/**
 * Move what the range plays to track second `target` (between the
 * insertions there, out of a word on the recording): played there, taken
 * out here. One edit, so one undo step; the moved section is selected. Null
 * when the target is inside the range, or there's nothing to move.
 */
export function moveRange(s: RangeEditState, range: TrackRange, target: number): RangeEdit | null {
  const r = resolve(s, range);
  if (!r) return null;
  if (target > r.parts.start + EPS && target < r.parts.end - EPS) return null;
  const scene = r.scene;
  const free = scene.clock.fromTrack(target).span === null;
  return moveTo(s, r, snapped(placementOf(scene, target), s.words, free));
}

function placementOf(scene: RangeScene, target: number): Placement {
  // The target in the range's own terms: between whatever insertions sit there.
  return rangeParts(scene.clock, target, target).after;
}

function moveTo(s: RangeEditState, r: Resolved, place: Placement): RangeEdit | null {
  const parts = playedBetween(r.scene.sequence, r.e0, r.e1);
  const copies = copiesOf(parts, s.nextInsertionId);
  if (copies.items.length === 0) return null;
  // Out where it was first (ids of what's moved are free then), in at the target.
  const removed = withoutCovered({ ...s, nextInsertionId: s.nextInsertionId + copies.items.length }, r.parts);
  const base = cutBase(s, r.scene.cuts, r.parts.base);
  const target = place.afterId !== null && !removed.insertions.some((i) => i.id === place.afterId)
    ? { ...place, afterId: null }
    : place.beforeId !== null && !removed.insertions.some((i) => i.id === place.beforeId)
      ? { ...place, beforeId: null }
      : place;
  const insertions = insertAll(removed.insertions, copies.items, target);
  return {
    ...base,
    insertions,
    nextInsertionId: removed.nextInsertionId,
    // What's inside the moved section goes with it; what's left of a pause or copy either side of it stays.
    carry: carryEither(movedCarry(r.scene.sequence, r.e0, r.e1, parts, copies.byPart), removed.carry),
    select: selection(copies.items),
  };
}

/** Where the edit starts: before everything, a pause opening it included. */
function startPlacement(s: RangeEditState, scene: RangeScene): Placement {
  const first = scene.clock.spans.find((span) => span.start < EPS);
  return { at: 0, afterId: null, beforeId: first ? first.insertion.id : s.insertions[0]?.at === 0 ? s.insertions[0].id : null };
}

/** Copy to Start: what the range plays, also played first (a teaser, a cold open). */
export function copyRangeToStart(s: RangeEditState, range: TrackRange): RangeEdit | null {
  const r = resolve(s, range);
  if (!r) return null;
  const copies = copiesOf(playedBetween(r.scene.sequence, r.e0, r.e1), s.nextInsertionId).items;
  if (copies.length === 0) return null;
  return {
    insertions: insertAll(s.insertions, copies, startPlacement(s, r.scene)),
    nextInsertionId: s.nextInsertionId + copies.length,
    select: selection(copies),
  };
}

/** Move to Start: what the range plays, played first instead. */
export function moveRangeToStart(s: RangeEditState, range: TrackRange): RangeEdit | null {
  const r = resolve(s, range);
  if (!r || r.parts.start < EPS) return null;
  return moveTo(s, r, startPlacement(s, r.scene));
}

/**
 * Play the range at `rate` (1: as recorded): the recording's stretch through
 * its speed regions, and the parts of copies it covers (a copy split where
 * the range starts or ends inside it). The range stays selected.
 */
export function rangeSpeed(s: RangeEditState, range: TrackRange, rate: number): RangeEdit | null {
  const r = resolve(s, range);
  if (!r) return null;
  const target = clampRate(rate);
  let changed = false;
  let speedRegions = s.speedRegions;
  let nextSpeedRegionId = s.nextSpeedRegionId;
  if (r.parts.base) {
    const set = setSpeed(s.speedRegions, r.parts.base, target, s.nextSpeedRegionId);
    speedRegions = set.regions;
    nextSpeedRegionId = set.nextId;
    changed = JSON.stringify(speedRegions) !== JSON.stringify(s.speedRegions);
  }
  let nextInsertionId = s.nextInsertionId;
  const covered = new Map(r.parts.inserts.map((c) => [c.span.insertion.id, c]));
  const insertions: Insertion[] = [];
  /** The piece of each re-timed copy the range covered: what stays selected. */
  const middle = new Map<number, Insertion>();
  /** Where what was inside each re-timed copy went: onto the piece playing the same second. */
  const carried = new Map<number, CarryOne>();
  for (const i of s.insertions) {
    const c = covered.get(i.id);
    if (!c || !isCopy(i) || i.fill.rate === target) {
      insertions.push(i);
      continue;
    }
    changed = true;
    const { start, rate: was } = i.fill;
    // Its own ends where the range reaches them, as they are: not an offset times a speed, a bit off.
    const src = (offset: number) => (offset <= EPS ? start : offset >= i.duration - EPS ? i.fill.end : start + offset * was);
    const pieces: Array<[number, number, number]> = [];
    if (c.from > EPS && src(c.from) - start >= MIN_COPY_S) pieces.push([start, src(c.from), was]);
    pieces.push([src(c.from), src(c.to), target]);
    if (c.to < i.duration - EPS && i.fill.end - src(c.to) >= MIN_COPY_S) pieces.push([src(c.to), i.fill.end, was]);
    const made = pieces.map(([a, b, k], n) => {
      const piece = copyInsertion(n === 0 ? i.id : nextInsertionId++, i.at, { start: a, end: b }, k);
      if (k === target) middle.set(i.id, piece);
      return piece;
    });
    insertions.push(...made);
    carried.set(i.id, intoPieces(i, made));
  }
  if (!changed) return null;
  // Ends inside a re-timed copy move onto the piece that took the new speed.
  const end = (a: TrackRange["from"], last: boolean): TrackRange["from"] => {
    const piece = a.kind === "insert" ? middle.get(a.id) : undefined;
    return piece ? { kind: "insert", id: piece.id, offset: last ? piece.duration : 0 } : a;
  };
  const forward = (r.parts.start === (anchorTrackOf(r, range.from) ?? r.parts.start));
  const select: TrackRange = forward
    ? { ...range, from: end(range.from, false), to: end(range.to, true) }
    : { ...range, from: end(range.from, true), to: end(range.to, false) };
  return { speedRegions, nextSpeedRegionId, insertions, nextInsertionId, carry: carryEach(carried), select };
}

/** Track seconds of one of a resolved range's anchors. */
function anchorTrackOf(r: Resolved, a: TrackRange["from"]): number | null {
  if (a.kind === "base") return r.scene.clock.toTrack(a.t, a.side);
  const span = r.scene.clock.span(a.id);
  return span ? span.start + a.offset : null;
}
