"use client";

/**
 * The stopped still: a copy of the frame a stopped preview shows, on a canvas
 * over both media elements (components/MediaPreview.tsx), where a play from
 * there would first show another frame (lib/stoppedFrame.ts
 * `startShowsAnother`). The element waits on the export's frame there, and
 * playback seeks it back to the playhead's own time, where its sound is:
 * without the still, the frame holding that time showed instead of the
 * stopped one while the sound started (its lead), then the stopped one again.
 *
 * Up while the preview is stopped there, drawn from the element itself once
 * it shows that frame (nothing changes on screen), and through a start from
 * there until the edit's clock leaves the export's frame (lib/stoppedFrame.ts
 * `stillOver`). The canvas has an alpha channel, so the compositor never
 * takes it for something hiding what's under it: the element under it goes
 * on presenting frames, and is on screen as it comes down.
 *
 * Hides the canvas, its style, which frame of which playhead it holds, and
 * when it goes up and comes down.
 */
import type { FrameRate } from "./exportArgs";
import { frameNumber, type PresentedFrame } from "./pictureHandover";
import { AT_FRAME_S } from "./previewElements";
import { startShowsAnother, stillOver, type StoppedPicture } from "./stoppedFrame";

export interface StoppedStill {
  canvas: HTMLCanvasElement | null;
  /** The edited second of the playhead whose frame it holds, the media and that frame (null: nothing held). */
  at: number | null;
  src: string;
  frame: number | null;
  /** Edited seconds the export shows that frame up to, and whether it's of the playhead's own piece (lib/stoppedFrame.ts). */
  until: number;
  own: boolean;
  /** On screen. */
  on: boolean;
  /** When (ms) playback started from its playhead under it (null: stopped). */
  startedAt: number | null;
}

export function stoppedStill(): StoppedStill {
  return { canvas: null, at: null, src: "", frame: null, until: 0, own: false, on: false, startedAt: null };
}

function styleCanvas(st: StoppedStill): void {
  const c = st.canvas;
  if (!c) return;
  const opacity = st.on ? "1" : "0";
  if (c.style.opacity !== opacity) c.style.opacity = opacity;
}

/** The page's canvas for the still (null: gone): off screen, holding nothing. */
export function attachStillCanvas(st: StoppedStill, canvas: HTMLCanvasElement | null): void {
  st.canvas = canvas;
  st.at = null;
  st.frame = null;
  st.startedAt = null;
  st.on = false;
  styleCanvas(st);
}

/** Take the still down, holding nothing. */
export function dropStill(st: StoppedStill): void {
  st.at = null;
  st.frame = null;
  st.startedAt = null;
  if (!st.on) return;
  st.on = false;
  styleCanvas(st);
}

/** Whether the still is up with frame `frame` of `src` for the playhead at edited second `at`. */
export function holdsStill(st: StoppedStill, at: number, frame: number, src: string): boolean {
  return st.on && st.at !== null && Math.abs(st.at - at) < 1e-6 && st.frame === frame && st.src === src;
}

/**
 * Put up, as the still for the playhead at edited second `at`, the frame
 * `el` shows — paused on frame `frame`, which the export shows up to edited
 * second `until`, one of the playhead's own piece's or not (`own`) — unless
 * it's up with it already. Not while `el` has no frame to draw (seeking, not
 * loaded). Whether it's up with it.
 */
export function holdStill(st: StoppedStill, el: HTMLVideoElement, at: number, frame: number, until: number, own: boolean): boolean {
  const src = el.currentSrc;
  if (holdsStill(st, at, frame, src)) {
    st.until = until;
    st.own = own;
    st.startedAt = null;
    return true;
  }
  const c = st.canvas;
  if (!c || !el.paused || el.seeking || el.readyState < 2) return false;
  const w = el.videoWidth;
  const h = el.videoHeight;
  const ctx = w > 0 && h > 0 ? c.getContext("2d") : null;
  if (!ctx) return false;
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  ctx.drawImage(el, 0, 0, w, h);
  st.at = at;
  st.src = src;
  st.frame = frame;
  st.until = until;
  st.own = own;
  st.startedAt = null;
  st.on = true;
  styleCanvas(st);
  return true;
}

/**
 * Playback starts, at `now` (ms), from the playhead at edited second `at`:
 * the still stays up over the start if it holds that playhead's frame, else
 * comes down. Whether it stays.
 */
export function keepStill(st: StoppedStill, at: number, now: number): boolean {
  if (st.on && st.at !== null && Math.abs(st.at - at) < 1e-6) {
    st.startedAt = now;
    return true;
  }
  dropStill(st);
  return false;
}

/**
 * Stopped, the playhead at edited second `at` (null: none, an empty edit),
 * showing `pic` on `el`: the still of that frame up where a play from there
 * would first show another (lib/stoppedFrame.ts `startShowsAnother`) — kept
 * while it holds this playhead's frame (the element seeking back onto it
 * after a start), drawn once the element waits on it — else down.
 */
export function stillWhileStopped(st: StoppedStill, el: HTMLMediaElement, at: number | null, pic: StoppedPicture): void {
  if (at === null || pic.frame === null || pic.until === null || !startShowsAnother(pic) || !(el instanceof HTMLVideoElement)) {
    dropStill(st);
    return;
  }
  if (holdsStill(st, at, pic.frame, el.currentSrc) || (!el.seeking && Math.abs(el.currentTime - pic.rest) <= AT_FRAME_S)) {
    holdStill(st, el, at, pic.frame, pic.until, pic.own);
  } else dropStill(st);
}

/**
 * Playing under the still from the playhead it holds, at edited second
 * `edited`, at `now` (ms): whether it comes down (lib/stoppedFrame.ts
 * `stillOver`) — past the export's frame it holds, `el` on that frame or a
 * later one, where it's of the piece `el` plays (else on one the export
 * shows of it: `first`, its first; null: any), on the grid of `grid`, by the
 * frames it `reports` presenting since the start and its latest seek
 * (`seekedAt`; not while it seeks), else its clock. Not by the
 * clock alone: as an element starts, its clock runs ~20 ms ahead of the
 * frame it shows, and the frame before the stopped one came up under it (3
 * of 100 starts, 29.97 fps).
 */
export function stillDue(
  st: StoppedStill,
  el: HTMLMediaElement,
  reports: readonly PresentedFrame[],
  first: number | null,
  grid: FrameRate | null,
  edited: number,
  now: number,
  seekedAt: number | null = null
): boolean {
  const since = st.startedAt ?? now;
  const want = st.own && st.frame !== null ? st.frame : first;
  let frameOk = !el.seeking;
  if (frameOk && want !== null && grid) {
    // Only frames presented since the start and its seek onto the playhead's own time (`seekedAt`) was done.
    const fresh = reports.filter((r) => r.at >= Math.max(since, seekedAt ?? -Infinity));
    const last = fresh[fresh.length - 1];
    frameOk = frameNumber(last ? last.mediaTime : el.currentTime, grid) >= want;
  }
  return stillOver(st.until, edited, frameOk, now - since);
}
