/**
 * Playing the edit in the preview, as decisions the player
 * (hooks/useSequencePlayer.ts) acts on: where the playhead is in the edit's
 * sequence (lib/sequence.ts), what happens when the piece playing ends, which
 * frame a second media element should be waiting on so a jump plays without
 * a stall, when the player next has something to do (a hidden tab has no
 * animation frames to poll with), how far into a pause its clock has got,
 * when a played stretch (Play Around, Play Range) is over, and which pause's
 * room tone the preview's audio plays, at what level and until when
 * (hooks/usePreviewAudio.ts). When the picture goes over to the second
 * element ahead of a piece's end is lib/pictureHandover.ts.
 *
 * The store's playhead is a time of the recording (`currentTime`, what the
 * media element shows; inside a pause, its point) and, inside a pause or a
 * copy, which one and how far in (`insertPlayhead`). Edited time is where
 * that is on the edit. Through a pause the element shows the frame the
 * export holds there, which needn't be the one at its point
 * (lib/pauseFrames.ts): where it waits is the player's to decide (`holdTimes`,
 * `shownTime`).
 */
import type { PlacedInsertion } from "./insertions";
import type { Insertion } from "./types";
import type { EditSequence, MediaPiece, Piece } from "./sequence";
import type { EditClock } from "./clocks";

const EPS = 1e-4;

/** The store's playhead (lib/store/playbackSlice.ts). */
export interface Playhead {
  currentTime: number;
  insertPlayhead: { id: number; offset: number } | null;
}

/** Whether two playheads are the same (to a microsecond). */
export function samePlayhead(a: Playhead, b: Playhead): boolean {
  const ia = a.insertPlayhead;
  const ib = b.insertPlayhead;
  return (
    Math.abs(a.currentTime - b.currentTime) < 1e-6 &&
    (ia === ib || (!!ia && !!ib && ia.id === ib.id && Math.abs(ia.offset - ib.offset) < 1e-6))
  );
}

/** How far (seconds) a stopped element may be from what it should show before it counts as elsewhere. */
const STOPPED_EPS = 0.005;

/**
 * While playback is stopped, what the element showing the edit does about
 * the store's playhead `head`, the element being at media time `el` and
 * `want` the time that shows the playhead ({@link shownTime}). `written` is
 * the playhead the player last wrote or followed: null when it hasn't yet,
 * as with an element just mounted, which is at 0.
 * - "follow": seek the element to `want`. A playhead the element hasn't
 *   shown yet; one the store moved without seeking it (an edit or an undo
 *   took away the copy it was in); and one whose frame is the playhead's to
 *   say, not its own time: inside a pause or a copy, or at the edit's end,
 *   on its last frame (an edit can change the frame a pause holds, or the
 *   edit's last, without moving the playhead).
 * - "mirror": the element was moved by something else (a seek on it): the
 *   store's playhead goes there.
 * - "stay": it shows the playhead, or is still seeking.
 */
export function stoppedSync(
  head: Playhead,
  written: Playhead | null,
  el: { currentTime: number; seeking: boolean },
  want: number
): "follow" | "mirror" | "stay" {
  if (el.seeking || Math.abs(want - el.currentTime) <= STOPPED_EPS) return "stay";
  const derived = Boolean(head.insertPlayhead) || Math.abs(want - head.currentTime) > STOPPED_EPS;
  if (written === null || !samePlayhead(head, written) || derived) return "follow";
  return "mirror";
}

/** The playhead's place in the sequence: the piece, and edited seconds into it. */
export interface SequenceSpot {
  index: number;
  offset: number;
}

/**
 * Where the playhead is in the sequence: inside its insertion (a pause or a
 * copy) when it has one, else in the media piece of the recording's own
 * track at `currentTime` (the next one when that's cut). Null for an empty
 * edit, or a playhead past the end.
 */
export function locate(seq: EditSequence, head: Playhead, edit: EditClock): SequenceSpot | null {
  const { pieces } = seq;
  if (pieces.length === 0) return null;
  if (head.insertPlayhead) {
    const { id, offset } = head.insertPlayhead;
    const index = pieces.findIndex((p) => p.insertion?.id === id);
    if (index >= 0) return { index, offset: Math.min(Math.max(0, offset), pieces[index].length) };
  }
  const t = head.currentTime;
  // The recording's own piece holding `t`.
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.kind === "media" && p.insertion === null && t >= p.start - EPS && t < p.end - EPS) {
      return { index: i, offset: Math.max(0, (t - p.start) / p.rate) };
    }
  }
  // Inside a cut (or at the very end): the first piece playing from there on.
  const at = edit.toEdited(t, "after");
  return spotAtEdited(seq, at);
}

/** The piece and offset at edited second `e` (clamped to the edit). */
export function spotAtEdited(seq: EditSequence, e: number): SequenceSpot | null {
  const { pieces } = seq;
  if (pieces.length === 0) return null;
  const clamped = Math.min(Math.max(0, e), seq.length);
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (clamped < p.at + p.length - EPS || i === pieces.length - 1) {
      return { index: i, offset: Math.min(Math.max(0, clamped - p.at), p.length) };
    }
  }
  return null;
}

/** Edited seconds of a spot. */
export function spotEdited(seq: EditSequence, spot: SequenceSpot): number {
  return seq.pieces[spot.index].at + spot.offset;
}

/** The playhead for a spot: what the store should hold, and the media time the element shows. */
export function playheadAt(seq: EditSequence, spot: SequenceSpot): Playhead {
  const p = seq.pieces[spot.index];
  if (p.kind === "hold") {
    // At the pause's point on the recording; the element shows the frame it holds ({@link shownTime}).
    return { currentTime: p.insertion.point, insertPlayhead: { id: p.insertion.id, offset: spot.offset } };
  }
  const t = p.start + spot.offset * p.rate;
  return { currentTime: Math.min(t, p.end), insertPlayhead: p.insertion ? { id: p.insertion.id, offset: spot.offset } : null };
}

/**
 * The playhead once an edit (or an undo or redo) has changed the insertions
 * from `before` to `after`, or null when it stands. Inside a pause or a copy,
 * it goes where `carry` takes the points inside them — the carry the history
 * takes the markers through too (lib/insertionCarry.ts `editCarry`), so it
 * stays on what a marker there would mark. One `carry` leaves alone
 * (undefined) it stays in, within its new length. Out of one (null, or one
 * that's gone), it's back on the recording: at a pause's point, or at a
 * copy's anchor. In a copy, it shows the copy's own frame; carried into
 * another pause, the point it was at when that one has the same anchor (a
 * split pause's other half), else that one's anchor.
 */
export function playheadAfterEdit(
  head: Playhead,
  before: readonly Insertion[],
  after: readonly Insertion[],
  carry: (id: number, offset: number) => Playhead["insertPlayhead"] | undefined
): Playhead | null {
  const inside = head.insertPlayhead;
  if (!inside || before === after) return null;
  const to = carry(inside.id, inside.offset);
  const into = to === undefined ? inside : to;
  const now = into && after.find((i) => i.id === into.id);
  if (!into || !now) {
    const was = before.find((i) => i.id === inside.id);
    return { currentTime: was?.fill.kind === "range" ? was.at : head.currentTime, insertPlayhead: null };
  }
  const offset = Math.min(Math.max(0, into.offset), now.duration);
  // A pause at the same anchor (the other half of a split one) holds the
  // same frame: where a cut took the anchor in, that's not the anchor.
  const sameAnchor = now.id === inside.id || before.find((i) => i.id === inside.id)?.at === now.at;
  const currentTime =
    now.fill.kind === "range"
      ? Math.min(now.fill.start + offset * now.fill.rate, now.fill.end)
      : sameAnchor
        ? head.currentTime
        : now.at;
  if (now.id === inside.id && offset === inside.offset && Math.abs(currentTime - head.currentTime) < 1e-9) return null;
  return { currentTime, insertPlayhead: { id: now.id, offset } };
}

/** Whether `next` plays on from where media piece `piece` ends, with no seek. */
export function continues(piece: MediaPiece, next: Piece | undefined): boolean {
  return next?.kind === "media" && Math.abs(next.start - piece.end) < 1e-3;
}

/**
 * Where the media before a hold at `index` ends, or — a pause opening the
 * edit — where the first media after it starts: the media its room tone is
 * the level of, as the export's (lib/sequence.ts `exportRanges`), and for
 * sound alone where the element waits through it ({@link holdTimes}).
 */
export function holdFrame(seq: EditSequence, index: number): number {
  const { pieces } = seq;
  for (let i = index - 1; i >= 0; i--) {
    const p = pieces[i];
    if (p.kind === "media") return p.end;
  }
  for (let i = index + 1; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.kind === "media") return p.start;
  }
  const hold = pieces[index];
  return hold?.kind === "hold" ? hold.insertion.point : 0;
}

/**
 * Where the media element waits through the hold at piece `index`: the media
 * time that shows the frame it holds. At the sequence's length (one past its
 * last piece), where it waits once the edit is over: on its last frame.
 */
export type HeldAt = (index: number) => number;

/**
 * Where the element waits through each hold of `seq`: on the frame the
 * export holds there (`frames`, by piece index: lib/pauseFrames.ts; the
 * edit's last frame at the sequence's length), or — sound alone, which has
 * no frame — where the media before it ends (or, opening the edit, the first
 * after it starts: {@link holdFrame}), which is where the media after it
 * usually plays on from.
 */
export function holdTimes(seq: EditSequence, frames: ReadonlyMap<number, { time: number }> | null): HeldAt {
  return (index) => frames?.get(index)?.time ?? holdFrame(seq, index);
}

/**
 * Whether `head` is where the edit ends: at the end of its last piece, when
 * that's media (a pause ending the edit holds its own frame). The frame
 * there is the edit's last, not the one after its end.
 */
export function atEditEnd(seq: EditSequence, head: Playhead): boolean {
  const last = seq.pieces[seq.pieces.length - 1];
  if (!last || last.kind !== "media") return false;
  const inside = head.insertPlayhead;
  if (last.insertion) return !!inside && inside.id === last.insertion.id && inside.offset >= last.length - EPS;
  return !inside && Math.abs(head.currentTime - last.end) < EPS;
}

/**
 * The media time the element shows for playhead `head`: inside a pause,
 * where it waits through it (`heldAt`); at the edit's end, on its last frame
 * (`heldAt` past the last piece) — the frame at the end itself is the first
 * one after it, cut; else the playhead's own.
 */
export function shownTime(seq: EditSequence, head: Playhead, heldAt: HeldAt): number {
  const inside = head.insertPlayhead;
  if (inside) {
    const index = seq.pieces.findIndex((p) => p.kind === "hold" && p.insertion.id === inside.id);
    if (index >= 0) return heldAt(index);
  }
  if (atEditEnd(seq, head)) return heldAt(seq.pieces.length);
  return head.currentTime;
}

/** How far past a time a seek goes to show the frame holding it ({@link frameSeekTime}). */
export const FRAME_SEEK_NUDGE_S = 1e-6;

/**
 * The time to seek a media element to for the frame holding media time `t`:
 * a microsecond on. A browser truncates a seek's time to microseconds where a
 * frame's own time is rounded to them, so a seek right onto the start of a
 * frame (a cut's far side on a frame boundary) lands on the frame before it:
 * the last one cut. Nothing hears a microsecond.
 */
export function frameSeekTime(t: number): number {
  return t + FRAME_SEEK_NUDGE_S;
}

/**
 * The next piece from `index` on that the element showing the edit can't
 * just play on into, and the media time it starts at: media after a jump in
 * the recording, or a pause whose frame (`heldAt`) isn't where the element
 * got to — after a pause, the frame it waited on. What a second element
 * should be seeked to ahead of time, to take over there without a seek's
 * stall. Past the last piece (`index` the sequence's length), the edit's end,
 * when the frame it ends on (`heldAt`) isn't where the element stops: the
 * element playing would stop past it. Null when the rest plays straight on.
 */
export function nextJump(seq: EditSequence, index: number, heldAt: HeldAt = holdTimes(seq, null)): { index: number; start: number } | null {
  const { pieces } = seq;
  const here = pieces[index];
  if (!here) return null;
  // Where the element is once the piece at `index` is over: a media piece's end, the frame a pause waits on.
  let at = here.kind === "media" ? here.end : heldAt(index);
  for (let i = index + 1; i <= pieces.length; i++) {
    const p = pieces[i];
    const start = !p || p.kind === "hold" ? heldAt(i) : p.start;
    if (Math.abs(start - at) >= 1e-3) return { index: i, start };
    if (!p) return null;
    at = p.kind === "media" ? p.end : start;
  }
  return null;
}

/** What happens when the piece at `index` has played to its end. */
export type Step =
  /** Play on in the same element (the next piece continues it): just its speed, maybe. */
  | { kind: "continue"; index: number }
  /** A pause: hold the frame, run the clock. */
  | { kind: "hold"; index: number }
  /** Media elsewhere in the recording: switch to it (the standby element, if it waits there). */
  | { kind: "jump"; index: number }
  /** The edit is over. */
  | { kind: "end" };

export function stepAfter(seq: EditSequence, index: number, heldAt: HeldAt = holdTimes(seq, null)): Step {
  const { pieces } = seq;
  const next = pieces[index + 1];
  if (!next) return { kind: "end" };
  if (next.kind === "hold") return { kind: "hold", index: index + 1 };
  const here = pieces[index];
  if (here.kind === "media") return continues(here, next) ? { kind: "continue", index: index + 1 } : { kind: "jump", index: index + 1 };
  // After a pause: the element waits on the frame it holds (`heldAt`), played on from only where the media starts there.
  return Math.abs(next.start - heldAt(index)) < 1e-3 ? { kind: "continue", index: index + 1 } : { kind: "jump", index: index + 1 };
}

/**
 * Seconds of real time until the player next has something to do, playing
 * from `spot` at playback speed `rate` (the preview's speed control): the
 * piece playing ends, or the stretch `win` it plays (Play Around, Play Range)
 * does, whichever comes first. When a hidden tab's timer should next wake the
 * player, so a stretch ending partway through a piece stops (or goes round)
 * there, not up to a timer's period later. Edited time runs at `rate` whatever
 * the piece's own speed. Never less than a few milliseconds.
 */
export function wakeIn(seq: EditSequence, spot: SequenceSpot, rate: number, win: PlayWindow | null = null): number {
  const p = seq.pieces[spot.index];
  let left = p.length - spot.offset;
  if (win) left = Math.min(left, windowTo(seq, win) - spotEdited(seq, spot));
  return Math.max(0.005, left / Math.max(0.0625, rate));
}

/**
 * A hidden tab's next wake-up while playing from `spot`: at the next thing
 * to do ({@link wakeIn}) when it comes within `periodMs`, the time readout's
 * tick, else at that tick. `quiet` when it's the end that comes first: the
 * player then leaves the readout as it is until the end. A readout write sets
 * off a render, and one still running when the end is due holds the end back
 * for as long as it runs (tens of milliseconds, measured).
 */
export function hiddenWake(
  seq: EditSequence,
  spot: SequenceSpot,
  rate: number,
  win: PlayWindow | null,
  periodMs: number
): { ms: number; quiet: boolean } {
  const due = wakeIn(seq, spot, rate, win) * 1000;
  return due < periodMs ? { ms: due, quiet: true } : { ms: periodMs, quiet: false };
}

/** The pause a placed insertion list has at `id`, if it's a pause. */
export function pauseOf(placed: readonly PlacedInsertion[], id: number): PlacedInsertion | null {
  const p = placed.find((x) => x.id === id);
  return p && p.fill.kind === "pause" ? p : null;
}

/**
 * The pause whose room tone media element `el` plays now, if any: the one
 * the playhead is in while playing, and only for the element showing the
 * edit (the standby waits silent, or both would play it, louder than the
 * export). A copy is an insertion too, but it plays the recording: no room
 * tone there.
 */
export function heldPause<E>(
  placed: readonly PlacedInsertion[],
  s: { playing: boolean; insertPlayhead: Playhead["insertPlayhead"]; videoEl: E | null },
  el: E
): PlacedInsertion | null {
  if (!s.playing || !s.insertPlayhead || s.videoEl !== el) return null;
  return pauseOf(placed, s.insertPlayhead.id);
}

type Showing<E> = { playing: boolean; videoEl: E | null };

/**
 * Whether media element `el` starts showing the edit, playing, as the store
 * goes from `prev` to `s`: playback starting on it (in a pause too, which
 * plays nothing on the element, so there's no `play` event), or handed over
 * to it at a jump. Its audio starts there (hooks/usePreviewAudio.ts), which
 * for a key press or click that starts playback is inside it: the store tells
 * its subscribers synchronously.
 */
export function startsShowing<E>(s: Showing<E>, prev: Showing<E>, el: E): boolean {
  return s.playing && s.videoEl === el && !(prev.playing && prev.videoEl === el);
}

/**
 * The room tone through the pause at `spot`, as the export plays it
 * (lib/sequence.ts `exportRanges`): pauses one after another are one run,
 * held on one frame, at the level `toneAt` gives that frame (0: silence), and
 * the tone fades out where the run ends, `left` edited seconds from `spot`.
 */
export function holdTone(
  seq: EditSequence,
  spot: SequenceSpot,
  toneAt: (point: number) => number | null
): { level: number; left: number } {
  const { pieces } = seq;
  let last = spot.index;
  while (pieces[last + 1]?.kind === "hold") last++;
  const end = pieces[last].at + pieces[last].length;
  return { level: toneAt(holdFrame(seq, spot.index)) ?? 0, left: Math.max(0, end - spotEdited(seq, spot)) };
}

/**
 * A pause being held: `from` edited seconds into it at `startedAt`
 * (milliseconds, performance.now()), running at preview speed `rate` since.
 */
export interface HoldClock {
  from: number;
  startedAt: number;
  rate: number;
}

/** Edited seconds into the pause at `now`. */
export function holdOffset(clock: HoldClock, now: number): number {
  return clock.from + (Math.max(0, now - clock.startedAt) / 1000) * clock.rate;
}

/**
 * The clock once the preview's speed is `rate` at `now`: what's held so far
 * stays held at the speed it ran at, so a change of speed mid-pause doesn't
 * move the playhead. The same clock when the speed hasn't changed.
 */
export function holdAtRate(clock: HoldClock, now: number, rate: number): HoldClock {
  if (rate === clock.rate) return clock;
  return { from: holdOffset(clock, now), startedAt: now, rate };
}

/** A stretch of the edit to play, then stop or go round again (Play Around, Play Range). */
export interface PlayWindow {
  /** Edited seconds. */
  from: number;
  to: number;
  loop: boolean;
  /** Where the playhead goes back to once it's played (edited seconds); its start when absent. */
  back?: number;
}

/** How much Play Around plays either side of the point it's played around. */
export const PLAY_AROUND_S = 2;

/** The window Play Around plays around edited second `at`, inside the edit, coming back to `at`. */
export function aroundWindow(at: number, length: number, reach = PLAY_AROUND_S): PlayWindow {
  return { from: Math.max(0, at - reach), to: Math.min(length, at + reach), loop: false, back: at };
}

/** The window Play Around plays around edited [start, end] (a pause, a range): either side of it, back to its start. */
export function aroundSpanWindow(start: number, end: number, length: number, reach = PLAY_AROUND_S): PlayWindow {
  return { from: Math.max(0, start - reach), to: Math.min(length, end + reach), loop: false, back: start };
}

/**
 * Play Range: edited [start, end] round and round until stopped, where the
 * playhead then stays (it never reaches an end to go back from; `back` only
 * matters should the edit end first).
 */
export function rangeWindow(start: number, end: number): PlayWindow {
  return { from: start, to: end, loop: true, back: start };
}

/** How close (edited seconds) playback has to get to a stretch's end to have played it. */
const WINDOW_EPS = 1e-3;

/** Where (edited seconds) a stretch ends in `seq`: its end, or the edit's when that comes first. */
export function windowTo(seq: EditSequence, win: PlayWindow): number {
  return Math.min(win.to, seq.length);
}

/** What a played stretch does once it's played out. */
export type WindowEnd =
  /** Round again, from its start. */
  | { kind: "loop"; from: SequenceSpot }
  /** Stop, with the playhead back where it goes (null: nowhere to go). */
  | { kind: "stop"; back: SequenceSpot | null };

/**
 * Whether playback that has got to edited second `at` (a piece's end, once
 * it's played to it) has played `win` out, and what follows. A stretch that
 * reaches the edit's end (Play Around near it, a range up to it) ends there:
 * playback gets no further. One the edit no longer has room to loop (an edit
 * took its start away) stops. The player asks before it moves on past a
 * piece's end, so a stretch ending where a jump starts never hands playback
 * to the other element only to undo it.
 */
export function windowEnd(seq: EditSequence, win: PlayWindow | null, at: number): WindowEnd | null {
  if (!win) return null;
  const to = windowTo(seq, win);
  if (at < to - WINDOW_EPS) return null;
  const from = win.loop && win.from < to - WINDOW_EPS ? spotAtEdited(seq, win.from) : null;
  if (from) return { kind: "loop", from };
  return { kind: "stop", back: spotAtEdited(seq, win.back ?? win.from) };
}
