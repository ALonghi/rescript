"use client";

/**
 * The preview's speed changed while it plays: handed over to the other
 * element, prepared at the new speed, never set on the element playing. A
 * playing element's speed changed under it froze its picture (on a Mac, at
 * 120 Hz: 42–62 ms, up to 142, going from 1× to 2×) while its sound went on;
 * set on a paused element, nothing shows.
 *
 * A moment ahead of where the element playing is (`aheadMs`: the other's
 * seek, its picture's margin and its clock's lead), the other waits seeked on
 * that frame, at the new speed; its picture goes on screen as the new speed's
 * first frame is due (lib/pictureHandover.ts `onwardDue`), it's started its
 * lead early, and it takes over there — as at a speed change in the edit.
 * Where what plays ends before that, whatever plays next starts at the new
 * speed: nothing to hand over. With nothing to see freeze (sound alone, a
 * hidden tab), the speed is set at once.
 */
import { HANDOVER_VSYNCS, MARGIN_VSYNC_MS, ONWARD_VSYNCS, onwardDue, vsyncInterval } from "./pictureHandover";
import { reparkMs, respeedAt, untilMedia } from "./preroll";
import { cancelEarly, leadNow, other, park, readyAt, showPicture, startEarly, startingOf, takeOver, type PreviewElements } from "./previewElements";
import type { FrameTimes } from "./standbyPicture";

/** How far (media seconds) short of the handover's point the element playing counts as there (a tick's rounding). */
const AT_EPS = 0.004;

/**
 * One step of a speed change while `el` (the element showing the edit) plays
 * at another speed than `want` — media time `before` the end of what it
 * plays, at `now` (ms), `picture` whether it has one to show. Returns whether
 * a handover is under way: the standby is the handover's this step, not the
 * next jump's.
 */
export function respeedTick(
  p: PreviewElements & FrameTimes,
  el: HTMLMediaElement,
  want: number,
  before: number,
  picture: boolean,
  now: number
): boolean {
  if (Math.abs(el.playbackRate - want) <= 1e-3) {
    drop(p);
    return false;
  }
  if (el.paused || !picture || document.visibilityState !== "visible") {
    drop(p);
    el.playbackRate = want;
    return false;
  }
  const vsync = vsyncInterval(p.intervals);
  const lead = Math.max(0, leadNow(p));
  let r = p.respeed;
  if (r && Math.abs(r.rate - want) > 1e-3) {
    drop(p);
    r = null;
  }
  const slot = other(p.active);
  if (!r) {
    const ready = reparkMs(p.seeks, vsync, true);
    const ahead = ready + lead + (ONWARD_VSYNCS + 2) * Math.max(vsync, MARGIN_VSYNC_MS);
    const room = ready + HANDOVER_VSYNCS.ROUGH * MARGIN_VSYNC_MS;
    const at = respeedAt(el.currentTime, el.playbackRate, want, ahead, before, room);
    // Nothing to hand over before what plays ends: what plays next starts at the new speed.
    if (at === null) return false;
    park(p, at, ((at - el.currentTime) * 1000) / el.playbackRate, vsync);
    r = p.respeed = { at, rate: want };
  } else park(p, r.at, ((r.at - el.currentTime) * 1000) / el.playbackRate, vsync);
  const standby = p.els[slot];
  // Prepared at the new speed while it waits.
  if (standby?.paused && Math.abs(standby.playbackRate - want) > 1e-3) standby.playbackRate = want;
  const waiting = readyAt(p, r.at) === slot;
  const started = p.early !== null && p.early.slot === slot;
  if (el.currentTime >= r.at - AT_EPS) {
    // There: it takes over at the new speed; not waiting there in time, the handover goes further on.
    if (waiting || started) {
      p.respeed = null;
      takeOver(p, slot, want);
    } else drop(p);
    return false;
  }
  if ((waiting || started) && p.picture === p.active && onwardDue(r.at, el.currentTime, el.playbackRate, vsync)) showPicture(p, slot);
  if (waiting && !started && untilMedia(r.at, el.currentTime, el.playbackRate, now, startingOf(p, el), lead) <= lead) {
    startEarly(p, { slot, from: r.at }, want);
  }
  return true;
}

/**
 * A speed change's handover dropped (the speed set back, the standby not
 * there in time): the standby started for it stopped, and the picture, if it
 * went over to the standby already, back on the element playing — else it
 * would stay on the standby's frame as that plays on unseen.
 */
function drop(p: PreviewElements): void {
  if (!p.respeed) return;
  cancelEarly(p);
  if (p.picture !== p.active) showPicture(p, p.active);
}
