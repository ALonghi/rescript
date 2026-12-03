/**
 * The clocks of an edit. Three of them:
 * - original time, which words, cuts, speed and the preview's media element
 *   run on;
 * - track time, the timeline's axis: original time played at its speed, with
 *   room made for every insertion (pauses and copies). Cuts keep their room,
 *   drawn as cuts;
 * - edited time, which the export runs on: track time without the cuts.
 *
 * At an insertion's point the clocks have two values: `before` is where media
 * ending there sits (ahead of the insertions), `after` where media starting
 * there does.
 *
 * Binary searches over prefix sums throughout, so mapping every word of an
 * hour-long transcript after "Remove silences" left thousands of cuts stays
 * cheap.
 */
import { lastStartingBy, type PlacedInsertion, type Side } from "./insertions";
import { NORMAL_SPEED, type RateMap } from "./speed";
import type { TimeRange } from "./types";

const EPS = 1e-6;

/** An insertion's room on the track. */
export interface InsertSpan {
  insertion: PlacedInsertion;
  /** Track seconds. */
  start: number;
  end: number;
}

/** Where a track time lands: an original time, and the insertion it falls in (with how far in, seconds). */
export interface TrackPoint {
  t: number;
  span: InsertSpan | null;
  offset: number;
}

/** Where things sit on the timeline's axis. */
export interface TrackClock {
  /** The media at its speed plus every insertion, seconds. */
  length: number;
  /** Every insertion's room, in play order. */
  spans: readonly InsertSpan[];
  /** The speed the track is drawn at. */
  rates: RateMap;
  /** Track seconds of original time `t`. */
  toTrack(t: number, side?: Side): number;
  /** What's at track second `u`. */
  fromTrack(u: number): TrackPoint;
  span(id: number): InsertSpan | null;
}

/** Count of insertions that come before original time `t` on `side`. */
function countBefore(placed: readonly PlacedInsertion[], t: number, side: Side): number {
  const limit = side === "after" ? t + EPS : t - EPS;
  let lo = 0;
  let hi = placed.length;
  // `after` counts insertions at `t` too; `before` only those strictly earlier.
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const inside = side === "after" ? placed[mid].point <= limit : placed[mid].point < limit;
    if (inside) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function prefixSums(placed: readonly PlacedInsertion[]): number[] {
  const sums = [0];
  for (const p of placed) sums.push(sums[sums.length - 1] + p.duration);
  return sums;
}

export function trackClock(
  placed: readonly PlacedInsertion[],
  duration: number,
  rates: RateMap = NORMAL_SPEED
): TrackClock {
  const sums = prefixSums(placed);
  const spans: InsertSpan[] = placed.map((insertion, i) => {
    const start = rates.stretch(insertion.point) + sums[i];
    return { insertion, start, end: start + insertion.duration };
  });
  const total = sums[sums.length - 1];
  const media = Math.max(0, duration);
  return {
    length: rates.stretch(media) + total,
    spans,
    rates,
    toTrack: (t, side = "before") => rates.stretch(t) + sums[countBefore(placed, t, side)],
    fromTrack: (u) => {
      // The last insertion starting by `u`: inside it, or past it.
      let lo = 0;
      let hi = spans.length - 1;
      let k = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (spans[mid].start <= u + EPS) {
          k = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (k >= 0 && u < spans[k].end - EPS) {
        const span = spans[k];
        return { t: span.insertion.point, span, offset: Math.max(0, u - span.start) };
      }
      const t = rates.unstretch(u - sums[k + 1]);
      return { t: Math.min(Math.max(0, t), media), span: null, offset: 0 };
    },
    span: (id) => spans.find((s) => s.insertion.id === id) ?? null,
  };
}

/** Original time to edited time: cuts removed, speed applied, insertions added. */
export interface EditClock {
  /** Edited seconds of original time `t`; inside a cut, the junction it leaves. */
  toEdited(t: number, side?: Side): number;
  /** Whether `t` is inside a cut. */
  inCut(t: number): boolean;
  /** Edited seconds `offset` into insertion `id` (null when there's no such insertion). */
  atInsertion(id: number, offset: number): number | null;
}

/** The edited clock for `cuts` (sorted, merged), `placed` insertions and the speed. */
export function editClock(
  cuts: readonly TimeRange[],
  placed: readonly PlacedInsertion[] = [],
  rates: RateMap = NORMAL_SPEED
): EditClock {
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  const removedBefore: number[] = [];
  let removed = 0;
  for (const c of sorted) {
    removedBefore.push(removed);
    removed += rates.stretch(c.end) - rates.stretch(c.start);
  }
  const sums = prefixSums(placed);
  const kept = (t: number) => {
    const i = lastStartingBy(sorted, t);
    const played = rates.stretch(Math.max(0, t));
    if (i < 0) return played;
    const c = sorted[i];
    return Math.max(0, played - removedBefore[i] - (rates.stretch(Math.min(c.end, t)) - rates.stretch(c.start)));
  };
  return {
    toEdited: (t, side = "before") => kept(t) + sums[countBefore(placed, t, side)],
    inCut: (t) => {
      const i = lastStartingBy(sorted, t);
      return i >= 0 && t < sorted[i].end;
    },
    atInsertion: (id, offset) => {
      const i = placed.findIndex((p) => p.id === id);
      if (i < 0) return null;
      return kept(placed[i].point) + sums[i] + Math.min(Math.max(0, offset), placed[i].duration);
    },
  };
}
