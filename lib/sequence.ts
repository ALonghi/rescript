/**
 * The edit as it plays: every piece in play order — media (a stretch of the
 * original at one speed, in its place or as a copy played elsewhere) and
 * holds (a pause, on the frame next to it) — with where each starts on the
 * edited timeline. The one answer to "what plays when" that the preview,
 * both export engines, captions, markers and interchange files all read.
 *
 * Built by walking the kept ranges in order and playing each insertion where
 * it's placed (lib/insertions.ts): those at a point inside a range split it,
 * those at a range's end play after it, and those before the first range
 * open the edit.
 */
import type { Hold, HeldRange } from "./exportArgs";
import { isCopy, type PlacedInsertion } from "./insertions";
import { joinable } from "./insertionSplit";
import { isNormalRate, type RateMap } from "./speed";
import type { TimeRange } from "./types";

const EPS = 1e-6;

/** A stretch of the original media played at `rate`. */
export interface MediaPiece {
  kind: "media";
  /** Original seconds. */
  start: number;
  end: number;
  rate: number;
  /** The copy it is, or null for the media in its own place. */
  insertion: PlacedInsertion | null;
  /** Edited seconds it starts at, and how long it plays. */
  at: number;
  length: number;
}

/** A pause: the frame next to it held, room tone (or silence) under it. */
export interface HoldPiece {
  kind: "hold";
  insertion: PlacedInsertion;
  at: number;
  length: number;
}

export type Piece = MediaPiece | HoldPiece;

export interface EditSequence {
  pieces: Piece[];
  /** Edited seconds: everything played (0 when there's no media to hold a pause on). */
  length: number;
}

/** The edit in play order. `keeps` are the kept ranges (sorted), `placed` the insertions in play order. */
export function editSequence(keeps: readonly TimeRange[], placed: readonly PlacedInsertion[], rates: RateMap): EditSequence {
  const pieces: Piece[] = [];
  let at = 0;
  const base = (start: number, end: number) => {
    for (const part of rates.split(start, end)) {
      const length = (part.end - part.start) / part.rate;
      if (length <= EPS) continue;
      pieces.push({ kind: "media", start: part.start, end: part.end, rate: part.rate, insertion: null, at, length });
      at += length;
    }
  };
  const insert = (p: PlacedInsertion) => {
    if (isCopy(p)) {
      const { start, end, rate } = p.fill;
      pieces.push({ kind: "media", start, end, rate, insertion: p, at, length: p.duration });
    } else {
      pieces.push({ kind: "hold", insertion: p, at, length: p.duration });
    }
    at += p.duration;
  };
  let p = 0;
  /** Play insertions from `p` on while `within` their point. */
  const take = (within: (point: number) => boolean) => {
    while (p < placed.length && within(placed[p].point)) insert(placed[p++]);
  };
  if (keeps.length === 0) take(() => true);
  keeps.forEach((keep, k) => {
    if (k === 0) take((point) => point <= keep.start + EPS);
    let cursor = keep.start;
    // Insertions inside the range split it.
    while (p < placed.length && placed[p].point < keep.end - EPS) {
      const point = placed[p].point;
      base(cursor, point);
      cursor = point;
      take((x) => Math.abs(x - point) <= EPS);
    }
    base(cursor, keep.end);
    // Its end, and anything up to the next range (a cut's edge, or past the last).
    const next = keeps[k + 1];
    take((point) => (next ? point <= next.start + EPS : true));
  });
  const hasMedia = pieces.some((x) => x.kind === "media");
  return { pieces: hasMedia ? pieces : [], length: hasMedia ? at : 0 };
}

/** The piece playing at edited second `t` (the last one for `t` at the very end), or null for an empty edit. */
export function pieceAt(seq: EditSequence, t: number): { piece: Piece; index: number } | null {
  const { pieces } = seq;
  if (pieces.length === 0) return null;
  let lo = 0;
  let hi = pieces.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pieces[mid].at <= t + EPS) lo = mid;
    else hi = mid - 1;
  }
  // Zero-length pieces never hold the playhead: step past them.
  let index = lo;
  while (index < pieces.length - 1 && pieces[index].length <= EPS) index++;
  return { piece: pieces[index], index };
}

/** Original seconds on screen `offset` edited seconds into a media piece. */
export function sourceTimeIn(piece: MediaPiece, offset: number): number {
  return piece.start + Math.min(Math.max(0, offset), piece.length) * piece.rate;
}

/**
 * Where a piece of the edit is in the ranges the export renders
 * ({@link exportRanges}): the range a media piece plays in, or the range
 * whose frame a hold is held on — its first frame for holds opening the edit
 * (`held: "first"`), else its last (`"last"`), the range before it.
 */
export interface RangePlace {
  range: number;
  held?: "first" | "last";
}

/** The ranges the export renders ({@link exportRanges}) and, piece by piece, where each of the edit's pieces is in them. */
export function exportLayout(
  seq: EditSequence,
  toneAt: (point: number) => number | null = () => null
): { ranges: HeldRange[]; places: RangePlace[] } {
  const out: HeldRange[] = [];
  const places: RangePlace[] = [];
  const hold = (seconds: number, point: number): Hold => {
    const tone = toneAt(point);
    return tone !== null && tone > 0 ? { seconds, tone } : { seconds };
  };
  let lead = 0;
  let run = 0;
  const flush = () => {
    const last = out[out.length - 1];
    if (run > EPS && last) last.holdAfter = hold(run, last.end);
    run = 0;
  };
  let prev: Piece | null = null;
  for (const piece of seq.pieces) {
    const before = prev;
    prev = piece;
    if (piece.kind === "hold") {
      // Opening the edit, on the first range's first frame (it comes next); else on the last frame of the one before.
      places.push(out.length === 0 ? { range: 0, held: "first" } : { range: out.length - 1, held: "last" });
      if (out.length === 0) lead += piece.length;
      else run += piece.length;
      continue;
    }
    if (before?.kind === "media" && before.insertion && piece.insertion && joinable(before.insertion, piece.insertion)) {
      out[out.length - 1].end = piece.end;
      places.push({ range: out.length - 1 });
      continue;
    }
    flush();
    out.push({
      start: piece.start,
      end: piece.end,
      ...(isNormalRate(piece.rate) ? {} : { rate: piece.rate }),
    });
    places.push({ range: out.length - 1 });
    if (out.length === 1 && lead > EPS) out[0].holdBefore = hold(lead, piece.start);
  }
  flush();
  return { ranges: out, places };
}

/**
 * The ranges the export renders, in play order: each media piece once, with
 * its speed, and each run of holds on the frame before it (`holdAfter`), or on
 * the first frame when they open the edit (`holdBefore`). `toneAt` gives the
 * room-tone level at an original time (null: silence); a hold takes the level
 * of the media it's held on. A copy split in two (lib/insertionSplit.ts) is
 * the one range it was: a split changes nothing an export renders.
 */
export function exportRanges(seq: EditSequence, toneAt: (point: number) => number | null = () => null): HeldRange[] {
  return exportLayout(seq, toneAt).ranges;
}
