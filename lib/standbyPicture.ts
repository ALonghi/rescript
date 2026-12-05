"use client";

/**
 * The standby's picture (the preview's player, lib/previewPlayer.ts, acts on
 * it at every step): the standby element kept seeked to where the picture
 * goes next (lib/pictureHandover.ts `pictureTarget`), and its picture put on
 * screen a few vsyncs before the media playing gets there — from the frames
 * the element playing reports presenting and the display's vsync, measured
 * here from the animation frames — so the frame past a piece's end never
 * shows.
 */
import {
  bridgeFrame,
  bridgeOver,
  BRIDGE_MAX_MS,
  frameLimit,
  frameNumber,
  goesOn,
  onwardDue,
  pauseOnwardDue,
  pictureDeadline,
  pictureDue,
  pictureTarget,
  presentationRough,
  vsyncInterval,
  type PictureTarget,
} from "./pictureHandover";
import { bridgeHeld, bridgeReady, drawStill, holdShown, scheduleShow, wantBridge } from "./pictureBridge";
import { hiddenReparkMs, reparkMs } from "./preroll";
import type { Tick } from "./previewPlayer";
import {
  leadNow,
  other,
  park,
  readyAt,
  reportsFrames,
  seenOffGrid,
  showBridge,
  showPicture,
  type PreviewElements,
  type Slot,
} from "./previewElements";
import { FRAME_SEEK_NUDGE_S as NUDGE, spotEdited, type SequenceSpot } from "./sequencePlayback";

/** How many animation frame intervals the vsync estimate looks back over. */
const VSYNC_SAMPLES = 15;

/** The latest intervals between animation frames (ms), and the last one's time: the vsync estimate. */
export interface FrameTimes {
  intervals: number[];
  lastFrame: number | null;
}

export function frameTimes(): FrameTimes {
  return { intervals: [], lastFrame: null };
}

/** An animation frame at `now`: its interval since the last one counts towards the vsync estimate. */
export function noteFrame(f: FrameTimes, now: number): void {
  if (f.lastFrame !== null) {
    f.intervals.push(now - f.lastFrame);
    if (f.intervals.length > VSYNC_SAMPLES) f.intervals.shift();
  }
  f.lastFrame = now;
}

/** No animation frames for a while (the tab hidden, or just back): the next one's interval doesn't count. */
export function frameGap(f: FrameTimes): void {
  f.lastFrame = null;
}

/**
 * Keep the standby element seeked to where the picture goes next from `spot`
 * (lib/pictureHandover.ts `pictureTarget`): the next jump (into a pause too:
 * on the frame it holds; at the edit's end, on its last frame), or the start
 * of the stretch being played, or where it goes back to. Playing, with the
 * bridge's still of the export's first frame there, where the standby's own
 * frame isn't it (lib/pictureBridge.ts).
 */
export function prefetch(
  p: PreviewElements & FrameTimes,
  c: Pick<Tick, "seq" | "heldAt" | "win" | "grid" | "rate" | "frames">,
  spot: SequenceSpot | null,
  playing = false
): void {
  if (!spot) return;
  const target = pictureTarget(c.seq, spot, c.heldAt, c.win, c.grid !== null);
  if (!target) return;
  // Playing, it's due this soon (wall ms): too soon, the standby is seeked without waiting off screen (`mayRepark`);
  // in a hidden tab, the one still on screen in the page's last frame is seeked as late as it can be.
  const dueMs = playing ? ((target.at - spotEdited(c.seq, spot)) * 1000) / c.rate : Infinity;
  const vsync = vsyncInterval(p.intervals);
  park(p, target.start, dueMs, vsync, hiddenReparkMs(reparkMs(p.seeks, vsync, true, p.intervals), leadNow(p)));
  // Prepared at the speed it plays on at, while it waits paused (lib/respeed.ts).
  const next = c.seq.pieces[target.index];
  const standby = p.els[other(p.active)];
  if (standby?.paused && next?.kind === "media" && readyAt(p, target.start) !== null) {
    const rate = c.rate * next.rate;
    if (Math.abs(standby.playbackRate - rate) > 1e-3) standby.playbackRate = rate;
  }
  // Playing, the still of what shows next: the export's first frame there, or the standby's own.
  const src = p.els[p.active]?.currentSrc;
  if (!playing || !c.grid || !src) return;
  const frame = bridgeFrame(c.seq, target, c.frames, c.grid, c.win, offGridNow(p, c));
  if (frame !== null) wantBridge(p.bridge, src, frame, c.grid.num, c.grid.den);
  else if (standby instanceof HTMLVideoElement && readyAt(p, target.start) !== null) {
    drawStill(p.bridge, standby, src, frameNumber(target.start + NUDGE, c.grid), c.grid.num, c.grid.den);
  }
}

/** Whether the canvas holds the still that shows for `target`: the bridge's frame, or the standby's own. */
function stillFor(p: PreviewElements, c: Tick, target: PictureTarget, slot: Slot): boolean {
  const src = p.els[slot]?.currentSrc;
  if (!c.grid || !src) return false;
  const frame = bridgeFrame(c.seq, target, c.frames, c.grid, c.win, offGridNow(p, c)) ?? frameNumber(target.start + NUDGE, c.grid);
  return bridgeReady(p.bridge, src, frame, c.grid.num, c.grid.den);
}

/** Whether the media playing was seen presenting frames off the grid (lib/pictureHandover.ts `offFrameGrid`). */
function offGridNow(p: PreviewElements, c: Pick<Tick, "grid">): boolean {
  const el = p.els[p.active];
  return !!el && !!c.grid && seenOffGrid(p, el, c.grid);
}

/**
 * The standby's picture goes on screen for `target`: in it, where the
 * standby's own frame isn't one the export shows, the bridge's still of the
 * export's first frame there; else the standby's own. With that still not
 * ready (the canvas busy with a cut a frame or two before: a loop's end just
 * past a cut), the picture on screen holds over both instead — the still up
 * already, or the frame playing, while that's still one the export shows
 * (before the frame limit: switched late, the frame playing is past it, and
 * held, it showed for as long as the wait) — until the standby presents the
 * export's frame: a frame the export shows held a moment, not one it doesn't.
 */
function showStandby(p: PreviewElements, c: Tick, target: PictureTarget, slot: Slot): void {
  const frame = c.grid ? bridgeFrame(c.seq, target, c.frames, c.grid, c.win, offGridNow(p, c)) : null;
  const src = p.els[slot]?.currentSrc;
  if (frame !== null && c.grid && src) {
    if (bridgeReady(p.bridge, src, frame, c.grid.num, c.grid.den)) {
      showBridge(p, slot, c.now, frame);
      return;
    }
    const playing = p.els[p.active];
    const holdable =
      playing instanceof HTMLVideoElement &&
      playing.currentTime < frameLimit(c.seq, target, c.heldAt, c.grid, seenOffGrid(p, playing, c.grid), c.frames);
    if (p.bridge.on || (holdable && holdShown(p.bridge, playing, src, c.grid.num, c.grid.den))) {
      showBridge(p, slot, c.now, frame);
      return;
    }
  }
  showPicture(p, slot);
}

/**
 * Behind the bridge, the element that took over (`el`, playing) goes on
 * screen once it presents the frame it's waited for (the bridge's own, or
 * the export's first that a held frame stands in for: `bridgeUntil`), or its
 * clock is on it (lib/pictureHandover.ts `bridgeOver`) — or
 * {@link BRIDGE_MAX_MS} after the bridge went up, whatever it shows.
 */
export function revealBridge(p: PreviewElements, c: Pick<Tick, "grid" | "now">, el: HTMLMediaElement): void {
  if (!p.bridge.on || p.picture !== p.active) return;
  const until = p.bridgeUntil ?? bridgeHeld(p.bridge)?.frame ?? null;
  const reports = p.presented[p.active].filter((r) => r.at >= p.bridgedAt);
  const last = reports[reports.length - 1];
  const over =
    until === null ||
    !c.grid ||
    c.now - p.bridgedAt > BRIDGE_MAX_MS ||
    bridgeOver(until, last ? frameNumber(last.mediaTime, c.grid) : null, reportsFrames(el) ? null : frameNumber(el.currentTime, c.grid));
  if (over) showPicture(p, p.active);
}

/**
 * A few vsyncs before the media playing on `el` reaches what comes next
 * (from `spot`), the standby's picture, waiting on it, goes on screen
 * (lib/pictureHandover.ts): the frame past the end never does. Playback and
 * sound go on to the end, where they hand over; out of a pause, about when
 * what follows is due (`waitMs`: how long a pause's clock still waits at its
 * start). Once over, the picture stays (no flicker back) until playback
 * moves on, stops or goes elsewhere. At once where the page was just shown
 * again with that standby on screen in its last frame (`back`: its slot,
 * lib/previewElements.ts `pageShown`): what plays next a little early, not
 * the frame playing in between.
 */
export function earlyPicture(
  p: PreviewElements & FrameTimes,
  c: Tick,
  spot: SequenceSpot,
  el: HTMLMediaElement,
  waitMs = 0,
  back: Slot | null = null
): void {
  if (p.picture !== p.active || !c.grid) return;
  const target = pictureTarget(c.seq, spot, c.heldAt, c.win, true);
  const slot = target ? readyAt(p, target.start) : null;
  if (!target || slot === null) return;
  if (back === slot) {
    showStandby(p, c, target, slot);
    return;
  }
  const vsync = vsyncInterval(p.intervals);
  if (c.seq.pieces[spot.index].kind === "hold") {
    if (pauseOnwardDue(c.seq, spot, target, c.rate, vsync, waitMs)) showStandby(p, c, target, slot);
    return;
  }
  const reports = p.presented[p.active];
  const rate = el.playbackRate;
  // A speed change: about when the next speed's first frame is due (it's what plays past the end anyway).
  const before = c.seq.pieces[target.index - 1];
  const limit = frameLimit(c.seq, target, c.heldAt, c.grid, seenOffGrid(p, el, c.grid), c.frames);
  if (goesOn(c.seq, target) && before?.kind === "media" && limit === Infinity) {
    if (onwardDue(before.end, el.currentTime, rate, vsync)) showStandby(p, c, target, slot);
    return;
  }
  const view = {
    now: c.now,
    vsync,
    limit,
    currentTime: el.currentTime,
    rate,
    presented: reports[reports.length - 1] ?? null,
    frame: c.frame,
    rough: presentationRough({ intervals: p.intervals, reports, now: c.now, vsync, frame: c.frame, rate }),
  };
  if (pictureDue(view)) {
    showStandby(p, c, target, slot);
    return;
  }
  // Not yet: the still goes on screen of itself by the deadline, should the page be held up till then.
  const deadline = pictureDeadline(view);
  if (deadline !== null && stillFor(p, c, target, slot)) scheduleShow(p.bridge, deadline, slot);
}
