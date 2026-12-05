/**
 * Selecting a range of the timeline, as decisions on track seconds: I and O
 * set its ends at the playhead, X takes the clip (or the pause or copy)
 * under it, a Shift-click stretches it to the point clicked, the range the
 * edit commands act on when nothing is selected, and where a section
 * dragged along the track would land. lib/trackRange.ts says what a range
 * covers; this says which range a gesture or a key makes.
 */
import type { TrackClock } from "./clocks";
import { pausePointNear, wordIndexAt } from "./insertions";
import { baseRange, insertionRange, rangeBetween, rangeTrack, type TrackRange } from "./trackRange";
import type { ClipSegment, TimeRange, Word } from "./types";

const EPS = 1e-6;

/** A stretch of the track, seconds. */
export interface TrackSpan {
  start: number;
  end: number;
}

/**
 * I: the range from the playhead (at track second `u`) to the current
 * range's end — or to the end of the edit when there's none, or it ends
 * before `u`. Null at the very end.
 */
export function markIn(clock: TrackClock, current: TrackRange | null, u: number): TrackRange | null {
  const span = current ? rangeTrack(clock, current) : null;
  const end = span && span.end > u + EPS ? span.end : clock.length;
  return end - u > EPS ? rangeBetween(clock, u, end) : null;
}

/** O: the range from the current one's start (else the edit's start) to the playhead. Null at the very start. */
export function markOut(clock: TrackClock, current: TrackRange | null, u: number): TrackRange | null {
  const span = current ? rangeTrack(clock, current) : null;
  const start = span && span.start < u - EPS ? span.start : 0;
  return u - start > EPS ? rangeBetween(clock, start, u) : null;
}

/**
 * X: the range of what's under track second `u` — the pause or copy it's
 * in, else the clip. Null in a cut or past the end.
 */
export function rangeAt(clock: TrackClock, clips: readonly ClipSegment[], u: number): TrackRange | null {
  const at = clock.fromTrack(u);
  if (at.span) return insertionRange(at.span.insertion);
  const clip = clips.find((c) => at.t >= c.start - EPS && at.t < c.end - EPS);
  return clip ? baseRange(clip) : null;
}

/**
 * Shift-click at `u`: the selection stretched to it — its nearer end moved
 * there when `u` is inside it — or, with nothing selected, the stretch from
 * `from` (the playhead) to it.
 */
export function extendRange(clock: TrackClock, selected: TrackSpan | null, from: number, u: number): TrackRange | null {
  if (!selected) return Math.abs(u - from) > EPS ? rangeBetween(clock, from, u) : null;
  const { start, end } = selected;
  if (u <= start) return rangeBetween(clock, u, end);
  if (u >= end) return rangeBetween(clock, start, u);
  return u - start < end - u ? rangeBetween(clock, u, end) : rangeBetween(clock, start, u);
}

/**
 * Where a section dropped at track second `u` lands: before or after the
 * pause or copy it's over (whichever edge is nearer), else between words —
 * out of a word to its nearer edge, out of a cut to where the cut is
 * skipped. The same place `moveRange` puts it.
 */
export function dropPoint(clock: TrackClock, words: readonly Word[], cuts: readonly TimeRange[], u: number): number {
  const at = clock.fromTrack(Math.min(Math.max(0, u), clock.length));
  if (at.span) return u - at.span.start < at.span.end - u ? at.span.start : at.span.end;
  const t = pausePointNear(at.t, words);
  const cut = cuts.find((c) => t > c.start + EPS && t < c.end - EPS);
  return clock.toTrack(cut ? (t - cut.start < cut.end - t ? cut.start : cut.end) : t, "before");
}

/** Whether a section from `span` would actually move when dropped at track second `target` (not into itself). */
export function movesTo(span: TrackSpan, target: number): boolean {
  return target < span.start - EPS || target > span.end + EPS;
}

/** The words from `a` to `b` either way round, in order (a drag across the word lane). */
export function wordsBetween(words: readonly Word[], a: number, b: number): number[] {
  const i = words.findIndex((w) => w.id === a);
  const j = words.findIndex((w) => w.id === b);
  if (i < 0 || j < 0) return [];
  return words.slice(Math.min(i, j), Math.max(i, j) + 1).map((w) => w.id);
}

/** What's selected, as far as dragging and Shift-clicking care. */
export interface SelectionView {
  timeRange: TrackRange | null;
  /** The selected pause or copy, if any. */
  insertionId: number | null;
  /** The selected clip, if any. */
  clip: ClipSegment | null;
}

/** The selection as a range and its span on the track: what a drag on it moves, what Shift-click stretches. */
export function selectionSpan(clock: TrackClock, sel: SelectionView): (TrackSpan & { range: TrackRange }) | null {
  let range: TrackRange | null = sel.timeRange;
  if (!range && sel.insertionId !== null) {
    const span = clock.span(sel.insertionId);
    if (span) range = insertionRange(span.insertion);
  }
  if (!range && sel.clip) range = baseRange(sel.clip);
  const span = range ? rangeTrack(clock, range) : null;
  return span && range ? { ...span, range } : null;
}

/**
 * Track second `u`, snapped to the nearest edge within `reach` seconds: a
 * word's start or end, or a pause's or copy's. A range dragged out then ends
 * between words, not a frame into one, unless it's dragged there.
 */
export function snapToEdges(clock: TrackClock, words: readonly Word[], u: number, reach: number): number {
  let best = u;
  let dist = reach;
  const consider = (v: number) => {
    const d = Math.abs(v - u);
    if (d < dist) {
      dist = d;
      best = v;
    }
  };
  const i = wordIndexAt(words, clock.fromTrack(u).t);
  for (let j = Math.max(0, i - 2); j < Math.min(words.length, i + 3); j++) {
    consider(clock.toTrack(words[j].start, "after"));
    consider(clock.toTrack(words[j].end, "before"));
  }
  for (const span of clock.spans) {
    consider(span.start);
    consider(span.end);
  }
  return best;
}
