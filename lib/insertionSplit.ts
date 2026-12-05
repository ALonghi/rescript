/**
 * A split inside a pause or a copy, and joining one back. A split on the
 * recording is a point of it (a scene boundary, lib/edits.ts); inside an
 * insertion there's no point of the recording to put one at, so a split
 * there is two insertions instead: next to each other, at the same anchor,
 * the first keeping the id. A copy's halves play its source either side of
 * the point, at its speed; a pause's share its length out (exactly: they add
 * up to it to the last bit). Where the playhead and markers inside it go is
 * the split's carry (lib/insertionCarry.ts): those before the point stay in
 * the first half, the rest go into the second, one on the point at its start.
 *
 * Nothing that plays the edit tells the halves from the one they were: the
 * sequence plays them back to back (a copy's in one go, a pause's on one
 * frame), the export renders them as one range (lib/sequence.ts
 * `exportRanges`) and the words they play are heard as in one
 * (lib/playedWords.ts). Two insertions next to each other at one anchor that
 * one could have been split into — two pauses no longer together than a
 * pause can be, two copies of touching source at one speed — are a split,
 * whatever made them: the timeline draws them as one block with a split in
 * it, and they join back into one.
 */
import { carryEach, intoPieces, type Carry, type CarryOne } from "./insertionCarry";
import { copyInsertion, isCopy, MAX_PAUSE_S, MIN_COPY_S, MIN_PAUSE_S, type PlacedInsertion } from "./insertions";
import type { Insertion } from "./types";

const EPS = 1e-6;

/** What a split or a join changes: the insertions after it, and where the points inside the ones it changed went. */
export interface InsertionEdit {
  insertions: Insertion[];
  carry: Carry;
}

/**
 * The halves of `i` split `offset` seconds into it (the first keeps its id,
 * the second is `nextId`), or null when either would be shorter than one can
 * be: a copy's source than `MIN_COPY_S`, a pause than `MIN_PAUSE_S` (the
 * limits a saved project is read back with, lib/insertions.ts).
 */
export function splitHalves(i: Insertion, offset: number, nextId: number): [Insertion, Insertion] | null {
  if (!Number.isFinite(offset)) return null;
  if (isCopy(i)) {
    const { start, end, rate } = i.fill;
    const mid = start + offset * rate;
    if (!(mid - start >= MIN_COPY_S) || !(end - mid >= MIN_COPY_S)) return null;
    return [copyInsertion(i.id, i.at, { start, end: mid }, rate), copyInsertion(nextId, i.at, { start: mid, end }, rate)];
  }
  // `duration - second` is exact (Sterbenz) whichever half is longer, so the two add up to the pause.
  const second = i.duration - offset;
  const first = i.duration - second;
  if (!(first >= MIN_PAUSE_S) || !(second >= MIN_PAUSE_S)) return null;
  return [
    { ...i, duration: first },
    { id: nextId, at: i.at, duration: second, fill: { kind: "pause" } },
  ];
}

/** Whether insertion `i` can be split `offset` seconds into it. */
export function canSplitInsertion(i: Insertion, offset: number): boolean {
  return splitHalves(i, offset, i.id + 1) !== null;
}

/**
 * `list` with insertion `id` split `offset` seconds into it, the second half
 * (id `nextId`) right after the first, so they play one after the other at
 * its place. Null when there's no such insertion or it can't be split there.
 */
export function splitInsertion(
  list: readonly Insertion[],
  id: number,
  offset: number,
  nextId: number
): (InsertionEdit & { halves: [Insertion, Insertion] }) | null {
  const index = list.findIndex((i) => i.id === id);
  if (index < 0) return null;
  const was = list[index];
  const halves = splitHalves(was, offset, nextId);
  if (!halves) return null;
  return {
    insertions: [...list.slice(0, index), ...halves, ...list.slice(index + 1)],
    halves,
    carry: carryEach(new Map([[id, intoHalves(was, halves)]])),
  };
}

/** Points in `was` once it's split into `halves`: a copy's by the second of the recording they mark, a pause's by how far in. */
function intoHalves(was: Insertion, [first, second]: [Insertion, Insertion]): CarryOne {
  if (isCopy(was)) return intoPieces(was, [first, second]);
  return (offset) => {
    const o = Math.min(Math.max(0, offset), was.duration);
    if (o < first.duration - EPS) return { id: first.id, offset: o };
    return { id: second.id, offset: Math.min(Math.max(0, o - first.duration), second.duration) };
  };
}

/**
 * Whether `b`, playing right after `a`, is the other half of a split of one
 * insertion: both at the same anchor, and either two pauses that together
 * are no longer than a pause can be, or two copies of touching source at the
 * same speed.
 */
export function joinable(a: Insertion, b: Insertion): boolean {
  if (a.id === b.id || a.at !== b.at) return false;
  if (isCopy(a) && isCopy(b)) return Math.abs(a.fill.end - b.fill.start) <= EPS && Math.abs(a.fill.rate - b.fill.rate) <= 1e-9;
  return !isCopy(a) && !isCopy(b) && a.duration + b.duration <= MAX_PAUSE_S + EPS;
}

/** A split inside a pause or a copy: the two halves, as placed. */
export interface InsertionSplit {
  first: PlacedInsertion;
  second: PlacedInsertion;
}

/** The splits among insertions as placed (in play order: lib/insertions.ts `placeInsertions`), in order. */
export function insertionSplits(placed: readonly PlacedInsertion[]): InsertionSplit[] {
  const out: InsertionSplit[] = [];
  for (let k = 1; k < placed.length; k++) {
    const first = placed[k - 1];
    const second = placed[k];
    if (Math.abs(first.point - second.point) <= EPS && joinable(first, second)) out.push({ first, second });
  }
  return out;
}

/**
 * `list` with insertion `secondId` joined back into `firstId`, the one it
 * plays right after (nothing else at their anchor is listed between them):
 * a copy then plays both halves' source, a pause lasts as long as both. The
 * first's points stay where they are; the second's go on into the first.
 * Null unless they're the halves of a split ({@link joinable}).
 */
export function joinInsertions(list: readonly Insertion[], firstId: number, secondId: number): (InsertionEdit & { joined: Insertion }) | null {
  const a = list.findIndex((i) => i.id === firstId);
  const b = list.findIndex((i) => i.id === secondId);
  if (a < 0 || b <= a) return null;
  const first = list[a];
  const second = list[b];
  if (!joinable(first, second) || list.slice(a + 1, b).some((i) => i.at === first.at)) return null;
  const joined: Insertion =
    isCopy(first) && isCopy(second)
      ? copyInsertion(first.id, first.at, { start: first.fill.start, end: second.fill.end }, first.fill.rate)
      : { ...first, duration: Math.min(MAX_PAUSE_S, first.duration + second.duration) };
  const intoJoined: CarryOne = isCopy(second)
    ? intoPieces(second, [joined])
    : (offset) => ({ id: joined.id, offset: Math.min(joined.duration, first.duration + Math.min(Math.max(0, offset), second.duration)) });
  return {
    insertions: list.flatMap((i) => (i.id === secondId ? [] : i.id === firstId ? [joined] : [i])),
    joined,
    carry: carryEach(new Map([[secondId, intoJoined]])),
  };
}
