"use client";

import { useEffect, useMemo, useRef, type SyntheticEvent } from "react";
import { cutRangeAt, PLAYHEAD_EPSILON_S } from "@/lib/edits";
import { selectCuts, selectEditClock, selectSequence } from "@/lib/editPlan";
import { selectHoldTimes } from "@/lib/pauseFrames";
import type { EditSequence, HoldPiece, MediaPiece } from "@/lib/sequence";
import {
  frameSeekTime,
  hiddenWake,
  holdAtRate,
  holdOffset,
  locate,
  nextJump,
  playheadAt,
  samePlayhead,
  shownTime,
  stepAfter,
  stoppedSync,
  windowEnd,
  type HeldAt,
  type HoldClock,
  type Playhead,
  type SequenceSpot,
  type WindowEnd,
} from "@/lib/sequencePlayback";
import { useEditorStore, type RetakePreview } from "@/lib/store";
import { resumePreviewAudio } from "@/lib/audio/previewGain";
import { wakeAfter } from "@/lib/wakeTimer";

type Slot = 0 | 1;

type Mode =
  | { kind: "idle" }
  | { kind: "media"; index: number; piece: MediaPiece }
  | { kind: "hold"; index: number; piece: HoldPiece; clock: HoldClock };

/** How far past a piece's end the element may be before it counts as ended there. */
const END_EPS = 0.004;
/** An element this close to where a pause has it wait is on that frame already: a seek's rounding, either way. */
const AT_FRAME_S = 0.002;
/** Longest a hidden tab sleeps between ticks, so the time readout still moves. */
const HIDDEN_TICK_MS = 250;

interface PlayerState {
  els: [HTMLMediaElement | null, HTMLMediaElement | null];
  active: Slot;
  mode: Mode;
  seq: EditSequence | null;
  /** The playhead this player last wrote or followed; anything else moved it. Null: none yet (a new element). */
  written: Playhead | null;
  /** What the standby element waits on: its slot and the media time. */
  parked: { slot: Slot; start: number } | null;
  /** Pauses the player made itself, so their events are ignored. */
  ownPause: WeakSet<HTMLMediaElement>;
  /** The retake audition seen playing (vs. still starting). */
  retake: RetakePreview | null;
}

/** One tick's view of the edit: its sequence, where its pauses hold, the preview's speed, and the time (performance.now()). */
interface Tick {
  seq: EditSequence;
  heldAt: HeldAt;
  rate: number;
  now: number;
}

const other = (slot: Slot): Slot => (slot === 0 ? 1 : 0);

/**
 * The element showing the edit. Read where it's used, never kept: a jump
 * hands playback to the other element partway through a tick.
 */
function shown(p: PlayerState): HTMLMediaElement | null {
  return p.els[p.active];
}

function write(p: PlayerState, head: Playhead): void {
  p.written = head;
  if (samePlayhead(head, useEditorStore.getState())) return;
  useEditorStore.setState({ currentTime: head.currentTime, insertPlayhead: head.insertPlayhead });
}

function pauseOwn(p: PlayerState, el: HTMLMediaElement): void {
  if (el.paused) return;
  p.ownPause.add(el);
  el.pause();
}

/**
 * Play `el` if it's paused. A play the browser refuses (no user gesture, no
 * media) stops playback; one cut short by a pause doesn't: whoever paused
 * it decides that (the player itself, or the viewer through `onPause`).
 */
function play(el: HTMLMediaElement): void {
  if (!el.paused) return;
  void el.play().catch((err: unknown) => {
    if ((err as { name?: unknown } | null)?.name === "AbortError") return;
    useEditorStore.getState().setPlaying(false);
  });
}

/** Show `slot`'s element and make it the store's. */
function activate(p: PlayerState, slot: Slot): void {
  p.active = slot;
  const el = p.els[slot];
  const off = p.els[other(slot)];
  if (el) el.style.visibility = "visible";
  if (off) off.style.visibility = "hidden";
  if (el && useEditorStore.getState().videoEl !== el) useEditorStore.getState().setVideoEl(el);
}

/** Whether the element in `slot` was seeked to media time `start` to wait there. */
function waitsAt(p: PlayerState, slot: Slot, start: number): boolean {
  return p.parked !== null && p.parked.slot === slot && Math.abs(p.parked.start - start) < 1e-3;
}

/** Keep the standby element seeked to the next jump after `spot` (into a pause too: on the frame it holds). */
function prefetch(p: PlayerState, c: Pick<Tick, "seq" | "heldAt">, spot: SequenceSpot | null): void {
  if (!spot) return;
  const jump = nextJump(c.seq, spot.index, c.heldAt);
  if (!jump) return;
  const slot = other(p.active);
  const standby = p.els[slot];
  if (!standby || waitsAt(p, slot, jump.start)) return;
  pauseOwn(p, standby);
  standby.currentTime = frameSeekTime(jump.start);
  p.parked = { slot, start: jump.start };
}

/**
 * Hold the frame at media time `at` (a pause's, the edit's last): on the
 * standby element when it waits there, ready — it takes over, with nothing
 * to seek — else on the one showing, seeked there. Paused either way: a
 * pause's clock runs it.
 */
function holdOn(p: PlayerState, at: number): void {
  const slot = other(p.active);
  const standby = p.els[slot];
  const showing = shown(p);
  if (standby && waitsAt(p, slot, at) && standby.readyState >= 2) {
    if (showing) pauseOwn(p, showing);
    p.parked = null;
    activate(p, slot);
    return;
  }
  if (!showing) return;
  pauseOwn(p, showing);
  if (Math.abs(showing.currentTime - at) > AT_FRAME_S) showing.currentTime = frameSeekTime(at);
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

/** Start playing (or holding) from `spot`. */
function enter(p: PlayerState, c: Tick, spot: SequenceSpot): void {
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
  if (Math.abs(el.currentTime - t) > 0.02) el.currentTime = frameSeekTime(t);
  el.playbackRate = c.rate * piece.rate;
  p.mode = { kind: "media", index: spot.index, piece };
  play(el);
  write(p, playheadAt(c.seq, spot));
}

/** Stop: both elements paused where they are, playback off. */
function stop(p: PlayerState): void {
  for (const el of p.els) if (el) pauseOwn(p, el);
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
 * (edited seconds) a pause had already held past its end; a pause that
 * follows starts that far in, so pauses back to back (a split pause) hold
 * exactly as long as one would, not a frame longer each.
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
    play(el);
    write(p, playheadAt(seq, { index: step.index, offset: 0 }));
    return;
  }
  // A jump (out of a pause too, from the frame it held): the standby element takes over if it's waiting there.
  const slot = other(p.active);
  const standby = p.els[slot];
  if (standby && waitsAt(p, slot, next.start) && standby.readyState >= 2) {
    standby.playbackRate = rate * next.rate;
    play(standby);
    pauseOwn(p, el);
    p.parked = null;
    activate(p, slot);
    // Again: becoming the store's element set it to the preview's speed alone.
    standby.playbackRate = rate * next.rate;
    p.mode = { kind: "media", index: step.index, piece: next };
    write(p, playheadAt(seq, { index: step.index, offset: 0 }));
    return;
  }
  enter(p, c, { index: step.index, offset: 0 });
}

/** A played stretch is over: round again, or stop with the playhead back where it goes. */
function endWindow(p: PlayerState, c: Tick, end: WindowEnd): void {
  if (end.kind === "loop") {
    enter(p, c, end.from);
    return;
  }
  stop(p);
  if (!end.back) return;
  const home = playheadAt(c.seq, end.back);
  const el = shown(p);
  if (el) el.currentTime = frameSeekTime(shownTime(c.seq, home, c.heldAt));
  write(p, home);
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
  if (!el) return;
  if (s.videoEl && s.videoEl !== el && p.els.includes(s.videoEl)) {
    // Someone handed the store the other element: follow it.
    activate(p, p.els.indexOf(s.videoEl) as Slot);
    return;
  }
  if (s.retakePreview || p.retake) {
    // An audition plays the recording as it is: whatever the edit was doing is over.
    p.mode = { kind: "idle" };
    retakeTick(p, el, s.retakePreview);
    return;
  }
  const seq = selectSequence(s);
  const edit = selectEditClock(s);
  const c: Tick = { seq, heldAt: selectHoldTimes(s), rate: s.playbackRate || 1, now };
  const head: Playhead = { currentTime: s.currentTime, insertPlayhead: s.insertPlayhead };
  const moved = p.written !== null && !samePlayhead(head, p.written);

  if (!s.playing) {
    if (p.mode.kind !== "idle") pauseOwn(p, el);
    p.mode = { kind: "idle" };
    p.seq = seq;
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
    p.seq = seq;
    const spot = locate(seq, head, edit);
    if (!spot) {
      stop(p);
      return;
    }
    enter(p, c, spot);
  }

  // How far the piece playing has got, and whether it's over.
  const mode = p.mode;
  const playing = shown(p);
  if (mode.kind === "idle" || !playing) return;
  let offset: number;
  let over: boolean;
  if (mode.kind === "media") {
    const piece = mode.piece;
    const want = c.rate * piece.rate;
    if (Math.abs(playing.playbackRate - want) > 1e-3) playing.playbackRate = want;
    over = playing.currentTime >= piece.end - END_EPS || playing.ended;
    offset = over ? piece.length : offsetIn(mode, playing, now);
  } else {
    // The speed may have changed: the time held so far keeps the speed it ran at.
    mode.clock = holdAtRate(mode.clock, now, c.rate);
    // So may the frame it holds (the media's frame rate read, its length): the element follows.
    const at = c.heldAt(mode.index);
    if (!playing.seeking && Math.abs(playing.currentTime - at) > AT_FRAME_S) playing.currentTime = frameSeekTime(at);
    offset = offsetIn(mode, playing, now);
    over = offset >= mode.piece.length;
  }

  // A played stretch ends here: round again, or stop (and go back), before
  // playback moves on past it, so nothing is handed over only to be undone.
  const win = useEditorStore.getState().playWindow;
  const end = windowEnd(seq, win, mode.piece.at + offset);
  // Hidden, with an end due before the next readout tick: the readout waits for it.
  const readoutWaits =
    document.visibilityState !== "visible" && hiddenWake(seq, { index: mode.index, offset }, c.rate, win, HIDDEN_TICK_MS).quiet;
  if (end) endWindow(p, c, end);
  // Only a pause's clock runs on past its end; media that overran showed
  // those frames already, and the pause after it still holds its full length.
  else if (over) advance(p, c, mode.index, mode.kind === "hold" ? holdOffset(mode.clock, now) - mode.piece.length : 0);
  else if (!readoutWaits) write(p, playheadAt(seq, { index: mode.index, offset }));

  const after = useEditorStore.getState();
  if (after.playing) prefetch(p, c, locate(seq, after, edit));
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
 * - two media elements: while one plays, the other waits seeked to the next
 *   jump (a copy, a move, a cut skip, a pause's frame, the media after a
 *   pause, the edit's last frame), and takes over at it — a jump plays
 *   without the stall of seeking;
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
 * `attach(slot)` gives each element's ref; `events` its play / pause
 * handlers; `onTick` runs something after every tick, on the same clock —
 * the preview's audio, which has to follow pauses in a hidden tab too.
 */
export function useSequencePlayer() {
  const ref = useRef<PlayerState>({
    els: [null, null],
    active: 0,
    mode: { kind: "idle" },
    seq: null,
    written: null,
    parked: null,
    ownPause: new WeakSet(),
    retake: null,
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
        raf = requestAnimationFrame(loop);
        return;
      }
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
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      cancelWake?.();
      loop(performance.now());
    };
    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      cancelWake?.();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Stable: the elements' ref callbacks and handlers mustn't change between renders.
  return useMemo(() => {
    const attach = (slot: Slot) => (el: HTMLMediaElement | null) => {
      const p = ref.current;
      const was = p.els[slot];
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
      }
      if (el && slot === p.active) {
        el.style.visibility = "visible";
        useEditorStore.getState().setVideoEl(el);
      } else if (el) {
        el.style.visibility = "hidden";
      } else if (slot === p.active) {
        useEditorStore.getState().setVideoEl(null);
      }
    };
    const events = {
      onPlay: (e: SyntheticEvent<HTMLMediaElement>) => {
        const p = ref.current;
        if (e.currentTarget !== p.els[p.active]) return;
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
