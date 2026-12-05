/**
 * Burned-in captions on the export's own frames. The caption track runs on
 * the edited timeline (lib/captionTrack.ts), and the frame grid
 * (lib/frameGrid.ts) fixes what every frame of the render shows, so the
 * export burns the track once, onto the finished frames
 * (lib/exportArgs.ts). Each frame shows the caption the preview shows with
 * the playhead on its picture:
 *
 * - A range's own frame: the caption at the moment the middle of the frame
 *   shows, which is the moment its picture is from (the grid shows the
 *   source frame on screen then). The first frame of a range often shows the
 *   source frame the range's cut-in falls inside, stored before the cut-in,
 *   but the middle of that frame is after the cut-in, so its caption is the
 *   range's own, never a cut-away moment's.
 * - A pause's frame: the frame it holds, caption and all, as the preview
 *   holds it (lib/pauseFrames.ts): the caption of the moment that frame's
 *   middle plays in its range ({@link ownMoments}).
 *
 * Which moment of the track that is goes through the source: a frame's
 * moment in the render is a source time, and the track has that source
 * time at the edited time the preview plays it, so captions follow the
 * picture however the render rounds a range's times (to the millisecond,
 * and a sped range's length to a tenth of one).
 *
 * libass picks the caption for a frame by its time in milliseconds, and the
 * script's times are centiseconds: too coarse for a frame above 100 fps, and
 * a caption can start exactly where a frame does. So the burn runs on a clock
 * of its own ({@link frameClockBurn}): frame k plays at (k + ½) cs, and the
 * script times each caption by the frames it covers, frame k being
 * [k, k + 1) cs. Nothing is left to rounding.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { buildCaptionAss, type CaptionBurnIn, type CaptionTrack } from "./captionAss";
import type { FallbackFonts } from "./captionFonts";
import type { FrameRate, HeldRange } from "./exportArgs";
import { TICKS_PER_SECOND, type FrameGrid } from "./frameGrid";

/** The frame clock's frames per second: frame k is [k, k + 1) centiseconds. */
const FRAME_CLOCK = 100;

/** How far inside its range a frame's moment always is: a caption starting at a cut-in, or ending at a cut-out, holds there. */
const INSIDE_S = 1e-6;

/** Where each range sits on the edited timeline (the caption track's clock): its start, and its length at its speed. */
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
 * The edited time whose caption range `range`'s own frame `j` shows on
 * `grid` (an export of `ranges`), its frames counted from its first own one:
 * a frame before them (a pause opening the edit) or after them (a pause
 * after it) shows its first or its last, as the frame a pause holds does.
 */
export function ownMoments(grid: FrameGrid, ranges: readonly HeldRange[]): (range: number, j: number) => number {
  const layout = rangeLayout(ranges);
  const frameS = grid.rate.den / grid.rate.num;
  return (range, j) => {
    // The grid has a segment for each range, in order.
    const s = grid.segments[range];
    const r = ranges[range];
    const { at, length } = layout[range];
    const own = Math.min(Math.max(0, j), Math.max(0, s.frames - 1));
    // That frame's middle, seconds into the range's sound as the render plays it, then in the source.
    const into = (s.frame + s.lead + own + 0.5) * frameS - s.at / TICKS_PER_SECOND;
    const source = s.timing.startMs / 1000 + (into * s.speed.p) / s.speed.q;
    const edited = (source - r.start) / (r.rate ?? 1);
    const inside = Math.min(INSIDE_S, length / 2);
    return at + Math.min(Math.max(edited, inside), length - inside);
  };
}

/**
 * The edited time whose caption each frame of `grid` (an export of
 * `ranges`) shows (see the module comment), by frame: never decreasing.
 */
export function captionMoments(grid: FrameGrid, ranges: readonly HeldRange[]): (frame: number) => number {
  const moment = ownMoments(grid, ranges);
  const { segments } = grid;
  return (frame) => {
    // The segment with the frame: the last one starting at or before it (one taking no frames starts where the next does).
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].frame <= frame) lo = mid;
      else hi = mid - 1;
    }
    const s = segments[lo];
    // Its own frame, or the one a pause holds: its first before it, its last after.
    return moment(s.range, frame - s.frame - s.lead);
  };
}

/**
 * `track` on the frame clock of `grid`'s frames: every time moved to the
 * first frame whose moment ({@link captionMoments}) reaches it, so frame k
 * shows exactly what the track shows at its moment. Captions that no frame
 * shows (shorter than a frame, or cut by a pause) are left out.
 */
export function frameClockTrack(track: CaptionTrack, ranges: readonly HeldRange[], grid: FrameGrid): CaptionTrack {
  const moment = captionMoments(grid, ranges);
  /** The first frame whose moment is at or past `t` (the frame count when none is). */
  const firstAt = (t: number) => {
    let lo = 0;
    let hi = grid.frames;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (moment(mid) >= t) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const clock = (frame: number) => frame / FRAME_CLOCK;
  const cues = track.cues.flatMap((cue) => {
    const from = firstAt(cue.start);
    const to = firstAt(cue.end);
    if (to <= from) return [];
    const at = (t: number) => clock(Math.min(to, Math.max(from, firstAt(t))));
    return [{ ...cue, start: clock(from), end: clock(to), lines: cue.lines.map((line) => line.map((w) => ({ ...w, start: at(w.start) }))) }];
  });
  return { ...track, cues };
}

/** The ASS script an export of `ranges` on `grid` burns in, on the frame clock ({@link frameClockBurn}). */
export function captionScript(burnIn: CaptionBurnIn, ranges: readonly HeldRange[], grid: FrameGrid, fallbacks: FallbackFonts = {}): string {
  return buildCaptionAss({ style: burnIn.style, track: frameClockTrack(burnIn.track, ranges, grid) }, fallbacks);
}

/**
 * The filters that burn a frame-clock script ({@link captionScript}) onto a
 * grid's frames at `rate`, `burn` being the `ass` filter: each frame moved
 * to the middle of its centisecond (frame k at (2k + 1)/200 s), burned, and
 * put back on the grid (frame k at k frames).
 */
export function frameClockBurn(burn: string, rate: FrameRate): string {
  return `settb=1/${2 * FRAME_CLOCK},setpts=2*N+1,${burn},settb=${rate.den}/${rate.num},setpts=N`;
}
