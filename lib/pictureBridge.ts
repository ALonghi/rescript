"use client";

/**
 * The bridge: a still of the frame the export starts a piece on, put on
 * screen in place of the standby's picture where the frame the standby waits
 * on isn't one the export shows (lib/pictureHandover.ts `bridgeFrame`), until
 * the standby, playing, presents that frame itself.
 *
 * A piece's sound starts at its exact in point, and the standby waits on
 * that, so its picture is the frame the in point is in. Where the in point is
 * past that frame's middle, the export doesn't show that frame — its first is
 * the next — and neither element has a frame of its own to show in between:
 * the one playing up to the cut is past its export's last frame, the standby
 * not yet on its first (a cut at 2.505 to 2.7566 at 30 fps: the export goes
 * 74 to 83; the standby waits on 82, which showed for ~60 ms).
 *
 * The still is drawn ahead of time from a third element that never shows: a
 * video element kept off the page, seeked to the frame (a seek it has to
 * itself, so the standby's own isn't held up), on a canvas above both videos
 * (components/MediaPreview.tsx). Where the standby's own frame is the one to
 * show, the still is that, drawn from the standby as it waits.
 *
 * The still also goes on screen of itself, should the page be held up as
 * the picture is due to go over: an opacity step on the canvas, scheduled
 * ahead on the compositor's clock, which runs whatever holds the page up
 * (lib/pictureHandover.ts `pictureDeadline`). Only that way round: a video
 * shown that way came up black where it had been covered, and one raised
 * over the other to be shown came up black, its layer made anew.
 *
 * Hides: that element and its seeks, which frame the canvas holds or is
 * getting, the canvas's style and its scheduled show.
 */

/** The bridge's state: its canvas (null until the page gives it one), the element the stills come from, and their frames. */
export interface PictureBridge {
  canvas: HTMLCanvasElement | null;
  snap: HTMLVideoElement | null;
  /** The frame the canvas holds, of which media, at which rate; and the one being fetched. */
  held: BridgeFrame | null;
  wanted: BridgeFrame | null;
  /** On screen: the canvas over both videos. */
  on: boolean;
  /** Its show scheduled on the compositor: when (ms), for which element's picture, and the animation that does it. */
  scheduled: { at: number; slot: 0 | 1; anim: Animation } | null;
}

/** A source frame of the media at `src`, numbered at the grid's rate (`num`/`den` frames a second). */
export interface BridgeFrame {
  src: string;
  frame: number;
  num: number;
  den: number;
}

export function pictureBridge(): PictureBridge {
  return { canvas: null, snap: null, held: null, wanted: null, on: false, scheduled: null };
}

const same = (a: BridgeFrame | null, b: BridgeFrame | null) =>
  !!a && !!b && a.src === b.src && a.frame === b.frame && a.num === b.num && a.den === b.den;

/** Style the canvas on screen (over both videos) or off it. */
function styleCanvas(b: PictureBridge): void {
  const c = b.canvas;
  if (!c) return;
  const opacity = b.on ? "1" : "0";
  if (c.style.opacity !== opacity) c.style.opacity = opacity;
}

/** The page's canvas for the bridge (null: gone): off screen, holding nothing yet. */
export function attachBridgeCanvas(b: PictureBridge, canvas: HTMLCanvasElement | null): void {
  cancelShow(b);
  b.canvas = canvas;
  b.held = null;
  b.on = false;
  styleCanvas(b);
}

/** Drop the still's show scheduled on the compositor. */
export function cancelShow(b: PictureBridge): void {
  b.scheduled?.anim.cancel();
  b.scheduled = null;
}

/**
 * How long (ms) the still stays on screen of itself (`scheduleShow`), the
 * page held up; then transparent again, until the page says otherwise.
 *
 * Not held on screen past that: the compositor holds a finished animation's
 * last value until the page takes the animation off (Chromium's
 * KeyframeModel `EnsureFillsWhenFinished`), which a hidden page can't do —
 * and shown again, it's drawn first as it last was, animations run on to the
 * time it's shown. Ending on screen, the still scheduled for the cut that was
 * coming when the page went hidden showed over everything on return, seconds
 * later (5 of 48 returns; none in 48 since, ending transparent).
 */
export const SHOW_HOLD_MS = 1000;

/**
 * The still's show, as keyframes: transparent at both ends, on screen in
 * between (from a tenth of a millisecond in, to as much before the end).
 * Transparent at its start too, it shows nothing before its time however
 * that's filled: ending transparent but starting on screen, filled none, it
 * was on screen from when it was scheduled (28 of 30 switches, 270 ms early).
 */
const SHOW_KEYFRAMES: Keyframe[] = [
  { opacity: 0, offset: 0 },
  { opacity: 1, offset: 1e-4 },
  { opacity: 1, offset: 1 - 1e-4 },
  { opacity: 0, offset: 1 },
];

/**
 * Have the still go on screen at `at` (ms, the animation frames' clock) for
 * `slot`'s picture, on the compositor's clock: an opacity animation scheduled
 * there, on screen for {@link SHOW_HOLD_MS}, transparent before and after
 * ({@link SHOW_KEYFRAMES}), kept (or moved) as `at` is worked out afresh.
 * Where the canvas has no `animate`, nothing: the page's own switch is all
 * there is.
 */
export function scheduleShow(b: PictureBridge, at: number, slot: 0 | 1): void {
  const canvas = b.canvas;
  if (!canvas || b.on || !b.held || typeof canvas.animate !== "function") return;
  const s = b.scheduled;
  if (s && s.slot === slot) {
    if (Math.abs((Number(s.anim.startTime) || 0) - at) > 1) s.anim.startTime = at;
    s.at = at;
    return;
  }
  cancelShow(b);
  const anim = canvas.animate(SHOW_KEYFRAMES, { duration: SHOW_HOLD_MS, fill: "none" });
  anim.startTime = at;
  b.scheduled = { at, slot, anim };
}

/** The still's scheduled show, once its time has come at `now`: for which element's picture, and when it came; else null. */
export function shownByItself(b: PictureBridge, now: number): { slot: 0 | 1; at: number } | null {
  const s = b.scheduled;
  return s && now >= s.at ? { slot: s.slot, at: s.at } : null;
}

/** Drop the element the stills come from (the media changed, or the player is gone). */
export function releaseBridge(b: PictureBridge): void {
  const snap = b.snap;
  b.snap = null;
  b.held = null;
  b.wanted = null;
  cancelShow(b);
  if (!snap) return;
  snap.removeAttribute("src");
  snap.load();
}

/** The media time the still element is seeked to for `frame`: its middle. */
function frameTime(f: BridgeFrame): number {
  return ((2 * f.frame + 1) * f.den) / (2 * f.num);
}

/** Draw the frame the still element is on into the canvas, if it's the one wanted (there now) and the canvas isn't on screen. */
function draw(b: PictureBridge, snap: HTMLVideoElement): void {
  const want = b.wanted;
  const canvas = b.canvas;
  if (snap !== b.snap || !want || !canvas || b.on || snap.seeking || snap.readyState < 2) return;
  if (Math.abs(snap.currentTime - frameTime(want)) > 1e-3) return;
  const w = snap.videoWidth;
  const h = snap.videoHeight;
  if (!(w > 0 && h > 0)) return;
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.getContext("2d")?.drawImage(snap, 0, 0, w, h);
  cancelShow(b);
  b.held = want;
}

/**
 * Hold, as the still, the frame `el` shows (paused, its frame there: the
 * standby waiting on what's next), as frame `frame` of `src` (at
 * `num`/`den`), unless the canvas holds it already or is on screen.
 */
export function drawStill(b: PictureBridge, el: HTMLVideoElement, src: string, frame: number, num: number, den: number): void {
  const key: BridgeFrame = { src, frame, num, den };
  const canvas = b.canvas;
  if (!canvas || b.on || same(b.held, key) || !el.paused || el.seeking || el.readyState < 2) return;
  const w = el.videoWidth;
  const h = el.videoHeight;
  if (!(w > 0 && h > 0)) return;
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.getContext("2d")?.drawImage(el, 0, 0, w, h);
  cancelShow(b);
  b.held = key;
  b.wanted = null;
}

/**
 * Hold, as the still, the frame `el` shows now, playing or not, as a frame
 * of `src` (numbered at `num`/`den`): what's on screen, to stay there while
 * what comes next isn't ready to show. Whether it's held (not while the
 * canvas is on screen, nor with no frame to draw).
 */
export function holdShown(b: PictureBridge, el: HTMLVideoElement, src: string, num: number, den: number): boolean {
  const canvas = b.canvas;
  if (!canvas || b.on || el.readyState < 2) return false;
  const w = el.videoWidth;
  const h = el.videoHeight;
  if (!(w > 0 && h > 0)) return false;
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.getContext("2d")?.drawImage(el, 0, 0, w, h);
  cancelShow(b);
  b.held = { src, frame: Math.floor((el.currentTime * num) / den + 1e-6), num, den };
  b.wanted = null;
  return true;
}

/**
 * Have the canvas hold frame `frame` of the media at `src` (numbered at
 * `num`/`den` frames a second): fetched by the still element, seeked to the
 * frame's middle, unless the canvas holds it or it's on its way. Not while
 * the bridge is on screen (its still stays as it is until it's off).
 */
export function wantBridge(b: PictureBridge, src: string, frame: number, num: number, den: number): void {
  const want: BridgeFrame = { src, frame, num, den };
  if (b.on || !b.canvas || !src || same(b.held, want) || same(b.wanted, want)) return;
  let snap = b.snap;
  if (!snap || snap.getAttribute("src") !== src) {
    releaseBridge(b);
    snap = document.createElement("video");
    snap.muted = true;
    snap.preload = "auto";
    snap.playsInline = true;
    const el = snap;
    el.addEventListener("seeked", () => draw(b, el));
    el.addEventListener("loadeddata", () => draw(b, el));
    snap.src = src;
    b.snap = snap;
  }
  b.wanted = want;
  b.held = null;
  cancelShow(b);
  snap.currentTime = frameTime(want);
}

/** Whether the canvas holds frame `frame` of `src` (at `num`/`den` frames a second), ready to go on screen. */
export function bridgeReady(b: PictureBridge, src: string, frame: number, num: number, den: number): boolean {
  return !!b.canvas && same(b.held, { src, frame, num, den });
}

/** Put the bridge on screen, or take it off (its scheduled show dropped either way: this is the say now). */
export function setBridge(b: PictureBridge, on: boolean): void {
  cancelShow(b);
  if (b.on === on) return;
  b.on = on;
  styleCanvas(b);
}

/** The frame the bridge holds (null: none). */
export function bridgeHeld(b: PictureBridge): BridgeFrame | null {
  return b.held;
}
