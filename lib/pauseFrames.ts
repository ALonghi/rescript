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
import { firstSourceFrame, frameAt, lastSourceFrame, sourceFrameAt, TICKS_PER_SECOND } from "./frameGrid";
import { pictureEndFor, videoFrameRateFor, type MediaKind } from "./media";
import { exportLayout, type EditSequence } from "./sequence";
import { atEditEnd, holdTimes, shownTime, type HeldAt, type Playhead } from "./sequencePlayback";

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

/**
 * The frames the export shows a media piece from and to, and the one at any
 * point of the edit: what the preview's picture keeps to at a handover
 * (lib/pictureHandover.ts `frameLimit`, lib/pictureBridge.ts). A frame
 * belongs to the piece the export shows it in, not to the one its start is
 * in: a grid frame shows the source frame its sound reaches in the grid
 * frame's middle (lib/frameGrid.ts), so a range cut 5 ms into a source frame
 * ends on the one before it, and one starting past a frame's middle starts
 * on the one after.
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
}

/** The frames a video export of `seq` from `source` shows media pieces from and to ({@link ExportFrames}); null for an empty edit. */
export function exportFrames(seq: EditSequence, source: GridSource): ExportFrames | null {
  const { ranges, places } = exportLayout(seq);
  if (ranges.length === 0) return null;
  const grid = exportGrid(ranges, source);
  const { pieces } = seq;
  // Edited second each range's own sound starts at: its first piece's (a copy split in two is one range).
  const rangeAt = new Map<number, number>();
  pieces.forEach((piece, i) => {
    if (piece.kind === "media" && !rangeAt.has(places[i].range)) rangeAt.set(places[i].range, piece.at);
  });
  // The source frame media piece `i`'s range shows on the grid frame a boundary at edited second `e` falls on (as the
  // grid rounds one), or (`back`) on the one before it, kept to the range's own frames.
  const frameIn = (i: number, e: number, back: 0 | 1): number | null => {
    const piece = pieces[i];
    if (piece?.kind !== "media") return null;
    const s = grid.segments[places[i].range];
    if (!s || s.frames === 0) return null;
    const clip = s.frame + s.lead;
    const ticks = s.at + Math.round((e - (rangeAt.get(places[i].range) ?? piece.at)) * TICKS_PER_SECOND);
    const k = Math.min(clip + s.frames - 1, Math.max(clip, frameAt(ticks, grid.rate) - back));
    return sourceFrameAt(grid, s, k - clip);
  };
  return {
    rate: grid.rate,
    first: (i) => frameIn(i, pieces[i]?.at ?? 0, 0),
    last: (i) => (pieces[i] ? frameIn(i, pieces[i].at + pieces[i].length, 1) : null),
    around: (e, side) => {
      // The piece the boundary ends ("before") or starts ("after").
      const i = side === "before" ? pieces.findLastIndex((p) => p.at < e - 1e-6) : pieces.findIndex((p) => p.at + p.length > e + 1e-6);
      return i < 0 ? null : frameIn(i, e, side === "before" ? 1 : 0);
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
 * captions are shown by. On the media, in a range or a copy, the playhead's
 * own place. Through a pause, the frame it holds, caption and all, as the
 * export burns it: the moment that frame's middle plays in the range it's
 * from, the same for each pause of a run (they play back to back on that one
 * frame). At the edit's end, its last frame's, as the export's last frame
 * burns it. Sound alone, which has no frame, the playhead's own place.
 */
export function selectFrameEdited(s: PauseFramesView & PlayheadView): number {
  const clock = selectEditClock(s);
  const at = s.insertPlayhead;
  // At the edit's end, its last frame (lib/sequencePlayback.ts `shownTime`), and that frame's caption.
  const seq = selectSequence(s);
  const end = atEditEnd(seq, s) ? selectHeldFrames(s)?.get(seq.pieces.length) : undefined;
  if (end) return end.moment;
  if (!at) return clock.toEdited(s.currentTime, "after");
  const index = seq.pieces.findIndex((p) => p.kind === "hold" && p.insertion.id === at.id);
  const held = index >= 0 ? selectHeldFrames(s)?.get(index) : undefined;
  return held ? held.moment : (clock.atInsertion(at.id, at.offset) ?? clock.toEdited(s.currentTime, "after"));
}
