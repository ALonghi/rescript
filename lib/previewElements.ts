"use client";

/**
 * The preview's two media elements (hooks/useSequencePlayer.ts plays the
 * edit through them). Hides:
 * - which one shows the edit (the active one: the store's `videoEl`) and
 *   whose picture is on screen, and how the other's is kept off it
 *   (lib/pictureHandover.ts `pictureStyle`: transparent once its picture has
 *   been on screen since its media loaded, hidden before), counting when a
 *   picture has been on screen from the frames it presents;
 * - what the other one waits on (the standby, parked: seeked there, paused),
 *   and handing playback over to it, or a held frame;
 * - the pauses the player makes itself, so their events are ignored, and the
 *   plays, after which each element's clock is read until it runs: how long
 *   it took to start (its lead);
 * - starting the standby early for a jump, with the element playing turned
 *   down at that moment, by the measured lead plus the edit's measured drift
 *   off the wall clock (lib/preroll.ts), and undoing that when the jump
 *   doesn't come; and never seeking an element whose picture may still be on
 *   screen;
 * - the frames each element reports presenting (requestVideoFrameCallback),
 *   and whether its media's frames start off the picture's frame grid.
 */
import type { FrameRate } from "./exportArgs";
import { selectPictureRate } from "./pauseFrames";
import { DRAWN_FRAMES, framesDrawing, mayRepark, offFrameGrid, pictureStyle, ROUGH_WINDOW, type PresentedFrame } from "./pictureHandover";
import {
  clockStart,
  DRIFT_SAMPLES,
  driftSettledAt,
  editDrift,
  LEAD_SAMPLES,
  playsOnThrough,
  prerollLead,
  QUIET_VOLUME,
  type ClockReading,
  type DriftZero,
} from "./preroll";
import { frameSeekTime, startable } from "./sequencePlayback";
import { useEditorStore } from "./store";

export type Slot = 0 | 1;

export const other = (slot: Slot): Slot => (slot === 0 ? 1 : 0);

/** Media seen presenting frames off the grid of `rate` (lib/pictureHandover.ts `offFrameGrid`). */
interface OffGrid {
  src: string;
  rate: FrameRate;
}

/** An element started early for a jump: the standby, or the active one itself after a pause, and the media time it plays on from. */
export interface EarlyStart {
  slot: Slot;
  from: number;
}

/** An element just played by the player, its clock still to be read: from where, when, at what speed. */
interface Starting {
  el: HTMLMediaElement;
  at: number;
  from: number;
  rate: number;
  readings: ClockReading[];
}

export interface PreviewElements {
  els: [HTMLMediaElement | null, HTMLMediaElement | null];
  active: Slot;
  /** What the standby element waits on: its slot and the media time. */
  parked: { slot: Slot; start: number } | null;
  /**
   * The element whose picture is on screen: the one showing the edit, or,
   * from a few vsyncs before the piece playing ends, the standby waiting on
   * what comes next (lib/pictureHandover.ts).
   */
  picture: Slot;
  /**
   * Whether each element's picture has been on screen since its media loaded
   * (a frame it presented while on screen; without reports, animation frames
   * on screen): off screen, it's transparent then, hidden before. `onFor`:
   * animation frames on screen so far.
   */
  drawn: [boolean, boolean];
  onFor: [number, number];
  /** Animation frames each element's picture has been off screen: it's seeked to wait on what's next only after a few. */
  offFor: [number, number];
  /** Each element's latest presented frames, oldest first, where the browser reports them (requestVideoFrameCallback). */
  presented: [PresentedFrame[], PresentedFrame[]];
  /**
   * The media each element was seen presenting a frame off the picture's
   * frame grid (`offFrameGrid`), and that grid: its frames start anywhere.
   * Only for that grid: the rate is a fallback until the media's is read.
   */
  offGrid: [OffGrid | null, OffGrid | null];
  /** Pauses the player made itself, so their events are ignored. */
  ownPause: WeakSet<HTMLMediaElement>;
  /** The latest leads (ms from a play() to the element's clock running). */
  leads: number[];
  starting: Starting | null;
  /**
   * The edit's clock against the wall clock (lib/preroll.ts `editDrift`):
   * where it was read from, the readings (ms behind) since it last changed
   * hands, and when the clock it follows runs steadily enough to read it
   * again (ms).
   */
  zero: DriftZero | null;
  drifts: number[];
  settledAt: number;
  /** A jump started early: the element started for it, or slot null where nothing plays on and the element playing was only turned down. */
  early: EarlyStart | { slot: null } | null;
}

export function previewElements(): PreviewElements {
  return {
    els: [null, null],
    active: 0,
    parked: null,
    picture: 0,
    drawn: [false, false],
    onFor: [0, 0],
    offFor: [0, 0],
    presented: [[], []],
    offGrid: [null, null],
    ownPause: new WeakSet(),
    leads: [],
    starting: null,
    zero: null,
    drifts: [],
    settledAt: 0,
    early: null,
  };
}

/** Whether `el`'s media was seen presenting frames off `grid`. */
export function seenOffGrid(p: PreviewElements, el: HTMLMediaElement, grid: FrameRate): boolean {
  return p.offGrid.some((o) => o !== null && o.src === el.currentSrc && o.rate.num === grid.num && o.rate.den === grid.den);
}

/**
 * The element showing the edit. Read where it's used, never kept: a jump
 * hands playback to the other element partway through a tick.
 */
export function shown(p: PreviewElements): HTMLMediaElement | null {
  return p.els[p.active];
}

/** Elements turned down for a jump (lib/preroll.ts `QUIET_VOLUME`), and the volume each had. */
const quieted = new WeakMap<HTMLMediaElement, number>();

/** Turn `el` down for a jump, keeping its volume to give back. */
function quiet(el: HTMLMediaElement): void {
  if (quieted.has(el)) return;
  quieted.set(el, el.volume);
  el.volume = QUIET_VOLUME;
}

/** Give `el` back the volume it had before a jump turned it down. */
export function unquiet(el: HTMLMediaElement): void {
  const volume = quieted.get(el);
  if (volume === undefined) return;
  quieted.delete(el);
  el.volume = volume;
}

export function pauseOwn(p: PreviewElements, el: HTMLMediaElement): void {
  if (el.paused) return;
  p.ownPause.add(el);
  el.pause();
}

/**
 * Play `el` if it's paused and not at its media's end (lib/sequencePlayback.ts
 * `startable`: played there, it starts over from 0:00), at its own volume (a
 * jump started early turned down the element it left), and read its clock
 * from then on until it runs. A play the browser refuses (no user gesture,
 * no media) stops playback; one cut short by a pause doesn't: whoever paused
 * it decides that (the player itself, or the viewer through `onPause`).
 */
export function play(p: PreviewElements, el: HTMLMediaElement): void {
  if (!startable(el)) return;
  unquiet(el);
  const now = performance.now();
  p.starting = { el, at: now, from: el.currentTime, rate: el.playbackRate, readings: [] };
  // The one the edit follows (not one started early for a jump to come): its clock changes hands.
  if (el === shown(p)) followClock(p, now, measuredLead(p));
  void el.play().catch((err: unknown) => {
    if ((err as { name?: unknown } | null)?.name === "AbortError") return;
    useEditorStore.getState().setPlaying(false);
  });
}

/**
 * A play the player didn't make (the store plays the element inside the
 * click or key press that starts playback), seen from its `play` event at
 * `at` (ms): its clock is read from then on, as after the player's own.
 */
export function playedElsewhere(p: PreviewElements, el: HTMLMediaElement, at: number): void {
  if (p.starting?.el === el) return;
  p.starting = { el, at, from: el.currentTime, rate: el.playbackRate, readings: [] };
  followClock(p, at, measuredLead(p));
}

/** The median lead measured (ms), null before any. */
function measuredLead(p: PreviewElements): number | null {
  return p.leads.length ? prerollLead(p.leads, []) : null;
}

/**
 * The edit's clock changes hands at `at` (ms): its drift is read afresh, the
 * last jump's error in it, once the clock it now follows runs (`lead` ms
 * off: lib/preroll.ts `driftSettledAt`).
 */
function followClock(p: PreviewElements, at: number, lead: number | null): void {
  p.settledAt = driftSettledAt(at, lead);
  p.drifts = [];
}

/**
 * Read the clock of the element last played, at `now`: once it runs steadily,
 * how long it took to start goes into the lead. Given up once the element
 * pauses, seeks or changes speed first.
 */
export function readClock(p: PreviewElements, now: number): void {
  const s = p.starting;
  if (!s) return;
  const el = s.el;
  if (el.paused || el.seeking || Math.abs(el.playbackRate - s.rate) > 1e-6 || !p.els.includes(el)) {
    p.starting = null;
    return;
  }
  s.readings.push({ at: now, t: el.currentTime });
  const start = clockStart(s.readings, s.from, s.rate);
  if (start === null) return;
  p.starting = null;
  const lead = start - s.at;
  // A stall from elsewhere (a seek, a hidden tab) isn't a lead. A clock through Web Audio moves as if it had started
  // a little before its play (the graph fills up in a burst): that counts, a lead below 0 (lib/preroll.ts).
  if (lead < -50 || lead > 400) return;
  p.leads.push(lead);
  if (p.leads.length > LEAD_SAMPLES) p.leads.shift();
}

/**
 * Read the edit's drift off the wall clock at `now`, the playhead at edited
 * second `edited` playing at speed `rate` — once an element last played has
 * settled; read from here on when there's nothing to read it against yet, or
 * the speed changed.
 */
export function readDrift(p: PreviewElements, now: number, edited: number, rate: number): void {
  if (now < p.settledAt) return;
  if (!p.zero || p.zero.rate !== rate) {
    p.zero = { wall: now, edited, rate };
    p.drifts = [];
    return;
  }
  p.drifts.push(editDrift(p.zero, now, edited));
  if (p.drifts.length > DRIFT_SAMPLES) p.drifts.shift();
}

/** Read the edit's drift afresh: playback (re)started, or a jump went without starting early (its stall isn't made up). */
export function resetDrift(p: PreviewElements): void {
  p.zero = null;
  p.drifts = [];
}

/** How long (ms) before a jump to start the element that plays after it (lib/preroll.ts `prerollLead`). */
export function leadNow(p: PreviewElements): number {
  return prerollLead(p.leads, p.drifts);
}

/** Style `slot`'s element with its picture on screen or off it (lib/pictureHandover.ts `pictureStyle`). */
function styleShown(p: PreviewElements, slot: Slot, on: boolean): void {
  const el = p.els[slot];
  if (!el) return;
  const want = pictureStyle(on, p.drawn[slot]);
  const style = el.style;
  if (style.opacity !== want.opacity) style.opacity = want.opacity;
  if (style.visibility !== want.visibility) style.visibility = want.visibility;
  if (style.pointerEvents !== want.pointerEvents) style.pointerEvents = want.pointerEvents;
}

/** Put `slot`'s picture on screen (the other's off). */
export function showPicture(p: PreviewElements, slot: Slot): void {
  p.picture = slot;
  styleShown(p, slot, true);
  styleShown(p, other(slot), false);
}

/** Style a newly attached element: its picture on screen if it's the one whose picture is, else off. */
export function styleAttached(p: PreviewElements, slot: Slot): void {
  styleShown(p, slot, slot === p.picture);
}

/** Whether `el` reports the frames it presents (requestVideoFrameCallback: a video element, where the browser has it). */
function reportsFrames(el: HTMLMediaElement | null): el is HTMLVideoElement {
  return el instanceof HTMLVideoElement && typeof el.requestVideoFrameCallback === "function";
}

/**
 * An animation frame: the element whose picture is on screen counts as drawn
 * once on screen `DRAWN_FRAMES` of them running with a frame to show
 * (lib/pictureHandover.ts `framesDrawing`), or sooner, presenting one
 * (`watchFrames`); the other's time off screen goes on.
 */
export function countOnScreen(p: PreviewElements): void {
  const slot = p.picture;
  p.onFor[other(slot)] = 0;
  p.onFor[slot] = framesDrawing(p.onFor[slot], p.els[slot]);
  p.offFor[slot] = 0;
  p.offFor[other(slot)]++;
  if (!p.drawn[slot] && p.onFor[slot] >= DRAWN_FRAMES) p.drawn[slot] = true;
}

/** `slot`'s element has new media (or is new): its picture hasn't been on screen yet. */
export function resetDrawn(p: PreviewElements, slot: Slot): void {
  p.drawn[slot] = false;
  p.onFor[slot] = 0;
  if (p.picture !== slot) styleShown(p, slot, false);
}

/**
 * Show `slot`'s element and make it the store's, at its own volume (turned
 * down the last time it was left for a jump: whatever plays it next, the
 * store included, plays it heard). Not through `setVideoEl`, which sets the
 * element to the preview's speed: one taking over may have been playing since
 * a jump was started early, at the piece's own speed.
 */
export function activate(p: PreviewElements, slot: Slot): void {
  p.active = slot;
  showPicture(p, slot);
  const el = p.els[slot];
  if (!el) return;
  unquiet(el);
  if (useEditorStore.getState().videoEl !== el) useEditorStore.setState({ videoEl: el });
}

/** Whether the element in `slot` was seeked to media time `start` to wait there. */
export function waitsAt(p: PreviewElements, slot: Slot, start: number): boolean {
  return p.parked !== null && p.parked.slot === slot && Math.abs(p.parked.start - start) < 1e-3;
}

/** The standby's slot when it waits on media time `start`, its frame there to show; else null. */
export function readyAt(p: PreviewElements, start: number): Slot | null {
  const slot = other(p.active);
  const standby = p.els[slot];
  return standby && waitsAt(p, slot, start) && standby.readyState >= 2 && !standby.seeking ? slot : null;
}

/**
 * Park the standby on media time `start` (unless it waits there already),
 * never seeking a picture that may still be on screen: its picture goes off
 * first, and it's seeked once that has reached the screen (a later tick:
 * lib/pictureHandover.ts `mayRepark`), unless it's due `dueMs` from now,
 * too soon to wait (`vsync` ms apart).
 */
export function park(p: PreviewElements, start: number, dueMs = Infinity, vsync?: number): void {
  const slot = other(p.active);
  const standby = p.els[slot];
  if (!standby || waitsAt(p, slot, start)) return;
  // A jump started early for where it waited no longer comes.
  if (p.early?.slot === slot) cancelEarly(p);
  // The element showing the edit's picture goes back up first.
  if (p.picture === slot) showPicture(p, p.active);
  if (!mayRepark(p.offFor[slot], document.visibilityState === "visible", standby instanceof HTMLVideoElement, dueMs, vsync)) return;
  pauseOwn(p, standby);
  standby.currentTime = frameSeekTime(start);
  p.parked = { slot, start };
}

/** The standby in `slot` takes over playback (waiting on where it's due, or started early for it), at playback rate `rate`. */
export function takeOver(p: PreviewElements, slot: Slot, rate: number): void {
  const standby = p.els[slot];
  const was = shown(p);
  if (!standby) return;
  const early = p.early?.slot === slot;
  // Not started early: whatever it stalls isn't made up for.
  if (!early) resetDrift(p);
  standby.playbackRate = rate;
  play(p, standby);
  if (was) pauseOwn(p, was);
  p.parked = null;
  p.early = null;
  activate(p, slot);
  // Started early, its clock starts about now; else once its lead has gone by.
  followClock(p, performance.now(), early ? 0 : measuredLead(p));
}

/** An element this close to where a pause has it wait is on that frame already: a seek's rounding, either way. */
export const AT_FRAME_S = 0.002;

/**
 * Show the frame at media time `at`, paused (a pause's, the edit's last, the
 * place a played stretch goes back to): on the standby element when it waits
 * there, ready — it takes over, with nothing to seek — else on the one
 * showing, seeked there. What was started early for the media after a run of
 * pauses plays on through the run (lib/preroll.ts `playsOnThrough`).
 */
export function holdOn(p: PreviewElements, at: number): void {
  const slot = readyAt(p, at);
  const showing = shown(p);
  if (slot !== null) {
    if (showing) pauseOwn(p, showing);
    p.parked = null;
    p.early = null;
    activate(p, slot);
    return;
  }
  const early = p.early;
  const goesOn = early !== null && early.slot !== null && playsOnThrough(early.slot === p.active, early.from, at);
  if (!goesOn) cancelEarly(p);
  if (!showing) return;
  showPicture(p, p.active);
  // Holding the frame, played on from it already.
  if (goesOn && early.slot === p.active) return;
  pauseOwn(p, showing);
  if (Math.abs(showing.currentTime - at) > AT_FRAME_S) showing.currentTime = frameSeekTime(at);
}

/**
 * A jump started early (lib/preroll.ts): the element playing turned down, and the
 * one `on` names (the standby waiting on what plays next, or the active one
 * itself, holding a pause's frame where the media goes on from it) played at
 * `rate`. With none, nothing plays on: the element playing is only turned
 * down.
 */
export function startEarly(p: PreviewElements, on: EarlyStart | null, rate: number): void {
  const playing = shown(p);
  if (on?.slot !== p.active && playing && !playing.paused) quiet(playing);
  p.early = on ?? { slot: null };
  if (!on) return;
  const el = p.els[on.slot];
  if (!el) return;
  el.playbackRate = rate;
  play(p, el);
}

/**
 * The jump started early doesn't come (playback stopped, moved, or went
 * elsewhere): the element playing heard again, and one started for the jump
 * paused and parked afresh (it played on from where it waited).
 */
export function cancelEarly(p: PreviewElements): void {
  const early = p.early;
  const playing = shown(p);
  if (playing) unquiet(playing);
  if (!early) return;
  p.early = null;
  if (early.slot === null) return;
  const el = p.els[early.slot];
  if (!el) return;
  pauseOwn(p, el);
  if (early.slot !== p.active && p.parked?.slot === early.slot) p.parked = null;
}

/**
 * Keep `slot`'s latest presented frames, for as long as `el` is that slot's
 * element, where the browser reports them (requestVideoFrameCallback: a
 * video element, not sound alone, nor a window that draws nothing); one
 * presented while it's the picture on screen counts it as drawn, one off the
 * picture's frame grid marks its media as off it.
 */
export function watchFrames(p: PreviewElements, slot: Slot, el: HTMLMediaElement): void {
  p.presented[slot] = [];
  p.offGrid[slot] = null;
  if (!reportsFrames(el)) return;
  const onFrame = (now: number, meta: VideoFrameCallbackMetadata) => {
    if (p.els[slot] !== el) return;
    if (p.picture === slot) p.drawn[slot] = true;
    const grid = selectPictureRate(useEditorStore.getState());
    if (grid && el.currentSrc && offFrameGrid(meta.mediaTime, grid)) p.offGrid[slot] = { src: el.currentSrc, rate: grid };
    const reports = p.presented[slot];
    reports.push({ mediaTime: meta.mediaTime, expectedDisplayTime: meta.expectedDisplayTime, at: now });
    if (reports.length > ROUGH_WINDOW) reports.shift();
    el.requestVideoFrameCallback(onFrame);
  };
  el.requestVideoFrameCallback(onFrame);
}
