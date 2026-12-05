/**
 * Starting the media after a jump early (lib/preroll.ts): where the sound
 * playing stops next and what plays on, the lead a jump is started by, the
 * jumps' error carried into it, and reading when an element's clock started.
 * Run: bun tests/preroll-test.ts
 */
import type { FrameRate } from "../lib/exportArgs";
import { getKeepRanges } from "../lib/edits";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { heldFrames } from "../lib/pauseFrames";
import {
  carried,
  clockStart,
  DRIFT_MAX_MS,
  driftSettledAt,
  earlyStartAt,
  editDrift,
  holdEntry,
  idealAt,
  playsOnThrough,
  prerollFits,
  prerollLead,
  QUIET_VOLUME,
  reparkMs,
  respeedAt,
  SEEK_PRIOR_MS,
  SEEK_SAMPLES,
  SETTLE_MS,
  soundStop,
  STEADY_S,
  untilMedia,
  wrapped,
  type ClockReading,
} from "../lib/preroll";
import { editSequence, type EditSequence } from "../lib/sequence";
import { aroundWindow, holdTimes, rangeWindow } from "../lib/sequencePlayback";
import { rateMap } from "../lib/speed";
import type { Insertion, SpeedRegion, TimeRange } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}
function near(a: number | null | undefined, b: number, msg: string, eps = 1e-9) {
  assert(typeof a === "number" && Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
}

const FPS30: FrameRate = { num: 30, den: 1 };
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });
function edit(duration: number, cuts: TimeRange[], insertions: Insertion[], regions: SpeedRegion[] = []): EditSequence {
  return editSequence(getKeepRanges(cuts, duration), placeInsertions(insertions, cuts, duration), rateMap(regions));
}
const video = (seq: EditSequence, duration: number) => holdTimes(seq, heldFrames(seq, { frameRate: FPS30, duration }));

// --- where the sound stops next, and what plays on -------------------------------------------------
{
  // [0, 2.5] cut [3, 10]: before the cut, the element playing stops at 2.5 and the media from 3 plays on.
  const cut = edit(10, [{ start: 2.5, end: 3 }], []);
  const cutAt = video(cut, 10);
  eq(soundStop(cut, { index: 0, offset: 1 }, cutAt, null), { at: 2.5, end: 2.5, next: 3, index: 1 }, "a cut");
  // After the cut: the edit's end, where nothing plays on.
  eq(soundStop(cut, { index: 1, offset: 1 }, cutAt, null), { at: 9.5, end: 10, next: null, index: null }, "the edit's end");

  // [0, 4] a 0.5 s pause, then on from 4: the media stops at the pause; in the pause, the media after it plays on at its end.
  const held = edit(10, [], [pause(1, 4, 0.5)]);
  const heldAt = video(held, 10);
  eq(soundStop(held, { index: 0, offset: 2 }, heldAt, null), { at: 4, end: 4, next: null, index: null }, "into a pause: nothing plays on");
  eq(soundStop(held, { index: 1, offset: 0.1 }, heldAt, null), { at: 4.5, end: null, next: 4, index: 2 }, "in a pause: the media after it, at its end");

  // A split pause (two back to back): from the first, the end of both.
  const split = edit(10, [], [pause(1, 4, 0.3), pause(2, 4, 0.2)]);
  eq(split.pieces.map((p) => p.kind), ["media", "hold", "hold", "media"], "(two pauses back to back)");
  eq(soundStop(split, { index: 1, offset: 0 }, video(split, 10), null), { at: 4.5, end: null, next: 4, index: 3 }, "a split pause: the end of the run");

  // A copy of [6, 6.5] played at 2 s: into it, out of it.
  const copied = edit(10, [], [copyInsertion(1, 2, { start: 6, end: 6.5 })]);
  const copiedAt = video(copied, 10);
  eq(soundStop(copied, { index: 0, offset: 1 }, copiedAt, null), { at: 2, end: 2, next: 6, index: 1 }, "into a copy");
  eq(soundStop(copied, { index: 1, offset: 0.1 }, copiedAt, null), { at: 2.5, end: 6.5, next: 2, index: 2 }, "out of it");

  // At 2× from 1 to 3: the media's own time where the element stops.
  const fast = edit(10, [{ start: 3, end: 4 }], [], [{ id: 1, start: 1, end: 3, rate: 2 }]);
  const fastAt = video(fast, 10);
  const s = soundStop(fast, { index: 1, offset: 0.2 }, fastAt, null)!;
  near(s.at, 2, "at 2×: the cut comes at edited 2 (1 + 2 s ÷ 2)");
  eq([s.end, s.next, s.index], [3, 4, 2], "the element gets there at its own 3; the media from 4 plays on");

  // Play Range [1, 2] round and round: its end, inside the first piece; the waiting element plays from its start.
  eq(soundStop(cut, { index: 0, offset: 1.2 }, cutAt, rangeWindow(1, 2)), { at: 2, end: 2, next: 1, index: 0 }, "a played stretch going round");
  // Play Around 1.5 ± 0.4, which stops (and goes back): nothing plays on.
  const around = aroundWindow(1.5, cut.length, 0.4);
  eq(soundStop(cut, { index: 0, offset: 1.5 }, cutAt, around), { at: 1.9, end: 1.9, next: null, index: null }, "a played stretch that stops");
  // A stretch ending in a pause: no element sounds there; going round, the media at its start plays on.
  eq(soundStop(held, { index: 1, offset: 0.1 }, heldAt, rangeWindow(3, 4.25)), { at: 4.25, end: null, next: 3, index: 0 }, "a stretch going round from a pause");
  console.log("sound stop: ok");
}

// --- too short to start early -------------------------------------------------------------------------
{
  // [0, 2.5] cut [3, 10]. Started early, the element after the cut starts its clock at the cut, not a lead after it:
  // by when the picture has to leave it again, the element it leaves must be seeked on what comes there (`readyMs`
  // after the jump) and, with a picture, the handover's margin (4.1 vsyncs of 60 Hz: 68 ms) must still be to go.
  const cut = edit(10, [{ start: 2.5, end: 3 }], []);
  const at = video(cut, 10);
  const fits = (win: ReturnType<typeof rangeWindow> | null, spot: { index: number; offset: number }, rate = 1, ready = 50, picture = true) =>
    prerollFits(cut, soundStop(cut, spot, at, win)!, at, win, rate, ready, picture);
  // A played stretch ending 30 ms past the cut (the 29.97 fps capture): no early start; 300 ms past it, one.
  assert(!fits(rangeWindow(1, 2.53), { index: 0, offset: 2.4 }), "30 ms past the cut: at the cut");
  assert(fits(rangeWindow(1, 2.8), { index: 0, offset: 2.4 }), "300 ms past it: early");
  // A word of 133 ms between cuts (the short-piece edit): early, the standby seeked in 50 ms; not with a 70 ms seek.
  assert(fits(rangeWindow(1, 2.633), { index: 0, offset: 2.4 }), "133 ms, a 50 ms re-park: early (50 + 68 = 118)");
  assert(!fits(rangeWindow(1, 2.633), { index: 0, offset: 2.4 }, 1, 70), "133 ms, a 70 ms one: at the cut (138)");
  // 133 ms at 2× is 67 ms of wall time: at the cut. Sound alone has no picture to hand over: just the seek.
  assert(!fits(rangeWindow(1, 2.633), { index: 0, offset: 2.4 }, 2), "133 ms at 2×: at the cut");
  assert(fits(rangeWindow(1, 2.633), { index: 0, offset: 2.4 }, 2, 50, false), "sound alone, at 2×: early");
  // Going round to a start 50 ms before the cut: too short; to one a second before it, fine.
  assert(!fits(rangeWindow(2.45, 2.8), { index: 1, offset: 0.2 }), "round to 50 ms before the cut: no early start");
  assert(fits(rangeWindow(1.5, 2.8), { index: 1, offset: 0.2 }), "round to a second before it: early");
  // A stretch ending half a millisecond past the cut goes round at the cut: from 50 ms before it, still too short.
  assert(!fits(rangeWindow(2.45, 2.5005), { index: 0, offset: 0.02 }), "round at the cut, from 50 ms before it: no early start");
  // On to the edit's end: plenty.
  assert(fits(null, { index: 0, offset: 2.4 }), "to the edit's end: early");
  // How long the element left takes to wait on what's next: a vsync's wait off screen (60 Hz's at least) and its
  // seek, the slowest of the latest; a prior before any.
  near(reparkMs([], 1000 / 60, true), 1000 / 60 + SEEK_PRIOR_MS, "no seek measured yet: the prior");
  near(reparkMs([12, 30, 8], 1000 / 120, true), 1000 / 60 + 30, "the slowest lately, a 60 Hz vsync at 120 Hz");
  near(reparkMs([...Array(SEEK_SAMPLES).fill(10), 99].slice(-SEEK_SAMPLES), 1000 / 60, false), 99, "sound alone: the seek only");
  near(reparkMs([99, ...Array(SEEK_SAMPLES).fill(10)], 1000 / 60, false), 10, "an old slow one forgotten");
  // A page held up lately (an animation frame 150 ms after the last): that much later, the 133 ms word at the cut.
  near(reparkMs([20], 1000 / 60, true, [16.7, 150, 16.6]), 1000 / 60 + 20 + (150 - 1000 / 60), "held up 150 ms: as much later");
  assert(!fits(rangeWindow(1, 2.633), { index: 0, offset: 2.4 }, 1, reparkMs([20], 1000 / 60, true, [16.7, 150])), "133 ms after a 150 ms hold-up: at the cut");
  near(reparkMs([20], 1000 / 60, true, [16.7, 16.6, 16.7]), 1000 / 60 + 20 + 0.0333, "running smoothly: nothing more", 0.01);
  console.log("too short to start early: ok");
}

// --- an early start through a run of pauses ---------------------------------------------------------
{
  // A run of pauses whose last is shorter than the lead: the media after the run is started early in the pause
  // before the last, and has to play on into it. Stopped at that step, it started late again (the edit's clock
  // stood still), and the standby was seeked afresh, often too late: a seek at the jump.
  assert(playsOnThrough(false, 4, 3.967), "the standby waiting on the media after the run: plays on");
  assert(playsOnThrough(true, 4, 4), "the element holding the frame, played on from it: plays on");
  assert(!playsOnThrough(true, 4, 3.5), "the next pause holds another frame: stopped, to show it");
  console.log("early start through a run of pauses: ok");
}

// --- the lead, and the edit's clock anchored on the wall clock -----------------------------------
{
  eq(prerollLead([]), 0, "nothing measured yet: start at the jump");
  eq(prerollLead([70, 90, 60]), 70, "the median");
  eq(prerollLead([70, 90, 60, 80]), 75, "even: between the middle two");
  eq(prerollLead([-5, -3, -4]), -4, "a clock that seems to start before its play (Web Audio): after the jump");
  eq(prerollLead([-60, -60, -60]), -DRIFT_MAX_MS, "never more than this after it");

  const zero = { wall: 1000, edited: 4, rate: 1 };
  near(idealAt(zero, 5), 2000, "a second on, a second later");
  near(idealAt({ ...zero, rate: 2 }, 5), 1500, "at 2×, half");
  near(editDrift(zero, 2000, 4.95), 50, "50 ms short: behind");
  // A jump's early start: its lead before where the anchored clock gets to the stop, within 40 ms of the stop.
  eq(earlyStartAt(5000, null, 70), 4930, "no anchor: by the clock playing");
  eq(earlyStartAt(5000, 5000, 70), 4930, "on time");
  eq(earlyStartAt(5020, 5000, 70), 4930, "20 ms behind: made up here");
  eq(earlyStartAt(4985, 5000, 70), 4930, "15 ms ahead: waited out here");
  eq(earlyStartAt(5100, 5000, 70), 5100 - 70 - DRIFT_MAX_MS, "100 ms behind: 40 made up here, the rest after");
  // Further off than a jump's stalls (the page held up): anchored where the edit is.
  eq(carried(zero, 5, 2100), zero, "100 ms off: carried, to make up");
  near(idealAt(carried(zero, 5, 2400), 5), 2400, "400 ms off: plays on from there");
  // A played stretch going round from 6 back to 4.5: the clock goes on, 1.5 s on.
  near(idealAt(wrapped(zero, 6, 4.5), 4.5), idealAt(zero, 6), "round again: where it got to");

  // The element playing: by its clock once it runs; while it starts, from when it should (its lead after its play),
  // whatever its clock reads. The review's case: B [3, 3.08] played at the jump at 1000 (not started early), lead 70:
  // read at 1005, its clock still at 3: 80 ms to its end by the reading, 145 by its start — the next jump's early
  // start went 65 ms early, B heard for 15 of its 80 ms.
  const starting = { at: 1000, from: 3, rate: 1 };
  near(untilMedia(3.08, 3, 1, 1005, null, 70), 80, "(by the reading)");
  near(untilMedia(3.08, 3, 1, 1005, starting, 70), 145, "by its start");
  near(untilMedia(3.08, 3.0197, 1, 1027, starting, 70), 123, "however it reads as it starts (Chromium jumps 20 ms)");
  near(untilMedia(3.08, 3.04, 2, 1100, { ...starting, rate: 2 }, 70), 10, "at 2×: from its start too");
  near(untilMedia(3.5, 3.2, 2, 1300, null, 70), 150, "running: by its clock");

  // A pause entered with the edit off its anchor ends where the anchor says: made up there, nothing cut.
  eq(holdEntry(0.3, 0.01, 1000, 1, null), { from: 0.01, startedAt: 1000 }, "no anchor: as far in as its media ran on");
  const behind = holdEntry(0.3, 0.01, 1070, 1, 1300);
  near(behind.from, 0.07, "70 ms behind: 70 ms in");
  eq(behind.startedAt, 1070, "(at once)");
  eq(holdEntry(0.3, 0, 980, 1, 1300), { from: 0, startedAt: 1000 }, "20 ms ahead: waits 20 ms at its start");
  eq(holdEntry(0.3, 0, 900, 1, 1300), { from: 0, startedAt: 900 + DRIFT_MAX_MS }, "100 ms ahead: 40 at most");
  eq(holdEntry(0.3, 0, 1400, 1, 1300), { from: 0.3, startedAt: 1400 }, "behind by more than the pause: all of it");
  near(holdEntry(0.6, 0, 1050, 2, 1300).from, 0.1, "at 2×: 50 ms behind is 0.1 edited s");
  // Anchored once the clock it follows runs: about at once for one started early, a lead on for one played now.
  eq(driftSettledAt(1000, 0), 1000 + SETTLE_MS, "started early: its clock starts as it takes over");
  eq(driftSettledAt(1000, 70), 1070 + SETTLE_MS, "played now: once its clock has started, too");
  eq(driftSettledAt(1000, null), 1300, "no lead measured yet: 300 ms");
  assert(SETTLE_MS >= 30 && SETTLE_MS <= 60, "past a start's stutter (~20 ms), not a word's length");
  // The preview's speed changed while playing (1× to 2×): handed over 200 ms of play ahead, where 150 ms of play
  // at the new speed is still left before the end of what plays; else not at all (what plays next starts at 2×).
  near(respeedAt(3, 1, 2, 200, 5, 150)!, 3.2, "200 ms ahead at 1×");
  near(respeedAt(3, 2, 1, 200, 5, 150)!, 3.4, "at 2×, 0.4 media seconds ahead");
  eq(respeedAt(3, 1, 2, 200, 3.45, 150), null, "the piece ends 50 ms after: (300 media ms at 2× needed) none");
  near(respeedAt(3, 1, 2, 200, 3.5, 150)!, 3.2, "exactly room: there");
  eq(respeedAt(3, 0, 2, 200, 5, 150), null, "(no speed: none)");
  console.log("lead and anchor: ok");
}

// --- the edit's clock over many jumps -----------------------------------------------------------------
{
  // Pieces back to back (no pauses), each element's clock starting its lead (70 ± 15 ms, drawn) after its play. A
  // piece under 150 ms never reads its clock running: its end is due from when it started (`untilMedia`). Each jump's
  // early start comes from `earlyStartAt`: timed to where the anchored clock says the edit gets there, or, as before,
  // to where the clock playing gets there — at best, read exactly — each jump's error then carried on into the next.
  // Every so often (`notEarlyEvery`) one isn't started early: a stall of its lead. How far the edit is off the wall
  // clock as each element's clock starts, and how many of those within a frame of it.
  const run = (pieces: number, shortest: number, longest: number, anchored: boolean, notEarlyEvery = 0) => {
    let seed = 5;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const lead = 70;
    let zero: { wall: number; edited: number; rate: number } | null = null;
    // The first element: played at 0, its clock starting a lead later; anchored once it runs.
    let started = 0;
    let clock = lead;
    let edited = 0;
    const off: number[] = [];
    const stalled: number[] = [];
    for (let k = 0; k < pieces; k++) {
      const len = shortest + rnd() * (longest - shortest);
      if (zero === null && anchored) zero = { wall: clock, edited: 0, rate: 1 };
      const stopAt = !anchored || len >= 150 ? clock + len : started + lead + len;
      edited += len / 1000;
      if (zero) zero = carried(zero, edited, stopAt);
      const atJump = notEarlyEvery > 0 && k % notEarlyEvery === notEarlyEvery - 1;
      if (atJump) stalled.push(k);
      started = atJump ? clock + len : earlyStartAt(stopAt, zero ? idealAt(zero, edited) : null, lead);
      clock = started + lead + (rnd() * 2 - 1) * 15;
      off.push(clock - (lead + edited * 1000));
    }
    const settled = off.filter((_, k) => !stalled.some((j) => k >= j && k <= j + 2));
    return { worst: Math.max(...off.map(Math.abs)), settled: Math.max(...settled.map(Math.abs)), last: off[off.length - 1] };
  };
  const frame = 1000 / 30;
  const words = run(300, 133, 133, true);
  const mixed = run(300, 100, 1200, true);
  const byClock = run(300, 133, 1200, false);
  const stalls = run(300, 133, 400, true, 7);
  assert(words.worst <= frame, `133 ms words, 300 jumps: within a frame of the wall clock (${words.worst.toFixed(1)} ms)`);
  assert(mixed.worst <= frame, `0.1–1.2 s pieces: within a frame (${mixed.worst.toFixed(1)} ms)`);
  assert(byClock.worst > 3 * frame, `(timed by the clock playing, read exactly, the errors add up: ${byClock.worst.toFixed(1)} ms)`);
  // A stall (its lead) is made up within the two jumps after it (40 ms a jump at most); between stalls, within a frame.
  assert(stalls.settled <= frame, `one jump in 7 not started early: made up two jumps on (${stalls.settled.toFixed(1)} ms)`);
  assert(Math.abs(stalls.last) <= frame, `and at the end (${stalls.last.toFixed(1)} ms)`);
  console.log(
    `many jumps: ok (off by at most ${words.worst.toFixed(1)} ms over 300 words, ${mixed.worst.toFixed(1)} mixed, ` +
      `${stalls.settled.toFixed(1)} two jumps past a stall; ${byClock.worst.toFixed(1)} timed by the clock playing)`
  );
}

// --- when an element's clock started ----------------------------------------------------------------
{
  // Played at 1000 ms from 3.7617; its clock (as Chromium's): moves 20 ms at once, stands still, catches up, then runs
  // steadily from as if it had started at 1090.
  const from = 3.7617;
  const readings: ClockReading[] = [
    { at: 1015, t: from + 0.0075 },
    { at: 1027, t: from + 0.0197 },
    { at: 1045, t: from + 0.0197 },
    { at: 1070, t: from + 0.021 },
    { at: 1100, t: from + 0.021 },
    { at: 1120, t: from + 0.03 },
  ];
  readings.push({ at: 1155, t: from + 0.065 }, { at: 1171.7, t: from + 0.0817 }, { at: 1188.3, t: from + 0.0983 });
  eq(clockStart(readings, from, 1), null, "not yet steady: it may still be catching up");
  readings.push({ at: 1245, t: from + 0.155 }, { at: 1261.7, t: from + 0.1717 }, { at: 1278.3, t: from + 0.1883 });
  near(clockStart(readings, from, 1), 1090, "its steady run, back to where it started", 1e-6);
  // Through Web Audio: steps of 21.3 ms, the first few in a burst (as if started 20 ms before it was played, at 1000),
  // then its line from 1016; read between steps, a reading lags the line by up to a step.
  const stepped: ClockReading[] = [];
  for (let k = 1; k <= 30; k++) {
    const at = 1000 + k * 16.7;
    const steps = at < 1060 ? Math.floor((at - 980) / 21.3) : Math.floor((at - 1016) / 21.3);
    stepped.push({ at, t: 2 + Math.max(0, steps) * 0.0213 });
  }
  const s = clockStart(stepped, 2, 1)!;
  assert(s > 1000 && s < 1030, `stepped: after its play, on its line within a step (${s.toFixed(1)})`);
  // At 2×: twice the media in the same time.
  const twice: ClockReading[] = [
    { at: 1050, t: 5 + 0.02 },
    { at: 1250, t: 5 + 0.32 },
    { at: 1270, t: 5 + 0.36 },
    { at: 1290, t: 5 + 0.4 },
  ];
  near(clockStart(twice, 5, 2), 1090, "at 2×", 1e-6);
  eq(clockStart(twice, 5, 0), null, "no speed, no reading");
  assert(STEADY_S >= 0.1, "past the stutter as it starts");
  console.log("clock start: ok");
}

// --- the element left at a jump: turned down, not muted ---------------------------------------------
{
  // Muted (or at 0) its clock jumps forward as its sound moves to a sink that plays nothing; any volume above 0 keeps
  // it where it is, and this one is under what any output resolves.
  assert(QUIET_VOLUME > 0, "never 0: that's muted");
  assert(20 * Math.log10(QUIET_VOLUME) <= -100, `inaudible: ${20 * Math.log10(QUIET_VOLUME)} dB`);
  console.log("quiet volume: ok");
}

console.log("ALL PREROLL TESTS PASSED");
