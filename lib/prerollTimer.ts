"use client";

/**
 * A jump's early start, put on a timer (the decisions are lib/preroll.ts';
 * the preview's player, lib/previewPlayer.ts, plans it at every step): its
 * lead before the sound playing stops, the element that plays on starts
 * there — the standby waiting on it, or the one holding a pause's frame where
 * the media goes on from it — and the one playing goes quiet
 * (lib/previewElements.ts `startEarly`). On the worker's timer
 * (lib/wakeTimer.ts), so it's on time between animation frames and in a
 * hidden tab alike. Planned afresh as playback goes on: kept while its time
 * holds, moved when the lead or the speed moves it, dropped when the jump
 * won't come, and checked again when it fires.
 */
import { vsyncInterval } from "./pictureHandover";
import { carried, earlyStartAt, idealAt, prerollFits, reparkMs, soundStop, untilMedia } from "./preroll";
import type { PlayerState, Tick } from "./previewPlayer";
import {
  anchorAt,
  AT_FRAME_S,
  cancelEarly,
  leadNow,
  readyAt,
  shown,
  startEarly,
  startingOf,
  type EarlyStart,
  type PreviewElements,
  type Slot,
} from "./previewElements";
import type { EditSequence, MediaPiece } from "./sequence";
import { playingRate, type SequenceSpot } from "./sequencePlayback";
import { useEditorStore } from "./store";
import { wakeAfter } from "./wakeTimer";

/** How far ahead (ms) a jump's early start is put on the timer: past a hidden tab's longest sleep plus a lead. */
const PLAN_AHEAD_MS = 500;

/** A jump's early start on the timer: for which stop (piece, sequence, who plays on from where), and when (ms). */
export interface PrerollPlan {
  seq: EditSequence;
  index: number;
  stopAt: number;
  on: EarlyStart | null;
  rate: number;
  at: number;
  cancel: () => void;
}

/** The early start on the timer, if any. */
export interface PrerollTimer {
  plan: PrerollPlan | null;
}

/** Take a jump's early start off the timer. */
export function unplan(p: PrerollTimer): void {
  p.plan?.cancel();
  p.plan = null;
}

/** Whatever was started or planned for a jump that won't come now (playback stopped, moved, went elsewhere): undone. */
export function dropEarly(p: PreviewElements & PrerollTimer): void {
  unplan(p);
  cancelEarly(p);
}

/**
 * Put the next jump's early start on the timer (lib/preroll.ts): its lead
 * before the edit's anchored clock gets to where the sound playing from
 * `spot` (where playback is at the tick's time) stops — within what a jump
 * makes up of where the element playing gets there — the element that plays
 * on starts there (the standby waiting on it, or the one holding a pause's
 * frame where the media goes on from it), and the one playing goes quiet.
 * Not where the standby can't wait on what comes after it in time (a piece
 * too short). Checked again when it fires.
 */
export function planEarly(p: PlayerState, c: Tick, spot: SequenceSpot): void {
  const mode = p.mode;
  const el = shown(p);
  if (p.early || mode.kind === "idle" || !el) return;
  // No lead measured yet: the jump goes as it would have, its element's start measured for the next.
  if (p.leads.length === 0) {
    unplan(p);
    return;
  }
  const stop = soundStop(c.seq, spot, c.heldAt, c.win);
  let slot: Slot | null = null;
  if (stop && stop.next !== null) {
    slot = readyAt(p, stop.next);
    if (slot === null && mode.kind === "hold" && Math.abs(el.currentTime - stop.next) < AT_FRAME_S) slot = p.active;
  }
  // Nothing to start early for: none comes, the element to play on isn't waiting there yet, or plays too short.
  const picture = c.grid !== null;
  const readyMs = reparkMs(p.seeks, vsyncInterval(p.intervals), picture, p.intervals);
  if (!stop || (stop.next !== null && slot === null) || (stop.next === null && stop.end === null) || !prerollFits(c.seq, stop, c.heldAt, c.win, c.rate, readyMs, picture)) {
    unplan(p);
    return;
  }
  const lead = leadNow(p);
  // When the stop comes (wall ms): by the element's clock (from its start, while it starts), or the pause's (and as
  // long as it still waits at its start: lib/preroll.ts `holdEntry`).
  const stopAt =
    c.now +
    (mode.kind === "media" && stop.end !== null
      ? untilMedia(stop.end, el.currentTime, el.playbackRate, c.now, startingOf(p, el), lead)
      : ((stop.at - mode.piece.at - spot.offset) * 1000) / c.rate + (mode.kind === "hold" ? Math.max(0, mode.clock.startedAt - c.now) : 0));
  // The anchor, at the speed it plays at (the element's own over its piece's: the preview's speed comes to it only at a
  // handover, lib/respeed.ts); one at another is a speed change's, to be set afresh.
  const speed = playingRate(mode.kind, el.playbackRate, mode.kind === "media" ? mode.piece.rate : 1, c.rate);
  const anchor = anchorAt(p, speed);
  if (anchor) p.zero = carried(anchor, stop.at, stopAt);
  const zero = anchorAt(p, speed);
  const wait = earlyStartAt(stopAt, zero ? idealAt(zero, stop.at) : null, lead) - c.now;
  if (wait > PLAN_AHEAD_MS) {
    unplan(p);
    return;
  }
  const at = c.now + Math.max(0, wait);
  const on = slot !== null && stop.next !== null ? { slot, from: stop.next } : null;
  // The speed what plays on starts at: the preview's now (a plan made at another is made afresh).
  const rate = stop.index === null ? c.rate : c.rate * (c.seq.pieces[stop.index] as MediaPiece).rate;
  const same =
    p.plan &&
    p.plan.seq === c.seq &&
    p.plan.index === mode.index &&
    p.plan.stopAt === stop.at &&
    (p.plan.on?.slot ?? null) === slot &&
    Math.abs(p.plan.rate - rate) <= 1e-6;
  // Planned already: kept, unless its time has moved (the lead, the speed).
  if (same && Math.abs(p.plan!.at - at) < 2) return;
  unplan(p);
  const plan: PrerollPlan = { seq: c.seq, index: mode.index, stopAt: stop.at, on, rate, at, cancel: () => {} };
  plan.cancel = wakeAfter(at - c.now, () => {
    if (p.plan !== plan) return;
    p.plan = null;
    // Still playing what it was planned on, the element to play on still waiting there.
    const m = p.mode;
    if (p.early || !useEditorStore.getState().playing || p.seq !== plan.seq || m.kind === "idle" || m.index !== plan.index) return;
    if (plan.on) {
      const { slot: s, from } = plan.on;
      const holding = shown(p);
      const waiting = s === p.active ? !!holding && Math.abs(holding.currentTime - from) < AT_FRAME_S : readyAt(p, from) === s;
      if (!waiting) return;
    }
    startEarly(p, plan.on, plan.rate);
  });
  p.plan = plan;
}
