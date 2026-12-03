/**
 * Burned-in captions for an export that reads the source with more than one
 * reader (lib/exportReaders.ts). The caption track runs on the edited
 * timeline (lib/captionTrack.ts); the export burns captions onto each
 * reader's frames before they're trimmed, on that reader's own clock — so
 * each caption is laid over exactly the frames it's shown on however the
 * concat rounds segments to whole frames. Each reader gets the part of every
 * cue that falls in its ranges, mapped back through the range's speed onto
 * its clock; a copy of a section gets the captions of the copy, not of its
 * source.
 *
 * Burned frames serve every range of the reader they're burned for, so two
 * ranges of one reader playing the same stretch of the source would each
 * show the other's captions there. A reader reading in order never has two
 * such ranges; past the reader cap one can, and then it burns a script per
 * layer of its ranges that don't overlap ({@link captionLayers}).
 *
 * A pause holds the frame before it, captions and all, as the preview does.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { buildCaptionAss, type CaptionBurnIn, type CaptionTrack, type CaptionTrackCue } from "./captionAss";
import type { FallbackFonts } from "./captionFonts";
import type { HeldRange } from "./exportArgs";
import { assignReaders, type ReaderPlan } from "./exportReaders";

/** Shorter than this (seconds of the reader's clock), a caption's piece isn't drawn. */
const MIN_EVENT_S = 0.001;

const EPS = 1e-6;

/** One caption script of an export: a reader, and the ranges (by index) it burns that script for. */
export interface CaptionLayer {
  reader: number;
  ranges: number[];
}

/**
 * The caption scripts an export of `ranges` burns, in order: each reader's
 * ranges, in layers that never overlap in the source, so a burned frame
 * belongs to one range at most. One layer per reader for any reader that
 * reads in order (every reader under the cap); the first is reader 0's.
 */
export function captionLayers(ranges: readonly HeldRange[], plan: ReaderPlan): CaptionLayer[] {
  const layers: Array<CaptionLayer & { spans: HeldRange[] }> = [];
  ranges.forEach((range, i) => {
    const reader = plan.of[i];
    const apart = (s: HeldRange) => s.end <= range.start + EPS || s.start >= range.end - EPS;
    const layer = layers.find((l) => l.reader === reader && l.spans.every(apart));
    if (layer) {
      layer.ranges.push(i);
      layer.spans.push(range);
    } else {
      layers.push({ reader, ranges: [i], spans: [range] });
    }
  });
  return layers.sort((a, b) => a.reader - b.reader).map(({ reader, ranges: mine }) => ({ reader, ranges: mine }));
}

/** Where each range sits on the edited timeline: its media's start and length, seconds. */
export function rangeLayout(ranges: readonly HeldRange[]): Array<{ at: number; length: number }> {
  let at = ranges[0]?.holdBefore?.seconds ?? 0;
  return ranges.map((r) => {
    const length = (r.end - r.start) / (r.rate ?? 1);
    const out = { at, length };
    at += length + (r.holdAfter?.seconds ?? 0);
    return out;
  });
}

/**
 * The caption track of each layer ({@link captionLayers}), on its reader's
 * own clock: layer `k`'s is `tracks[k]`. With one reader and no speed,
 * that's the track mapped onto source time.
 */
export function captionTracksByLayer(track: CaptionTrack, ranges: readonly HeldRange[], plan: ReaderPlan): CaptionTrack[] {
  const layout = rangeLayout(ranges);
  const layers = captionLayers(ranges, plan);
  const layerOf: number[] = [];
  layers.forEach((layer, k) => layer.ranges.forEach((i) => (layerOf[i] = k)));
  const cues: CaptionTrackCue[][] = layers.map(() => []);
  for (const cue of track.cues) {
    ranges.forEach((r, i) => {
      const { at, length } = layout[i];
      const a = Math.max(cue.start, at);
      const b = Math.min(cue.end, at + length);
      if (b - a <= 0) return;
      const reader = plan.readers[plan.of[i]];
      const rate = r.rate ?? 1;
      const local = (e: number) => r.start - reader.seek + (Math.min(Math.max(e, at), at + length) - at) * rate;
      const start = local(a);
      const end = local(b);
      if (end - start < MIN_EVENT_S) return;
      cues[layerOf[i]].push({
        ...cue,
        start,
        end,
        // Words said before this piece are already lit; those after, not yet.
        lines: cue.lines.map((line) => line.map((w) => ({ ...w, start: Math.min(end, Math.max(start, local(w.start))) }))),
      });
    });
  }
  return cues.map((list) => ({ ...track, cues: list.sort((x, y) => x.start - y.start) }));
}

/**
 * The ASS scripts an export of `ranges` burns in, one per layer
 * ({@link captionLayers}, `buildCaptionAss` of its own track): `scripts[0]`
 * for the source as input 0, the rest after it, in order.
 */
export function captionScripts(burnIn: CaptionBurnIn, ranges: readonly HeldRange[], fallbacks: FallbackFonts = {}): string[] {
  return captionTracksByLayer(burnIn.track, ranges, assignReaders(ranges)).map((track) =>
    buildCaptionAss({ style: burnIn.style, track }, fallbacks)
  );
}
