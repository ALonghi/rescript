/**
 * Inserted time: what the edit adds to the original media — pauses, and
 * copies of a section played somewhere else (a duplicate, or a section moved:
 * the copy plays at its new place and its old one is cut).
 *
 * The edit is the original media minus its cuts, plus these. Each is
 * anchored at a point of the original media like a split (it never moves or
 * renames a word) and placed once the cuts are known:
 *
 * - One whose point a cut takes in, its edges included, plays at the
 *   junction that cut leaves, right after the media before it: its point
 *   becomes the cut's start. Cutting around one never loses it, and restoring
 *   the cut puts it back where it was.
 * - Several at one point play one after another, in the order the list has
 *   them (a section duplicated in front of a pause plays before it).
 *
 * The clocks that follow (track time, edited time) are in lib/clocks.ts; the
 * order everything plays in is lib/sequence.ts.
 */
import { clampRate, MIN_RATE } from "./speed";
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
/** Shortest section a copy can be of, seconds. */
export const MIN_COPY_S = 0.05;
/** More pauses and copies than any edit has; caps what a saved project or bundle may carry. */
export const MAX_INSERTIONS = 10_000;
/** Longest media anything refers to (matches lib/audio/exportGraph.ts). */
const MAX_TIME_S = 24 * 3600;

const EPS = 1e-6;

/** Which side of an insertion at the same point a time sits on. */
export type Side = "before" | "after";

/** An insertion with where it plays. */
export interface PlacedInsertion extends Insertion {
  /** Original seconds it plays at: `at`, or the start of the cut that took it in. */
  point: number;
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

/** Whether an insertion is a copy of a section (as opposed to a pause). */
export function isCopy(i: Insertion): i is Insertion & { fill: Extract<Insertion["fill"], { kind: "range" }> } {
  return i.fill.kind === "range";
}

/** A copy of original [start, end) at `rate`, inserted at `at`. */
export function copyInsertion(id: number, at: number, range: TimeRange, rate = 1): Insertion {
  const r = clampRate(rate);
  return { id, at, duration: (range.end - range.start) / r, fill: { kind: "range", start: range.start, end: range.end, rate: r } };
}

/** The same insertion with its copied range or rate changed (its length follows). */
export function withRange(i: Insertion, range: TimeRange, rate?: number): Insertion {
  if (!isCopy(i)) return i;
  return copyInsertion(i.id, i.at, range, rate ?? i.fill.rate);
}

/**
 * `i` as the media can play it: a copy cut back to the media's end, null when
 * too little of it is left; a pause as it is. While the media's length isn't
 * known (0), as it is.
 */
export function withinMedia(i: Insertion, duration: number): Insertion | null {
  if (!isCopy(i) || !(duration > 0) || i.fill.end <= duration + EPS) return i;
  if (duration - i.fill.start < MIN_COPY_S) return null;
  return copyInsertion(i.id, i.at, { start: i.fill.start, end: duration }, i.fill.rate);
}

/**
 * Saved insertions read leniently: anything malformed or of an unknown kind is
 * dropped. Given the media's length, copies are kept inside it
 * ({@link withinMedia}): a saved project or a bundle can't make the preview or
 * the export play past the end of the media.
 */
export function normalizeInsertions(raw: unknown, mediaDuration = 0): Insertion[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: Insertion[] = [];
  for (const item of raw.slice(0, MAX_INSERTIONS)) {
    if (!item || typeof item !== "object") continue;
    const { id, at, duration, fill } = item as Record<string, unknown>;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0 || at > MAX_TIME_S) continue;
    if (!fill || typeof fill !== "object") continue;
    const f = fill as Record<string, unknown>;
    if (f.kind === "pause") {
      if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) continue;
      seen.add(id);
      out.push({ id, at, duration: Math.min(MAX_PAUSE_S, Math.max(MIN_PAUSE_S, duration)), fill: { kind: "pause" } });
    } else if (f.kind === "range") {
      const { start, end, rate } = f;
      if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) continue;
      if (start < 0 || end > MAX_TIME_S || end - start < MIN_COPY_S) continue;
      const r = typeof rate === "number" && rate >= MIN_RATE / 2 ? rate : 1;
      const copy = withinMedia(copyInsertion(id, at, { start, end }, r), mediaDuration);
      if (!copy) continue;
      seen.add(id);
      out.push(copy);
    }
  }
  // Stable: several at one point keep the order they play in.
  return out.sort((a, b) => a.at - b.at);
}

/** Whether two insertion lists say the same thing. */
export function sameInsertions(a: readonly Insertion[], b: readonly Insertion[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i];
      if (x.id !== y.id || x.at !== y.at || x.duration !== y.duration || x.fill.kind !== y.fill.kind) return false;
      if (x.fill.kind !== "range" || y.fill.kind !== "range") return true;
      return x.fill.start === y.fill.start && x.fill.end === y.fill.end && x.fill.rate === y.fill.rate;
    })
  );
}

/**
 * `list` with `item` added among those at its point: at `index` within them
 * (0 = before every other one there), or after them all.
 */
export function insertAt(list: readonly Insertion[], item: Insertion, index = Infinity): Insertion[] {
  const out = list.filter((i) => i.id !== item.id);
  let pos = 0;
  while (pos < out.length && out[pos].at < item.at - EPS) pos++;
  let within = 0;
  while (pos < out.length && Math.abs(out[pos].at - item.at) <= EPS && within < index) {
    pos++;
    within++;
  }
  out.splice(pos, 0, item);
  return out;
}

/** Index of the last range starting at or before `t` (ranges sorted by start), or -1. */
export function lastStartingBy(ranges: readonly TimeRange[], t: number): number {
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

/** Where `at` plays given the cuts: `at`, or the start of the cut taking it in (edges included). */
export function placePoint(at: number, cuts: readonly TimeRange[], duration: number): number {
  const end = duration > 0 ? duration : Infinity;
  const t = Math.min(Math.max(0, at), end);
  const i = lastStartingBy(cuts, t + EPS);
  return i >= 0 && t <= cuts[i].end + EPS ? cuts[i].start : t;
}

/**
 * Where each insertion plays, given the cuts (sorted, merged: `getCutRanges`),
 * in the order they play: by point, then by anchor, then as listed. A copy
 * plays only what the media has ({@link withinMedia}: one saved against a
 * longer file, the media relinked shorter); one wholly past its end doesn't.
 */
export function placeInsertions(
  insertions: readonly Insertion[],
  cuts: readonly TimeRange[],
  duration: number
): PlacedInsertion[] {
  if (insertions.length === 0) return [];
  const placed: Array<{ placed: PlacedInsertion; index: number }> = [];
  insertions.forEach((ins, index) => {
    const playable = withinMedia(ins, duration);
    if (playable) placed.push({ placed: { ...playable, point: placePoint(ins.at, cuts, duration) }, index });
  });
  return placed
    .sort((a, b) => a.placed.point - b.placed.point || a.placed.at - b.placed.at || a.index - b.index)
    .map((x) => x.placed);
}

/** Total inserted time: pauses and copies. */
export function insertedDuration(placed: readonly Insertion[]): number {
  return placed.reduce((sum, p) => sum + p.duration, 0);
}

/** Index of the word whose span holds `t`, else of the first one after it (words in order). */
export function wordIndexAt(words: readonly Word[], t: number): number {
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
 * Where a pause (or a copy) asked for at `t` goes: between words. Inside a
 * word it moves to the nearer edge, so it never stops anyone mid-word.
 */
export function pausePointNear(t: number, words: readonly Word[]): number {
  const w = words[wordIndexAt(words, t)];
  if (!w || t <= w.start || t >= w.end) return t;
  return t - w.start < w.end - t ? w.start : w.end;
}

/**
 * The gap a pause can be opened in nearest `t`, within `reach` seconds: the
 * middle of the gap between two words (their shared edge when they touch),
 * or a split (a split in reach first). One on a cut's edge is the junction the cut leaves, where a
 * pause there plays (`placePoint`): its start, which is what's returned and
 * what has to be within reach — a grip on a cut's far edge would open a pause
 * the cut's width away from it. Null when nothing is that close, or the point
 * is inside a cut (opened there, it would play somewhere else).
 */
export function pauseGapNear(
  t: number,
  words: readonly Word[],
  splits: readonly number[],
  cuts: readonly TimeRange[],
  reach: number
): number | null {
  const gaps: number[] = [];
  const i = wordIndexAt(words, t);
  for (const j of [i - 1, i, i + 1]) {
    const a = words[j - 1];
    const b = words[j];
    if (!a || !b) continue;
    gaps.push(b.start > a.end ? (a.end + b.start) / 2 : b.start);
  }
  const nearest = (candidates: readonly number[]): number | null => {
    let best: number | null = null;
    for (const raw of candidates) {
      const k = lastStartingBy(cuts, raw + EPS);
      const cut = k >= 0 && raw <= cuts[k].end + EPS ? cuts[k] : null;
      if (cut && raw > cut.start + EPS && raw < cut.end - EPS) continue;
      const c = cut ? cut.start : raw;
      if (Math.abs(c - t) > reach) continue;
      if (best === null || Math.abs(c - t) < Math.abs(best - t)) best = c;
    }
    return best;
  };
  // A split in reach wins over a gap's middle, however near that is: it's
  // the point the timeline marks, where the grip shows, and a pause a hair
  // beside it would play a sliver of what follows first.
  return nearest(splits) ?? nearest(gaps);
}

/**
 * `insertions` without those anchored strictly inside any of `ranges` (on an
 * edge they stay, at the junction the cut leaves); the same array when none is.
 */
export function pausesOutside(insertions: Insertion[], ranges: readonly TimeRange[]): Insertion[] {
  const inside = (at: number) => ranges.some((r) => at > r.start + EPS && at < r.end - EPS);
  return insertions.some((i) => inside(i.at)) ? insertions.filter((i) => !inside(i.at)) : insertions;
}

/**
 * Place each insertion in the transcript: the word it reads as sitting in
 * front of (wordId → its insertions, in play order). One after the last word
 * has none to sit before and goes under `END` (-1).
 */
export function mapPausesToWords(
  words: readonly Word[],
  placed: readonly PlacedInsertion[]
): Map<number, PlacedInsertion[]> {
  const map = new Map<number, PlacedInsertion[]>();
  for (const p of placed) {
    let i = wordIndexAt(words, p.point);
    // Inside a word (one at a split there), it reads after the word's nearer half.
    const w = words[i];
    if (w && p.point > w.start && p.point >= (w.start + w.end) / 2) i += 1;
    const key = words[i]?.id ?? END_OF_TRANSCRIPT;
    const list = map.get(key);
    if (list) list.push(p);
    else map.set(key, [p]);
  }
  return map;
}

/** `mapPausesToWords`' key for what plays after the last word. */
export const END_OF_TRANSCRIPT = -1;

/**
 * The words a copy of `range` plays (midpoint inside it, as a cut keeps
 * words by their midpoint), in order.
 */
export function wordsInRange(words: readonly Word[], range: TimeRange): Word[] {
  const out: Word[] = [];
  for (let i = Math.max(0, wordIndexAt(words, range.start) - 1); i < words.length; i++) {
    const w = words[i];
    if (w.start >= range.end) break;
    const mid = (w.start + w.end) / 2;
    if (mid >= range.start && mid < range.end) out.push(w);
  }
  return out;
}
