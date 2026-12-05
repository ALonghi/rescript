/**
 * Handing the preview's picture to the second media element a few vsyncs
 * before the piece playing ends, so no frame from past its end reaches the
 * screen (lib/standbyPicture.ts acts on it).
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
import type { ExportFrames } from "./pauseFrames";
import type { EditSequence } from "./sequence";
import {
  FRAME_SEEK_NUDGE_S,
  nextJump,
  playheadAt,
  sameRate,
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
 * a jump (lib/sequencePlayback.ts `nextJump`: elsewhere in the recording, or
 * on at another speed), and also, after media, a pause or the edit's end,
 * even on the frame the element stops on — it would play on past that before
 * it stopped. Past the last piece (`index` the sequence's length), the edit's
 * end. Null when the rest plays straight on.
 */
function nextPictureStop(seq: EditSequence, index: number, heldAt: HeldAt): { index: number; start: number } | null {
  const { pieces } = seq;
  const here = pieces[index];
  if (!here) return null;
  let at = here.kind === "media" ? here.end : heldAt(index);
  let rate = here.kind === "media" ? here.rate : null;
  for (let i = index + 1; i <= pieces.length; i++) {
    const p = pieces[i];
    const rests = !p || p.kind === "hold";
    const start = rests ? heldAt(i) : p.start;
    // Media at another speed is handed over too (lib/sequencePlayback.ts `continues`).
    const respeed = rate !== null && p?.kind === "media" && !sameRate(p.rate, rate);
    if (Math.abs(start - at) >= 1e-3 || (rate !== null && rests) || respeed) return { index: i, start };
    if (!p) return null;
    at = p.kind === "media" ? p.end : start;
    rate = p.kind === "media" ? p.rate : null;
  }
  return null;
}

/**
 * Where the picture goes next from `spot`: the next place it leaves the
 * media playing — a jump (media elsewhere), and with a `picture` (not sound
 * alone) a pause's frame or the edit's last after media, where the element
 * would play on before it stopped — unless the stretch `win` being played
 * ends first (or there): then its start, going round again, or where it
 * goes back to, stopped — on the frame a stopped preview shows there
 * (`rest`: lib/stoppedFrame.ts; where playback would go on from, without).
 * Null when it just plays on to the end.
 */
export function pictureTarget(
  seq: EditSequence,
  spot: SequenceSpot,
  heldAt: HeldAt,
  win: PlayWindow | null,
  picture = true,
  rest: ((spot: SequenceSpot) => number) | null = null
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
      if (end && next) {
        const start = end.kind === "stop" && rest ? rest(next) : shownTime(seq, playheadAt(seq, next), heldAt);
        return { at: Math.min(to, jumpAt), start, index: next.index, window: true };
      }
    }
  }
  return jump ? { at: jumpAt, start: jump.start, index: jump.index, window: false } : null;
}

/**
 * Whether the media playing goes on at `target`, only at another speed: a
 * speed change in the edit, handed over to the second element all the same
 * (lib/sequencePlayback.ts `continues`). Nothing plays past the end there
 * that the picture mustn't show — it's what follows — so the picture goes
 * over about when the next speed's first frame is due ({@link onwardDue}).
 */
export function goesOn(seq: EditSequence, target: PictureTarget): boolean {
  if (target.window) return false;
  const before = seq.pieces[target.index - 1];
  const next = seq.pieces[target.index];
  return before?.kind === "media" && next?.kind === "media" && Math.abs(next.start - before.end) < 1e-3;
}

/**
 * How many vsyncs before a speed change in the edit ({@link goesOn}) the
 * picture goes over: the middle of the 1–3 a page's change takes to reach
 * the screen, so the next speed's first frame, the second element's, comes up
 * within a vsync of when it's due, early or late (both its own frame). At the
 * change itself, it came up late, the frame before held over it.
 */
export const ONWARD_VSYNCS = 2;

/**
 * Whether the picture goes over now ahead of a speed change ({@link goesOn})
 * at media time `end`, the element playing at `currentTime` and speed
 * `rate`, vsyncs `vsync` ms apart.
 */
export function onwardDue(end: number, currentTime: number, rate: number, vsync: number): boolean {
  return rate > 0 && ((end - currentTime) * 1000) / rate <= ONWARD_VSYNCS * vsync;
}

/**
 * How many vsyncs (at least 60 Hz's: {@link MARGIN_VSYNC_MS}) before a
 * pause's end the picture goes over to what follows ({@link pauseOnwardDue}):
 * the most a page's change takes to reach the screen, so it's never late —
 * late, what follows has started under the held frame, its first frames gone
 * by unseen — and early by at most two, on the held frame's last vsyncs.
 */
export const PAUSE_VSYNCS = 3;

/**
 * Whether the picture goes over now from `spot` in a pause to `target`, the
 * edit playing at the preview's speed `rate`, vsyncs `vsync` ms apart:
 * nothing plays past a pause's end, and the element after it, started early
 * (lib/preroll.ts), runs from its frame as the pause ends — so a little
 * before that, by the pause's clock ({@link PAUSE_VSYNCS}). Taken over at
 * the end instead, its picture came up 1–3 vsyncs late. Only in the pause
 * the target ends: in a run of them, the last (gone over in one before, the
 * step into the next put the held frame back). `waitMs`: how long the
 * pause's clock still waits at its start (one entered with the edit ahead
 * runs that much longer: lib/preroll.ts `holdEntry`).
 */
export function pauseOnwardDue(
  seq: EditSequence,
  spot: SequenceSpot,
  target: PictureTarget,
  rate: number,
  vsync: number,
  waitMs = 0
): boolean {
  const here = seq.pieces[spot.index];
  if (here?.kind !== "hold" || target.at > here.at + here.length + 1e-6 || !(rate > 0)) return false;
  return ((target.at - here.at - spot.offset) * 1000) / rate + Math.max(0, waitMs) <= PAUSE_VSYNCS * Math.max(vsync, MARGIN_VSYNC_MS);
}

/** The start of the first frame at or after media time `t` (`t` itself without a frame rate). */
export function firstFrameFrom(t: number, rate: FrameRate | null): number {
  if (!rate) return t;
  const frames = Math.ceil((t * rate.num) / rate.den - 1e-6);
  return (frames * rate.den) / rate.num;
}

/**
 * The first frame (where it starts, media seconds) the element playing up to
 * `target` mustn't show: the one after the last the export shows of what it
 * plays there (`frames`: the last frame of its last piece, or the one before
 * the stretch played ends), as a pause holds the export's frame. A frame
 * belongs to the piece the export shows it in: at a cut 5 ms into source
 * frame 75 the export ends on 74, where the first frame from the end on
 * (76) let 75 show. Without the export's frames (sound alone), the first
 * from the media's end there on — the end of its last piece or of the
 * stretch played — and where the picture goes on to a frame of the same
 * media (a pause's, the edit's last), the first after that frame, so the
 * picture never steps back to it. Infinity where the element isn't playing
 * media there (it holds a pause's frame), and where the media goes on there
 * at another speed (handed over all the same: lib/sequencePlayback.ts
 * `continues`): what the element plays past its end is what follows, so the
 * picture goes over with playback, not early. A frame the export skips there
 * (out of 2×, where it shows every other frame) is one played between the
 * export's frames, as all through a 2× range; held back, the picture froze on
 * the next for 30–50 ms at every change from 2× to 1×.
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
  offGrid = false,
  frames: ExportFrames | null = null
): number {
  const { pieces } = seq;
  // The piece playing as the target comes.
  const index = target.window ? pieces.findLastIndex((p) => p.at < target.at - 1e-6) : target.index - 1;
  const before = pieces[index];
  if (!before || before.kind !== "media") return Infinity;
  if (goesOn(seq, target)) return Infinity;
  const stop = target.window ? before.start + Math.min(target.at - before.at, before.length) * before.rate : before.end;
  const held = !target.window && (target.index === pieces.length || pieces[target.index].kind === "hold");
  if (!rate) return stop;
  if (offGrid) return held ? Math.min(stop, heldAt(target.index) + 1e-6) : stop;
  const last = frames ? (target.window ? frames.around(target.at, "before") : frames.last(index)) : null;
  if (last !== null) return ((last + 1) * rate.den) / rate.num;
  const limit = firstFrameFrom(stop, rate);
  if (!held) return limit;
  // The frame after the one held there.
  const frame = Math.floor((heldAt(target.index) * rate.num) / rate.den + 1e-6);
  return Math.min(limit, ((frame + 1) * rate.den) / rate.num);
}

/** The number of the frame of the grid of `rate` that media time `t` is in. */
export function frameNumber(t: number, rate: FrameRate): number {
  return Math.floor((t * rate.num) / rate.den + 1e-6);
}

/**
 * The frame the export starts what comes at `target` on, where the standby,
 * waiting on media time `target.start`, would show an earlier one: its in
 * point past its frame's middle, a frame the export doesn't show (a cut to
 * 2.7566 at 30 fps: the standby on 82, the export's first 83). The picture
 * shows a still of it until the standby, playing, presents it
 * (lib/pictureBridge.ts). Null where the standby's own frame is the
 * export's, or there's nothing to go by: a pause's frame or the edit's last
 * (the export's own), a played stretch going back (where a stopped preview
 * shows that playhead), the media going on at another speed ({@link goesOn}:
 * no cut there, and the frame the standby waits on is one of what plays on),
 * sound alone, media whose frames start anywhere (`offGrid`).
 */
export function bridgeFrame(
  seq: EditSequence,
  target: PictureTarget,
  frames: ExportFrames | null,
  rate: FrameRate | null,
  win: PlayWindow | null,
  offGrid = false
): number | null {
  if (!frames || !rate || offGrid) return null;
  let first: number | null;
  if (target.window) {
    const end = win ? windowEnd(seq, win, windowTo(seq, win)) : null;
    if (end?.kind !== "loop") return null;
    first = frames.around(spotEdited(seq, end.from), "after");
  } else {
    if (seq.pieces[target.index]?.kind !== "media" || goesOn(seq, target)) return null;
    first = frames.first(target.index);
  }
  if (first === null) return null;
  return first > frameNumber(target.start + FRAME_SEEK_NUDGE_S, rate) ? first : null;
}

/**
 * Whether the element that took over behind the bridge can show instead of
 * it: it has presented the bridge's frame (`frame`) or a later one since the
 * bridge went up (`presented`: its latest report's frame; null for none) —
 * or, where it reports none (`clockFrame`, null where it does), its clock is
 * on it: the compositor shows the clock's frame a vsync or two ahead of it.
 * Not the clock where there are reports: as an element starts, Chromium's
 * clock jumps ~20 ms ahead of the frame it shows, and the frame before the
 * bridge's came back over it (133 ms words, 30 fps).
 */
export function bridgeOver(frame: number, presented: number | null, clockFrame: number | null): boolean {
  return Math.max(presented ?? -Infinity, clockFrame ?? -Infinity) >= frame;
}

/** The longest (ms) the bridge stays up once the element behind it took over, whatever it presents: never a still left frozen. */
export const BRIDGE_MAX_MS = 400;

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

/**
 * The shortest vsync (ms) {@link HANDOVER_VSYNCS} count in: at a refresh rate
 * above 60 Hz the margins stay as long in time as at 60 Hz. A page's change
 * takes about as long to reach the screen there, not less: 2–3 refreshes at
 * 120 Hz (a ProMotion display, measured: a picture switched 14.7 ms before the
 * frame past an end was up, counted in its refreshes, came too late).
 */
export const MARGIN_VSYNC_MS = 1000 / 60;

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
  // The margins in time: a vsync's worth, or at a faster display, 60 Hz's.
  const unit = Math.max(v.vsync, MARGIN_VSYNC_MS);
  if ((v.limit - CLOCK_SAFETY_S - v.currentTime) * msPerS <= margin * unit) return true;
  const p = v.presented;
  const fresh =
    p !== null && v.now - p.at <= frameMs + v.vsync + 1 && Math.abs(p.mediaTime - v.currentTime) * msPerS <= 2 * frameMs + v.vsync;
  if (!fresh) return false;
  if (p.mediaTime >= v.limit - 1e-6) return true;
  // Whole vsyncs from the reported frame's to the limit's (a tenth of one for the vsync's measure and rounding),
  // and from now to that: a whole number too (both are frame times), compared as one.
  const vsyncs = Math.floor(((v.limit - p.mediaTime) * msPerS) / v.vsync + 0.1);
  return p.expectedDisplayTime - v.now + vsyncs * v.vsync < (HANDOVER_VSYNCS.REPORTED + 0.5) * unit;
}

/**
 * How many vsyncs (at least 60 Hz's) before the earliest the limit's frame
 * could be on screen the bridge's still goes on screen of itself, the page
 * held up or not ({@link pictureDeadline}): a step of an opacity animation
 * the compositor runs reaches the screen 2 vsyncs on (measured: scheduled 2
 * vsyncs ahead, the picture went over on the limit's own vsync, nothing of
 * the element playing lost), and half a vsync more.
 */
export const SAFETY_VSYNCS = 2.5;

/**
 * When (ms, the animation frames' clock) the picture has to have gone over by
 * — whatever holds the page up — from the frame the element playing last
 * presented: the earliest the limit's frame could be on screen (whole vsyncs
 * on from that one, as {@link pictureDue} counts them), less
 * {@link SAFETY_VSYNCS}. The bridge's still goes on screen then on the
 * compositor's own clock (lib/pictureBridge.ts), so a page held up past the
 * handover (main-thread stalls of 37 ms and more showed frames past an end)
 * shows the still instead of what's past the end. Null without a fresh
 * report: the clock alone doesn't say when the screen gets there.
 */
export function pictureDeadline(v: HandoverView): number | null {
  if (!(v.limit < Infinity) || !(v.rate > 0)) return null;
  const msPerS = 1000 / v.rate;
  const frameMs = v.frame * msPerS;
  const p = v.presented;
  const fresh =
    p !== null && v.now - p.at <= frameMs + v.vsync + 1 && Math.abs(p.mediaTime - v.currentTime) * msPerS <= 2 * frameMs + v.vsync;
  if (!fresh) return null;
  const vsyncs = Math.floor(((v.limit - p.mediaTime) * msPerS) / v.vsync + 0.1);
  return p.expectedDisplayTime + vsyncs * v.vsync - SAFETY_VSYNCS * Math.max(v.vsync, MARGIN_VSYNC_MS);
}

/** The style properties the player sets on a media element, its picture on screen or off it. */
export interface PictureStyle {
  opacity: string;
  visibility: string;
  pointerEvents: string;
}

/**
 * How an element is styled with its picture on screen (`shown`) or off it.
 * Off, it's transparent once its picture has been on screen since its media
 * loaded (`drawn`), hidden before that; clicks go through it to the one on
 * screen.
 *
 * Chromium sends a video's frames to the compositor only while it counts the
 * video as drawn. A video that stops being drawn (`visibility: hidden`,
 * `display: none`, or covered by the other) sends none of the frames it's
 * seeked to, and 500 ms after its last change (its pause, say) an empty frame
 * replaces the one it had (VideoFrameSubmitter, to free the memory). When it's
 * drawn again it sends its frame, in a race with the page's own frame: lost,
 * the first refresh shows the frame it had before it was parked or, after
 * those 500 ms, nothing (the black behind it). A transparent video stays
 * counted as drawn, as it was when it went transparent, so the frame it's
 * parked on reaches the compositor as soon as it's decoded and is there the
 * first refresh it's shown.
 *
 * That holds only for a video that has been drawn. One that hasn't since its
 * media loaded has never been counted as drawn, and its first show
 * transparent loses the race nearly every time. Hidden, its first show waits:
 * the page's frame holds until the picture it newly shows has one.
 *
 * Measured, every composited frame captured (60 Hz, 30 fps), a standby shown
 * 0.1–3.4 s after its pause: hidden, the first frame was stale or black in 35
 * of 690 shows; covered, black in 13 of 100; transparent, none in 690. Shown
 * the first time since its media loaded: transparent, black in 80 of 100;
 * hidden, none in 100; hidden then transparent, as here, none in 60.
 */
export function pictureStyle(shown: boolean, drawn: boolean): PictureStyle {
  if (shown) return { opacity: "1", visibility: "visible", pointerEvents: "" };
  return { opacity: "0", visibility: drawn ? "visible" : "hidden", pointerEvents: "none" };
}

/**
 * Animation frames running an element's picture must have been on screen,
 * each with a frame to show (its data there, not seeking), to count as drawn
 * ({@link pictureStyle}): visible that long with a frame, the compositor has
 * had it. A presented-frame report says so sooner, but a paused element shown
 * presents none: a standby on screen a frame or two and off again (a played
 * stretch ending just past a cut, going back) stayed undrawn, and came up
 * hidden each time, racing (black in 2 of 50 shows, 29.97 fps).
 */
export const DRAWN_FRAMES = 3;

/** The count of frames on screen ({@link DRAWN_FRAMES}) after one more, `el` its element: on, while it has a frame to show. */
export function framesDrawing(onFor: number, el: { readyState: number; seeking: boolean } | null): number {
  // HAVE_CURRENT_DATA
  return el && el.readyState >= 2 && !el.seeking ? onFor + 1 : 0;
}

/**
 * Animation frames an element must have been off screen before it's seeked
 * to wait on what comes next: its style change reaches the screen 1–3
 * refreshes after the frame that makes it (measured), and seeked sooner, the
 * frame it's parked on showed there for a refresh — a frame from up to a
 * second and a half ahead, after a jump (seen on a ProMotion display, where a
 * seek beats more refreshes).
 */
export const HIDE_FRAMES = 4;

/**
 * Whether an element off screen for `framesOff` animation frames may be
 * seeked: long enough, or nothing of it to see (no `picture`: sound alone),
 * or what it's parked for is due `dueMs` from now, too soon to wait. With the
 * page showing, that's before the rest of the wait and the picture's
 * handover margin are over (vsyncs of `vsync` ms, at least
 * {@link MARGIN_VSYNC_MS}): waiting, it wouldn't be there in time, and the
 * frame past the end would show instead (a played stretch ending a frame past
 * a cut). Seeked now, the frame it's parked on could show a few refreshes
 * early, at worst.
 *
 * With the page hidden (`hiddenNeedMs`: how long the element needs to be
 * seeked there and started ahead, lib/preroll.ts `hiddenReparkMs`), it's
 * within that. A hidden page has no animation frames to count the wait off
 * screen, and when it's shown again Chromium draws the layer tree it last
 * had before its next frame: the element on screen there shows whatever
 * frame it holds by then (after 500 ms hidden every video's is dropped, and
 * sent again on return). One seeked on to what plays next showed that frame
 * of a later piece for the first 50–110 ms back (11 of 96 returns), a jump
 * the page made while hidden away from what it showed; and not seeked again
 * before its first show after the return (it waited on that jump already),
 * that show came up black for a refresh (the black frame at the first cut
 * after a return, 1.1 s on: 1 of 128 returns; none since in 144).
 */
export function mayRepark(
  framesOff: number,
  picture: boolean,
  dueMs = Infinity,
  vsync = DEFAULT_VSYNC_MS,
  hiddenNeedMs: number | null = null
): boolean {
  if (!picture || framesOff >= HIDE_FRAMES) return true;
  if (hiddenNeedMs !== null) return dueMs <= hiddenNeedMs;
  return dueMs <= (HIDE_FRAMES - framesOff + HANDOVER_VSYNCS.ROUGH) * Math.max(vsync, MARGIN_VSYNC_MS);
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
