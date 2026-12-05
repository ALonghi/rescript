/**
 * Ranges on the timeline's track: a selection's ends as anchors that follow
 * the edit (a time of the recording, or a point inside a pause or a copy),
 * and what a range covers — the recording's own stretch, the insertions it
 * takes in, the media that plays inside it, and where something placed
 * "after it" or "before it" goes. The decisions every range command
 * (lib/rangeOps.ts) and the timeline's range gestures share.
 */
import { editClock, trackClock, type EditClock, type InsertSpan, type TrackClock } from "./clocks";
import { getCutRanges, getKeepRanges } from "./edits";
import { isCopy, placeInsertions, type PlacedInsertion, type Side } from "./insertions";
import { editSequence, type EditSequence } from "./sequence";
import { rateMap } from "./speed";
import type { Insertion, ManualCut, SpeedRegion, TimeRange, Word } from "./types";

const EPS = 1e-6;

/** A point on the track: a time of the recording (`side` of any insertions there), or into an insertion. */
export type TrackAnchor = { kind: "base"; t: number; side: Side } | { kind: "insert"; id: number; offset: number };

/** A selected stretch of the track. `words` marks one made by selecting words in the transcript. */
export interface TrackRange {
  from: TrackAnchor;
  to: TrackAnchor;
  words?: boolean;
}

/** Everything about an edit that ranges are measured against. */
export interface RangeScene {
  clock: TrackClock;
  edit: EditClock;
  sequence: EditSequence;
  cuts: TimeRange[];
  placed: PlacedInsertion[];
}

/** The edit state a scene is built from. */
export interface SceneState {
  words: Word[];
  manualCuts: ManualCut[];
  insertions: Insertion[];
  speedRegions: SpeedRegion[];
  duration: number;
}

/** The last scene built, and what it was built from (by reference: the store's state is never changed in place). */
let lastScene: { from: unknown[]; scene: RangeScene } | null = null;

/**
 * The scene for `s`. The last one is kept: every range command, and the
 * desktop Clip menu working out which of them would act, measures against
 * the same edit many times over. Read-only, as the edit it describes.
 */
export function rangeScene(s: SceneState): RangeScene {
  const from = [s.words, s.manualCuts, s.insertions, s.speedRegions, s.duration];
  if (lastScene && from.every((v, i) => v === lastScene!.from[i])) return lastScene.scene;
  const scene = buildScene(s);
  lastScene = { from, scene };
  return scene;
}

function buildScene(s: SceneState): RangeScene {
  const cuts = s.duration > 0 ? getCutRanges(s.words, s.duration, s.manualCuts) : [];
  const placed = placeInsertions(s.insertions, cuts, s.duration);
  const rates = rateMap(s.speedRegions);
  return {
    clock: trackClock(placed, s.duration, rates),
    edit: editClock(cuts, placed, rates),
    sequence: editSequence(getKeepRanges(cuts, s.duration), placed, rates),
    cuts,
    placed,
  };
}

/** The anchor at track second `u` (`side` picks which side of an insertion edge it holds to). */
export function anchorAt(clock: TrackClock, u: number, side: Side = "before"): TrackAnchor {
  const at = clock.fromTrack(u);
  if (at.span) return { kind: "insert", id: at.span.insertion.id, offset: at.offset };
  // On an insertion's edge: inside it reads as its start or end.
  const edge = clock.spans.find((s) => Math.abs(s.start - u) < EPS || Math.abs(s.end - u) < EPS);
  if (edge && Math.abs(edge.end - u) < EPS && side === "before") {
    return { kind: "insert", id: edge.insertion.id, offset: edge.insertion.duration };
  }
  return { kind: "base", t: at.t, side: edge && Math.abs(edge.end - u) < EPS ? "after" : side };
}

/** Track seconds of an anchor; null when its insertion is gone. */
export function anchorTrack(clock: TrackClock, a: TrackAnchor): number | null {
  if (a.kind === "base") return clock.toTrack(a.t, a.side);
  const span = clock.span(a.id);
  return span ? span.start + Math.min(Math.max(0, a.offset), span.end - span.start) : null;
}

/** Edited seconds of an anchor; null when its insertion is gone. */
export function anchorEdited(scene: Pick<RangeScene, "edit">, a: TrackAnchor): number | null {
  if (a.kind === "base") return scene.edit.toEdited(a.t, a.side);
  return scene.edit.atInsertion(a.id, a.offset);
}

/** A range's ends in track seconds, in order; null when an end is gone or it's empty. */
export function rangeTrack(clock: TrackClock, r: TrackRange): { start: number; end: number } | null {
  const a = anchorTrack(clock, r.from);
  const b = anchorTrack(clock, r.to);
  if (a === null || b === null || Math.abs(b - a) < EPS) return null;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/** The range from track second `a` to `b`, either way round. */
export function rangeBetween(clock: TrackClock, a: number, b: number): TrackRange {
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  return { from: anchorAt(clock, start, "after"), to: anchorAt(clock, end, "before") };
}

/** The range covering original [start, end] on the recording's own track (a clip, words). */
export function baseRange(range: TimeRange, words = false): TrackRange {
  return {
    from: { kind: "base", t: range.start, side: "after" },
    to: { kind: "base", t: range.end, side: "before" },
    ...(words ? { words: true } : {}),
  };
}

/** The range covering a whole insertion. */
export function insertionRange(i: Insertion): TrackRange {
  return { from: { kind: "insert", id: i.id, offset: 0 }, to: { kind: "insert", id: i.id, offset: i.duration } };
}

/** Whether `r` is the whole of insertion `i` (`insertionRange`, either way round): that pause or copy, selected. */
export function coversInsertion(r: TrackRange, i: Insertion): boolean {
  const { from, to } = r;
  if (from.kind !== "insert" || to.kind !== "insert" || from.id !== i.id || to.id !== i.id) return false;
  return Math.min(from.offset, to.offset) <= EPS && Math.max(from.offset, to.offset) >= i.duration - EPS;
}

/** How much of an insertion a range covers, in seconds into it. */
export interface CoveredInsert {
  span: InsertSpan;
  from: number;
  to: number;
  whole: boolean;
}

/** Where something is put among the insertions at a point: its anchor, and which one it goes right after or before. */
export interface Placement {
  at: number;
  /** Goes straight after this insertion in play order (null: before every one at its point). */
  afterId: number | null;
  beforeId: number | null;
}

/** What a range covers. */
export interface RangeParts {
  /** Track seconds. */
  start: number;
  end: number;
  /** The recording's own stretch inside it (original seconds), or null when it's all insertions. */
  base: TimeRange | null;
  inserts: CoveredInsert[];
  /** Where something "after the range" plays, and "before" it. */
  after: Placement;
  before: Placement;
}

/** Where to put something at track second `u`, between the insertions there. */
export function placementAt(clock: TrackClock, u: number): Placement {
  const at = clock.fromTrack(u);
  const point = at.span ? at.span.insertion.point : at.t;
  const here = clock.spans.filter((s) => Math.abs(s.insertion.point - point) < EPS);
  const prev = [...here].reverse().find((s) => s.end <= u + EPS) ?? null;
  const next = here.find((s) => s.start >= u - EPS && s !== prev) ?? null;
  return {
    at: prev ? prev.insertion.at : next ? Math.min(point, next.insertion.at) : point,
    afterId: prev?.insertion.id ?? null,
    beforeId: next?.insertion.id ?? null,
  };
}

/** What `range` covers on the track. */
export function rangeParts(clock: TrackClock, start: number, end: number): RangeParts {
  const a = clock.fromTrack(start);
  const b = clock.fromTrack(end);
  const t0 = a.span ? a.span.insertion.point : a.t;
  const t1 = b.span ? b.span.insertion.point : b.t;
  const inserts: CoveredInsert[] = [];
  for (const span of clock.spans) {
    if (span.end <= start + EPS || span.start >= end - EPS) continue;
    const from = Math.max(0, start - span.start);
    const to = Math.min(span.end, end) - span.start;
    inserts.push({ span, from, to, whole: from < EPS && to > span.end - span.start - EPS });
  }
  return {
    start,
    end,
    base: t1 - t0 > EPS ? { start: t0, end: t1 } : null,
    inserts,
    after: placementAt(clock, end),
    before: placementAt(clock, start),
  };
}

/** A stretch of what plays: media (original seconds at a rate) or a pause. */
export type PlayedPart = { kind: "media"; start: number; end: number; rate: number } | { kind: "pause"; seconds: number };

/** What plays from edited second `e0` to `e1`, in order (media clipped to it). */
export function playedBetween(sequence: EditSequence, e0: number, e1: number): PlayedPart[] {
  const out: PlayedPart[] = [];
  for (const p of sequence.pieces) {
    const from = Math.max(e0, p.at);
    const to = Math.min(e1, p.at + p.length);
    if (to - from <= EPS) continue;
    if (p.kind === "hold") {
      out.push({ kind: "pause", seconds: to - from });
      continue;
    }
    out.push({ kind: "media", start: p.start + (from - p.at) * p.rate, end: p.start + (to - p.at) * p.rate, rate: p.rate });
  }
  // Pieces cut apart only by where speed or a pause split them join back.
  const joined: PlayedPart[] = [];
  for (const part of out) {
    const last = joined[joined.length - 1];
    if (last?.kind === "media" && part.kind === "media" && Math.abs(last.end - part.start) < EPS && last.rate === part.rate) {
      last.end = part.end;
    } else {
      joined.push({ ...part });
    }
  }
  return joined;
}

/** The words a range on the recording's track takes in whole (for the transcript to show it selected). */
export function wordsCovered(words: readonly Word[], base: TimeRange | null): number[] {
  if (!base) return [];
  return words.filter((w) => w.start >= base.start - 1e-3 && w.end <= base.end + 1e-3).map((w) => w.id);
}

/** What a range sounds like: the recording's stretch, and what the copies in it play (each from its source). */
export function rangeSoundSpans(parts: RangeParts): TimeRange[] {
  const spans: TimeRange[] = parts.base ? [parts.base] : [];
  for (const c of parts.inserts) {
    const i = c.span.insertion;
    if (isCopy(i)) spans.push({ start: i.fill.start + c.from * i.fill.rate, end: i.fill.start + c.to * i.fill.rate });
  }
  return spans;
}
