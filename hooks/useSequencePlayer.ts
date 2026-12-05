"use client";

import { useEffect, useMemo, useRef, type SyntheticEvent } from "react";
import { cutRangeAt, PLAYHEAD_EPSILON_S } from "@/lib/edits";
import { selectCuts, selectEditClock, selectSequence } from "@/lib/editPlan";
import type { FrameRate } from "@/lib/exportArgs";
import { selectHoldTimes, selectPictureRate } from "@/lib/pauseFrames";
import { frameLimit, goesOn, onwardDue, pauseOnwardDue, pictureDue, pictureTarget, presentationRough, vsyncInterval } from "@/lib/pictureHandover";
import { prerollFits, soundStop } from "@/lib/preroll";
import {
  activate,
  AT_FRAME_S,
  cancelEarly,
  countOnScreen,
  holdOn,
  leadNow,
  park,
  pauseOwn,
  play,
  playedElsewhere,
  previewElements,
  readClock,
  readDrift,
  readyAt,
  resetDrawn,
  resetDrift,
  seenOffGrid,
  shown,
  showPicture,
  startEarly,
  styleAttached,
  takeOver,
  unquiet,
  watchFrames,
  type EarlyStart,
  type PreviewElements,
  type Slot,
} from "@/lib/previewElements";
import type { EditSequence, HoldPiece, MediaPiece } from "@/lib/sequence";
import {
  frameSeekTime,
  hiddenWake,
  holdAtRate,
  holdOffset,
  locate,
  mediaOverrun,
  playedSince,
  playheadAt,
  samePlayhead,
  seekToEnter,
  shownTime,
  spotEdited,
  stepAfter,
  stoppedSync,
  windowEnd,
  type HeldAt,
  type HoldClock,
  type Playhead,
  type PlayWindow,
  type SequenceSpot,
  type WindowEnd,
} from "@/lib/sequencePlayback";
import { useEditorStore, type RetakePreview } from "@/lib/store";
import { resumePreviewAudio } from "@/lib/audio/previewGain";
import { wakeAfter } from "@/lib/wakeTimer";

type Mode =
  | { kind: "idle" }
  | { kind: "media"; index: number; piece: MediaPiece }
  | { kind: "hold"; index: number; piece: HoldPiece; clock: HoldClock };

/** How far past a piece's end the element may be before it counts as ended there. */
const END_EPS = 0.004;
/** Longest a hidden tab sleeps between ticks, so the time readout still moves. */
const HIDDEN_TICK_MS = 250;
/** How many animation frame intervals the vsync estimate looks back over. */
const VSYNC_SAMPLES = 15;
/** How far ahead (ms) a jump's early start is put on the timer: past a hidden tab's longest sleep plus a lead. */
const PLAN_AHEAD_MS = 500;

/** A jump's early start on the timer: for which stop (piece, sequence, who plays on from where), and when (ms). */
interface Plan {
  seq: EditSequence;
  index: number;
  stopAt: number;
  on: EarlyStart | null;
  rate: number;
  at: number;
  cancel: () => void;
}

interface PlayerState extends PreviewElements {
  mode: Mode;
  seq: EditSequence | null;
  /** The playhead this player last wrote or followed; anything else moved it. Null: none yet (a new element). */
  written: Playhead | null;
  /** The latest intervals between animation frames (ms), and the last one's time: the vsync estimate. */
  intervals: number[];
  lastFrame: number | null;
  /** The retake audition seen playing (vs. still starting). */
  retake: RetakePreview | null;
  plan: Plan | null;
  /** When (ms) the playhead was last written from playback: an element playing on has played since. */
  lastTick: number | null;
}

/**
 * One tick's view of the edit: its sequence, where its pauses hold, the
 * preview's speed, the stretch being played, the picture's frame rate (null
 * for sound alone) and a frame's length, and the time (performance.now()).
 */
interface Tick {
  seq: EditSequence;
  heldAt: HeldAt;
  rate: number;
  win: PlayWindow | null;
  grid: FrameRate | null;
  frame: number;
  now: number;
}

function write(p: PlayerState, head: Playhead): void {
  p.written = head;
  if (samePlayhead(head, useEditorStore.getState())) return;
  useEditorStore.setState({ currentTime: head.currentTime, insertPlayhead: head.insertPlayhead });
}

/** Take a jump's early start off the timer. */
function unplan(p: PlayerState): void {
  p.plan?.cancel();
  p.plan = null;
}

/** Whatever was started or planned for a jump that won't come now (playback stopped, moved, went elsewhere): undone. */
function dropEarly(p: PlayerState): void {
  unplan(p);
  cancelEarly(p);
}

/**
 * Keep the standby element seeked to where the picture goes next from `spot`
 * (lib/pictureHandover.ts `pictureTarget`): the next jump (into a pause too:
 * on the frame it holds; at the edit's end, on its last frame), or the start
 * of the stretch being played, or where it goes back to.
 */
function prefetch(p: PlayerState, c: Pick<Tick, "seq" | "heldAt" | "win" | "grid" | "rate">, spot: SequenceSpot | null, playing = false): void {
  if (!spot) return;
  const target = pictureTarget(c.seq, spot, c.heldAt, c.win, c.grid !== null);
  // Playing, it's due this soon (wall ms): too soon, the standby is seeked without waiting off screen (`mayRepark`).
  const dueMs = playing && target ? ((target.at - spotEdited(c.seq, spot)) * 1000) / c.rate : Infinity;
  if (target) park(p, target.start, dueMs, vsyncInterval(p.intervals));
}

/** Edited seconds into the piece `mode` plays, at `now`: the element's time into it, or the pause's clock. */
function offsetIn(mode: Exclude<Mode, { kind: "idle" }>, el: HTMLMediaElement, now: number): number {
  if (mode.kind === "hold") return Math.min(holdOffset(mode.clock, now), mode.piece.length);
  return Math.max(0, (el.currentTime - mode.piece.start) / mode.piece.rate);
}

/** Where playback has got to at `now`, in the sequence it plays (`p.seq`); null when it isn't playing one. */
function playingSpot(p: PlayerState, now: number): SequenceSpot | null {
  const el = shown(p);
  const mode = p.mode;
  return mode.kind === "idle" || !el ? null : { index: mode.index, offset: offsetIn(mode, el, now) };
}

/**
 * Start playing (or holding) from `spot`: on the standby element when it
 * waits there (a jump, a played stretch going round again), else on the one
 * showing, seeked there — unless it's playing on from there already, for no
 * longer than `since` seconds (lib/sequencePlayback.ts `playedSince`).
 */
function enter(p: PlayerState, c: Tick, spot: SequenceSpot, since: number | null = null): void {
  const el = shown(p);
  if (!el) return;
  const piece = c.seq.pieces[spot.index];
  if (piece.kind === "hold") {
    // On the frame the export holds there (lib/pauseFrames.ts), not the one at its point.
    holdOn(p, c.heldAt(spot.index));
    p.mode = { kind: "hold", index: spot.index, piece, clock: { from: spot.offset, startedAt: c.now, rate: c.rate } };
    write(p, playheadAt(c.seq, spot));
    resumePreviewAudio();
    return;
  }
  const t = piece.start + spot.offset * piece.rate;
  const rate = c.rate * piece.rate;
  const slot = readyAt(p, t);
  if (slot !== null) takeOver(p, slot, rate);
  else {
    cancelEarly(p);
    // Nothing started early here: whatever this stalls isn't made up for.
    resetDrift(p);
    showPicture(p, p.active);
    if (seekToEnter(el.currentTime, t, since, rate)) el.currentTime = frameSeekTime(t);
    el.playbackRate = rate;
    play(p, el);
  }
  p.mode = { kind: "media", index: spot.index, piece };
  write(p, playheadAt(c.seq, spot));
}

/** Stop: both elements paused where they are, their sound back on, playback off, the element showing the edit on screen. */
function stop(p: PlayerState): void {
  dropEarly(p);
  for (const el of p.els) {
    if (!el) continue;
    pauseOwn(p, el);
    unquiet(el);
  }
  showPicture(p, p.active);
  p.mode = { kind: "idle" };
  useEditorStore.setState({ playing: false, playWindow: null });
}

/**
 * The edit is over: stopped on its last frame (the standby waits on it), not
 * the one past its end the element playing got to, with the playhead at the
 * end.
 */
function finish(p: PlayerState, c: Tick): void {
  const last = c.seq.pieces.length - 1;
  holdOn(p, c.heldAt(c.seq.pieces.length));
  stop(p);
  if (last >= 0) write(p, playheadAt(c.seq, { index: last, offset: c.seq.pieces[last].length }));
}

/**
 * The piece at `index` is over: on to what follows it. `spill` is how far
 * (edited seconds) it had already run past its end — a pause's clock, or
 * media its element played on before the player saw the end
 * (lib/sequencePlayback.ts `mediaOverrun`); a pause that follows starts that
 * far in, so it ends when it would have, and pauses back to back (a split
 * pause) hold exactly as long as one would, not a frame longer each.
 */
function advance(p: PlayerState, c: Tick, index: number, spill = 0): void {
  const { seq, rate } = c;
  const step = stepAfter(seq, index, c.heldAt);
  if (step.kind === "end") {
    finish(p, c);
    return;
  }
  const next = seq.pieces[step.index];
  const el = shown(p);
  if (!el || step.kind === "hold" || next.kind !== "media") {
    const into = next.kind === "hold" ? Math.min(Math.max(0, spill), next.length) : 0;
    enter(p, c, { index: step.index, offset: into });
    return;
  }
  if (step.kind === "continue") {
    el.playbackRate = rate * next.rate;
    p.mode = { kind: "media", index: step.index, piece: next };
    // Out of a pause where the media goes on from its frame: started early for it, or now (a stall not made up for).
    if (el.paused) resetDrift(p);
    p.early = null;
    play(p, el);
    write(p, playheadAt(seq, { index: step.index, offset: 0 }));
    return;
  }
  // A jump (out of a pause too, from the frame it held): the standby element takes over if it's waiting there.
  enter(p, c, { index: step.index, offset: 0 });
}

/**
 * A played stretch is over: round again (the standby, waiting on its start,
 * takes over), or stop with the playhead back where it goes (on the
 * standby's frame there).
 */
function endWindow(p: PlayerState, c: Tick, end: WindowEnd): void {
  if (end.kind === "loop") {
    enter(p, c, end.from);
    return;
  }
  if (!end.back) {
    stop(p);
    return;
  }
  const home = playheadAt(c.seq, end.back);
  holdOn(p, shownTime(c.seq, home, c.heldAt));
  stop(p);
  write(p, home);
}

/**
 * A few vsyncs before the media playing on `el` reaches what comes next
 * (from `spot`), the standby's picture, waiting on it, goes on screen
 * (lib/pictureHandover.ts): the frame past the end never does. Playback and
 * sound go on to the end, where they hand over; out of a pause, about when
 * what follows is due. Once over, the picture stays (no flicker back) until
 * playback moves on, stops or goes elsewhere.
 */
function earlyPicture(p: PlayerState, c: Tick, spot: SequenceSpot, el: HTMLMediaElement): void {
  if (p.picture !== p.active || !c.grid) return;
  const target = pictureTarget(c.seq, spot, c.heldAt, c.win, true);
  const slot = target ? readyAt(p, target.start) : null;
  if (!target || slot === null) return;
  const vsync = vsyncInterval(p.intervals);
  if (c.seq.pieces[spot.index].kind === "hold") {
    if (pauseOnwardDue(c.seq, spot, target, c.rate, vsync)) showPicture(p, slot);
    return;
  }
  const reports = p.presented[p.active];
  const rate = el.playbackRate;
  // A speed change: about when the next speed's first frame is due (it's what plays past the end anyway).
  const before = c.seq.pieces[target.index - 1];
  if (goesOn(c.seq, target) && before?.kind === "media") {
    if (onwardDue(before.end, el.currentTime, rate, vsync)) showPicture(p, slot);
    return;
  }
  const due = pictureDue({
    now: c.now,
    vsync,
    limit: frameLimit(c.seq, target, c.heldAt, c.grid, seenOffGrid(p, el, c.grid)),
    currentTime: el.currentTime,
    rate,
    presented: reports[reports.length - 1] ?? null,
    frame: c.frame,
    rough: presentationRough({ intervals: p.intervals, reports, now: c.now, vsync, frame: c.frame, rate }),
  });
  if (due) showPicture(p, slot);
}

/**
 * Put the next jump's early start on the timer (lib/preroll.ts): its lead
 * before the sound playing from `spot` stops, the element that plays on
 * starts there — the standby waiting on it, or the one holding a pause's
 * frame where the media goes on from it — and the one playing goes quiet.
 * On the worker's timer, so it's on time between animation frames and in a
 * hidden tab alike; checked again when it fires.
 */
function planEarly(p: PlayerState, c: Tick, spot: SequenceSpot): void {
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
  if (!stop || (stop.next !== null && slot === null) || (stop.next === null && stop.end === null) || !prerollFits(c.seq, stop, c.heldAt, c.win, leadNow(p), c.rate)) {
    unplan(p);
    return;
  }
  // Wall time to the stop: by the element's clock, or a pause's.
  const left =
    mode.kind === "media" && stop.end !== null
      ? ((stop.end - el.currentTime) * 1000) / el.playbackRate
      : ((stop.at - mode.piece.at - offsetIn(mode, el, c.now)) * 1000) / c.rate;
  const wait = left - leadNow(p);
  if (wait > PLAN_AHEAD_MS) {
    unplan(p);
    return;
  }
  const at = c.now + Math.max(0, wait);
  const on = slot !== null && stop.next !== null ? { slot, from: stop.next } : null;
  const same = p.plan && p.plan.seq === c.seq && p.plan.index === mode.index && p.plan.stopAt === stop.at && (p.plan.on?.slot ?? null) === slot;
  // Planned already: kept, unless its time has moved (the lead, the speed).
  if (same && Math.abs(p.plan!.at - at) < 2) return;
  unplan(p);
  const rate = stop.index === null ? c.rate : c.rate * (c.seq.pieces[stop.index] as MediaPiece).rate;
  const plan: Plan = { seq: c.seq, index: mode.index, stopAt: stop.at, on, rate, at, cancel: () => {} };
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

/** A retake audition: its own skips and end, then the cut skip, as the preview always did. */
function retakeTick(p: PlayerState, el: HTMLMediaElement, preview: RetakePreview | null): void {
  const s = useEditorStore.getState();
  let t = el.currentTime;
  if (preview) {
    if (!el.paused) {
      p.retake = preview;
      const skip = preview.skip.find((r) => t >= r.start && t < r.end);
      if (skip) {
        el.currentTime = skip.end + PLAYHEAD_EPSILON_S;
        t = el.currentTime;
      }
      if (t >= preview.end) {
        el.pause();
        s.stopRetakePreview();
      }
    } else if (p.retake === preview) {
      // Paused from elsewhere (or the media ended): the audition is over.
      s.stopRetakePreview();
    }
  }
  if (!useEditorStore.getState().retakePreview) p.retake = null;
  if (!el.paused) {
    const cut = cutRangeAt(t, selectCuts(s));
    if (cut) {
      el.currentTime = cut.end + PLAYHEAD_EPSILON_S;
      t = el.currentTime;
    }
  }
  if (Math.abs(s.currentTime - t) > 0.005) write(p, { currentTime: t, insertPlayhead: null });
}

/** One step of the player at `now` (performance.now()). */
function tick(p: PlayerState, now: number): void {
  const el = shown(p);
  const s = useEditorStore.getState();
  // Written from playback this tick, or none to go by (a tick that returns early leaves none).
  const lastTick = p.lastTick;
  const written = p.written;
  p.lastTick = null;
  if (!el) return;
  readClock(p, now);
  if (s.videoEl && s.videoEl !== el && p.els.includes(s.videoEl)) {
    // Someone handed the store the other element: follow it.
    dropEarly(p);
    activate(p, p.els.indexOf(s.videoEl) as Slot);
    return;
  }
  if (s.retakePreview || p.retake) {
    // An audition plays the recording as it is: whatever the edit was doing is over.
    dropEarly(p);
    p.mode = { kind: "idle" };
    showPicture(p, p.active);
    retakeTick(p, el, s.retakePreview);
    return;
  }
  const seq = selectSequence(s);
  const edit = selectEditClock(s);
  const grid = selectPictureRate(s);
  const c: Tick = {
    seq,
    heldAt: selectHoldTimes(s),
    rate: s.playbackRate || 1,
    win: s.playWindow,
    grid,
    frame: grid ? grid.den / grid.num : 1 / 30,
    now,
  };
  const head: Playhead = { currentTime: s.currentTime, insertPlayhead: s.insertPlayhead };
  const moved = p.written !== null && !samePlayhead(head, p.written);

  if (!s.playing) {
    dropEarly(p);
    if (p.mode.kind !== "idle") pauseOwn(p, el);
    p.mode = { kind: "idle" };
    p.seq = seq;
    showPicture(p, p.active);
    const want = shownTime(seq, head, c.heldAt);
    const sync = stoppedSync(head, p.written, el, want);
    if (sync === "mirror") write(p, { currentTime: el.currentTime, insertPlayhead: null });
    else {
      if (sync === "follow") el.currentTime = frameSeekTime(want);
      p.written = head;
    }
    prefetch(p, c, locate(seq, head, edit));
    return;
  }

  // Playing: (re)start from the store's playhead whenever it moved or the edit changed.
  if (p.mode.kind === "idle" || moved || p.seq !== seq) {
    const why = p.mode.kind === "idle" ? "start" : moved ? "seek" : "edit";
    // What it may have played on from the store's playhead: the store played it, or it played on since it was written.
    const startedAt = p.starting?.el === el ? p.starting.at : null;
    const since = playedSince(why, !el.paused, startedAt, lastTick, now);
    dropEarly(p);
    // The edit's drift is read from here on (lib/preroll.ts).
    resetDrift(p);
    p.seq = seq;
    const spot = locate(seq, head, edit);
    if (!spot) {
      stop(p);
      return;
    }
    enter(p, c, spot, since);
  }

  // How far the piece playing has got, and whether it's over.
  const mode = p.mode;
  const playing = shown(p);
  if (mode.kind === "idle" || !playing) return;
  let offset: number;
  let over: boolean;
  let spill: number;
  if (mode.kind === "media") {
    const piece = mode.piece;
    const want = c.rate * piece.rate;
    if (Math.abs(playing.playbackRate - want) > 1e-3) playing.playbackRate = want;
    over = playing.currentTime >= piece.end - END_EPS || playing.ended;
    offset = over ? piece.length : offsetIn(mode, playing, now);
    spill = mediaOverrun(piece, playing.currentTime);
  } else {
    // The speed may have changed: the time held so far keeps the speed it ran at.
    mode.clock = holdAtRate(mode.clock, now, c.rate);
    // So may the frame it holds (the media's frame rate read, its length): the element follows, unless it's
    // started early for the media going on from it.
    const at = c.heldAt(mode.index);
    const early = p.early?.slot === p.active;
    if (!early && !playing.seeking && Math.abs(playing.currentTime - at) > AT_FRAME_S) playing.currentTime = frameSeekTime(at);
    offset = offsetIn(mode, playing, now);
    over = offset >= mode.piece.length;
    spill = holdOffset(mode.clock, now) - mode.piece.length;
  }

  // A played stretch ends here: round again, or stop (and go back), before
  // playback moves on past it, so nothing is handed over only to be undone.
  const win = useEditorStore.getState().playWindow;
  c.win = win;
  const end = windowEnd(seq, win, mode.piece.at + offset);
  // Hidden, with an end due before the next readout tick: the readout waits for it.
  const readoutWaits =
    document.visibilityState !== "visible" && hiddenWake(seq, { index: mode.index, offset }, c.rate, win, HIDDEN_TICK_MS).quiet;
  if (end) endWindow(p, c, end);
  // Media that overran did so unseen (the picture went over before its end:
  // earlyPicture) and unheard (turned down as the next started: planEarly); a
  // pause after it, or after another, starts as far in as it overran.
  else if (over) advance(p, c, mode.index, spill);
  else {
    earlyPicture(p, c, { index: mode.index, offset }, playing);
    readDrift(p, now, mode.piece.at + offset, c.rate);
    if (!readoutWaits) write(p, playheadAt(seq, { index: mode.index, offset }));
  }

  const after = useEditorStore.getState();
  c.win = after.playWindow;
  // Unless the readout waited: then the playhead is as last written.
  p.lastTick = !after.playing ? null : p.written !== written ? now : lastTick;
  if (!after.playing) return;
  prefetch(p, c, locate(seq, after, edit), true);
  const spot = playingSpot(p, now);
  if (spot && p.seq === seq) planEarly(p, c, spot);
}

/** Where the player has playback after a tick: the sequence it plays and the spot in it. */
export interface PlayerSpot {
  seq: EditSequence;
  spot: SequenceSpot;
}

/**
 * Something that runs right after each of the player's ticks, at its time
 * (performance.now()), told where playback is (null when it isn't playing a
 * sequence) — not the store's readout, which waits just before an end in a
 * hidden tab.
 */
export type TickFollower = (now: number, at: PlayerSpot | null) => void;

/**
 * Plays the edit in the preview: its sequence (lib/sequence.ts) — media at
 * each piece's speed times the preview's, copies played from the recording
 * wherever they are, pauses held by the clock on the frame the export holds
 * (lib/pauseFrames.ts) — with the decisions in lib/sequencePlayback.ts.
 * Hides:
 * - two media elements (lib/previewElements.ts): while one plays, the other
 *   waits seeked to the next jump (a copy, a move, a cut skip, a pause's
 *   frame, the media after a pause, the edit's last frame, a played
 *   stretch's start or way back), and takes over at it — a jump plays
 *   without the stall of seeking;
 * - its picture going on screen a few vsyncs before that, while the element
 *   playing goes on unseen to the end, where playback hands over: the
 *   compositor would otherwise show the frame past the piece's end — a frame
 *   of a cut, one after a pause's — before the page's change reaches the
 *   screen (lib/pictureHandover.ts, from the frames each element reports
 *   presenting and the measured vsync; from its clock where they aren't);
 * - the element after a jump started early by as long as its clock takes to
 *   start, and the one playing turned down then (lib/preroll.ts): the edit's clock
 *   runs on through the jump, and what's past a piece's end isn't heard;
 * - following the store: a seek, a pause, the speed control or an edit
 *   moves playback to wherever the store says the playhead is, and an
 *   element mounted again starts out there (paused, playing or holding);
 *   the edit played to its end stops on its last frame, not past it;
 * - the pauses it makes itself (holding a pause, the element it hands over
 *   from) and the one the media makes when its last piece runs to the end
 *   of the file, so only a pause the viewer makes stops playback;
 * - Play Around and Play Range (the store's `playWindow`): stopping, or
 *   going round again, at its end — the edit's end included;
 * - a hidden tab: no animation frames there, so a worker's timer wakes it at
 *   the next thing to do (lib/wakeTimer.ts) — a piece's end, a played
 *   stretch's end, else a readout tick — and holds run on the clock, not on
 *   frames. Just before an end it leaves the readout alone, so no render is
 *   running when the end is due (lib/sequencePlayback.ts `hiddenWake`);
 * - a retake audition, which plays the recording as it is and is left to its
 *   own skips.
 * `attach(slot)` gives each element's ref; `events` its play / pause / new
 * media handlers; `onTick` runs something after every tick, on the same
 * clock — the preview's audio, which has to follow pauses in a hidden tab too.
 */
export function useSequencePlayer() {
  const ref = useRef<PlayerState>({
    ...previewElements(),
    mode: { kind: "idle" },
    seq: null,
    written: null,
    intervals: [],
    lastFrame: null,
    retake: null,
    plan: null,
    lastTick: null,
  });
  const followers = useRef(new Set<TickFollower>());

  // The loop: animation frames while the tab shows, a worker's timer while it's hidden.
  useEffect(() => {
    const p = ref.current;
    const after = followers.current;
    let raf = 0;
    let cancelWake: (() => void) | null = null;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        raf = requestAnimationFrame(frame);
        return;
      }
      p.lastFrame = null;
      // From where playback is, not the readout: that waits before an end.
      const s = useEditorStore.getState();
      const playingSeq = s.playing ? p.seq : null;
      const at = playingSeq ? playingSpot(p, performance.now()) : null;
      const seq = at && playingSeq ? playingSeq : selectSequence(s);
      const spot = at ?? (s.playing ? locate(seq, s, selectEditClock(s)) : null);
      const ms = spot ? hiddenWake(seq, spot, s.playbackRate || 1, s.playWindow, HIDDEN_TICK_MS).ms : HIDDEN_TICK_MS;
      cancelWake = wakeAfter(ms, () => loop(performance.now()));
    };
    const loop = (now: number) => {
      cancelWake = null;
      try {
        tick(p, now);
        const spot = p.seq && useEditorStore.getState().playing ? playingSpot(p, now) : null;
        const at = spot && p.seq ? { seq: p.seq, spot } : null;
        for (const follow of after) follow(now, at);
      } finally {
        schedule();
      }
    };
    // An animation frame: its interval since the last one counts towards the vsync estimate.
    const frame = (now: number) => {
      if (p.lastFrame !== null) {
        p.intervals.push(now - p.lastFrame);
        if (p.intervals.length > VSYNC_SAMPLES) p.intervals.shift();
      }
      p.lastFrame = now;
      countOnScreen(p);
      loop(now);
    };
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      cancelWake?.();
      p.lastFrame = null;
      loop(performance.now());
    };
    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      cancelWake?.();
      unplan(p);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Stable: the elements' ref callbacks and handlers mustn't change between renders.
  return useMemo(() => {
    const attach = (slot: Slot) => (el: HTMLMediaElement | null) => {
      const p = ref.current;
      const was = p.els[slot];
      if (el !== was) dropEarly(p);
      p.els[slot] = el;
      if (el && el !== was) {
        // A new element (the media mounted again) waits on nothing yet, and shows the edit from the store's
        // playhead — paused there, or playing (or holding) from there — not the other way round: at 0, it
        // would take the playhead back to the start.
        if (p.parked?.slot === slot) p.parked = null;
        if (slot === p.active) {
          p.written = null;
          p.mode = { kind: "idle" };
        }
        p.picture = p.active;
        p.drawn[slot] = false;
        p.onFor[slot] = 0;
        watchFrames(p, slot, el);
      }
      if (el && slot === p.active) {
        showPicture(p, slot);
        useEditorStore.getState().setVideoEl(el);
      } else if (el) {
        styleAttached(p, slot);
      } else if (slot === p.active) {
        useEditorStore.getState().setVideoEl(null);
      }
    };
    const events = {
      onPlay: (e: SyntheticEvent<HTMLMediaElement>) => {
        const p = ref.current;
        if (e.currentTarget !== p.els[p.active]) return;
        // Played by the store (inside the click or key press): its start is measured too.
        playedElsewhere(p, e.currentTarget, e.timeStamp);
        if (!useEditorStore.getState().playing) useEditorStore.getState().setPlaying(true);
      },
      onPause: (e: SyntheticEvent<HTMLMediaElement>) => {
        const p = ref.current;
        const el = e.currentTarget;
        if (p.ownPause.has(el)) {
          p.ownPause.delete(el);
          return;
        }
        if (el !== p.els[p.active]) return;
        // Holding a pause pauses the element; only a pause from elsewhere stops playback.
        if (p.mode.kind === "hold") return;
        // Played again before this came in (the player went on from the
        // media's end): that pause is over.
        if (!el.paused) return;
        // The media ran out under the edit (its last piece runs to the end of
        // the file): the next tick plays on into what follows — a pause, a
        // copy — or stops at the edit's end.
        if (p.mode.kind === "media" && el.ended) return;
        useEditorStore.getState().setPlaying(false);
      },
      // New media in the element (another project's, or the same loaded again): its picture is new to the screen.
      onEmptied: (e: SyntheticEvent<HTMLMediaElement>) => {
        const p = ref.current;
        const slot = p.els.indexOf(e.currentTarget);
        if (slot === 0 || slot === 1) resetDrawn(p, slot);
      },
    };
    /** Run `follow` after every tick from now on, on the player's clock; returns the unsubscribe. */
    const onTick = (follow: TickFollower) => {
      const all = followers.current;
      all.add(follow);
      return () => {
        all.delete(follow);
      };
    };
    return { attach, events, onTick };
  }, []);
}
