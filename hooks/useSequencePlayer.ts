"use client";

import { useEffect, useMemo, useRef, type SyntheticEvent } from "react";
import { cutRangeAt, PLAYHEAD_EPSILON_S } from "@/lib/edits";
import { selectCuts, selectEditClock, selectSequence } from "@/lib/editPlan";
import type { EditSequence, HoldPiece, MediaPiece } from "@/lib/sequence";
import {
  holdFrame,
  locate,
  nextJump,
  playheadAt,
  spotAtEdited,
  spotEdited,
  stepAfter,
  wakeIn,
  type Playhead,
  type SequenceSpot,
} from "@/lib/sequencePlayback";
import { useEditorStore, type RetakePreview } from "@/lib/store";
import { resumePreviewAudio } from "@/lib/audio/previewGain";
import { wakeAfter } from "@/lib/wakeTimer";

type Slot = 0 | 1;

type Mode =
  | { kind: "idle" }
  | { kind: "media"; index: number; piece: MediaPiece }
  | { kind: "hold"; index: number; piece: HoldPiece; from: number; startedAt: number };

/** How far past a piece's end the element may be before it counts as ended there. */
const END_EPS = 0.004;
/** A held frame sits this far inside the media before the pause: its last frame, as the export holds it. */
const HOLD_INSIDE_S = 0.001;
/** Longest a hidden tab sleeps between ticks, so the time readout still moves. */
const HIDDEN_TICK_MS = 250;

function samePlayhead(a: Playhead, b: Playhead): boolean {
  const ia = a.insertPlayhead;
  const ib = b.insertPlayhead;
  return (
    Math.abs(a.currentTime - b.currentTime) < 1e-6 &&
    (ia === ib || (!!ia && !!ib && ia.id === ib.id && Math.abs(ia.offset - ib.offset) < 1e-6))
  );
}

interface PlayerState {
  els: [HTMLMediaElement | null, HTMLMediaElement | null];
  active: Slot;
  mode: Mode;
  seq: EditSequence | null;
  /** The playhead this player last wrote; anything else moved it. */
  written: Playhead | null;
  /** What the standby element waits on: its slot and the media time. */
  parked: { slot: Slot; start: number } | null;
  /** Pauses the player made itself, so their events are ignored. */
  ownPause: WeakSet<HTMLMediaElement>;
  /** The retake audition seen playing (vs. still starting). */
  retake: RetakePreview | null;
}

const other = (slot: Slot): Slot => (slot === 0 ? 1 : 0);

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

/** Show `slot`'s element and make it the store's. */
function activate(p: PlayerState, slot: Slot): void {
  p.active = slot;
  const el = p.els[slot];
  const off = p.els[other(slot)];
  if (el) el.style.visibility = "visible";
  if (off) off.style.visibility = "hidden";
  if (el && useEditorStore.getState().videoEl !== el) useEditorStore.getState().setVideoEl(el);
}

/** Keep the standby element seeked to the next jump after `spot`. */
function prefetch(p: PlayerState, seq: EditSequence, spot: SequenceSpot | null): void {
  if (!spot) return;
  const jump = nextJump(seq, spot.index);
  if (!jump) return;
  const slot = other(p.active);
  const standby = p.els[slot];
  if (!standby || (p.parked && p.parked.slot === slot && Math.abs(p.parked.start - jump.start) < 1e-3)) return;
  pauseOwn(p, standby);
  standby.currentTime = jump.start;
  p.parked = { slot, start: jump.start };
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
  const el = p.els[p.active];
  const s = useEditorStore.getState();
  if (!el) return;
  if (s.videoEl && s.videoEl !== el && p.els.includes(s.videoEl)) {
    // Someone handed the store the other element: follow it.
    activate(p, p.els.indexOf(s.videoEl) as Slot);
    return;
  }
  if (s.retakePreview || p.retake) {
    retakeTick(p, el, s.retakePreview);
    return;
  }
  const seq = selectSequence(s);
  const edit = selectEditClock(s);
  const rate = s.playbackRate || 1;
  const head: Playhead = { currentTime: s.currentTime, insertPlayhead: s.insertPlayhead };
  const moved = p.written !== null && !samePlayhead(head, p.written);

  /** Start playing (or holding) from `spot`. */
  const enter = (spot: SequenceSpot) => {
    const piece = seq.pieces[spot.index];
    if (piece.kind === "hold") {
      pauseOwn(p, el);
      const frame = holdFrame(seq, spot.index);
      const shown = spot.index > 0 ? Math.max(0, frame - HOLD_INSIDE_S) : frame;
      if (Math.abs(el.currentTime - shown) > 0.002) el.currentTime = shown;
      p.mode = { kind: "hold", index: spot.index, piece, from: spot.offset, startedAt: now };
      write(p, { currentTime: frame, insertPlayhead: { id: piece.insertion.id, offset: spot.offset } });
      resumePreviewAudio();
      return;
    }
    const t = piece.start + spot.offset * piece.rate;
    if (Math.abs(el.currentTime - t) > 0.02) el.currentTime = t;
    el.playbackRate = rate * piece.rate;
    p.mode = { kind: "media", index: spot.index, piece };
    if (el.paused) void el.play().catch(() => useEditorStore.getState().setPlaying(false));
    write(p, playheadAt(seq, spot));
  };

  /** Stop: the element paused where it is, playback off. */
  const stop = () => {
    pauseOwn(p, el);
    p.mode = { kind: "idle" };
    useEditorStore.setState({ playing: false, playWindow: null });
  };

  /** The piece at `index` is over: on to what follows it. */
  const advance = (index: number) => {
    const step = stepAfter(seq, index);
    if (step.kind === "end") {
      stop();
      return;
    }
    const next = seq.pieces[step.index];
    if (step.kind === "hold" || next.kind !== "media") {
      enter({ index: step.index, offset: 0 });
      return;
    }
    if (step.kind === "continue") {
      el.playbackRate = rate * next.rate;
      p.mode = { kind: "media", index: step.index, piece: next };
      if (el.paused) void el.play().catch(() => useEditorStore.getState().setPlaying(false));
      write(p, playheadAt(seq, { index: step.index, offset: 0 }));
      return;
    }
    // A jump: the standby element takes over if it's waiting there.
    const slot = other(p.active);
    const standby = p.els[slot];
    const parked = p.parked;
    if (standby && parked?.slot === slot && Math.abs(parked.start - next.start) < 1e-3 && standby.readyState >= 2) {
      standby.playbackRate = rate * next.rate;
      void standby.play().catch(() => useEditorStore.getState().setPlaying(false));
      pauseOwn(p, el);
      p.parked = null;
      activate(p, slot);
      standby.playbackRate = rate * next.rate;
      p.mode = { kind: "media", index: step.index, piece: next };
      write(p, playheadAt(seq, { index: step.index, offset: 0 }));
      return;
    }
    enter({ index: step.index, offset: 0 });
  };

  if (!s.playing) {
    if (p.mode.kind !== "idle") pauseOwn(p, el);
    p.mode = { kind: "idle" };
    p.seq = seq;
    if (moved && !el.seeking && Math.abs(s.currentTime - el.currentTime) > 0.005) {
      // The store moved the playhead without seeking the element (an edit or
      // an undo took away the copy it was in): the element follows.
      el.currentTime = s.currentTime;
      p.written = head;
    } else if (!s.insertPlayhead && !el.seeking && Math.abs(s.currentTime - el.currentTime) > 0.005) {
      // The element moved by something else (a seek on it): mirror it.
      write(p, { currentTime: el.currentTime, insertPlayhead: null });
    } else {
      p.written = head;
    }
    prefetch(p, seq, locate(seq, head, edit));
    return;
  }

  // Playing: (re)start from the store's playhead whenever it moved or the edit changed.
  if (p.mode.kind === "idle" || moved || p.seq !== seq) {
    p.seq = seq;
    const spot = locate(seq, head, edit);
    if (!spot) {
      stop();
      return;
    }
    enter(spot);
  }

  const mode = p.mode;
  if (mode.kind === "media") {
    const piece = mode.piece;
    const want = rate * piece.rate;
    if (Math.abs(el.playbackRate - want) > 1e-3) el.playbackRate = want;
    const t = el.currentTime;
    if (t >= piece.end - END_EPS || el.ended) advance(mode.index);
    else write(p, playheadAt(seq, { index: mode.index, offset: Math.max(0, (t - piece.start) / piece.rate) }));
  } else if (mode.kind === "hold") {
    const offset = mode.from + ((now - mode.startedAt) / 1000) * rate;
    if (offset >= mode.piece.length) advance(mode.index);
    else write(p, { currentTime: holdFrame(seq, mode.index), insertPlayhead: { id: mode.piece.insertion.id, offset } });
  }

  // A played stretch: stop at its end (and go back), or go round again.
  const after = useEditorStore.getState();
  const at = locate(seq, after, edit);
  const win = after.playWindow;
  if (win && after.playing && at && spotEdited(seq, at) >= win.to - 1e-3) {
    const start = spotAtEdited(seq, win.from);
    if (win.loop && start) {
      enter(start);
    } else {
      stop();
      const back = spotAtEdited(seq, win.back ?? win.from);
      if (back) {
        const home = playheadAt(seq, back);
        el.currentTime = home.currentTime;
        write(p, home);
      }
    }
  }
  if (at && useEditorStore.getState().playing) prefetch(p, seq, at);
}

/**
 * Plays the edit in the preview: its sequence (lib/sequence.ts) — media at
 * each piece's speed times the preview's, copies played from the recording
 * wherever they are, pauses held on their frame by the clock — with the
 * decisions in lib/sequencePlayback.ts. Hides:
 * - two media elements: while one plays, the other waits seeked to the next
 *   jump (a copy, a move, a cut skip, the media after a pause), and takes
 *   over at it — a jump plays without the stall of seeking;
 * - following the store: a seek, a pause, the speed control or an edit
 *   moves playback to wherever the store says the playhead is;
 * - the pauses it makes itself (holding a pause, the element it hands over
 *   from), so only a pause the viewer makes stops playback;
 * - Play Around and Play Range (the store's `playWindow`): stopping, or
 *   going round again, at its end;
 * - a hidden tab: no animation frames there, so a worker's timer wakes it at
 *   the next thing to do (lib/wakeTimer.ts), and holds run on the clock, not
 *   on frames;
 * - a retake audition, which plays the recording as it is and is left to its
 *   own skips.
 * `attach(slot)` gives each element's ref; `events` its play / pause handlers.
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

  // The loop: animation frames while the tab shows, a worker's timer while it's hidden.
  useEffect(() => {
    const p = ref.current;
    let raf = 0;
    let cancelWake: (() => void) | null = null;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        raf = requestAnimationFrame(loop);
        return;
      }
      const s = useEditorStore.getState();
      const seq = selectSequence(s);
      const spot = s.playing ? locate(seq, s, selectEditClock(s)) : null;
      const ms = spot ? Math.min(HIDDEN_TICK_MS, wakeIn(seq, spot, s.playbackRate || 1) * 1000) : HIDDEN_TICK_MS;
      cancelWake = wakeAfter(ms, () => loop(performance.now()));
    };
    const loop = (now: number) => {
      cancelWake = null;
      try {
        tick(p, now);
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
      p.els[slot] = el;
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
        useEditorStore.getState().setPlaying(false);
      },
    };
    return { attach, events };
  }, []);
}
