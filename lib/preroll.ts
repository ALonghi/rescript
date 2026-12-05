/**
 * Starting the media that plays after a jump before the jump, so the edit's
 * clock runs on through it, and silencing the media playing at the same
 * moment, so its sound ends where its piece does (lib/prerollTimer.ts).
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
 * measured: whatever the lead).
 *
 * A lead varies (±15 ms), and timed from the clock of the element playing,
 * each jump's error would add up. So the edit's clock is anchored on the wall
 * clock as playback starts ({@link DriftZero}), and each jump is timed to
 * where that anchor says the edit gets there ({@link idealAt},
 * {@link earlyStartAt}): whatever a jump started late or early is made up at
 * the next (a lead's spread; {@link DRIFT_MAX_MS} at most a jump) and at the
 * next pause, which runs as much shorter or longer ({@link holdEntry}). Timed
 * like that, a run of short pieces needn't read its clock at all: each
 * element's start is due where its own early start put it
 * ({@link untilMedia}), and no jump's error carries to the next.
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
 * Whether the media playing on after `stop` can be started early, at speed
 * `rate`. Started early, its clock starts at the jump, not a lead after it,
 * and that much sooner the picture has to leave it again (the next jump, a
 * played stretch's end): by then the element playing now has to wait seeked
 * on what comes there (`readyMs` after the jump: {@link reparkMs}), and,
 * with a `picture`, its picture has to have gone on screen the handover's
 * margin before. Not in time, a frame past the end showed (29.97 fps: a
 * played stretch ending 30 ms past a cut, in 36 of 72 rounds). Shorter than
 * that, what plays on starts at the jump, as it would have; the edit's clock
 * stands still a lead there, and makes it up later (lib/prerollTimer.ts).
 * True when nothing plays on.
 */
export function prerollFits(
  seq: EditSequence,
  stop: SoundStop,
  heldAt: HeldAt,
  win: PlayWindow | null,
  rate: number,
  readyMs: number,
  picture: boolean
): boolean {
  if (stop.index === null) return true;
  const to = win ? windowTo(seq, win) : Infinity;
  const round = win ? windowEnd(seq, win, to) : null;
  // Going round: the stop is the stretch's end, or a jump up to a millisecond before it (lib/pictureHandover.ts `pictureTarget`).
  const wraps = round?.kind === "loop" && to - stop.at > -1e-6 && to - stop.at <= 1e-3 + 1e-6;
  const from = wraps ? round.from : { index: stop.index, offset: 0 };
  const next = pictureTarget(seq, from, heldAt, win, picture);
  if (!next) return true;
  const margin = picture ? HANDOVER_VSYNCS.ROUGH * MARGIN_VSYNC_MS : 0;
  return ((next.at - spotEdited(seq, from)) * 1000) / rate >= readyMs + margin;
}

/** How many of the latest seeks {@link reparkMs} goes by. */
export const SEEK_SAMPLES = 6;

/** How long (ms) a seek is taken to take before one has been measured. */
export const SEEK_PRIOR_MS = 2 * MARGIN_VSYNC_MS;

/**
 * How long (ms) after a jump the element it leaves can wait seeked on what
 * comes next: with a `picture`, the rest of its wait off screen (it went off
 * the handover's margin before the jump, a vsync short of
 * lib/pictureHandover.ts `HIDE_FRAMES`), and its seek — the slowest of the
 * latest `seeks` (ms each), or {@link SEEK_PRIOR_MS} before any — and as much
 * longer as the page lately held up its animation frames (the longest of the
 * latest `intervals` between them past a `vsync`): a page held up seeks it
 * that much later (a 150 ms hold-up, 133 ms words: the standby never seeked
 * in time, the word played past its end).
 */
export function reparkMs(seeks: readonly number[], vsync: number, picture: boolean, intervals: readonly number[] = []): number {
  const recent = seeks.slice(-SEEK_SAMPLES);
  const seek = recent.length ? Math.max(...recent) : SEEK_PRIOR_MS;
  const held = intervals.length ? Math.max(0, Math.max(...intervals) - vsync) : 0;
  return (picture ? Math.max(vsync, MARGIN_VSYNC_MS) : 0) + seek + held;
}

/** How often (ms) a hidden tab steps while the standby is seeked to wait on what's next: its early start is put on the timer once it's there. */
export const HIDDEN_SEEK_POLL_MS = 10;

/**
 * How long (ms) before it's due an element still on screen in a hidden
 * page's last frame is seeked to wait on what comes next
 * (lib/pictureHandover.ts `mayRepark`): its seek (`readyMs`, from
 * {@link reparkMs}), the `lead` it's started early by, and a few of the hidden
 * tab's steps while it seeks ({@link HIDDEN_SEEK_POLL_MS}), so its early start
 * is on the timer before it's due.
 */
export function hiddenReparkMs(readyMs: number, lead: number): number {
  return readyMs + Math.max(0, lead) + 3 * HIDDEN_SEEK_POLL_MS;
}

/**
 * Where (media time) the element playing at `currentTime`, at speed `rate`,
 * hands playback over to the other at the preview's new speed `next` (the
 * speed changed while it plays: lib/respeed.ts): `aheadMs` of play from now
 * — time for the other to wait seeked there, its picture to go on screen and
 * its clock to start — so long as `roomMs` of play at the new speed is still
 * left there before `before` (the end of what it plays: whatever plays after
 * that starts at the new speed anyway). Null where it isn't.
 */
export function respeedAt(currentTime: number, rate: number, next: number, aheadMs: number, before: number, roomMs: number): number | null {
  if (!(rate > 0) || !(next > 0)) return null;
  const at = currentTime + (aheadMs / 1000) * rate;
  return before - at >= (roomMs / 1000) * next - 1e-9 ? at : null;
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

/**
 * The most (ms) a jump makes up of what the edit's clock is off its anchor:
 * the element playing cut short (behind) or heard on past its end (ahead) by
 * that much at most.
 */
export const DRIFT_MAX_MS = 40;

/**
 * The most (ms) the edit's clock carries to make up, jump by jump and at
 * pauses: a start's lead (a piece too short to start early), a seek at a
 * jump. Further off (the page held up, a hidden tab's timer late), it plays
 * on from where it is ({@link carried}).
 */
export const CARRY_MAX_MS = 150;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The edit's clock anchored on the wall clock: at wall time `wall` (ms) it
 * was at edited second `edited`, playing at speed `rate` (the preview's).
 */
export interface DriftZero {
  wall: number;
  edited: number;
  rate: number;
}

/** The wall time (ms) the edit's clock, anchored at `zero`, plays edited second `edited` at. */
export function idealAt(zero: DriftZero, edited: number): number {
  return zero.wall + ((edited - zero.edited) * 1000) / zero.rate;
}

/**
 * How far (ms) the edit's clock is behind its anchor (ahead: negative) at
 * wall time `now` with the playhead at edited second `edited`: at its speed,
 * it should have played the time since.
 */
export function editDrift(zero: DriftZero, now: number, edited: number): number {
  return now - idealAt(zero, edited);
}

/**
 * The anchor `zero` once the edit gets to edited second `edited` at wall
 * time `at` (ms): as it was, unless that's more than {@link CARRY_MAX_MS}
 * off it — then anchored there, the edit playing on from where it is.
 */
export function carried(zero: DriftZero, edited: number, at: number): DriftZero {
  const off = at - idealAt(zero, edited);
  return Math.abs(off) <= CARRY_MAX_MS ? zero : { ...zero, wall: zero.wall + off };
}

/**
 * The anchor `zero` once a played stretch goes round from edited second `to`
 * back to `from`: the edit's clock goes on as it ran, the stretch's length
 * on. Kept as it was, every jump after the first round read the edit as that
 * far behind, and started early by as much as a jump makes up.
 */
export function wrapped(zero: DriftZero, to: number, from: number): DriftZero {
  return { ...zero, wall: zero.wall + ((to - from) * 1000) / zero.rate };
}

/**
 * When (wall ms) to start the element that plays on at a stop the element
 * (or pause) playing gets to at `stopAt` (wall ms, by its own clock): `lead`
 * before where the edit's anchored clock gets there (`ideal`: {@link idealAt};
 * null without an anchor: the stop itself), so its clock starts there —
 * within {@link DRIFT_MAX_MS} of the stop: what the edit is off by is made up
 * there, that much at most.
 */
export function earlyStartAt(stopAt: number, ideal: number | null, lead: number): number {
  const off = ideal === null ? 0 : Math.max(-DRIFT_MAX_MS, Math.min(DRIFT_MAX_MS, stopAt - ideal));
  return stopAt - lead - off;
}

/** An element just played, its clock not yet read running (lib/previewElements.ts `readClock`): when, from where, how fast. */
export interface StartingClock {
  at: number;
  from: number;
  rate: number;
}

/**
 * Wall ms from `now` until the element playing gets to media time `end`: by
 * its clock (`currentTime`, at speed `rate`) once it runs; while it's
 * `starting`, from when its clock starts, `lead` ms after it was played —
 * however its clock reads meanwhile. Played, it stands still until then, and
 * Chromium's jumps ~20 ms and stands still again as it starts: timed from
 * that, the next jump's early start came while it hadn't played its piece
 * yet (a piece of 80 ms not started early was heard for 15–40 ms of it, and
 * the next one 50 ms early).
 */
export function untilMedia(
  end: number,
  currentTime: number,
  rate: number,
  now: number,
  starting: StartingClock | null,
  lead: number
): number {
  if (starting && starting.rate > 0) return starting.at + Math.max(0, lead) + ((end - starting.from) * 1000) / starting.rate - now;
  return ((end - currentTime) * 1000) / rate;
}

/**
 * Where a pause entered at wall time `now` (ms) starts its clock: `into`
 * edited seconds in (where its media ran on past its end before the player
 * saw it), or, its end due at `idealEnd` (wall ms: where the edit's anchored
 * clock gets there; null without an anchor), so it ends then — behind,
 * further in (a pause makes up any of it: its frame held, nothing cut);
 * ahead, waiting at its start (that long, {@link DRIFT_MAX_MS} at most).
 * `length`: edited seconds; `rate`: the preview's speed.
 */
export function holdEntry(
  length: number,
  into: number,
  now: number,
  rate: number,
  idealEnd: number | null
): { from: number; startedAt: number } {
  if (idealEnd === null || !(rate > 0)) return { from: into, startedAt: now };
  const left = ((idealEnd - now) * rate) / 1000;
  if (left > length) return { from: 0, startedAt: now + Math.min(DRIFT_MAX_MS, ((left - length) * 1000) / rate) };
  return { from: Math.min(length, length - left), startedAt: now };
}

/**
 * How long (ms) the anchor isn't set after the clock the edit follows changes
 * hands — the element it follows started — once that clock runs: past a
 * start's stutter (~20 ms).
 */
export const SETTLE_MS = 40;

/** How long (ms) it isn't set after a start no lead has been measured for yet: longer than any. */
const UNMEASURED_SETTLE_MS = 300;

/**
 * When (ms) the edit's clock can be anchored, its clock changing hands at
 * `now`: {@link SETTLE_MS} after the clock it now follows starts — about now
 * for an element started early (`lead` 0), `lead` ms on for one only now
 * played — or {@link UNMEASURED_SETTLE_MS} on where no lead is known (null).
 */
export function driftSettledAt(now: number, lead: number | null): number {
  return now + (lead === null ? UNMEASURED_SETTLE_MS : Math.max(0, lead) + SETTLE_MS);
}

/**
 * How long (ms) before a jump an element's clock takes to start: the median
 * of its latest measured leads. Below 0 (a clock through Web Audio moves as
 * if it had started before it was played: the graph fills up in a burst),
 * after the jump — {@link DRIFT_MAX_MS} at most. 0 (start at the jump, as
 * without a pre-roll) until a lead has been measured.
 */
export function prerollLead(leads: readonly number[]): number {
  if (leads.length === 0) return 0;
  return Math.max(-DRIFT_MAX_MS, median(leads));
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
