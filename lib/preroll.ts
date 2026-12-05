/**
 * Starting the media that plays after a jump before the jump, so the edit's
 * clock runs on through it, and silencing the media playing at the same
 * moment, so its sound ends where its piece does (hooks/useSequencePlayer.ts).
 *
 * A media element's clock is the time of the sound being heard. Played, it
 * stands still until its first sound has gone through to the output (60–90
 * ms through Chromium's own output, measured on PipeWire; ~15 ms through Web
 * Audio), and paused, it leaves what it had handed to the output to be heard.
 * The player used to start the next element at a piece's end: the edit's
 * clock stood still that long at every jump (78 ms each, the edit playing at
 * 0.92×), and the element it left sounded on past the end (77 ms of what was
 * cut, at every cut).
 *
 * Started early by as long as its clock takes to start (its lead, measured
 * each time the player plays an element: {@link clockStart}), the next
 * element's clock starts at the jump; turned down at that moment
 * ({@link QUIET_VOLUME}), the element playing falls silent as the next one's
 * sound comes in (Chromium starts one 5 ms after the other goes quiet,
 * measured: whatever the lead). A lead varies (±15 ms), and what each jump
 * starts late or early would add up, so the edit's clock is read against the
 * wall clock as it plays ({@link editDrift}) and what it's behind (or ahead)
 * goes into the next lead ({@link prerollLead}): the edit stays within a
 * jump's error of the wall clock, not drifting off it.
 */
import type { EditSequence } from "./sequence";
import { HANDOVER_VSYNCS, MARGIN_VSYNC_MS, pictureTarget } from "./pictureHandover";
import { spotEdited, windowEnd, windowTo, type HeldAt, type PlayWindow, type SequenceSpot } from "./sequencePlayback";

/** Where the sound playing from a spot stops next, and what plays on. */
export interface SoundStop {
  /** Edited seconds where it stops. */
  at: number;
  /** The media time the element playing gets there at; null from a pause, which plays no element. */
  end: number | null;
  /**
   * The media time the waiting element plays on from (a jump, a played
   * stretch going round), and the piece it plays; null when nothing plays on
   * (a pause, the edit's end, a stretch that stops there).
   */
  next: number | null;
  index: number | null;
}

/**
 * The next place from `spot` where what's heard changes: playing media, the
 * next place the picture leaves it (lib/pictureHandover.ts `pictureTarget`: a
 * jump, a pause, the edit's end, the end of the stretch `win` being played);
 * in a pause, the end of its run of pauses, whichever element plays on from
 * there (the one waiting after a jump, the one holding the frame where the
 * media goes on from it). Null when the rest plays straight on to the end of
 * the media.
 */
export function soundStop(seq: EditSequence, spot: SequenceSpot, heldAt: HeldAt, win: PlayWindow | null): SoundStop | null {
  const { pieces } = seq;
  if (pieces[spot.index]?.kind === "hold") {
    let i = spot.index;
    while (pieces[i]?.kind === "hold") i++;
    const after = pieces[i];
    const at = after ? after.at : seq.length;
    // A played stretch ending first (or there) is the picture's target, as from media.
    const ends = win !== null && windowTo(seq, win) <= at + 1e-3;
    if (!ends) return after?.kind === "media" ? { at: after.at, end: null, next: after.start, index: i } : null;
  }
  const target = pictureTarget(seq, spot, heldAt, win, true);
  if (!target) return null;
  // The piece playing as the stop comes.
  const before = target.window ? pieces.findLast((p) => p.at < target.at - 1e-6) : pieces[target.index - 1];
  if (!before) return null;
  const end = before.kind === "media" ? (target.window ? before.start + Math.min(target.at - before.at, before.length) * before.rate : before.end) : null;
  let index: number | null = null;
  if (target.window) {
    const round = win ? windowEnd(seq, win, windowTo(seq, win)) : null;
    if (round?.kind === "loop" && pieces[round.from.index]?.kind === "media") index = round.from.index;
  } else if (pieces[target.index]?.kind === "media") index = target.index;
  if (end === null && index === null) return null;
  return { at: target.at, end, next: index === null ? null : target.start, index };
}

/**
 * Whether the media playing on after `stop` plays long enough to be started
 * early, at `rate`, with a lead of `leadMs`: started early, its element runs
 * up to about that far ahead of the edit's clock, and its picture with it, so
 * before the picture leaves it again (the next jump, a played stretch's end)
 * there must be that much more than the picture's handover margin — else a
 * frame past its end shows before the jump has even come (29.97 fps: a played
 * stretch ending 30 ms past a cut). Shorter, it starts at the jump, as it would
 * have. True when nothing plays on.
 */
export function prerollFits(seq: EditSequence, stop: SoundStop, heldAt: HeldAt, win: PlayWindow | null, leadMs: number, rate: number): boolean {
  if (stop.index === null) return true;
  const to = win ? windowTo(seq, win) : Infinity;
  const round = win ? windowEnd(seq, win, to) : null;
  // Going round: the stop is the stretch's end, or a jump up to a millisecond before it (lib/pictureHandover.ts `pictureTarget`).
  const wraps = round?.kind === "loop" && to - stop.at > -1e-6 && to - stop.at <= 1e-3 + 1e-6;
  const from = wraps ? round.from : { index: stop.index, offset: 0 };
  const next = pictureTarget(seq, from, heldAt, win, true);
  if (!next) return true;
  return ((next.at - spotEdited(seq, from)) * 1000) / rate >= leadMs + HANDOVER_VSYNCS.ROUGH * MARGIN_VSYNC_MS;
}

/**
 * Whether an element started early for the media after a run of pauses
 * plays on as the run steps into another of its pauses, one holding the
 * frame at media time `at`: started in the pause before (the last is shorter
 * than the lead), it's still the run's end it was started for. The standby,
 * waiting on that media, does; the element holding the frame (`held`),
 * started from media time `from`, does from that very frame, and else is
 * stopped to show the other.
 */
export function playsOnThrough(held: boolean, from: number, at: number): boolean {
  return !held || Math.abs(from - at) < 1e-3;
}

/**
 * The volume the element playing is turned down to as the jump starts:
 * −120 dB, under what any output resolves. Not muted, nor 0: Chromium moves a
 * muted element's sound to a sink that plays nothing, and its clock jumps
 * forward by the output's latency as it does (35–60 ms, measured), so the
 * piece ended that much early (a pause after it started early, the edit ran
 * fast).
 */
export const QUIET_VOLUME = 1e-6;

/** How many of the latest leads {@link prerollLead} takes the median of. */
export const LEAD_SAMPLES = 9;

/** The most (ms) the edit's drift moves a lead by: one jump makes up for that much of it at most. */
export const DRIFT_MAX_MS = 40;

/**
 * How many of the latest drift readings {@link prerollLead} takes the median
 * of, and the fewest it goes by: two fit in a word's piece between cuts
 * (0.15 s), read from {@link SETTLE_MS} after it starts to the next jump's
 * early start.
 */
export const DRIFT_SAMPLES = 8;
export const DRIFT_READINGS = 2;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Where the edit's clock stood against the wall clock when its drift started being read: wall ms, edited s, speed. */
export interface DriftZero {
  wall: number;
  edited: number;
  rate: number;
}

/**
 * How far (ms) the edit's clock is behind the wall clock (ahead: negative)
 * at wall time `now` with the playhead at edited second `edited`, since
 * `zero`: at its speed, it should have played the time since.
 */
export function editDrift(zero: DriftZero, now: number, edited: number): number {
  return now - zero.wall - ((edited - zero.edited) * 1000) / zero.rate;
}

/**
 * How long (ms) the edit's drift isn't read after its clock changes hands —
 * the element it follows started — once that clock runs: past a start's
 * stutter (~20 ms), well short of a word. Read only 300 ms after each element
 * was played (the one started early for the next jump too), a run of words
 * between cuts was never read, and what each jump's lead was off by added up
 * (22 ms a jump, measured: 0.85× over 27 of them).
 */
export const SETTLE_MS = 40;

/** How long (ms) the edit's drift isn't read after a start no lead has been measured for yet: longer than any. */
const UNMEASURED_SETTLE_MS = 300;

/**
 * When (ms) the edit's drift is read again, its clock changing hands at
 * `now`: {@link SETTLE_MS} after the clock it now follows starts — about now
 * for an element started early (`lead` 0), `lead` ms on for one only now
 * played — or {@link UNMEASURED_SETTLE_MS} on where no lead is known (null).
 */
export function driftSettledAt(now: number, lead: number | null): number {
  return now + (lead === null ? UNMEASURED_SETTLE_MS : Math.max(0, lead) + SETTLE_MS);
}

/**
 * How long (ms) before a jump to start the element that plays after it: the
 * median of its latest measured leads, plus the median of the drift readings
 * (behind: start earlier; ahead: later), at most {@link DRIFT_MAX_MS} of it.
 * `drifts` are those read since the edit's clock last changed hands (the
 * last jump's error in them): without {@link DRIFT_READINGS} of those, none —
 * the jump before has made up for what was read before it. Below 0, after the jump: a
 * clock through Web Audio moves as if it had started before it was played
 * (the graph fills up in a burst), and an edit ahead waits for the wall
 * clock; never more than {@link DRIFT_MAX_MS} after it. 0 (start at the jump,
 * as without a pre-roll) until a lead has been measured.
 */
export function prerollLead(leads: readonly number[], drifts: readonly number[]): number {
  if (leads.length === 0) return 0;
  const drift = drifts.length >= DRIFT_READINGS ? median(drifts.slice(-DRIFT_SAMPLES)) : 0;
  return Math.max(-DRIFT_MAX_MS, median(leads) + Math.max(-DRIFT_MAX_MS, Math.min(DRIFT_MAX_MS, drift)));
}

/**
 * Seconds of play (wall time) an element's clock has to have run past where
 * it started before its start is read from it: past the stutter clocks have
 * as they start. Chromium's own moves ~20 ms, stands still, then catches up;
 * one playing through Web Audio moves in the graph's 21 ms steps, the first
 * few in a burst ahead of its line (read at 60 ms in, it seemed to have
 * started before it was played).
 */
export const STEADY_S = 0.15;

/** How many readings past {@link STEADY_S} {@link clockStart} takes: a clock in steps lags its line between them. */
export const STEADY_READINGS = 3;

/** A reading of an element's clock: when (ms) and its time (media seconds). */
export interface ClockReading {
  at: number;
  t: number;
}

/**
 * When (ms) the clock of an element played from media time `from` at speed
 * `rate` started running: its readings taken once it has run steadily
 * ({@link STEADY_S} in), each traced back to `from`, their median. Null until
 * {@link STEADY_READINGS} such readings.
 */
export function clockStart(readings: readonly ClockReading[], from: number, rate: number): number | null {
  if (!(rate > 0)) return null;
  const starts = readings.filter((r) => (r.t - from) / rate >= STEADY_S).map((r) => r.at - ((r.t - from) / rate) * 1000);
  return starts.length < STEADY_READINGS ? null : median(starts);
}
