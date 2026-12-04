/**
 * What's under the pointer on the timeline — the thing a click selects and a
 * right-click acts on — decided from the same track scale the layers are
 * drawn with (geometry.ts), so what you see is what you hit.
 */
import type { ClipSegment, SceneBoundary, TimeRange, Word } from "@/lib/types";
import { MIN_CHIP_PX, SPLIT_HOVER_PX, spanX, trackSplitReach, trackSplits, type Lane, type TrackScale } from "./geometry";

export type TimelineTarget =
  /** A pause the edit adds; `offset` is how far in (seconds). */
  | { kind: "pause"; id: number; offset: number }
  /** A copy of a section played here (a duplicate, or a section moved here); `offset` is how far in. */
  | { kind: "copy"; id: number; offset: number }
  /** A split between two touching clips. */
  | { kind: "split"; id: number; time: number }
  /** A split inside a pause or a copy (lib/insertionSplit.ts): its two halves. */
  | { kind: "insertion-split"; first: number; second: number }
  | { kind: "word"; wordId: number; time: number }
  /** `index` into the cut ranges. */
  | { kind: "cut"; index: number; time: number }
  | { kind: "clip"; index: number; time: number }
  /** Past the media's end. */
  | { kind: "empty"; time: number }
  /** The selected range (right-clicked inside it). */
  | { kind: "range" }
  /** A marker on the ruler. */
  | { kind: "marker"; id: number };

export interface TargetScene {
  scale: TrackScale;
  words: readonly Word[];
  clips: readonly ClipSegment[];
  cuts: readonly TimeRange[];
  /** The splits between touching clips (`getActiveSceneBoundaries`). */
  splits: readonly SceneBoundary[];
}

/** The word chip drawn under track x, if any (chips are at least MIN_CHIP_PX wide). */
export function wordChipAt(x: number, scene: TargetScene): Word | null {
  const { scale, words } = scene;
  // Words are in time order: search near the time under x, not every word.
  const t = scale.at(x).t;
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].end < t) lo = mid + 1;
    else hi = mid;
  }
  for (let i = Math.max(0, lo - 2); i < Math.min(words.length, lo + 3); i++) {
    const { left, width } = spanX(scale, words[i].start, words[i].end);
    if (x >= left && x < left + Math.max(MIN_CHIP_PX, width - 1)) return words[i];
  }
  return null;
}

/**
 * The thing at track x in `lane`: on the track lane, a split near it (on the
 * recording, or inside a pause or a copy) — what hovering shows a join for,
 * and a right-click opens the split's menu on. A press that selects goes by
 * what's under the split instead (`splits: false`), so the pieces either
 * side of one are pressed right up to it.
 */
export function timelineTargetAt(x: number, lane: Lane, scene: TargetScene, { splits: near = true } = {}): TimelineTarget {
  const { scale, clips, cuts, splits } = scene;
  const at = scale.at(x);
  if (near && lane === "track") {
    const inside = trackSplits(scale.clock).find((s) => Math.abs(s.second.start * scale.pps - x) <= trackSplitReach(s, scale.pps));
    if (inside) return { kind: "insertion-split", first: inside.first.insertion.id, second: inside.second.insertion.id };
  }
  if (at.span) {
    const { insertion } = at.span;
    return insertion.fill.kind === "range"
      ? { kind: "copy", id: insertion.id, offset: at.offset }
      : { kind: "pause", id: insertion.id, offset: at.offset };
  }
  const t = at.t;
  if (lane === "words") {
    const word = wordChipAt(x, scene);
    if (word) return { kind: "word", wordId: word.id, time: t };
  }
  if (near && lane === "track") {
    const split = splits.find((b) => Math.abs(scale.x(b.time, "before") - x) <= SPLIT_HOVER_PX);
    if (split) return { kind: "split", id: split.id, time: split.time };
  }
  const cut = cuts.findIndex((c) => t >= c.start && t < c.end);
  if (cut >= 0) return { kind: "cut", index: cut, time: t };
  const clip = clips.find((c) => t >= c.start && t < c.end);
  if (clip) return { kind: "clip", index: clip.index, time: t };
  return { kind: "empty", time: t };
}

/** Where a target sits on the track (px), to hang a menu opened from the keyboard off it. */
export function targetSpanX(
  target: TimelineTarget,
  scene: TargetScene
): { left: number; width: number } | null {
  const { scale, words, clips, cuts } = scene;
  switch (target.kind) {
    case "pause":
    case "copy": {
      const span = scale.clock.span(target.id);
      return span ? { left: span.start * scale.pps, width: (span.end - span.start) * scale.pps } : null;
    }
    case "split":
      return { left: scale.x(target.time, "before"), width: 0 };
    case "insertion-split": {
      const span = scale.clock.span(target.second);
      return span ? { left: span.start * scale.pps, width: 0 } : null;
    }
    case "word": {
      const w = words.find((x) => x.id === target.wordId);
      return w ? spanX(scale, w.start, w.end) : null;
    }
    case "cut": {
      const c = cuts[target.index];
      return c ? spanX(scale, c.start, c.end) : null;
    }
    case "clip": {
      const c = clips.find((x) => x.index === target.index);
      return c ? spanX(scale, c.start, c.end) : null;
    }
    case "empty":
      return { left: scale.x(target.time), width: 0 };
    case "range":
    case "marker":
      // Placed by the timeline, which knows the selection and the markers.
      return null;
  }
}
