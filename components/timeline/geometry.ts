/**
 * Timeline layout shared by the canvas painter, the DOM layers drawn over it
 * and pointer hit-testing, so none of them can disagree about where the
 * lanes are or where a time sits.
 */
import type { InsertSpan, TrackClock } from "@/lib/clocks";
import type { Side } from "@/lib/insertions";
import { insertionSplits } from "@/lib/insertionSplit";

/** Height of the time ruler at the top. */
export const RULER_H = 18;
/** Height of the word-chip lane under the ruler; the waveform track fills the rest. */
export const WORDBAR_H = 28;
/** Inset + radius for selected clip/cut outlines (`rounded-sm` ≈ 2px). */
export const SELECTION_INSET = 2;
export const SELECTION_RADIUS = 2;
/** How close (px) the pointer must be to a split marker to hover it. */
export const SPLIT_HOVER_PX = 10;
/** How close (px) to a gap between words the pointer must be to pull a pause open there. */
export const PAUSE_GRIP_PX = 7;
/** Narrowest a word chip is drawn. */
export const MIN_CHIP_PX = 6;

/**
 * Where times sit on the track: x = track seconds × pps, where track time is
 * original time at its speed, with room made for every pause and copy
 * (lib/clocks.ts).
 */
export interface TrackScale {
  pps: number;
  clock: TrackClock;
  /** Track x of original time `t`; at an insertion's point, `before` is ahead of it, `after` past it. */
  x(t: number, side?: Side): number;
  /** The original time under track x, and the insertion it's in (with how far in, seconds). */
  at(x: number): ReturnType<TrackClock["fromTrack"]>;
}

export function trackScale(clock: TrackClock, pps: number): TrackScale {
  return {
    pps,
    clock,
    x: (t, side) => clock.toTrack(t, side) * pps,
    at: (x) => clock.fromTrack(pps > 0 ? x / pps : 0),
  };
}

/** A span of original time on the track: starts after an insertion at its start, ends before one at its end. */
export function spanX(scale: TrackScale, start: number, end: number): { left: number; width: number } {
  const left = scale.x(start, "after");
  return { left, width: Math.max(0, scale.x(end, "before") - left) };
}

/**
 * A span of original time on the track in the pieces the pauses and copies
 * played inside it leave (one piece when none is): a word a copy is played
 * in the middle of shows either side of it.
 */
export function spanPieces(scale: TrackScale, start: number, end: number): Array<{ left: number; width: number }> {
  const out: Array<{ left: number; width: number }> = [];
  let from = start;
  for (const s of scale.clock.spans) {
    const p = s.insertion.point;
    if (p <= from + 1e-6 || p >= end - 1e-6) continue;
    out.push(spanX(scale, from, p));
    from = p;
  }
  out.push(spanX(scale, from, end));
  return out;
}

/** A split inside a pause or a copy (lib/insertionSplit.ts) on the track: its halves' room, the split where the second starts. */
export interface TrackSplit {
  first: InsertSpan;
  second: InsertSpan;
}

const splitsByClock = new WeakMap<TrackClock, TrackSplit[]>();

/** The splits inside pauses and copies on `clock`'s track, in order: worked out once per clock, as the layers and hit-testing all ask. */
export function trackSplits(clock: TrackClock): TrackSplit[] {
  let splits = splitsByClock.get(clock);
  if (!splits) {
    const spans = clock.spans;
    const byId = new Map(spans.map((s) => [s.insertion.id, s]));
    splits = insertionSplits(spans.map((s) => s.insertion)).map(({ first, second }) => ({
      first: byId.get(first.id)!,
      second: byId.get(second.id)!,
    }));
    splitsByClock.set(clock, splits);
  }
  return splits;
}

/** For each half of a split inside a pause or a copy, its other half: the one before it (`prev`), or after it (`next`). */
export function splitSides(clock: TrackClock): Map<number, { prev?: number; next?: number }> {
  const sides = new Map<number, { prev?: number; next?: number }>();
  for (const { first, second } of trackSplits(clock)) {
    const a = first.insertion.id;
    const b = second.insertion.id;
    sides.set(a, { ...sides.get(a), next: b });
    sides.set(b, { ...sides.get(b), prev: a });
  }
  return sides;
}

/**
 * How near (px) a split inside a pause or a copy the pointer must be to be on
 * it: as near as a split on the recording, but no more than a third of either
 * half, so a short half can still be pressed.
 */
export function trackSplitReach(split: TrackSplit, pps: number): number {
  const width = (s: InsertSpan) => (s.end - s.start) * pps;
  return Math.min(SPLIT_HOVER_PX, width(split.first) / 3, width(split.second) / 3);
}

/** The lanes, top to bottom. */
export type Lane = "ruler" | "words" | "track";

/** The lane at `y` px from the top of the timeline area. */
export function laneAt(y: number): Lane {
  return y < RULER_H ? "ruler" : y < RULER_H + WORDBAR_H ? "words" : "track";
}
