/**
 * Handing the preview's picture to the second media element a few vsyncs
 * before the piece playing ends, so no frame from past its end reaches the
 * screen (hooks/useSequencePlayer.ts).
 *
 * The compositor picks each vsync's video frame from the element's own clock,
 * a vsync or two ahead of the `currentTime` the page reads, while a change to
 * the page (showing the other element) reaches the screen one to three vsyncs
 * after the animation frame that makes it: how many depends on how long the
 * page's frames take, and changes as playback goes on. A player that hands
 * over once the element reaches a piece's end has had the frame after it on
 * screen by then: past a cut, a frame of what was cut; before a pause, a frame
 * after the one it holds; past a copy, a frame the copy doesn't have.
 *
 * The second element already waits, seeked, on what the picture shows next
 * ({@link pictureTarget}): the media after a jump, the frame a pause holds,
 * the edit's last frame, a played stretch's start or the place it goes back
 * to. Its picture can take over early, while the element playing goes on,
 * unseen, to the end, where playback and sound hand over as they always did.
 * What decides when ({@link pictureDue}) is the first frame the element
 * playing mustn't show ({@link frameLimit}) and how soon it could be on
 * screen: from the frames the element reports presenting
 * (`requestVideoFrameCallback`), which say when each is expected on screen,
 * and from its clock where it doesn't report them (a hidden window, a browser
 * without the callback).
 *
 * The margins are measured (production builds at 60 Hz, every composited
 * frame captured; 13,400 frames each taken as a limit, at 1× and 2×). While
 * presentation runs smoothly, the picture goes once the clock is within 3.1
 * vsyncs of the limit, or the frames reported say its frame could be up
 * within 3 ({@link pictureDue}). Where the page missed an animation frame
 * lately, or the compositor's cadence slipped (a frame up a vsync early or
 * late, frames skipped to catch up), frames came up to four vsyncs ahead of
 * the clock, so there it goes within 4.1 ({@link presentationRough}); also
 * where a frame lasts under a vsync and a half (2×, 50–60 fps), whose
 * cadence slips all the time, and without reports to tell. With these no
 * frame past a limit was on screen, and at 1× the last frame before a cut
 * lost one vsync in three handovers of four, two in most of the rest. Showing
 * what was cut is the worse of the two.
 */
import type { FrameRate } from "./exportArgs";
import type { EditSequence } from "./sequence";
import {
  nextJump,
  playheadAt,
  shownTime,
  spotEdited,
  windowEnd,
  windowTo,
  type HeldAt,
  type PlayWindow,
  type SequenceSpot,
} from "./sequencePlayback";

/** A frame an element presented, as `requestVideoFrameCallback` reports it. */
export interface PresentedFrame {
  /** The frame's own time (where it starts), media seconds. */
  mediaTime: number;
  /** When it's expected on screen: milliseconds, the animation frames' clock. */
  expectedDisplayTime: number;
  /** The animation frame the report came with (milliseconds). */
  at: number;
}

/** Where the picture goes next once the element playing stops playing on. */
export interface PictureTarget {
  /** Edited seconds where it does. */
  at: number;
  /** Media seconds the second element waits on: it shows that frame from there. */
  start: number;
  /**
   * What comes there: the piece of the sequence at `index` (the sequence's
   * length: the edit's end, on its last frame), or, `window`, a played
   * stretch going round again or back to where it goes back to (the spot it
   * shows is at `index`).
   */
  index: number;
  window: boolean;
}

/**
 * The next piece from `index` on where the picture leaves the media playing:
 * a jump (lib/sequencePlayback.ts `nextJump`), and also, after media, a pause
 * or the edit's end, even on the frame the element stops on — it would play
 * on past that before it stopped. Past the last piece (`index` the
 * sequence's length), the edit's end. Null when the rest plays straight on.
 */
function nextPictureStop(seq: EditSequence, index: number, heldAt: HeldAt): { index: number; start: number } | null {
  const { pieces } = seq;
  const here = pieces[index];
  if (!here) return null;
  let at = here.kind === "media" ? here.end : heldAt(index);
  let playing = here.kind === "media";
  for (let i = index + 1; i <= pieces.length; i++) {
    const p = pieces[i];
    const rests = !p || p.kind === "hold";
    const start = rests ? heldAt(i) : p.start;
    if (Math.abs(start - at) >= 1e-3 || (playing && rests)) return { index: i, start };
    if (!p) return null;
    at = p.kind === "media" ? p.end : start;
    playing = p.kind === "media";
  }
  return null;
}

/**
 * Where the picture goes next from `spot`: the next place it leaves the
 * media playing — a jump (media elsewhere), and with a `picture` (not sound
 * alone) a pause's frame or the edit's last after media, where the element
 * would play on before it stopped — unless the stretch `win` being played
 * ends first (or there): then its start, going round again, or where it
 * goes back to. Null when it just plays on to the end.
 */
export function pictureTarget(
  seq: EditSequence,
  spot: SequenceSpot,
  heldAt: HeldAt,
  win: PlayWindow | null,
  picture = true
): PictureTarget | null {
  const jump = picture ? nextPictureStop(seq, spot.index, heldAt) : nextJump(seq, spot.index, heldAt);
  const jumpAt = jump ? (seq.pieces[jump.index]?.at ?? seq.length) : Infinity;
  if (win) {
    const to = windowTo(seq, win);
    if (to <= jumpAt + 1e-3 && to >= spotEdited(seq, spot) - 1e-3) {
      const end = windowEnd(seq, win, to);
      const next = end && (end.kind === "loop" ? end.from : end.back);
      // A stretch ending up to a millisecond past the jump ends at it (as `windowEnd` takes it): the piece playing
      // up to it is the one before the jump.
      if (next) return { at: Math.min(to, jumpAt), start: shownTime(seq, playheadAt(seq, next), heldAt), index: next.index, window: true };
    }
  }
  return jump ? { at: jumpAt, start: jump.start, index: jump.index, window: false } : null;
}

/** The start of the first frame at or after media time `t` (`t` itself without a frame rate). */
export function firstFrameFrom(t: number, rate: FrameRate | null): number {
  if (!rate) return t;
  const frames = Math.ceil((t * rate.num) / rate.den - 1e-6);
  return (frames * rate.den) / rate.num;
}

/**
 * The first frame (where it starts, media seconds) the element playing up to
 * `target` mustn't show: the first from the media's end there on, the end of
 * its last piece or of the stretch played; and where the picture goes on to
 * a frame of the same media (a pause's, the edit's last), the first after
 * that frame, so the picture never steps back to it. Infinity where the
 * element isn't playing media there (it holds a pause's frame).
 *
 * The media's frames are taken to start on the grid of `rate`, unless
 * `offGrid` (the element was seen presenting frames off it: a variable
 * frame rate's drifting times, a late first frame; {@link offFrameGrid}):
 * then a frame may start anywhere, so the limit is the end itself, and
 * before a held frame, its middle (any frame starting after it is a later
 * one). That can cost the frame on screen at the end, never more.
 */
export function frameLimit(
  seq: EditSequence,
  target: PictureTarget,
  heldAt: HeldAt,
  rate: FrameRate | null,
  offGrid = false
): number {
  const { pieces } = seq;
  // The piece playing as the target comes.
  const before = target.window
    ? pieces.findLast((p) => p.at < target.at - 1e-6)
    : pieces[target.index - 1];
  if (!before || before.kind !== "media") return Infinity;
  const stop = target.window ? before.start + Math.min(target.at - before.at, before.length) * before.rate : before.end;
  const held = !target.window && (target.index === pieces.length || pieces[target.index].kind === "hold");
  if (!rate) return stop;
  if (offGrid) return held ? Math.min(stop, heldAt(target.index) + 1e-6) : stop;
  const limit = firstFrameFrom(stop, rate);
  if (!held) return limit;
  // The frame after the one held there.
  const frame = Math.floor((heldAt(target.index) * rate.num) / rate.den + 1e-6);
  return Math.min(limit, ((frame + 1) * rate.den) / rate.num);
}

/** How far (seconds) a presented frame's time may be from a start on the grid and still count as on it (rounded time bases). */
const ON_GRID_S = 0.001;

/**
 * Whether a frame an element presented, at media time `mediaTime`, starts
 * off the grid of `rate` (by more than a time base's rounding): a variable
 * frame rate's drifting times, a first frame starting late. Its media's
 * frames can then start anywhere ({@link frameLimit}'s `offGrid`).
 */
export function offFrameGrid(mediaTime: number, rate: FrameRate): boolean {
  const frames = (mediaTime * rate.num) / rate.den;
  return (Math.abs(frames - Math.round(frames)) * rate.den) / rate.num > ON_GRID_S;
}

/**
 * How close (vsyncs) the first frame past the limit may come before the
 * picture goes: by the element's clock, while presentation runs smoothly
 * (`CALM`) and where it hasn't lately (`ROUGH`: {@link presentationRough}),
 * or by when the frame it reported presenting says the limit's would be on
 * screen (`REPORTED`: that one catches a compositor running ahead of the
 * clock). Measured: see this module's doc.
 */
export const HANDOVER_VSYNCS = { CALM: 3.1, ROUGH: 4.1, REPORTED: 3 } as const;

/** How far back (animation frames, and vsyncs of reports) {@link presentationRough} looks. */
export const ROUGH_WINDOW = 12;

/**
 * Whether presentation has been rough lately, so the picture should go with
 * the wider margin: the page missed an animation frame (one interval over a
 * vsync and a half) among the last {@link ROUGH_WINDOW}; or the frames the
 * element reported presenting over the last {@link ROUGH_WINDOW} vsyncs
 * slipped from their cadence (two further apart, or closer, than their own
 * times say by three quarters of a vsync: a 25 fps frame's 2.4 vsyncs come up
 * as two or three, a slip is a whole one); or a frame lasts under a vsync and
 * a half at the element's speed (2×, 50–60 fps), whose cadence slips all the
 * time; or there are no reports to tell.
 */
export function presentationRough(v: {
  /** The latest intervals between animation frames (ms), oldest first. */
  intervals: readonly number[];
  /** The element's latest reported frames, oldest first. */
  reports: readonly PresentedFrame[];
  now: number;
  vsync: number;
  /** How long a frame of the media lasts (seconds), and the element's speed. */
  frame: number;
  rate: number;
}): boolean {
  const msPerS = 1000 / v.rate;
  if (v.frame * msPerS < 1.5 * v.vsync) return true;
  if (v.intervals.slice(-ROUGH_WINDOW).some((x) => x > 1.5 * v.vsync)) return true;
  const recent = v.reports.filter((r) => r.at >= v.now - ROUGH_WINDOW * v.vsync);
  if (recent.length === 0) return true;
  for (let i = 1; i < recent.length; i++) {
    const own = ((recent[i].mediaTime - recent[i - 1].mediaTime) * msPerS) / v.vsync;
    const shown = (recent[i].expectedDisplayTime - recent[i - 1].expectedDisplayTime) / v.vsync;
    if (Math.abs(shown - own) > 0.75) return true;
  }
  return false;
}

/**
 * How much sooner than its grid's start (media seconds) a frame may come by
 * the element's clock: frame times rounded, a variable frame rate. (A report
 * anchors on a real frame's time and counts whole vsyncs, so needs none.)
 */
const CLOCK_SAFETY_S = 0.002;

/** What {@link pictureDue} decides from. */
export interface HandoverView {
  /** This animation frame's time (milliseconds). */
  now: number;
  /** The display's vsync interval (milliseconds): {@link vsyncInterval}. */
  vsync: number;
  /** Where the first frame it mustn't show starts: {@link frameLimit}. */
  limit: number;
  /** The element playing: its clock (media seconds), speed, and last presented frame, if it reports them. */
  currentTime: number;
  rate: number;
  presented: PresentedFrame | null;
  /** How long a frame of the media lasts (seconds; its frame rate's). */
  frame: number;
  /** Whether presentation has been rough lately ({@link presentationRough}): the wider margin. */
  rough: boolean;
}

/**
 * Whether the picture should go over now: the element's clock within
 * {@link HANDOVER_VSYNCS} `CALM` (or, presentation rough lately, `ROUGH`) of
 * the limit, or the frame it reports presenting saying the limit's could be
 * on screen within `REPORTED`. A report only counts while it's the frame on
 * screen (or the one before it): not one from before a seek, a stall, or the
 * element's last time playing. From it, the limit's frame could be on screen
 * as soon as the whole vsyncs it's away: where a frame isn't a whole number
 * of vsyncs (24 or 25 fps at 60 Hz), the vsync it lands on can come up to one
 * sooner than its own time. Once the element presents the limit's frame, at
 * once.
 */
export function pictureDue(v: HandoverView): boolean {
  if (!(v.limit < Infinity) || !(v.rate > 0)) return false;
  const msPerS = 1000 / v.rate;
  const frameMs = v.frame * msPerS;
  const margin = v.rough ? HANDOVER_VSYNCS.ROUGH : HANDOVER_VSYNCS.CALM;
  if ((v.limit - CLOCK_SAFETY_S - v.currentTime) * msPerS <= margin * v.vsync) return true;
  const p = v.presented;
  const fresh =
    p !== null && v.now - p.at <= frameMs + v.vsync + 1 && Math.abs(p.mediaTime - v.currentTime) * msPerS <= 2 * frameMs + v.vsync;
  if (!fresh) return false;
  if (p.mediaTime >= v.limit - 1e-6) return true;
  // Whole vsyncs from the reported frame's to the limit's (a tenth of one for the vsync's measure and rounding),
  // and from now to that: a whole number too (both are frame times), compared as one.
  const vsyncs = Math.floor(((v.limit - p.mediaTime) * msPerS) / v.vsync + 0.1);
  return (p.expectedDisplayTime - v.now) / v.vsync + vsyncs < HANDOVER_VSYNCS.REPORTED + 0.5;
}

/** The vsync interval assumed until animation frames have been measured (milliseconds). */
export const DEFAULT_VSYNC_MS = 1000 / 60;

/**
 * The display's vsync interval (milliseconds) from the latest intervals
 * between animation frames: their median, so frames the page missed (twice
 * as far apart) don't count. Between 4 and 50 ms (250 to 20 Hz); the
 * default until there are a few.
 */
export function vsyncInterval(intervals: readonly number[]): number {
  const usable = intervals.filter((x) => x > 0 && x < 100);
  if (usable.length < 3) return DEFAULT_VSYNC_MS;
  const sorted = [...usable].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.min(50, Math.max(4, median));
}
