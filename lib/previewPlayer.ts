"use client";

/**
 * The preview's player: plays the edit's sequence (lib/sequence.ts) — media
 * at each piece's speed times the preview's, copies played from the recording
 * wherever they are, pauses held by the clock on the frame the export holds
 * (lib/pauseFrames.ts) — a step ({@link tick}) at a time, which
 * hooks/useSequencePlayer.ts runs on animation frames (a worker's timer in a
 * hidden tab), with the decisions in lib/sequencePlayback.ts. Hides:
 * - two media elements (lib/previewElements.ts): while one plays, the other
 *   waits seeked to the next jump (a copy, a move, a cut skip, a pause's
 *   frame, the media after a pause, the edit's last frame, a played
 *   stretch's start or way back), and takes over at it — a jump plays
 *   without the stall of seeking;
 * - its picture going on screen a few vsyncs before that, while the element
 *   playing goes on unseen to the end, where playback hands over: the
 *   compositor would otherwise show the frame past the piece's end — a frame
 *   of a cut, one after a pause's — before the page's change reaches the
 *   screen (lib/standbyPicture.ts);
 * - the element after a jump started early by as long as its clock takes to
 *   start, and the one playing turned down then (lib/prerollTimer.ts): the
 *   edit's clock runs on through the jump, and what's past a piece's end
 *   isn't heard;
 * - following the store: a seek, a pause, the speed control or an edit
 *   moves playback to wherever the store says the playhead is, and an
 *   element mounted again starts out there (paused, playing or holding);
 *   the edit played to its end stops on its last frame, not past it;
 * - the pauses it makes itself (holding a pause, the element it hands over
 *   from) and the one the media makes when its last piece runs to the end
 *   of the file, so only a pause the viewer makes stops playback;
 * - Play Around and Play Range (the store's `playWindow`): stopping, or
 *   going round again, at its end — the edit's end included;
 * - a hidden tab, which has no animation frames: when to step next there
 *   ({@link hiddenWakeMs}: the next thing to do — a piece's end, a played
 *   stretch's end — else a readout tick), with holds run on the clock, not
 *   on frames. Just before an end it leaves the readout alone, so no render
 *   is running when the end is due (lib/sequencePlayback.ts `hiddenWake`);
 * - a retake audition, which plays the recording as it is and is left to its
 *   own skips (lib/retakeAudition.ts).
 */
import { resumePreviewAudio } from "./audio/previewGain";
import { selectCuts, selectEditClock, selectSequence } from "./editPlan";
import type { FrameRate } from "./exportArgs";
import { selectExportFrames, selectHoldTimes, selectPictureRate, type ExportFrames } from "./pauseFrames";
import { holdEntry, idealAt, wrapped } from "./preroll";
import { dropEarly, planEarly, unplan, type PrerollTimer } from "./prerollTimer";
import {
  activate,
  anchorAt,
  AT_FRAME_S,
  cancelEarly,
  holdOn,
  pauseOwn,
  play,
  playedElsewhere,
  previewElements,
  readClock,
  anchorClock,
  readyAt,
  resetDrawn,
  resetAnchor,
  seenOffGrid,
  showActive,
  showBridge,
  showPicture,
  shown,
  standbyWakeMs,
  styleAttached,
  takeOver,
  unquiet,
  watchElement,
  type PreviewElements,
  type Slot,
} from "./previewElements";
import { auditionDue, auditionTick } from "./retakeAudition";
import { respeedTick } from "./respeed";
import type { EditSequence, HoldPiece, MediaPiece } from "./sequence";
import {
  atEditEnd,
  frameSeekTime,
  hiddenWake,
  spotEdited,
  holdAtRate,
  holdOffset,
  locate,
  mediaOverrun,
  playedSince,
  playheadAt,
  playingRate,
  samePlayhead,
  seekToEnter,
  shownTime,
  stepAfter,
  stoppedSync,
  windowEnd,
  windowTo,
  type HeldAt,
  type HoldClock,
  type Playhead,
  type PlayWindow,
  type SequenceSpot,
  type WindowEnd,
} from "./sequencePlayback";
import { earlyPicture, exportFirst, frameTimes, prefetch, revealBridge, type FrameTimes } from "./standbyPicture";
import { attachBridgeCanvas, releaseBridge, shownByItself } from "./pictureBridge";
import { stoppedPicture } from "./stoppedFrame";
import { attachStillCanvas, dropStill, keepStill, stillDue, stillWhileStopped, stoppedStill, type StoppedStill } from "./stoppedStill";
import { useEditorStore, type RetakePreview } from "./store";

type Mode =
  | { kind: "idle" }
  | { kind: "media"; index: number; piece: MediaPiece }
  | { kind: "hold"; index: number; piece: HoldPiece; clock: HoldClock };

/** How far past a piece's end the element may be before it counts as ended there. */
const END_EPS = 0.004;
/** Longest a hidden tab sleeps between ticks, so the time readout still moves. */
const HIDDEN_TICK_MS = 250;
/** Shortest it sleeps (lib/sequencePlayback.ts `wakeIn`'s too). */
const MIN_WAKE_MS = 5;

export interface PlayerState extends PreviewElements, FrameTimes, PrerollTimer {
  mode: Mode;
  seq: EditSequence | null;
  /** The playhead this player last wrote or followed; anything else moved it. Null: none yet (a new element). */
  written: Playhead | null;
  /** Stopped, the media time the player last left the element showing the edit on (null since it played). */
  rested: number | null;
  /** The stopped picture's still, over a start that would first show another frame (lib/stoppedStill.ts). */
  still: StoppedStill;
  /** The retake audition seen playing (vs. still starting). */
  retake: RetakePreview | null;
  /** When (ms) the playhead was last written from playback: an element playing on has played since. */
  lastTick: number | null;
}

export function newPlayer(): PlayerState {
  return {
    ...previewElements(),
    ...frameTimes(),
    plan: null,
    mode: { kind: "idle" },
    seq: null,
    written: null,
    rested: null,
    still: stoppedStill(),
    retake: null,
    lastTick: null,
  };
}

/**
 * One tick's view of the edit: its sequence, where its pauses hold, the
 * preview's speed, the stretch being played, the picture's frame rate (null
 * for sound alone) and a frame's length, the frames the export shows its
 * pieces from and to (null for sound alone), where a stopped element waits
 * at a spot (`rest`: lib/stoppedFrame.ts), and the time (performance.now()).
 */
export interface Tick {
  seq: EditSequence;
  heldAt: HeldAt;
  rate: number;
  win: PlayWindow | null;
  grid: FrameRate | null;
  frame: number;
  frames: ExportFrames | null;
  rest: (spot: SequenceSpot) => number;
  now: number;
}

/** Where the player has playback after a tick: the sequence it plays and the spot in it. */
export interface PlayerSpot {
  seq: EditSequence;
  spot: SequenceSpot;
}

function write(p: PlayerState, head: Playhead): void {
  p.written = head;
  if (samePlayhead(head, useEditorStore.getState())) return;
  useEditorStore.setState({ currentTime: head.currentTime, insertPlayhead: head.insertPlayhead });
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
 * Where playback is at `now`, after a tick, for what follows the player's
 * ticks (null when it isn't playing a sequence) — not the store's readout,
 * which waits just before an end in a hidden tab.
 */
export function playerSpot(p: PlayerState, now: number): PlayerSpot | null {
  const spot = p.seq && useEditorStore.getState().playing ? playingSpot(p, now) : null;
  return spot && p.seq ? { seq: p.seq, spot } : null;
}

/**
 * How long (ms) a hidden tab sleeps before the next step from `now`: until
 * the next thing to do from where playback is (not the readout: that waits
 * before an end) or for the standby (lib/previewElements.ts
 * `standbyWakeMs`), else a readout tick.
 */
export function hiddenWakeMs(p: PlayerState, now: number): number {
  const s = useEditorStore.getState();
  const standby = standbyWakeMs(p, now);
  // An audition playing: at its next skip, cut or end.
  const el = shown(p);
  if ((s.retakePreview || p.retake) && el && !el.paused) {
    const due = auditionDue(el.currentTime, s.retakePreview, selectCuts(s), el.playbackRate) * 1000;
    return Math.max(MIN_WAKE_MS, Math.min(HIDDEN_TICK_MS, due));
  }
  const playingSeq = s.playing ? p.seq : null;
  const at = playingSeq ? playingSpot(p, now) : null;
  const seq = at && playingSeq ? playingSeq : selectSequence(s);
  const spot = at ?? (s.playing ? locate(seq, s, selectEditClock(s)) : null);
  const ms = spot ? hiddenWake(seq, spot, s.playbackRate || 1, s.playWindow, HIDDEN_TICK_MS).ms : HIDDEN_TICK_MS;
  return Math.max(MIN_WAKE_MS, Math.min(ms, standby));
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
    // Ending where the edit's anchored clock gets to its end: what the edit is off by is made up here (lib/preroll.ts).
    const zero = anchorAt(p, c.rate);
    const ideal = zero ? idealAt(zero, piece.at + piece.length) : null;
    const { from, startedAt } = holdEntry(piece.length, spot.offset, c.now, c.rate, ideal);
    p.mode = { kind: "hold", index: spot.index, piece, clock: { from, startedAt, rate: c.rate } };
    write(p, playheadAt(c.seq, { index: spot.index, offset: from }));
    resumePreviewAudio();
    return;
  }
  const t = piece.start + spot.offset * piece.rate;
  const rate = c.rate * piece.rate;
  const slot = readyAt(p, t);
  // A frame held over the element playing (no standby ready in time: lib/standbyPicture.ts `holdLate`), or a still not
  // come down yet: kept over what plays here until it presents the export's first frame here (Infinity: none known).
  const held = p.bridge.on && p.picture === p.active;
  const first = held ? (exportFirst(c, spot) ?? Infinity) : Infinity;
  if (slot !== null) {
    if (held) showBridge(p, slot, c.now, first);
    takeOver(p, slot, rate);
  } else {
    cancelEarly(p);
    // Nothing started early here: what this stalls is made up at the jumps and pauses after it (lib/preroll.ts).
    if (held) showBridge(p, p.active, c.now, first);
    else showPicture(p, p.active);
    const seek = seekToEnter(el.currentTime, t, since, rate);
    if (seek) el.currentTime = frameSeekTime(t);
    // Its speed: set where it's paused or seeked (its picture held anyway), else handed over (lib/respeed.ts).
    if (el.paused || seek) el.playbackRate = rate;
    play(p, el);
  }
  p.mode = { kind: "media", index: spot.index, piece };
  write(p, playheadAt(c.seq, spot));
}

/**
 * Stop: both elements paused where they are, their sound back on, playback
 * off, the element showing the edit on screen (once it's on its frame, a
 * frame held over it: lib/previewElements.ts `showActive`).
 */
function stop(p: PlayerState): void {
  dropEarly(p);
  for (const el of p.els) {
    if (!el) continue;
    pauseOwn(p, el);
    unquiet(el);
  }
  showActive(p, performance.now());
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
    // Played on from a pause's frame: at its speed. Playing on: as it plays (a change handed over: lib/respeed.ts).
    if (el.paused) el.playbackRate = rate * next.rate;
    p.mode = { kind: "media", index: step.index, piece: next };
    // Out of a pause where the media goes on from its frame: started early for it, or now (a stall made up later).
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
 * takes over), or stop with the playhead back where it goes — on the frame a
 * stopped preview shows there (lib/stoppedFrame.ts), the standby's.
 */
function endWindow(p: PlayerState, c: Tick, end: WindowEnd): void {
  if (end.kind === "loop") {
    // The edit's clock goes on as it ran: the jump back isn't a stall to make up.
    if (p.zero && c.win) p.zero = wrapped(p.zero, windowTo(c.seq, c.win), spotEdited(c.seq, end.from));
    enter(p, c, end.from);
    return;
  }
  if (!end.back) {
    stop(p);
    return;
  }
  holdOn(p, c.rest(end.back));
  stop(p);
  write(p, playheadAt(c.seq, end.back));
}

/** Whether a playhead's frame is the element's own time to say: on the recording's own track, not at the edit's end. */
function ownTrack(seq: EditSequence, head: Playhead): boolean {
  return !head.insertPlayhead && !atEditEnd(seq, head);
}

/** One step of the player at `now` (performance.now()). */
export function tick(p: PlayerState, now: number): void {
  const el = shown(p);
  const s = useEditorStore.getState();
  // The page just shown again with the standby on screen in its last frame: this step only.
  const back = p.shownBack;
  p.shownBack = null;
  // Written from playback this tick, or none to go by (a tick that returns early leaves none).
  const lastTick = p.lastTick;
  const written = p.written;
  p.lastTick = null;
  if (!el) return;
  readClock(p, now);
  // The still went on screen of itself (the page held up as the picture was due to go over): the bridge, from then.
  const itself = shownByItself(p.bridge, now);
  if (itself) showBridge(p, itself.slot, itself.at);
  if (s.videoEl && s.videoEl !== el && p.els.includes(s.videoEl)) {
    // Someone handed the store the other element: follow it.
    dropEarly(p);
    activate(p, p.els.indexOf(s.videoEl) as Slot);
    return;
  }
  if (s.retakePreview || p.retake) {
    // An audition plays the recording as it is: whatever the edit was doing is over.
    if (p.mode.kind !== "idle") {
      dropEarly(p);
      showPicture(p, p.active);
    }
    p.mode = { kind: "idle" };
    p.rested = null;
    dropStill(p.still);
    unplan(p);
    // At the preview's speed; changed while it plays, handed over before its next skip, cut or end.
    const want = s.playbackRate || 1;
    const next = el.currentTime + auditionDue(el.currentTime, s.retakePreview, selectCuts(s), el.playbackRate) * el.playbackRate;
    const respeeding = respeedTick(p, el, want, next, selectPictureRate(s) !== null, now);
    if (!respeeding && (p.picture !== p.active || p.bridge.on)) showPicture(p, p.active);
    const audition = auditionTick(shown(p) ?? el, s.retakePreview, p.retake);
    p.retake = audition.seen;
    if (Math.abs(s.currentTime - audition.t) > 0.005) write(p, { currentTime: audition.t, insertPlayhead: null });
    return;
  }
  const seq = selectSequence(s);
  const edit = selectEditClock(s);
  const grid = selectPictureRate(s);
  const heldAt = selectHoldTimes(s);
  const frames = grid ? selectExportFrames(s) : null;
  // Where a stopped element waits: the export's frame (lib/stoppedFrame.ts), anywhere for media seen off the grid.
  const offGrid = grid !== null && seenOffGrid(p, el, grid);
  const stopped = (spot: SequenceSpot) => stoppedPicture(seq, spot, heldAt, frames, offGrid);
  const c: Tick = {
    seq,
    heldAt,
    rate: s.playbackRate || 1,
    win: s.playWindow,
    grid,
    frame: grid ? grid.den / grid.num : 1 / 30,
    frames,
    rest: (spot) => stopped(spot).rest,
    now,
  };
  const head: Playhead = { currentTime: s.currentTime, insertPlayhead: s.insertPlayhead };
  const moved = p.written !== null && !samePlayhead(head, p.written);

  if (!s.playing) {
    dropEarly(p);
    if (p.mode.kind !== "idle") pauseOwn(p, el);
    p.mode = { kind: "idle" };
    p.seq = seq;
    showActive(p, now);
    // The element waits on the export's frame at the playhead (lib/stoppedFrame.ts), the playhead keeping its own time.
    const restOf = (at: Playhead) => {
      const spot = locate(seq, at, edit);
      return { spot, pic: spot ? stopped(spot) : { rest: shownTime(seq, at, heldAt), from: at.currentTime, frame: null, until: null, own: false } };
    };
    let at = head;
    let { spot, pic } = restOf(at);
    const sync = stoppedSync(at, p.written, el, pic.rest, ownTrack(seq, at), p.rested);
    if (sync === "mirror") {
      // The element moved by itself (playback stopped there): the playhead goes there, the element to its frame.
      at = { currentTime: el.currentTime, insertPlayhead: null };
      write(p, at);
      ({ spot, pic } = restOf(at));
    }
    if (sync === "follow" || (sync === "mirror" && Math.abs(pic.rest - el.currentTime) > 1e-4)) el.currentTime = frameSeekTime(pic.rest);
    p.written = at;
    p.rested = el.currentTime;
    stillWhileStopped(p.still, el, spot ? spotEdited(seq, spot) : null, pic);
    prefetch(p, c, spot);
    return;
  }
  p.rested = null;

  // Playing: (re)start from the store's playhead whenever it moved or the edit changed.
  if (p.mode.kind === "idle" || moved || p.seq !== seq) {
    const why = p.mode.kind === "idle" ? "start" : moved ? "seek" : "edit";
    // What it may have played on from the store's playhead: the store played it, or it played on since it was written.
    const startedAt = p.starting?.el === el ? p.starting.at : null;
    const since = playedSince(why, !el.paused, startedAt, lastTick, now);
    dropEarly(p);
    // The edit's clock is anchored afresh (lib/preroll.ts).
    resetAnchor(p);
    p.seq = seq;
    const spot = locate(seq, head, edit);
    // The stopped picture's still stays over a start from where it was stopped (lib/stoppedStill.ts), else comes down.
    if (!(why === "start" && spot && keepStill(p.still, spotEdited(seq, spot), now))) dropStill(p.still);
    if (!spot) {
      stop(p);
      return;
    }
    enter(p, c, spot, since);
  }

  // How far the piece playing has got, and whether it's over.
  const mode = p.mode;
  let playing = shown(p);
  if (mode.kind === "idle" || !playing) return;
  let offset: number;
  let over: boolean;
  let spill: number;
  let respeeding = false;
  if (mode.kind === "media") {
    const piece = mode.piece;
    // The preview's speed changed: handed over to the other element at it, not changed on this one (lib/respeed.ts).
    // Before the piece's end, or a played stretch's, whichever comes first.
    const to = c.win ? windowTo(seq, c.win) : Infinity;
    const before = to < piece.at + piece.length ? piece.start + Math.max(0, to - piece.at) * piece.rate : piece.end;
    respeeding = respeedTick(p, playing, c.rate * piece.rate, before, c.grid !== null, now);
    playing = shown(p) ?? playing;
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
    // A frame held over it while it was seeked onto the one held here (lib/previewElements.ts `holdOn`): down once there.
    if (p.bridge.on && p.picture === p.active) showActive(p, now);
    offset = offsetIn(mode, playing, now);
    over = offset >= mode.piece.length;
    spill = holdOffset(mode.clock, now) - mode.piece.length;
  }

  // The stopped picture held over the start: down once the edit's clock leaves its frame (lib/stoppedStill.ts).
  if (p.still.on) {
    const first = c.grid && mode.kind === "media" ? (c.frames?.first(mode.index) ?? null) : null;
    if (stillDue(p.still, playing, p.presented[p.active], first, c.grid, mode.piece.at + offset, now, p.seekedAt[p.active])) dropStill(p.still);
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
    if (!respeeding) {
      earlyPicture(p, c, { index: mode.index, offset }, playing, mode.kind === "hold" ? Math.max(0, mode.clock.startedAt - now) : 0, back);
      anchorClock(p, now, mode.piece.at + offset, playingRate(mode.kind, playing.playbackRate, mode.kind === "media" ? mode.piece.rate : 1, c.rate));
    }
    // The bridge comes down once the element behind it presents its frame, a speed change under way or not — once
    // the picture's due to leave it is decided: due with nothing ready, it's kept as the late hold (`holdLate`).
    if (mode.kind === "media") revealBridge(p, c, playing);
    if (!readoutWaits) write(p, playheadAt(seq, { index: mode.index, offset }));
  }

  const after = useEditorStore.getState();
  c.win = after.playWindow;
  // Unless the readout waited: then the playhead is as last written.
  p.lastTick = !after.playing ? null : p.written !== written ? now : lastTick;
  if (!after.playing || respeeding) return;
  // From where playback is, not the store's readout: that waits before an end in a hidden tab, and timed from it the
  // element still on screen in the page's last frame was never due to be seeked for the jumps after.
  const spot = p.seq === seq ? playingSpot(p, now) : null;
  prefetch(p, c, spot ?? locate(seq, after, edit), true);
  if (spot) planEarly(p, c, spot);
}

/**
 * `el` is now the element in `slot` (a ref callback; null: none). A new one
 * (the media mounted again) waits on nothing yet, and shows the edit from the
 * store's playhead — paused there, or playing (or holding) from there — not
 * the other way round: at 0, it would take the playhead back to the start.
 */
export function attachElement(p: PlayerState, slot: Slot, el: HTMLMediaElement | null): void {
  const was = p.els[slot];
  if (el !== was) dropEarly(p);
  p.els[slot] = el;
  if (el && el !== was) {
    if (p.parked?.slot === slot) p.parked = null;
    if (slot === p.active) {
      p.written = null;
      p.rested = null;
      p.mode = { kind: "idle" };
      dropStill(p.still);
    }
    p.picture = p.active;
    p.drawn[slot] = false;
    p.onFor[slot] = 0;
    p.stale[slot] = null;
    watchElement(p, slot, el);
  }
  if (el && slot === p.active) {
    showPicture(p, slot);
    useEditorStore.getState().setVideoEl(el);
  } else if (el) {
    styleAttached(p, slot);
  } else if (slot === p.active) {
    useEditorStore.getState().setVideoEl(null);
  }
}

/** The bridge's canvas (lib/pictureBridge.ts): the page's (null: gone, and its still element with it). */
export function attachBridge(p: PlayerState, canvas: HTMLCanvasElement | null): void {
  if (!canvas) releaseBridge(p.bridge);
  attachBridgeCanvas(p.bridge, canvas);
}

/** The stopped picture's canvas (lib/stoppedStill.ts): the page's (null: gone). */
export function attachStill(p: PlayerState, canvas: HTMLCanvasElement | null): void {
  attachStillCanvas(p.still, canvas);
}

/** `el` started playing (its `play` event, at `at` ms): played by the store, playback starts. */
export function elementPlayed(p: PlayerState, el: HTMLMediaElement, at: number): void {
  if (el !== p.els[p.active]) return;
  // Played by the store (inside the click or key press): its start is measured too.
  playedElsewhere(p, el, at);
  if (!useEditorStore.getState().playing) useEditorStore.getState().setPlaying(true);
}

/** `el` paused (its `pause` event): only a pause from elsewhere stops playback. */
export function elementPaused(p: PlayerState, el: HTMLMediaElement): void {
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
}

/** New media in `el` (its `emptied` event: another project's, or the same loaded again): its picture is new to the screen. */
export function elementEmptied(p: PlayerState, el: HTMLMediaElement): void {
  const slot = p.els.indexOf(el);
  if (slot === 0 || slot === 1) resetDrawn(p, slot);
  if (slot === p.active) dropStill(p.still);
}
