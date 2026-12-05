/**
 * Where a point inside a pause or a copy goes when an edit splits, trims,
 * re-speeds, moves or removes that insertion: what keeps a marker inside one
 * on what it marks (lib/markers.ts `carryMarkers`), and the playhead with it
 * (lib/sequencePlayback.ts `playheadAfterEdit`), whatever ids the pieces end
 * up with. A copy's points go by source time: the piece that plays the same
 * second of the recording takes them, wherever it ends up and at whatever
 * speed. A pause's go by how far into it they are.
 *
 * An edit says this with a {@link Carry}. The range commands (lib/rangeOps.ts)
 * build theirs from the helpers here; the history (lib/store/history.ts)
 * completes every edit's with {@link editCarry} and sends the markers and the
 * playhead through the one result, so the two never part. Nothing is ever
 * left inside an insertion that's gone: ids aren't kept from one session to
 * the next, and a new pause given that one's id would otherwise take it in.
 */
import { isCopy } from "./insertions";
import type { EditSequence } from "./sequence";
import type { PlayedPart, TrackAnchor, TrackRange } from "./trackRange";
import type { Insertion } from "./types";

const EPS = 1e-6;

/** Where a point inside an insertion is after an edit: `offset` seconds into insertion `id`, or null for none (back on the recording). */
export type Carried = { id: number; offset: number } | null;

/** Where an edit put the point `offset` seconds into insertion `id`; undefined when it left that insertion alone. */
export type Carry = (id: number, offset: number) => Carried | undefined;

/** Where the points of one insertion went. */
export type CarryOne = (offset: number) => Carried;

/** An edit that changed the insertions in `each` (by id), each its own way. */
export function carryEach(each: ReadonlyMap<number, CarryOne>): Carry {
  return (id, offset) => each.get(id)?.(offset);
}

/** Points that `first` places go there; the rest, where `then` puts them. */
export function carryEither(first: Carry, then: Carry): Carry {
  return (id, offset) => {
    const to = first(id, offset);
    return to !== undefined ? to : then(id, offset);
  };
}

/**
 * `range` with its ends inside pauses and copies where `carry` takes them,
 * so a selection is the same stretch after the edit (the same range when it
 * moves neither). An end `carry` puts back on the recording stays as it is:
 * it reads as gone then, as one whose insertion is.
 */
export function carryRange(range: TrackRange, carry: Carry): TrackRange {
  const move = (a: TrackAnchor): TrackAnchor => {
    if (a.kind !== "insert") return a;
    const to = carry(a.id, a.offset);
    return to && (to.id !== a.id || to.offset !== a.offset) ? { kind: "insert", id: to.id, offset: to.offset } : a;
  };
  const from = move(range.from);
  const to = move(range.to);
  return from === range.from && to === range.to ? range : { ...range, from, to };
}

/** Points inside an insertion that isn't among `insertions` (any more): back on the recording. */
export function goneCarry(insertions: readonly Insertion[]): Carry {
  const ids = new Set(insertions.map((i) => i.id));
  return (id) => (ids.has(id) ? undefined : null);
}

/**
 * Where an edit that took the insertions from `before` to `after` put the
 * points inside them: where its own `carry` says; else, in a copy that's
 * still there but plays something else now (re-trimmed, re-sped, put back by
 * an undo), on the second of the recording they mark ({@link intoPieces});
 * and inside one that's gone, back on the recording ({@link goneCarry}).
 * Undefined for a point it left where it was: in a pause that's longer or
 * shorter, it's as far in as before.
 */
export function editCarry(before: readonly Insertion[], after: readonly Insertion[], carry?: Carry): Carry {
  const was = new Map(before.map((i) => [i.id, i]));
  const now = new Map(after.map((i) => [i.id, i]));
  const rules: Carry = (id, offset) => {
    const b = now.get(id);
    if (!b) return null;
    const a = was.get(id);
    if (!a || a === b || !isCopy(a) || !isCopy(b)) return undefined;
    const same = a.fill.start === b.fill.start && a.fill.end === b.fill.end && a.fill.rate === b.fill.rate;
    return same ? undefined : intoPieces(a, [b])(offset);
  };
  return carry ? carryEither(carry, rules) : rules;
}

const clamp = (x: number, max: number) => Math.min(Math.max(0, x), Math.max(0, max));

/**
 * Points in copy `was` once it's re-cut into `pieces`: copies of parts of its
 * source, in source order (what's left of it, it at other speeds, it
 * re-trimmed). Each goes onto the piece that plays the same second of the
 * recording. One whose second no piece plays goes to the junction that
 * leaves: the next piece's start, else the last one's end. No pieces: null.
 */
export function intoPieces(was: Insertion, pieces: readonly Insertion[]): CarryOne {
  return (offset) => {
    if (!isCopy(was) || pieces.length === 0) return null;
    const s = was.fill.start + clamp(offset, was.duration) * was.fill.rate;
    let next: Insertion | null = null;
    for (const p of pieces) {
      if (!isCopy(p)) continue;
      if (s >= p.fill.start - EPS && s < p.fill.end - EPS) {
        return { id: p.id, offset: clamp((s - p.fill.start) / p.fill.rate, p.duration) };
      }
      if (!next && p.fill.start >= s) next = p;
    }
    if (next) return { id: next.id, offset: 0 };
    const last = pieces[pieces.length - 1];
    return { id: last.id, offset: last.duration };
  };
}

/**
 * Points in pause `was` once seconds [from, to] of it are taken out, leaving
 * `kept` (null: nothing): those before stay, those after move up by what
 * went, those in what went go to the junction.
 */
export function pauseCarved(was: Insertion, from: number, to: number, kept: Insertion | null): CarryOne {
  return (offset) => {
    if (!kept) return null;
    const o = clamp(offset, was.duration);
    const at = o < from ? o : o <= to ? from : o - (to - from);
    return { id: kept.id, offset: clamp(at, kept.duration) };
  };
}

/**
 * Points inside the insertions that play in edited [e0, e1] of `sequence`,
 * once that section is moved: played again as `parts` (lib/trackRange.ts
 * `playedBetween`), part k by `made[k]` (null: too short to keep). A point
 * goes with the part its insertion's stretch became, as far into it; one
 * whose part wasn't kept, to the junction that leaves. Like a cut, the
 * section takes in its start and not its end: a point where it ends stays,
 * unless its insertion ends there too. Undefined for every other point.
 */
export function movedCarry(
  sequence: EditSequence,
  e0: number,
  e1: number,
  parts: readonly PlayedPart[],
  made: readonly (Insertion | null)[]
): Carry {
  /** Where each part starts, seconds into the section. */
  const starts: number[] = [];
  let length = 0;
  for (const p of parts) {
    starts.push(length);
    length += p.kind === "media" ? (p.end - p.start) / p.rate : p.seconds;
  }
  const partAt = (d: number) => {
    let k = 0;
    while (k + 1 < starts.length && starts[k + 1] <= d) k++;
    return k;
  };
  /** Each insertion playing in the section: the seconds of it inside, and where they start in the section. */
  const inside = new Map<number, { from: number; to: number; duration: number; at: number }>();
  for (const piece of sequence.pieces) {
    if (!piece.insertion) continue;
    const a = Math.max(e0, piece.at);
    const b = Math.min(e1, piece.at + piece.length);
    if (b - a > EPS) inside.set(piece.insertion.id, { from: a - piece.at, to: b - piece.at, duration: piece.length, at: a - e0 });
  }
  return (id, offset) => {
    const w = inside.get(id);
    if (!w || parts.length === 0) return undefined;
    const o = clamp(offset, w.duration);
    if (o < w.from - EPS || (o > w.to - EPS && w.to < w.duration - EPS)) return undefined;
    // The part its stretch became: the one its middle falls in (a part can join several).
    const k = partAt(w.at + (w.to - w.from) / 2);
    const d = w.at + clamp(o - w.from, w.to - w.from);
    const into = made[k];
    if (into) return { id: into.id, offset: clamp(d - starts[k], into.duration) };
    for (let j = k + 1; j < made.length; j++) {
      const next = made[j];
      if (next) return { id: next.id, offset: 0 };
    }
    for (let j = k - 1; j >= 0; j--) {
      const prev = made[j];
      if (prev) return { id: prev.id, offset: prev.duration };
    }
    return null;
  };
}
