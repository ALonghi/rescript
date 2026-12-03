/**
 * Timeline layout shared by the canvas painter, the DOM layers drawn over it
 * and pointer hit-testing, so none of them can disagree about where the
 * lanes are or where a time sits.
 */
import type { TrackClock } from "@/lib/clocks";
import type { Side } from "@/lib/insertions";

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

/** The lanes, top to bottom. */
export type Lane = "ruler" | "words" | "track";

/** The lane at `y` px from the top of the timeline area. */
export function laneAt(y: number): Lane {
  return y < RULER_H ? "ruler" : y < RULER_H + WORDBAR_H ? "words" : "track";
}
