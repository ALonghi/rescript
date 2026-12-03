/**
 * Inserted time: pauses added to the edit, and the clocks they change.
 *
 * The edit is the original media minus its cuts. An insertion is the one
 * thing that adds to it: a pause at a point of the original media. It's
 * anchored there like a split (it never moves or renames a word) and placed
 * once the cuts are known:
 *
 * - A pause whose point a cut takes in, its edges included, plays at the
 *   junction that cut leaves, right after the media before it: its point
 *   becomes the cut's start. Cutting around a pause never loses it, and
 *   restoring the cut puts it back where it was.
 * - Several at one point play one after another, oldest first.
 *
 * Three clocks follow:
 * - original time, which words, cuts and the preview's media element run on;
 * - track time, the timeline's axis: original time with room made for every
 *   pause (cuts keep theirs, drawn as cuts);
 * - edited time, which the export runs on: track time without the cuts.
 * At a pause's point the clocks have two values: `before` is where media
 * ending there sits (ahead of the pause), `after` where media starting there
 * does.
 *
 * A duplicated source range would be a second fill with the same clocks
 * (nothing here reads more than `duration`). What it needs beyond them is
 * playing source out of order: the preview seeking away and back, the export
 * reading the range through a second input (one input feeding an
 * out-of-order trim holds every decoded frame in between in memory), and the
 * transcript showing its words twice.
 */
import type { Hold, HeldRange } from "./exportArgs";
import type { Insertion, TimeRange, Word } from "./types";

/** Shortest pause: a drag-open that ends shorter than this opens nothing. */
export const MIN_PAUSE_S = 0.1;
export const MAX_PAUSE_S = 30;
/** What a pause added without a drag lasts (the shortcut, a click). */
export const DEFAULT_PAUSE_S = 1;
/** The lengths the menus offer. */
export const PAUSE_PRESETS = [0.5, 1, 2] as const;
/** A dragged pause snaps to this. */
export const PAUSE_STEP_S = 0.05;
/** More pauses than any edit has; caps what a saved project or bundle may carry. */
export const MAX_INSERTIONS = 10_000;

const EPS = 1e-6;

/** Which side of a pause at the same point a time sits on. */
export type Side = "before" | "after";

/** A pause with where it plays. */
export interface PlacedInsertion extends Insertion {
  /** Original seconds it plays at: `at`, or the start of the cut that took it in. */
  point: number;
}

/** A pause's room on the track. */
export interface PauseSpan {
  insertion: PlacedInsertion;
  /** Track seconds. */
  start: number;
  end: number;
}

/** A pause length on the drag grid, within limits. */
export function clampPauseDuration(seconds: number): number {
  if (!Number.isFinite(seconds)) return DEFAULT_PAUSE_S;
  const snapped = Number((Math.round(seconds / PAUSE_STEP_S) * PAUSE_STEP_S).toFixed(3));
  return Math.min(MAX_PAUSE_S, Math.max(MIN_PAUSE_S, snapped));
}

/** "0.5s", "1s", "1.25s": a pause's length as its label shows it. */
export function formatPauseDuration(seconds: number): string {
  return `${Number(seconds.toFixed(2))}s`;
}

/** Saved insertions read leniently: anything malformed or of an unknown kind is dropped. */
export function normalizeInsertions(raw: unknown): Insertion[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: Insertion[] = [];
  for (const item of raw.slice(0, MAX_INSERTIONS)) {
    if (!item || typeof item !== "object") continue;
    const { id, at, duration, fill } = item as Record<string, unknown>;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) continue;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) continue;
    if (!fill || typeof fill !== "object" || (fill as { kind?: unknown }).kind !== "pause") continue;
    seen.add(id);
    out.push({
      id,
      at,
      duration: Math.min(MAX_PAUSE_S, Math.max(MIN_PAUSE_S, duration)),
      fill: { kind: "pause" },
    });
  }
  return out.sort((a, b) => a.at - b.at || a.id - b.id);
}

/** Whether two insertion lists say the same thing. */
export function sameInsertions(a: readonly Insertion[], b: readonly Insertion[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => x.id === b[i].id && x.at === b[i].at && x.duration === b[i].duration && x.fill.kind === b[i].fill.kind)
  );
}

/** Index of the last range starting at or before `t` (ranges sorted by start), or -1. */
function lastStartingBy(ranges: readonly TimeRange[], t: number): number {
  let lo = 0;
  let hi = ranges.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].start <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * Where each insertion plays, given the cuts (sorted, merged: `getCutRanges`),
 * sorted by point and then by id.
 */
export function placeInsertions(
  insertions: readonly Insertion[],
  cuts: readonly TimeRange[],
  duration: number
): PlacedInsertion[] {
  if (insertions.length === 0) return [];
  const end = duration > 0 ? duration : Infinity;
  return insertions
    .map((ins) => {
      const at = Math.min(Math.max(0, ins.at), end);
      const i = lastStartingBy(cuts, at + EPS);
      const cut = i >= 0 && at <= cuts[i].end + EPS ? cuts[i] : null;
      return { ...ins, point: cut ? cut.start : at };
    })
    .sort((a, b) => a.point - b.point || a.id - b.id);
}

/** Total pause time. */
export function pausedDuration(placed: readonly PlacedInsertion[]): number {
  return placed.reduce((sum, p) => sum + p.duration, 0);
}

/** Count of pauses that come before original time `t` on `side`. */
function countBefore(placed: readonly PlacedInsertion[], t: number, side: Side): number {
  const limit = side === "after" ? t + EPS : t - EPS;
  let lo = 0;
  let hi = placed.length;
  // `after` counts pauses at `t` too; `before` only those strictly earlier.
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

/** Where things sit on the timeline's axis (see the module comment). */
export interface TrackClock {
  /** The media plus every pause, seconds. */
  length: number;
  /** Every pause's room, in order. */
  spans: readonly PauseSpan[];
  /** Track seconds of original time `t`. */
  toTrack(t: number, side?: Side): number;
  /** What's at track second `u`: an original time, and the pause it falls in (with how far in). */
  fromTrack(u: number): { t: number; pause: PauseSpan | null; offset: number };
  span(id: number): PauseSpan | null;
}

export function trackClock(placed: readonly PlacedInsertion[], duration: number): TrackClock {
  const sums = prefixSums(placed);
  const spans: PauseSpan[] = placed.map((insertion, i) => {
    const start = insertion.point + sums[i];
    return { insertion, start, end: start + insertion.duration };
  });
  const total = sums[sums.length - 1];
  return {
    length: Math.max(0, duration) + total,
    spans,
    toTrack: (t, side = "before") => t + sums[countBefore(placed, t, side)],
    fromTrack: (u) => {
      // The last pause starting by `u`: inside it, or past it.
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
        const pause = spans[k];
        return { t: pause.insertion.point, pause, offset: Math.max(0, u - pause.start) };
      }
      const t = u - sums[k + 1];
      return { t: Math.min(Math.max(0, t), Math.max(0, duration)), pause: null, offset: 0 };
    },
    span: (id) => spans.find((s) => s.insertion.id === id) ?? null,
  };
}

/** Original time to edited time, cuts removed and pauses added. */
export interface EditClock {
  /** Edited seconds of original time `t`; inside a cut, the junction it leaves. */
  toEdited(t: number, side?: Side): number;
  /** Whether `t` is inside a cut. */
  inCut(t: number): boolean;
  /** Edited seconds `offset` into the pause `id` (null when there's no such pause). */
  atPause(id: number, offset: number): number | null;
}

/**
 * The edited clock for `cuts` (sorted, merged) and `placed` pauses: binary
 * searches over prefix sums, so mapping every word of an hour-long
 * transcript after "Remove silences" left thousands of cuts stays cheap.
 */
export function editClock(cuts: readonly TimeRange[], placed: readonly PlacedInsertion[] = []): EditClock {
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  const removedBefore: number[] = [];
  let removed = 0;
  for (const c of sorted) {
    removedBefore.push(removed);
    removed += c.end - c.start;
  }
  const sums = prefixSums(placed);
  const withoutCuts = (t: number) => {
    const i = lastStartingBy(sorted, t);
    if (i < 0) return Math.max(0, t);
    const c = sorted[i];
    return Math.max(0, t - (removedBefore[i] + Math.min(c.end, t) - c.start));
  };
  return {
    toEdited: (t, side = "before") => withoutCuts(t) + sums[countBefore(placed, t, side)],
    inCut: (t) => {
      const i = lastStartingBy(sorted, t);
      return i >= 0 && t < sorted[i].end;
    },
    atPause: (id, offset) => {
      const i = placed.findIndex((p) => p.id === id);
      if (i < 0) return null;
      return withoutCuts(placed[i].point) + sums[i] + Math.min(Math.max(0, offset), placed[i].duration);
    },
  };
}

/**
 * The kept ranges as the export renders them: split where a pause falls
 * inside one, each pause held on the frame before it (`holdAfter`), or on
 * the first frame when it opens the edit (`holdBefore`). `toneAt` gives the
 * room-tone level a pause at a point plays at (none: silence). No ranges, no
 * export: pauses alone hold no frame.
 */
export function heldRanges(
  keeps: readonly TimeRange[],
  placed: readonly PlacedInsertion[],
  toneAt: (point: number) => number | null = () => null
): HeldRange[] {
  const out: HeldRange[] = [];
  if (keeps.length === 0) return out;
  const hold = (seconds: number, point: number): Hold => {
    const tone = toneAt(point);
    return tone !== null && tone > 0 ? { seconds, tone } : { seconds };
  };
  /** Pauses from `p` on whose point is within `limit`, summed: [seconds, next index]. */
  const take = (p: number, within: (point: number) => boolean): [number, number] => {
    let seconds = 0;
    while (p < placed.length && within(placed[p].point)) seconds += placed[p++].duration;
    return [seconds, p];
  };
  let p = 0;
  keeps.forEach((keep, k) => {
    const first = out.length;
    let lead = 0;
    if (k === 0) [lead, p] = take(p, (point) => point <= keep.start + EPS);
    let cursor = keep.start;
    // Pauses inside the range split it, each held after the piece before it.
    while (p < placed.length && placed[p].point < keep.end - EPS) {
      const point = placed[p].point;
      let seconds: number;
      [seconds, p] = take(p, (x) => Math.abs(x - point) <= EPS);
      out.push({ start: cursor, end: point, holdAfter: hold(seconds, point) });
      cursor = point;
    }
    out.push({ start: cursor, end: keep.end });
    // Its end, and anything up to the next range (a cut's edge, or past the last).
    const next = keeps[k + 1];
    let trail: number;
    [trail, p] = take(p, (point) => (next ? point <= next.start + EPS : true));
    if (trail > 0) out[out.length - 1].holdAfter = hold(trail, keep.end);
    if (lead > 0) out[first].holdBefore = hold(lead, keep.start);
  });
  return out;
}

/** The edit's length in seconds: kept media plus pauses (none without media to hold). */
export function editedLength(keeps: readonly TimeRange[], placed: readonly PlacedInsertion[]): number {
  if (keeps.length === 0) return 0;
  return keeps.reduce((sum, r) => sum + (r.end - r.start), 0) + pausedDuration(placed);
}

/** Index of the word whose span holds `t`, else of the first one after it (words in order). */
function wordIndexAt(words: readonly Word[], t: number): number {
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].end <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Where a pause asked for at `t` goes: between words. Inside a word it moves
 * to the nearer edge, so it never stops anyone mid-word.
 */
export function pausePointNear(t: number, words: readonly Word[]): number {
  const w = words[wordIndexAt(words, t)];
  if (!w || t <= w.start || t >= w.end) return t;
  return t - w.start < w.end - t ? w.start : w.end;
}

/**
 * The gap a pause can be opened in nearest `t`, within `reach` seconds: the
 * middle of the gap between two words (their shared edge when they touch),
 * or a split. Null when nothing is that close, or the point is inside a cut
 * (opened there, it would play somewhere else).
 */
export function pauseGapNear(
  t: number,
  words: readonly Word[],
  splits: readonly number[],
  cuts: readonly TimeRange[],
  reach: number
): number | null {
  const candidates: number[] = [];
  const i = wordIndexAt(words, t);
  for (const j of [i - 1, i, i + 1]) {
    const a = words[j - 1];
    const b = words[j];
    if (!a || !b) continue;
    candidates.push(b.start > a.end ? (a.end + b.start) / 2 : b.start);
  }
  for (const s of splits) if (Math.abs(s - t) <= reach) candidates.push(s);
  let best: number | null = null;
  for (const c of candidates) {
    if (Math.abs(c - t) > reach) continue;
    const k = lastStartingBy(cuts, c);
    if (k >= 0 && c > cuts[k].start + EPS && c < cuts[k].end - EPS) continue;
    if (best === null || Math.abs(c - t) < Math.abs(best - t)) best = c;
  }
  return best;
}

/**
 * `insertions` without those strictly inside any of `ranges` (on an edge
 * they stay, at the junction the cut leaves); the same array when none is.
 */
export function pausesOutside(insertions: Insertion[], ranges: readonly TimeRange[]): Insertion[] {
  const inside = (at: number) => ranges.some((r) => at > r.start + EPS && at < r.end - EPS);
  return insertions.some((i) => inside(i.at)) ? insertions.filter((i) => !inside(i.at)) : insertions;
}

/**
 * Place each pause in the transcript: the word it reads as sitting in front
 * of (wordId → its pauses, in order). One after the last word has none to
 * sit before and is left out (the timeline still shows it).
 */
export function mapPausesToWords(
  words: readonly Word[],
  placed: readonly PlacedInsertion[]
): Map<number, PlacedInsertion[]> {
  const map = new Map<number, PlacedInsertion[]>();
  for (const p of placed) {
    let i = wordIndexAt(words, p.point);
    // Inside a word (a pause at a split there), it reads after the word's nearer half.
    const w = words[i];
    if (w && p.point > w.start && p.point >= (w.start + w.end) / 2) i += 1;
    const next = words[i];
    if (!next) continue;
    const list = map.get(next.id);
    if (list) list.push(p);
    else map.set(next.id, [p]);
  }
  return map;
}
