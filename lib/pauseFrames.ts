/**
 * The frame a pause holds, the same in the preview as in the export.
 *
 * The export puts the edit on a frame grid (lib/frameGrid.ts) and holds a
 * pause on a frame the grid gives the range next to it: the last one of the
 * range before it, or, for pauses opening the edit, the first of the range
 * after them (lib/sequence.ts `exportLayout`). That isn't always the frame
 * at the pause's point. A grid frame shows the source frame its sound
 * reaches in the middle of it, so a range that ends 5 ms into source frame
 * 282 (a split at 9.405 s, 30 fps) ends its last frame on 281, and a pause
 * there holds 281 — where a media element seeked to the point, or a
 * millisecond before it, shows 282.
 *
 * So the preview holds the export's frame: its element waits on the middle
 * of that source frame (well inside it every browser shows it; at its very
 * start or end, a seek's rounding can land on the frame next to it), and the
 * burned-in caption over it is the one the export burns on it
 * (lib/captionFrames.ts). Sound alone has no frame to hold: none of this
 * applies there (null), and the element waits where the media before the
 * pause ends (lib/sequencePlayback.ts `holdTimes`).
 */
import { memoLast } from "./audio/derived";
import { ownMoments } from "./captionFrames";
import { selectEditClock, selectSequence, type EditPlanView, type PlayheadView } from "./editPlan";
import { exportGrid, exportGridRate, type FrameRate, type VideoExportOptions } from "./exportArgs";
import { firstSourceFrame, frameAt, lastSourceFrame, sourceFrameAt, TICKS_PER_SECOND, type FrameGrid, type GridSegment } from "./frameGrid";
import { pictureEndFor, videoFrameRateFor, type MediaKind } from "./media";
import { exportLayout, type EditSequence } from "./sequence";
import { holdTimes, locate, shownTime, type HeldAt, type Playhead } from "./sequencePlayback";

/** The frame a pause holds. */
export interface HeldFrame {
  /** The source frame, on the export's grid. */
  frame: number;
  /** Media seconds that show it, where the preview's element waits: the frame's middle. */
  time: number;
  /** Edited seconds whose burned-in caption it shows: where its middle plays in the range it's from. */
  moment: number;
}

/** The source as the export's grid takes it (lib/exportArgs.ts `exportGrid`): its frame rate, duration and picture's end. */
export type GridSource = Pick<VideoExportOptions, "frameRate" | "duration" | "pictureEnd">;

/**
 * The frame each hold of `seq` holds in a video export of it from `source`,
 * by piece index: what the export renders through that pause, the grid's
 * own frame, its middle, and the moment its caption is from. At the
 * sequence's length (one past its last piece), the frame the export ends
 * on: the last one it renders, where the preview's element waits once the
 * edit is over (lib/sequencePlayback.ts `HeldAt`).
 */
export function heldFrames(seq: EditSequence, source: GridSource): Map<number, HeldFrame> {
  const held = new Map<number, HeldFrame>();
  const { ranges, places } = exportLayout(seq);
  if (ranges.length === 0) return held;
  const grid = exportGrid(ranges, source);
  const moment = ownMoments(grid, ranges);
  const { num, den } = grid.rate;
  const at = (frame: number, range: number, j: number): HeldFrame => ({ frame, time: ((2 * frame + 1) * den) / (2 * num), moment: moment(range, j) });
  seq.pieces.forEach((piece, i) => {
    const place = places[i];
    if (piece.kind !== "hold" || !place.held) return;
    const s = grid.segments[place.range];
    const first = place.held === "first";
    held.set(i, at(first ? firstSourceFrame(grid, s) : lastSourceFrame(grid, s), place.range, first ? 0 : s.frames - 1));
  });
  // The edit's end: the last frame the export renders, from the last segment that renders any (a final range
  // shorter than half a frame gets none, and the export ends on the one before it) — its own last, or its
  // pause's, or, a pause opening the edit all it has, its first.
  let last = grid.segments.length - 1;
  while (last > 0 && grid.segments[last].lead + grid.segments[last].frames + grid.segments[last].hold === 0) last--;
  const s = grid.segments[last];
  const own = s.frames > 0 || s.hold > 0;
  held.set(seq.pieces.length, at(own ? lastSourceFrame(grid, s) : firstSourceFrame(grid, s), last, own ? s.frames - 1 : 0));
  return held;
}

/** The frame the export shows at a point of the edit ({@link ExportFrames} `at`). */
export interface ShownFrame extends HeldFrame {
  /** Edited seconds from that point to the end of the export's frame there: how much longer the export shows it. */
  left: number;
  /** Whether it's one of the piece's own range's frames there (not a pause's held frame, nor another range's). */
  own: boolean;
}

/**
 * The frames the export shows a media piece from and to, and the one at any
 * point of the edit: what the preview's picture keeps to at a handover
 * (lib/pictureHandover.ts `frameLimit`, lib/pictureBridge.ts), and what a
 * stopped preview shows (lib/stoppedFrame.ts). A frame belongs to the piece
 * the export shows it in, not to the one its start is in: a grid frame shows
 * the source frame its sound reaches in the grid frame's middle
 * (lib/frameGrid.ts), so a range cut 5 ms into a source frame ends on the
 * one before it, and one starting past a frame's middle starts on the one
 * after.
 *
 * A point of the edit is placed where the render plays it: in a range, where
 * the render plays its source time (cut times to the millisecond, a sped
 * range's length to a tenth of one); in a pause, as far into the pause as the
 * render's. A range's own ends are the grid's: its first and last frames are
 * its segment's, however its exact length rounds.
 */
export interface ExportFrames {
  /** The grid's rate (the frame numbers' unit). */
  rate: FrameRate;
  /** A media piece's first and last source frame in the export, by piece index; null for a hold, or a piece the grid gives no frame (under half a frame). */
  first(index: number): number | null;
  last(index: number): number | null;
  /**
   * The source frame the export shows on the grid frame a boundary at edited
   * second `e` starts ("after"), or on the one before it ("before"), in the
   * media piece there; null in a hold, or past the edit.
   */
  around(e: number, side: "before" | "after"): number | null;
  /**
   * The frame the export shows at edited seconds `offset` into piece `index`:
   * on the grid frame whose interval holds that point — which can be a frame
   * of the piece before, or the one a pause holds, where the boundary there
   * rounded to the frame after — its middle, its caption's moment, and how
   * much longer it shows. The edit's last past its end; null for a piece the
   * edit hasn't, or an export of no frames.
   */
  at(index: number, offset: number): ShownFrame | null;
}

/** The segment of `grid` that renders grid frame `frame`: the last starting at or before it (one taking no frames starts where the next does). */
function segmentAt(grid: FrameGrid, frame: number): GridSegment {
  const { segments } = grid;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segments[mid].frame <= frame) lo = mid;
    else hi = mid - 1;
  }
  return segments[lo];
}

/** The frames a video export of `seq` from `source` shows media pieces from and to ({@link ExportFrames}); null for an empty edit. */
export function exportFrames(seq: EditSequence, source: GridSource): ExportFrames | null {
  const { ranges, places } = exportLayout(seq);
  if (ranges.length === 0) return null;
  const grid = exportGrid(ranges, source);
  const moment = ownMoments(grid, ranges);
  const { pieces } = seq;
  const { num, den } = grid.rate;
  // Each range's first and last media piece (a copy split in two is one range), and where its run of pauses after it
  // starts on the edit: the end of its last piece.
  const firstOf = new Map<number, number>();
  const lastOf = new Map<number, number>();
  pieces.forEach((piece, i) => {
    if (piece.kind !== "media") return;
    const r = places[i].range;
    if (!firstOf.has(r)) firstOf.set(r, i);
    lastOf.set(r, i);
  });
  /**
   * Where (in the render's ticks, lib/frameGrid.ts `TICKS_PER_SECOND`; not rounded to one) the render plays
   * `offset` edited seconds into piece `i`.
   */
  const ticksAt = (i: number, offset: number): number | null => {
    const piece = pieces[i];
    const place = places[i];
    const s = piece && place ? grid.segments[place.range] : undefined;
    if (!piece || !s) return null;
    if (piece.kind === "hold") {
      // A pause opening the edit: as far into the render's; a run after a range: from where the range ends.
      if (place.held === "first") return Math.min(s.at, Math.max(0, (piece.at + offset) * TICKS_PER_SECOND));
      const last = pieces[lastOf.get(place.range) ?? -1];
      const from = last ? last.at + last.length : piece.at;
      const end = s.at + s.timing.ticks;
      const into = (piece.at + offset - from) * TICKS_PER_SECOND;
      return end + Math.min(s.timing.afterMs * (TICKS_PER_SECOND / 1000), Math.max(0, into));
    }
    // A range's own ends: the grid's. Inside it: where the render plays the source time there.
    if (offset <= 0 && firstOf.get(place.range) === i) return s.at;
    if (offset >= piece.length && lastOf.get(place.range) === i) return s.at + s.timing.ticks;
    const source = piece.start + Math.min(Math.max(0, offset), piece.length) * piece.rate;
    const ticks = s.at + ((source * 1000 - s.timing.startMs) * (TICKS_PER_SECOND / 1000) * s.speed.q) / s.speed.p;
    return Math.min(s.at + s.timing.ticks, Math.max(s.at, ticks));
  };
  // The source frame media piece `i`'s range shows on the grid frame a boundary `offset` into it falls on (as the
  // grid rounds one, from the tick it's on), or (`back`) on the one before it, kept to the range's own frames.
  const frameIn = (i: number, offset: number, back: 0 | 1): number | null => {
    const piece = pieces[i];
    if (piece?.kind !== "media") return null;
    const s = grid.segments[places[i].range];
    const ticks = ticksAt(i, offset);
    if (!s || s.frames === 0 || ticks === null) return null;
    const clip = s.frame + s.lead;
    const k = Math.min(clip + s.frames - 1, Math.max(clip, frameAt(Math.round(ticks), grid.rate) - back));
    return sourceFrameAt(grid, s, k - clip);
  };
  return {
    rate: grid.rate,
    first: (i) => frameIn(i, 0, 0),
    last: (i) => (pieces[i] ? frameIn(i, pieces[i].length, 1) : null),
    around: (e, side) => {
      // The piece the boundary ends ("before") or starts ("after").
      const i = side === "before" ? pieces.findLastIndex((p) => p.at < e - 1e-6) : pieces.findIndex((p) => p.at + p.length > e + 1e-6);
      return i < 0 ? null : frameIn(i, e - pieces[i].at, side === "before" ? 1 : 0);
    },
    at: (index, offset) => {
      const ticks = ticksAt(index, offset);
      if (ticks === null || grid.frames === 0) return null;
      // The grid frame whose interval [k, k + 1) frames holds the render's time there (a frame's start its own, to
      // within a float's noise), the last past the edit's end.
      const k = Math.min(grid.frames - 1, Math.floor((ticks * num) / (den * TICKS_PER_SECOND) + 1e-9));
      const s = segmentAt(grid, k);
      const j = k - s.frame - s.lead;
      const frame = j < 0 ? firstSourceFrame(grid, s) : j >= s.frames ? lastSourceFrame(grid, s) : sourceFrameAt(grid, s, j);
      return {
        frame,
        time: ((2 * frame + 1) * den) / (2 * num),
        moment: moment(s.range, j),
        left: Math.max(0, ((k + 1) * den) / num - ticks / TICKS_PER_SECOND),
        own: pieces[index].kind === "media" && s.range === places[index].range && j >= 0 && j < s.frames,
      };
    },
  };
}

/** What these read: the edit, and the media (its file has the frame rate and the picture's end, once read). */
export type PauseFramesView = EditPlanView & { videoFile: File | null; mediaKind: MediaKind | null; duration: number };

const framesOf = memoLast(
  (seq: EditSequence, video: boolean, frameRate: FrameRate | null, duration: number, pictureEnd: number | null) =>
    // A duration not read yet is unknown to the export too: no limit but the ranges' own.
    video ? heldFrames(seq, { frameRate, duration: duration > 0 ? duration : Infinity, pictureEnd }) : null
);

/**
 * The frames the edit's pauses hold, by piece of its sequence, and the one it
 * ends on (at the sequence's length), as its video export renders them; null
 * for sound alone.
 */
export function selectHeldFrames(s: PauseFramesView): ReadonlyMap<number, HeldFrame> | null {
  const file = s.videoFile;
  return framesOf(selectSequence(s), s.mediaKind === "video", file ? videoFrameRateFor(file) : null, s.duration, file ? pictureEndFor(file) : null);
}

const exportFramesOf = memoLast(
  (seq: EditSequence, video: boolean, frameRate: FrameRate | null, duration: number, pictureEnd: number | null) =>
    video ? exportFrames(seq, { frameRate, duration: duration > 0 ? duration : Infinity, pictureEnd }) : null
);

/** The frames the edit's video export shows each media piece from and to ({@link ExportFrames}); null for sound alone. */
export function selectExportFrames(s: PauseFramesView): ExportFrames | null {
  const file = s.videoFile;
  return exportFramesOf(selectSequence(s), s.mediaKind === "video", file ? videoFrameRateFor(file) : null, s.duration, file ? pictureEndFor(file) : null);
}

/**
 * The frame rate the preview takes the picture's frames to be on: the one
 * the export's grid uses (lib/exportArgs.ts `exportGridRate`: the media's,
 * once read, else the export's fallback), which the frames pauses hold are
 * on too. Null for sound alone.
 */
export function selectPictureRate(s: Pick<PauseFramesView, "videoFile" | "mediaKind">): FrameRate | null {
  if (s.mediaKind !== "video") return null;
  return exportGridRate(s.videoFile ? videoFrameRateFor(s.videoFile) : null);
}

const holdTimesOf = memoLast((seq: EditSequence, frames: ReadonlyMap<number, HeldFrame> | null) => holdTimes(seq, frames));

/** Where the preview's element waits through each pause of the edit (lib/sequencePlayback.ts `holdTimes`). */
export function selectHoldTimes(s: PauseFramesView): HeldAt {
  return holdTimesOf(selectSequence(s), selectHeldFrames(s));
}

/** The media time the element shows for playhead `head` (the store's own by default): inside a pause, the frame it holds; at the edit's end, its last. */
export function selectShownTime(s: PauseFramesView & PlayheadView, head: Playhead = s): number {
  return shownTime(selectSequence(s), head, selectHoldTimes(s));
}

/**
 * Where the frame on screen is on the edited timeline — what burned-in
 * captions are shown by: the moment the export's frame at the playhead burns
 * its caption from (lib/captionFrames.ts), as the export does, playing or
 * stopped (a stopped preview shows that frame: lib/stoppedFrame.ts) —
 * through a pause, the frame it holds, the same for each pause of a run; at
 * the edit's end, its last frame's. Sound alone, which has no frame, the
 * playhead's own place.
 */
export function selectFrameEdited(s: PauseFramesView & PlayheadView): number {
  const clock = selectEditClock(s);
  const seq = selectSequence(s);
  const frames = selectExportFrames(s);
  const spot = frames ? locate(seq, s, clock) : null;
  const shown = spot && frames ? frames.at(spot.index, spot.offset) : null;
  if (shown) return shown.moment;
  const at = s.insertPlayhead;
  return (at ? clock.atInsertion(at.id, at.offset) : null) ?? clock.toEdited(s.currentTime, "after");
}
