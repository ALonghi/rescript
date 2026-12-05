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
  clockStart,
  DRIFT_MAX_MS,
  DRIFT_SAMPLES,
  driftSettledAt,
  editDrift,
  LEAD_SAMPLES,
  playsOnThrough,
  prerollFits,
  prerollLead,
  QUIET_VOLUME,
  SETTLE_MS,
  soundStop,
  STEADY_S,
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
  // [0, 2.5] cut [3, 10]. Started early by its lead, the element after the cut runs that far ahead of the edit's
  // clock: what it plays before the picture leaves it again must outlast the lead and the handover margin (4.1
  // vsyncs of 60 Hz: 68 ms), or a frame past the end shows before the cut has come.
  const cut = edit(10, [{ start: 2.5, end: 3 }], []);
  const at = video(cut, 10);
  const fits = (win: ReturnType<typeof rangeWindow> | null, spot: { index: number; offset: number }, rate = 1) =>
    prerollFits(cut, soundStop(cut, spot, at, win)!, at, win, 70, rate);
  // A played stretch ending 30 ms past the cut (the 29.97 fps capture): no early start; 300 ms past it, one.
  assert(!fits(rangeWindow(1, 2.53), { index: 0, offset: 2.4 }), "30 ms past the cut: at the cut");
  assert(fits(rangeWindow(1, 2.8), { index: 0, offset: 2.4 }), "300 ms past it: early");
  // 150 ms: enough at 1× (70 + 68 = 138), not at 2× (75 ms of wall time).
  assert(fits(rangeWindow(1, 2.65), { index: 0, offset: 2.4 }), "150 ms at 1×: early");
  assert(!fits(rangeWindow(1, 2.65), { index: 0, offset: 2.4 }, 2), "150 ms at 2×: at the cut");
  // Going round to a start 50 ms before the cut: too short; to one a second before it, fine.
  assert(!fits(rangeWindow(2.45, 2.8), { index: 1, offset: 0.2 }), "round to 50 ms before the cut: no early start");
  assert(fits(rangeWindow(1.5, 2.8), { index: 1, offset: 0.2 }), "round to a second before it: early");
  // A stretch ending half a millisecond past the cut goes round at the cut: from 50 ms before it, still too short.
  assert(!fits(rangeWindow(2.45, 2.5005), { index: 0, offset: 0.02 }), "round at the cut, from 50 ms before it: no early start");
  // On to the edit's end: plenty.
  assert(fits(null, { index: 0, offset: 2.4 }), "to the edit's end: early");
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

// --- the lead, and the edit's drift made up in it -------------------------------------------------
{
  eq(prerollLead([], []), 0, "nothing measured yet: start at the jump");
  eq(prerollLead([], [25]), 0, "(nor with drift)");
  eq(prerollLead([70, 90, 60], []), 70, "the median");
  eq(prerollLead([70, 90, 60, 80], []), 75, "even: between the middle two");
  eq(prerollLead([70, 90, 60], [10, 12, 14]), 82, "the edit behind: earlier");
  eq(prerollLead([70, 90, 60], [-12, -12, -12]), 58, "ahead: later");
  eq(prerollLead([70, 90, 60], [12]), 70, "one reading since the clock changed hands: too few to go by (the jump before made up for the rest)");
  eq(prerollLead([70, 90, 60], [12, 14]), 83, "two: their median");
  eq(prerollLead([70, 90, 60], [500, 500, 500]), 70 + DRIFT_MAX_MS, "made up for at most this much a jump");
  eq(prerollLead([10, 12, 14], [-30, -30, -30]), -18, "ahead by more than the lead: after the jump");
  eq(prerollLead([-5, -3, -4], []), -4, "a clock that seems to start before its play (Web Audio): after the jump");
  eq(prerollLead([-30, -30, -30], [-30, -30, -30]), -DRIFT_MAX_MS, "never more than this after it");
  eq(prerollLead([70], [...Array(DRIFT_SAMPLES).fill(0), 50]), 70, "the latest readings' median: one stray reading doesn't move it");
  const zero = { wall: 1000, edited: 4, rate: 1 };
  near(editDrift(zero, 2000, 5), 0, "a second on, a second played: on time");
  near(editDrift(zero, 2000, 4.95), 50, "50 ms short: behind");
  near(editDrift({ ...zero, rate: 2 }, 2000, 5.9), 50, "at 2×, two seconds a second");
  // Made up jump by jump: leads drawn around 70 ± 15 ms, 500 jumps, the edit read as it plays after each — or after
  // one in four not (its piece too short to settle in): then two jumps' errors add up before they're made up for.
  const run = (unreadEvery: number) => {
    let behind = 0;
    let worst = 0;
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const leads: number[] = [70];
    let drifts: number[] = [];
    for (let k = 0; k < 500; k++) {
      const took = 70 + (rnd() * 2 - 1) * 15;
      behind += took - prerollLead(leads.slice(-LEAD_SAMPLES), drifts);
      worst = Math.max(worst, Math.abs(behind));
      leads.push(took);
      drifts = unreadEvery && k % unreadEvery === unreadEvery - 1 ? [] : Array(DRIFT_SAMPLES).fill(behind);
    }
    return worst;
  };
  const every = run(0);
  const someUnread = run(4);
  assert(every <= 35, `read after every jump, the edit never gets further off than about one jump's spread: ${every.toFixed(1)} ms`);
  assert(someUnread <= 50, `about two, where one in four isn't read: ${someUnread.toFixed(1)} ms`);
  console.log(`lead and drift: ok (500 jumps ±15 ms, the most the edit got off: ${every.toFixed(1)} ms; ${someUnread.toFixed(1)} with one in four unread)`);

  // Short pieces, timed. Words between cuts, back to back; each element's start takes 77 ± 15 ms, the lead measured
  // once at 55 (none measured again: a piece that short ends before its clock is read steady). The edit is read
  // every vsync once settled, until the next jump's early start. Settled 300 ms after that element's play, as the
  // player was, none of them was ever read: 22 ms a jump added up (0.85× over 27 jumps of 0.13 s pieces, measured).
  // Settled from when the edit's clock changes hands (an element started early: as it takes over), each is.
  eq(driftSettledAt(1000, 0), 1000 + SETTLE_MS, "started early: its clock starts as it takes over");
  eq(driftSettledAt(1000, 70), 1070 + SETTLE_MS, "played now: once its clock has started, too");
  eq(driftSettledAt(1000, null), 1300, "no lead measured yet: 300 ms, as before");
  assert(SETTLE_MS >= 30 && SETTLE_MS <= 60, "past a start's stutter (~20 ms), not a word's length");
  const timed = (shortest: number, longest: number) => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    let behind = 0;
    let worst = 0;
    let read: number[] = [];
    let takeover = 0;
    const vsync = 1000 / 60;
    for (let k = 0; k < 300; k++) {
      const piece = shortest + rnd() * (longest - shortest);
      // Taken over at the first animation frame past the jump.
      const settled = driftSettledAt(takeover + rnd() * vsync, 0);
      const lead = () => prerollLead([55], read);
      // Read each vsync from settled until the next one starts early (its lead before the jump).
      for (let t = Math.ceil(settled / vsync) * vsync; t < takeover + piece - lead(); t += vsync) read.push(behind);
      const took = 77 + (rnd() * 2 - 1) * 15;
      behind += took - lead();
      worst = Math.max(worst, Math.abs(behind));
      takeover += piece + (took - lead());
      read = [];
    }
    return worst;
  };
  const words = timed(150, 300);
  const shorter = timed(130, 200);
  const longer = timed(300, 1000);
  assert(words <= 40, `words of 0.15–0.3 s: the edit never more than one jump's error off (${words.toFixed(1)} ms)`);
  assert(shorter <= 60, `0.13–0.2 s: about that, the shortest read too seldom (${shorter.toFixed(1)} ms)`);
  assert(longer <= 40, `longer pieces: the same (${longer.toFixed(1)} ms)`);
  console.log(`short pieces: ok (300 jumps, the most the edit got off: ${words.toFixed(1)} ms between 0.15–0.3 s pieces, ${shorter.toFixed(1)} between 0.13–0.2 s, ${longer.toFixed(1)} between 0.3–1 s)`);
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
