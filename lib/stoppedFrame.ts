/**
 * What a stopped preview shows: the frame the export shows at the playhead's
 * edited time (lib/pauseFrames.ts `ExportFrames` `at`), whatever way the
 * playhead got there — a click on a word, a seek or a scrub, playback
 * stopped, Play Around going back, an undo — and the caption burned on it.
 * The playhead keeps its own time; only the frame the element waits on
 * follows the export.
 *
 * That frame can be another than the one holding the playhead's own time: a
 * grid frame shows the source frame its sound reaches in its middle
 * (lib/frameGrid.ts), so within a frame of a range whose in point is past a
 * frame's middle, the export shows the next source frame (29.97 fps: the
 * frame holding 3.25 s is 119 where the export shows 120); right after a cut
 * whose far side rounds to the next grid frame, the frame before the cut.
 *
 * Where the playhead's own time is well inside that frame (on the grid), the
 * element waits there: playback goes on from there without a seek. Else it
 * waits on the frame's middle (where the export's `fps` takes the frame on
 * screen, media whose frames start anywhere included), and a play from there
 * — from the playhead's own time, where its sound is — would first show
 * another frame: the stopped picture is held over it, as a still
 * (lib/stoppedStill.ts), until the edit's clock leaves the export's frame
 * ({@link stillOver}).
 */
import type { ExportFrames } from "./pauseFrames";
import { playheadAt, shownTime, spotEdited, type HeldAt, type SequenceSpot } from "./sequencePlayback";
import type { EditSequence } from "./sequence";

/** What a stopped preview shows for a spot of the edit, and where its element waits. */
export interface StoppedPicture {
  /** Media seconds the element waits on. */
  rest: number;
  /** Media seconds playback goes on from there (lib/sequencePlayback.ts `shownTime`: in a pause, the frame it holds). */
  from: number;
  /** The export's frame there (null for sound alone, which has none). */
  frame: number | null;
  /** Edited seconds the export shows that frame up to (null without a frame). */
  until: number | null;
  /** Whether that frame is one of the playhead's own piece's (not a pause's held frame, nor another range's: a cut's). */
  own: boolean;
}

/**
 * How far (seconds) from a frame's edges the playhead's own time has to be to
 * count as showing that frame: a time base's rounding (a millisecond, in
 * Matroska) can move a frame's start that much.
 */
export const INSIDE_FRAME_S = 0.001;

/**
 * What a stopped preview shows at `spot` of `seq` ({@link StoppedPicture}):
 * the export's frame there (`frames`; null for sound alone), waited on at
 * the playhead's own time where that's well inside it on the frame grid,
 * else at its middle — always its middle for media whose frames start off
 * the grid (`offGrid`: lib/pictureHandover.ts `offFrameGrid`), where a frame
 * number says nothing of where a frame starts.
 */
export function stoppedPicture(
  seq: EditSequence,
  spot: SequenceSpot,
  heldAt: HeldAt,
  frames: ExportFrames | null,
  offGrid = false
): StoppedPicture {
  const from = shownTime(seq, playheadAt(seq, spot), heldAt);
  const shown = frames?.at(spot.index, spot.offset) ?? null;
  if (!shown || !frames) return { rest: from, from, frame: null, until: null, own: false };
  const { num, den } = frames.rate;
  const frameOf = (t: number) => Math.floor((t * num) / den + 1e-6);
  // (The media's first frame starts at 0: nothing before it to show instead.)
  const inside = !offGrid && frameOf(Math.max(0, from - INSIDE_FRAME_S)) === shown.frame && frameOf(from + INSIDE_FRAME_S) === shown.frame;
  return { rest: inside ? from : shown.time, from, frame: shown.frame, until: spotEdited(seq, spot) + shown.left, own: shown.own };
}

/** How far apart (seconds) the time an element waits on and where playback goes on from are the same place. */
const SAME_S = 1e-4;

/**
 * Whether a play from a stopped preview showing `pic` would first show
 * another frame than it: the element waits off the time playback goes on
 * from (it's seeked back there), on a frame of the export's that isn't the
 * one holding that time. The stopped picture is held over the start then
 * (lib/stoppedStill.ts).
 */
export function startShowsAnother(pic: StoppedPicture): boolean {
  return pic.frame !== null && pic.until !== null && Math.abs(pic.rest - pic.from) > SAME_S;
}

/** The longest (ms) the stopped picture is held over a play start, whatever the element shows: never a frozen start. */
export const STILL_MAX_MS = 500;

/**
 * Whether the stopped picture held over a play start comes down, playback
 * at edited second `edited`: past `until` (where the export leaves that
 * frame; the edit's clock stands still while the element's sound starts, its
 * lead), with the element on a frame the export shows there (`frameOk`: not
 * the one before a piece's first, its in point past that frame's middle) —
 * or {@link STILL_MAX_MS} after the start (`sinceMs`), whatever it shows.
 */
export function stillOver(until: number, edited: number, frameOk: boolean, sinceMs: number): boolean {
  return (edited >= until - 1e-6 && frameOk) || sinceMs > STILL_MAX_MS;
}
