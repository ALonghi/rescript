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
 * The caption track each reader burns in, on its own clock: reader `r`'s is
 * `tracks[r]`. With one reader and no speed, that's the track mapped onto
 * source time.
 */
export function captionTracksByReader(track: CaptionTrack, ranges: readonly HeldRange[], plan: ReaderPlan): CaptionTrack[] {
  const layout = rangeLayout(ranges);
  const cues: CaptionTrackCue[][] = plan.readers.map(() => []);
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
      cues[plan.of[i]].push({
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
 * The ASS script each reader of an export of `ranges` burns in
 * (`buildCaptionAss` of its own track): `scripts[0]` for the source as input
 * 0, the rest for the readers after it, in order.
 */
export function captionScripts(burnIn: CaptionBurnIn, ranges: readonly HeldRange[], fallbacks: FallbackFonts = {}): string[] {
  return captionTracksByReader(burnIn.track, ranges, assignReaders(ranges)).map((track) =>
    buildCaptionAss({ style: burnIn.style, track }, fallbacks)
  );
}
