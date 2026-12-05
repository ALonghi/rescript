"use client";

/**
 * The preview's two media elements (lib/previewPlayer.ts plays the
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
 *   down at that moment, and undoing that when the jump doesn't come; the
 *   edit's clock anchored on the wall clock, which jumps are timed to
 *   (lib/preroll.ts); never seeking an element whose picture may still be on
 *   screen — in a hidden page's last frame too, which Chromium draws again
 *   first when it's shown — and how long the standby's seeks take;
 * - the frames each element reports presenting (requestVideoFrameCallback),
 *   and whether its media's frames start off the picture's frame grid.
 */
import type { FrameRate } from "./exportArgs";
import { selectPictureRate } from "./pauseFrames";
import { BRIDGE_MAX_MS, DRAWN_FRAMES, framesDrawing, HIDE_FRAMES, mayRepark, offFrameGrid, pictureStyle, ROUGH_WINDOW, type PresentedFrame } from "./pictureHandover";
import {
  clockStart,
  driftSettledAt,
  HIDDEN_SEEK_POLL_MS,
  LEAD_SAMPLES,
  playsOnThrough,
  prerollLead,
  QUIET_VOLUME,
  SEEK_SAMPLES,
  type ClockReading,
  type DriftZero,
  type StartingClock,
} from "./preroll";
import { cancelShow, pictureBridge, setBridge, type PictureBridge } from "./pictureBridge";
import { frameSeekTime, sameRate, startable } from "./sequencePlayback";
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
interface Starting extends StartingClock {
  el: HTMLMediaElement;
  readings: ClockReading[];
  /** When (ms) it was last seen seeking since it was played (a seek with the play: the store's, onto where playback starts). */
  seekSeen?: number;
}

export interface PreviewElements {
  els: [HTMLMediaElement | null, HTMLMediaElement | null];
  active: Slot;
  /** What the standby element waits on: its slot and the media time. */
  parked: { slot: Slot; start: number } | null;
  /**
   * The element whose picture is on screen: the one showing the edit, or,
   * from a few vsyncs before the piece playing ends, the standby waiting on
   * what comes next (lib/pictureHandover.ts) — behind the bridge, while it's
   * up (`bridge.on`: a still of the export's frame over both, until that one
   * presents it; lib/pictureBridge.ts).
   */
  picture: Slot;
  bridge: PictureBridge;
  /**
   * When (ms) the bridge went up, and the frame the element behind it is to
   * present before its own picture goes up (null: the still's own).
   */
  bridgedAt: number;
  bridgeUntil: number | null;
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
   * The edit's clock anchored on the wall clock (lib/preroll.ts
   * `DriftZero`), once playback (re)started; and when (ms) the clock it
   * follows runs steadily enough to anchor it, the element it follows just
   * played.
   */
  zero: DriftZero | null;
  settledAt: number;
  /** When (ms) each element was last seeked to wait on what's next, until it's there; how long the latest such seeks took (ms). */
  seekFrom: [number | null, number | null];
  seeks: number[];
  /** When (ms) each element's latest seek was done. */
  seekedAt: [number | null, number | null];
  /** A jump started early: the element started for it, or slot null where nothing plays on and the element playing was only turned down. */
  early: EarlyStart | { slot: null } | null;
  /** A change of the preview's speed handed over to the standby (lib/respeed.ts): where, and the speed it plays on at. */
  respeed: { at: number; rate: number } | null;
  /**
   * While the page is hidden, the media time each element still on screen in
   * its last frame showed then (null: none, or the page shows): what it waits
   * on while nothing needs it (`pageHidden`).
   */
  stale: [number | null, number | null];
  /** The latest a hidden tab's next step should come (ms): an element waits there to be seeked for what's next, just in time (`park`). */
  wakeBy: number | null;
  /** The page shown again, the standby still on screen in its last frame (`pageShown`): for the next step only. */
  shownBack: Slot | null;
}

export function previewElements(): PreviewElements {
  return {
    els: [null, null],
    active: 0,
    parked: null,
    picture: 0,
    bridge: pictureBridge(),
    bridgedAt: 0,
    bridgeUntil: null,
    drawn: [false, false],
    onFor: [0, 0],
    offFor: [0, 0],
    presented: [[], []],
    offGrid: [null, null],
    ownPause: new WeakSet(),
    leads: [],
    starting: null,
    zero: null,
    settledAt: 0,
    seekFrom: [null, null],
    seeks: [],
    seekedAt: [null, null],
    early: null,
    respeed: null,
    stale: [null, null],
    wakeBy: null,
    shownBack: null,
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
  return p.leads.length ? prerollLead(p.leads) : null;
}

/**
 * The edit's clock changes hands at `at` (ms): it can be anchored once the
 * clock it now follows runs (`lead` ms off: lib/preroll.ts `driftSettledAt`).
 */
function followClock(p: PreviewElements, at: number, lead: number | null): void {
  p.settledAt = driftSettledAt(at, lead);
}

/** `el`'s start, while its clock is still to be read running (lib/preroll.ts `untilMedia`); null once it runs, or for another. */
export function startingOf(p: PreviewElements, el: HTMLMediaElement): StartingClock | null {
  return p.starting?.el === el ? p.starting : null;
}

/**
 * Read the clock of the element last played, at `now`: once it runs steadily,
 * how long it took to start goes into the lead. Played seeking (the store
 * seeks it onto where playback starts, inside the click: a stopped preview
 * waits on the export's frame, lib/stoppedFrame.ts), from when the seek's
 * done: given up on that, no lead was measured where playback started there,
 * and a run of pieces too short to measure one in stood still a whole lead
 * at every jump. Given up once the element pauses, or changes speed first.
 */
export function readClock(p: PreviewElements, now: number): void {
  const s = p.starting;
  if (!s) return;
  const el = s.el;
  if (el.paused || Math.abs(el.playbackRate - s.rate) > 1e-6 || !p.els.includes(el)) {
    p.starting = null;
    return;
  }
  if (el.seeking) {
    s.readings = [];
    s.from = el.currentTime;
    s.seekSeen = now;
    return;
  }
  if (s.seekSeen !== undefined) {
    // Started where its seek was done: its 'seeked' event's time — which comes after `seeking` goes false, so where
    // it isn't in yet, between the step that last saw it seeking and this one.
    const done = p.seekedAt[p.els.indexOf(el) as Slot];
    s.at = Math.max(s.at, done !== null && done >= s.seekSeen ? done : (s.seekSeen + now) / 2);
    s.seekSeen = undefined;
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
 * Anchor the edit's clock on the wall clock at `now`, the playhead at edited
 * second `edited` playing at speed `rate` — the speed it really plays at:
 * the element's own over its piece's, which a change of the preview's speed
 * comes to only at a handover (lib/respeed.ts) — if it isn't yet (or was at
 * another speed), once the element last played has settled.
 */
export function anchorClock(p: PreviewElements, now: number, edited: number, rate: number): void {
  if (now < p.settledAt || (p.zero && sameRate(p.zero.rate, rate))) return;
  p.zero = { wall: now, edited, rate };
}

/** The edit's anchor, where it's at speed `rate` (the speed playing); null where there's none, or it's another's. */
export function anchorAt(p: PreviewElements, rate: number): DriftZero | null {
  return p.zero && sameRate(p.zero.rate, rate) ? p.zero : null;
}

/** Anchor the edit's clock afresh: playback (re)started. */
export function resetAnchor(p: PreviewElements): void {
  p.zero = null;
}

/** How long (ms) before a jump to start the element that plays after it (lib/preroll.ts `prerollLead`). */
export function leadNow(p: PreviewElements): number {
  return prerollLead(p.leads);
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

/** Put `slot`'s picture on screen (the other's off, and the bridge's). */
export function showPicture(p: PreviewElements, slot: Slot): void {
  p.picture = slot;
  styleShown(p, slot, true);
  styleShown(p, other(slot), false);
  setBridge(p.bridge, false);
  p.bridgeUntil = null;
}

/**
 * Put the bridge on screen (lib/pictureBridge.ts) over `slot`'s picture, the
 * other's off; the bridge comes down once `slot`'s element presents frame
 * `until` (null: the bridge's own; lib/standbyPicture.ts `revealBridge`).
 * That element stays on screen under it, covered: a transparent video that
 * plays presents no frames in Chromium (none reported, either), so the
 * bridge waited out its cap or the next handover over the element taking
 * over — its first frame frozen 85–270 ms at a cut (29.97 fps).
 */
export function showBridge(p: PreviewElements, slot: Slot, now: number, until: number | null = null): void {
  p.picture = slot;
  styleShown(p, slot, true);
  styleShown(p, other(slot), false);
  setBridge(p.bridge, true);
  p.bridgedAt = now;
  p.bridgeUntil = until;
}

/** Style a newly attached element: its picture on screen if it's the one whose picture is (under the bridge too), else off. */
export function styleAttached(p: PreviewElements, slot: Slot): void {
  styleShown(p, slot, slot === p.picture);
}

/** Whether `el` reports the frames it presents (requestVideoFrameCallback: a video element, where the browser has it). */
export function reportsFrames(el: HTMLMediaElement | null): el is HTMLVideoElement {
  return el instanceof HTMLVideoElement && typeof el.requestVideoFrameCallback === "function";
}

/**
 * An animation frame: the element whose picture is on screen counts as drawn
 * once on screen `DRAWN_FRAMES` of them running with a frame to show
 * (lib/pictureHandover.ts `framesDrawing`), or sooner, presenting one
 * (`watchElement`); the other's time off screen goes on.
 */
export function countOnScreen(p: PreviewElements): void {
  // Behind the bridge, neither picture is on screen.
  if (p.bridge.on) {
    p.onFor = [0, 0];
    p.offFor[0]++;
    p.offFor[1]++;
    return;
  }
  const slot = p.picture;
  p.onFor[other(slot)] = 0;
  p.onFor[slot] = framesDrawing(p.onFor[slot], p.els[slot]);
  p.offFor[slot] = 0;
  p.offFor[other(slot)]++;
  if (!p.drawn[slot] && p.onFor[slot] >= DRAWN_FRAMES) p.drawn[slot] = true;
}

/** `slot`'s element has new media (or is new): its picture hasn't been on screen yet (nor the frame it showed there). */
export function resetDrawn(p: PreviewElements, slot: Slot): void {
  p.drawn[slot] = false;
  p.onFor[slot] = 0;
  p.stale[slot] = null;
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
  // Behind the bridge, its picture comes up once it presents the bridge's frame (lib/standbyPicture.ts `revealBridge`).
  if (!(p.bridge.on && p.picture === slot)) showPicture(p, slot);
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
 * too soon to wait (`vsync` ms apart). With the page hidden, one still on
 * screen in its last frame (`pageHidden`) is seeked only once it's due
 * within `hiddenNeedMs` (lib/preroll.ts `hiddenReparkMs`), the tab's next
 * step asked for then; till then it waits on the frame it showed there. A
 * hidden tab seeking one that soon steps again shortly
 * (`HIDDEN_SEEK_POLL_MS`), to put its early start on the timer once it's
 * there.
 */
export function park(p: PreviewElements, start: number, dueMs = Infinity, vsync?: number, hiddenNeedMs = 0): void {
  p.wakeBy = null;
  const slot = other(p.active);
  const standby = p.els[slot];
  if (!standby) return;
  const visible = document.visibilityState === "visible";
  const soon = !visible && dueMs <= hiddenNeedMs;
  if (waitsAt(p, slot, start)) {
    if (soon && standby.seeking) p.wakeBy = performance.now() + HIDDEN_SEEK_POLL_MS;
    return;
  }
  // A jump started early for where it waited no longer comes.
  if (p.early?.slot === slot) cancelEarly(p);
  // The element showing the edit's picture goes back up first.
  if (p.picture === slot) showPicture(p, p.active);
  if (!mayRepark(p.offFor[slot], standby instanceof HTMLVideoElement, dueMs, vsync, visible ? null : hiddenNeedMs)) {
    if (visible) return;
    holdStale(p, slot);
    if (Number.isFinite(dueMs)) p.wakeBy = performance.now() + dueMs - hiddenNeedMs;
    return;
  }
  // A still of where it waited, scheduled to go on screen (lib/pictureBridge.ts), is no longer what comes.
  cancelShow(p.bridge);
  pauseOwn(p, standby);
  standby.currentTime = frameSeekTime(start);
  p.parked = { slot, start };
  p.seekFrom[slot] = performance.now();
  if (soon) p.wakeBy = performance.now() + HIDDEN_SEEK_POLL_MS;
}

/**
 * The page went hidden: each video element whose picture may still be on
 * screen in its last frame (on screen within the last few animation frames,
 * lib/pictureHandover.ts `HIDE_FRAMES`) keeps the frame it shows now while
 * nothing needs it (`park`). Shown again, Chromium draws that frame of the
 * page first, with whatever frame the element holds by then.
 */
export function pageHidden(p: PreviewElements): void {
  for (const slot of [0, 1] as const) {
    const el = p.els[slot];
    p.stale[slot] = el instanceof HTMLVideoElement && p.offFor[slot] < HIDE_FRAMES ? el.currentTime : null;
  }
}

/**
 * Hidden: `slot`'s element, still on screen in the page's last frame, back on
 * the frame it showed there while nothing needs it. Played on since (it took
 * a jump over, then handed over again), the first frame on return was one of
 * a piece the page played while hidden.
 */
function holdStale(p: PreviewElements, slot: Slot): void {
  const at = p.stale[slot];
  const el = p.els[slot];
  if (at === null || !el || slot === p.active) return;
  if (p.parked?.slot === slot) p.parked = null;
  if (el.paused && Math.abs(el.currentTime - at) < AT_FRAME_S) return;
  pauseOwn(p, el);
  el.currentTime = frameSeekTime(at);
}

/**
 * The page shows again: Chromium draws its last frame first, for a moment,
 * with the frame each element holds now. The standby, if it's still on
 * screen there, is noted for the next step (`shownBack`): waiting on what
 * plays next (seeked only as that came due, `park`), its picture stays up
 * (lib/standbyPicture.ts `earlyPicture`) — not what plays next, then the
 * frame playing, then that again at the jump.
 */
export function pageShown(p: PreviewElements): void {
  const slot = other(p.active);
  p.shownBack = p.stale[slot] !== null ? slot : null;
  p.stale = [null, null];
}

/**
 * How soon (ms from `now`, Infinity: no sooner than it would) a hidden tab
 * should step for the standby, asked for by the last `park`: seeking just in
 * time to wait on what's next, or to be seeked for it. Asked once: a step
 * that no longer parks it (playback stopped) asks for nothing.
 */
export function standbyWakeMs(p: PreviewElements, now: number): number {
  const by = p.wakeBy;
  p.wakeBy = null;
  return by === null ? Infinity : by - now;
}

/**
 * The standby in `slot` takes over playback (waiting on where it's due, or
 * started early for it), at playback rate `rate` — unless it's playing
 * already at another (started early before the preview's speed changed):
 * that stays, and is handed over again (lib/respeed.ts), never changed on it.
 */
export function takeOver(p: PreviewElements, slot: Slot, rate: number): void {
  const standby = p.els[slot];
  const was = shown(p);
  if (!standby) return;
  const early = p.early?.slot === slot;
  if (standby.paused) standby.playbackRate = rate;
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
  // Holding the frame, played on from it already.
  if (goesOn && early.slot === p.active) {
    showPicture(p, p.active);
    return;
  }
  pauseOwn(p, showing);
  const seek = Math.abs(showing.currentTime - at) > AT_FRAME_S;
  // A frame held over it (no standby was ready: lib/standbyPicture.ts `holdLate`) stays up while it's seeked back
  // from past its end onto that frame (`showActive`): taken down now, the frame past the end showed till it got there.
  if (!(seek && p.bridge.on && p.picture === p.active)) showPicture(p, p.active);
  if (seek) showing.currentTime = frameSeekTime(at);
}

/**
 * The picture back on the element showing the edit, `now` (ms) — unless the
 * bridge is up over it while it seeks onto the frame it holds (a frame held
 * over a late handover: lib/standbyPicture.ts `holdLate`; `holdOn`): that
 * comes down once it's there, or {@link BRIDGE_MAX_MS} after it went up.
 */
export function showActive(p: PreviewElements, now: number): void {
  const el = shown(p);
  if (p.bridge.on && p.picture === p.active && el?.seeking && now - p.bridgedAt <= BRIDGE_MAX_MS) return;
  showPicture(p, p.active);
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
 * paused and parked afresh (it played on from where it waited). A speed
 * change's handover under way (lib/respeed.ts) is dropped with it.
 */
export function cancelEarly(p: PreviewElements): void {
  const early = p.early;
  const playing = shown(p);
  p.respeed = null;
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
 * Watch `el`, `slot`'s element from now on, for as long as it is: how long
 * its seeks to wait on what's next take, and its latest presented frames,
 * where the browser reports them (requestVideoFrameCallback: a video
 * element, not sound alone, nor a window that draws nothing) — one presented
 * while it's the picture on screen counts it as drawn, one off the picture's
 * frame grid marks its media as off it.
 */
export function watchElement(p: PreviewElements, slot: Slot, el: HTMLMediaElement): void {
  p.presented[slot] = [];
  p.offGrid[slot] = null;
  p.seekFrom[slot] = null;
  p.seekedAt[slot] = null;
  // How long a seek to wait on what's next takes (lib/preroll.ts `reparkMs`).
  el.addEventListener("seeked", (e) => {
    if (p.els[slot] === el) p.seekedAt[slot] = e.timeStamp;
    const from = p.seekFrom[slot];
    if (p.els[slot] !== el || from === null || el.seeking) return;
    p.seekFrom[slot] = null;
    p.seeks.push(Math.max(0, e.timeStamp - from));
    if (p.seeks.length > SEEK_SAMPLES) p.seeks.shift();
  });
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
