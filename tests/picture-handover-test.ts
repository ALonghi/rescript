/**
 * The preview's picture handover (lib/pictureHandover.ts): where the picture
 * goes next from a spot (a jump, a pause's frame, the edit's last frame, a
 * played stretch's start or way back), the first frame the element playing
 * mustn't show there, when the second element's picture goes on screen and
 * when presentation counts as rough (the wider margin) — and the rule against
 * a model of the browser's pipeline at the latencies measured (a page change
 * reaching the screen one to three vsyncs after the animation frame that
 * makes it, the clock up to a vsync behind the screen): never late.
 * Run: bun tests/picture-handover-test.ts
 */
import type { FrameRate } from "../lib/exportArgs";
import { getKeepRanges } from "../lib/edits";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { splitInsertion } from "../lib/insertionSplit";
import { heldFrames } from "../lib/pauseFrames";
import {
  DEFAULT_VSYNC_MS,
  firstFrameFrom,
  frameLimit,
  HANDOVER_VSYNCS,
  offFrameGrid,
  pictureDue,
  pictureTarget,
  presentationRough,
  vsyncInterval,
  ROUGH_WINDOW,
  type HandoverView,
  type PresentedFrame,
} from "../lib/pictureHandover";
import { editSequence, type EditSequence } from "../lib/sequence";
import { aroundWindow, holdTimes, nextJump, rangeWindow } from "../lib/sequencePlayback";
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
function near(a: number, b: number, msg: string, eps = 1e-9) {
  assert(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
}

const FPS30: FrameRate = { num: 30, den: 1 };
const NTSC: FrameRate = { num: 30000, den: 1001 };
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

function edit(duration: number, cuts: TimeRange[], insertions: Insertion[], regions: SpeedRegion[] = []): EditSequence {
  return editSequence(getKeepRanges(cuts, duration), placeInsertions(insertions, cuts, duration), rateMap(regions));
}
const video = (seq: EditSequence, duration: number, rate: FrameRate = FPS30) => holdTimes(seq, heldFrames(seq, { frameRate: rate, duration }));

// --- the first frame at or after a time -----------------------------------------------------------
{
  near(firstFrameFrom(7.8, FPS30), 7.8, "on a frame's start (234 at 30 fps): that frame");
  near(firstFrameFrom(7.8 + 1e-9, FPS30), 7.8, "a hair past it, as rounding leaves it: still that one");
  near(firstFrameFrom(7.81, FPS30), 235 / 30, "partway through 234: the next");
  near(firstFrameFrom(2.505, FPS30), 76 / 30, "5 ms into 75: 76");
  near(firstFrameFrom(10, NTSC), (300 * 1001) / 30000, "NTSC: frame 300 starts at 10.01 s");
  near(firstFrameFrom(2.505, null), 2.505, "no frame rate (sound alone): the time itself");
  console.log("first frame from: ok");
}

// --- where the picture goes next, and the frame the element playing mustn't show ------------------
{
  // [0, 2.505] cut [2.7566, 20], at 30 fps. Before the cut: its far side; nothing from 76 (past 2.505) on.
  const cutSeq = edit(20, [{ start: 2.505, end: 2.7566 }], []);
  const cutAt = video(cutSeq, 20);
  const cut = pictureTarget(cutSeq, { index: 0, offset: 1 }, cutAt, null)!;
  eq(cut, { at: 2.505, start: 2.7566, index: 1, window: false }, "before the cut: the media past it");
  near(frameLimit(cutSeq, cut, cutAt, FPS30), 76 / 30, "the cut: nothing from 76 on");
  // Sound alone: no frame rate, the end itself.
  near(frameLimit(cutSeq, cut, holdTimes(cutSeq, null), null), 2.505, "sound alone: the end itself");

  // [0, 9.405] then a pause there (the report: the range ends 5 ms into 282, the pause holds 281), then the rest.
  const seq = edit(20, [], [pause(1, 9.405, 0.567), copyInsertion(2, 15, { start: 12, end: 12.5 })]);
  const heldAt = video(seq, 20);
  const kinds = seq.pieces.map((p) => (p.kind === "hold" ? "hold" : `${p.start}-${p.end}`));
  eq(kinds, ["0-9.405", "hold", "9.405-15", "12-12.5", "15-20"], "the edit");
  const hold = pictureTarget(seq, { index: 0, offset: 1 }, heldAt, null)!;
  near(hold.start, 281.5 / 30, "before the pause: on the frame it holds");
  eq([hold.at, hold.index, hold.window], [9.405, 1, false], "(the pause)");
  near(frameLimit(seq, hold, heldAt, FPS30), 282 / 30, "the pause: nothing after 281 (the frame past its end is 283)");
  // In the pause: the media after it; the element holds a frame, so no limit.
  const out = pictureTarget(seq, { index: 1, offset: 0.1 }, heldAt, null)!;
  eq([out.index, out.start], [2, 9.405], "in the pause: where the media after it starts");
  eq(frameLimit(seq, out, heldAt, FPS30), Infinity, "a held frame plays nothing past anything");
  // Into the copy, out of it, and at the edit's end: on its last frame (599, 20 s at 30 fps).
  const into = pictureTarget(seq, { index: 2, offset: 1 }, heldAt, null)!;
  eq([into.index, into.start], [3, 12], "into the copy");
  near(frameLimit(seq, into, heldAt, FPS30), 450 / 30, "the recording up to 15 s: nothing from 450 on");
  const back = pictureTarget(seq, { index: 3, offset: 0.1 }, heldAt, null)!;
  eq([back.index, back.start], [4, 15], "out of the copy: back on the recording");
  near(frameLimit(seq, back, heldAt, FPS30), 375 / 30, "the copy: nothing from 375 (12.5 s) on");
  const end = pictureTarget(seq, { index: 4, offset: 1 }, heldAt, null)!;
  eq([end.index, end.window], [seq.pieces.length, false], "at the end: the edit's end");
  near(end.start, 599.5 / 30, "on its last frame");
  near(frameLimit(seq, end, heldAt, FPS30), 600 / 30, "nothing past it");
  // Sound alone: no frame to end on; the element stops where its media does.
  eq(pictureTarget(seq, { index: 4, offset: 1 }, holdTimes(seq, null), null, false), null, "sound alone: nothing after the last piece");

  // A pause in the middle of a frame holds the frame the element stops on: no seek there, but the element would
  // play on past it before it stopped, so the picture still goes over to it. Sound alone just plays on.
  const mid = edit(20, [], [pause(1, 138.5 / 30, 0.3)]);
  const midAt = video(mid, 20);
  near(midAt(1), 138.5 / 30, "a pause mid-frame holds the frame it's in (138)");
  eq(nextJump(mid, 0, midAt)?.index, mid.pieces.length, "no seek there: the next jump is the edit's end");
  const midT = pictureTarget(mid, { index: 0, offset: 1 }, midAt, null)!;
  eq([midT.index, midT.window], [1, false], "the picture goes over at the pause all the same");
  near(frameLimit(mid, midT, midAt, FPS30), 139 / 30, "nothing past 138");
  eq(pictureTarget(mid, { index: 0, offset: 1 }, holdTimes(mid, null), null, false)?.index ?? null, null, "sound alone: plays on");
  // The same at the edit's end: a tail cut in the middle of the last frame.
  const midEnd = edit(20, [{ start: 138.5 / 30, end: 20 }], []);
  const midEndAt = video(midEnd, 20);
  near(midEndAt(1), 138.5 / 30, "the edit ends in the middle of its last frame");
  eq(nextJump(midEnd, 0, midEndAt), null, "no seek to its last frame");
  const midEndT = pictureTarget(midEnd, { index: 0, offset: 1 }, midEndAt, null)!;
  eq([midEndT.index, midEndT.start], [1, 138.5 / 30], "the picture comes to rest on it all the same");
  near(frameLimit(midEnd, midEndT, midEndAt, FPS30), 139 / 30, "nothing past it");

  // A cut before a pause moves the grid: the pause holds what the export holds there, and the limit follows it.
  const shifted = edit(20, [{ start: 2.505, end: 2.7566 }], [pause(1, 9.405, 0.567)]);
  const shiftedAt = video(shifted, 20);
  const frame = heldFrames(shifted, { frameRate: FPS30, duration: 20 }).get(2)!.frame;
  const sh = pictureTarget(shifted, { index: 1, offset: 1 }, shiftedAt, null)!;
  near(sh.start, (frame + 0.5) / 30, `after a cut: the export's frame (${frame})`);
  near(frameLimit(shifted, sh, shiftedAt, FPS30), (frame + 1) / 30, "nothing after it");
  console.log("targets and limits: ok");
}

// --- a tail cut, a split copy, a sped range ------------------------------------------------------
{
  // The edit ends 27.5 s into a 30 s clip: the frame at 27.5 (825) is cut, the last frame is 824.
  const tail = edit(30, [{ start: 27.5, end: 30 }], []);
  const heldAt = video(tail, 30);
  const end = pictureTarget(tail, { index: 0, offset: 20 }, heldAt, null)!;
  near(end.start, 824.5 / 30, "a tail cut: the edit's last frame, 824");
  near(frameLimit(tail, end, heldAt, FPS30), 825 / 30, "825 never shows");
  // A copy split in two plays straight through: the picture goes nowhere between its halves.
  const halves = splitInsertion([copyInsertion(2, 15, { start: 12, end: 12.5 })], 2, 0.2, 3)!.insertions;
  const a = halves[0];
  const split = editSequence(getKeepRanges([], 20), placeInsertions(halves, [], 20), rateMap([]));
  const splitAt = video(split, 20);
  const first = split.pieces.findIndex((p) => p.insertion?.id === a.id);
  const t = pictureTarget(split, { index: first, offset: 0.1 }, splitAt, null)!;
  eq([t.index, t.start], [first + 2, 15], "in a split copy's first half: past its second, back on the recording");
  near(frameLimit(split, t, splitAt, FPS30), 375 / 30, "its second half's end limits");
  // [5, 9] at 2× before a cut: the limit is in media time, the frame past 9 s.
  const fast = edit(20, [{ start: 9, end: 10 }], [], [{ id: 1, start: 5, end: 9, rate: 2 }]);
  const fastAt = video(fast, 20);
  const ft = pictureTarget(fast, { index: 1, offset: 1 }, fastAt, null)!;
  eq([ft.index, ft.start], [2, 10], "a 2× range before a cut: the far side");
  near(frameLimit(fast, ft, fastAt, FPS30), 270 / 30, "nothing from 270 (9 s) on");
  // Frames off the grid (a variable frame rate's times, a late first frame): any may start anywhere, so the limit
  // is the end itself, and before a held frame, its middle.
  assert(!offFrameGrid(20, FPS30) && !offFrameGrid(20.0008, FPS30), "on the grid, to a time base's rounding");
  assert(!offFrameGrid(0.033, FPS30) && !offFrameGrid((300 * 1001) / 30000, NTSC), "a millisecond time base's 33 ms, NTSC's own");
  assert(offFrameGrid(20.003, FPS30) && offFrameGrid(20.025, FPS30), "3 or 25 ms past a start: off it");
  near(frameLimit(fast, ft, fastAt, FPS30, true), 9, "off the grid: the cut's end itself");
  const offSeq = edit(20, [], [pause(1, 9.405, 0.567)]);
  const offAt = video(offSeq, 20);
  const offHold = pictureTarget(offSeq, { index: 0, offset: 1 }, offAt, null)!;
  near(frameLimit(offSeq, offHold, offAt, FPS30, true), 281.5 / 30 + 1e-6, "off the grid, a pause: nothing starting after its frame's middle");
  near(frameLimit(tail, end, heldAt, FPS30, true), 824.5 / 30 + 1e-6, "off the grid, the edit's end: the same");
  console.log("tail cut, split copy, 2×: ok");
}

// --- played stretches: round again, or back ------------------------------------------------------
{
  // [0, 5] cut [6, 20]: Play Range over edited [1, 4.5] goes round before the cut.
  const seq = edit(20, [{ start: 5, end: 6 }], []);
  const heldAt = video(seq, 20);
  const loop = pictureTarget(seq, { index: 0, offset: 2 }, heldAt, rangeWindow(1, 4.5))!;
  eq(loop, { at: 4.5, start: 1, index: 0, window: true }, "a loop ending before the cut: its start, again");
  near(frameLimit(seq, loop, heldAt, FPS30), 135 / 30, "nothing from 4.5 s (135) on");
  // Ending right at the cut: the stretch ends first (the player asks before it moves on).
  const atCut = pictureTarget(seq, { index: 0, offset: 2 }, heldAt, rangeWindow(1, 5))!;
  eq([atCut.at, atCut.start, atCut.window], [5, 1, true], "a loop ending at the cut: round again, not past it");
  near(frameLimit(seq, atCut, heldAt, FPS30), 150 / 30, "nothing from the cut (150) on");
  // Play Around 2 s either side of edited 6 (recording 7): back to 7.
  const around = pictureTarget(seq, { index: 1, offset: 2 }, heldAt, aroundWindow(6, seq.length))!;
  eq([around.at, around.start, around.window], [8, 7, true], "Play Around: back where it started");
  // A stretch ending past the next jump: the jump first.
  const later = pictureTarget(seq, { index: 0, offset: 2 }, heldAt, rangeWindow(1, 8))!;
  eq([later.index, later.start, later.window], [1, 6, false], "a stretch going on past the cut: the cut first");
  // Ending inside a pause: the frame it holds plays nothing past anything.
  const held = edit(20, [], [pause(1, 3, 1)]);
  const heldHeld = video(held, 20);
  const inPause = pictureTarget(held, { index: 0, offset: 1 }, heldHeld, rangeWindow(0, 3.5))!;
  eq([inPause.at, inPause.window], [3, false], "a stretch ending inside a pause: the pause first");
  const inside = pictureTarget(held, { index: 1, offset: 0.1 }, heldHeld, rangeWindow(0, 3.5))!;
  eq([inside.at, inside.start, inside.window], [3.5, 0, true], "in the pause: round again from the start");
  eq(frameLimit(held, inside, heldHeld, FPS30), Infinity, "no limit while a frame's held");
  // A stretch ending up to a millisecond past a jump ends at the jump (as windowEnd takes it): the review's [0, 5],
  // then a copy of [1, 2], played over [3, 5.0005]. The piece playing up to it is the recording, not the copy.
  const withCopy = edit(5, [], [copyInsertion(2, 5, { start: 1, end: 2 })]);
  const copyAt = video(withCopy, 5);
  const hair = pictureTarget(withCopy, { index: 0, offset: 3.5 }, copyAt, rangeWindow(3, 5.0005))!;
  eq([hair.at, hair.start, hair.window], [5, 3, true], "a hair past the copy's start: round again, from the jump");
  near(frameLimit(withCopy, hair, copyAt, FPS30), 150 / 30, "the recording's end (150) limits, not the copy's (1.033)");
  const pastCut = edit(20, [{ start: 5, end: 9 }], []);
  const pastCutAt = video(pastCut, 20);
  const overCut = pictureTarget(pastCut, { index: 0, offset: 3.5 }, pastCutAt, rangeWindow(3, 5.0005))!;
  near(frameLimit(pastCut, overCut, pastCutAt, FPS30), 150 / 30, "over a cut: the cut (150) limits, not 9.033 past it");
  console.log("played stretches: ok");
}

// --- when the picture goes ------------------------------------------------------------------------
{
  const V = 1000 / 60;
  const base: HandoverView = { now: 1000, vsync: V, limit: 10, currentTime: 9, rate: 1, presented: null, frame: 1 / 30, rough: false };
  const at = (o: Partial<HandoverView>) => pictureDue({ ...base, ...o });
  // The clock leaves 2 ms for frames that come early (rounding, a variable rate): the limit counts from 9.998 s.
  const clockAt = (vsyncs: number, rate = 1) => 10 - 0.002 - (vsyncs * V * rate) / 1000;
  assert(!at({}), "a second away: not yet");
  assert(at({ currentTime: clockAt(3) }), "smooth: the clock 3 vsyncs from the limit, go");
  assert(!at({ currentTime: clockAt(3.3) }), "smooth: 3.3, not yet");
  assert(at({ currentTime: clockAt(4), rough: true }), "rough lately: 4, go");
  assert(!at({ currentTime: clockAt(4.3), rough: true }), "rough lately: 4.3, not yet");
  // A report of the frame on screen: the limit's frame (300) could be up as soon as the whole vsyncs it's away.
  const report = (mediaTime: number, expectedDisplayTime: number, reportAt = expectedDisplayTime) => ({ mediaTime, expectedDisplayTime, at: reportAt });
  // The compositor running ahead of the clock: 299 on screen at 1000 while the clock says 5 vsyncs to go.
  assert(at({ currentTime: clockAt(5), presented: report(299 / 30, 1000) }), "299 up already, the limit 2 vsyncs off: go");
  assert(!at({ currentTime: clockAt(5), presented: report(298 / 30, 1000) }), "298 up, the limit 4 vsyncs off: not yet");
  assert(at({ now: 1000 + V, currentTime: clockAt(4.5), presented: report(298 / 30, 1000) }), "a vsync later, 3 off: go");
  assert(!at({ currentTime: clockAt(5), presented: report(297 / 30, 1000) }), "297 up, 6 off: not yet");
  // 24 fps at 60 Hz: a frame is 2.5 vsyncs, so the limit a frame on (landing on a vsync up to one sooner) counts
  // as 2, two frames on as 5 (it can't be sooner than whole vsyncs). The clock 50 ms behind: not due itself.
  const fps24 = { limit: 300 / 24, frame: 1 / 24 };
  assert(!at({ ...fps24, currentTime: 298 / 24 - 0.05, presented: report(298 / 24, 1000) }), "24 fps, the limit 2 frames off: not yet");
  assert(at({ ...fps24, currentTime: 299 / 24 - 0.05, presented: report(299 / 24, 1000) }), "24 fps, a frame off (2.5 vsyncs): go");
  // Already presenting the limit's frame: at once.
  assert(at({ currentTime: clockAt(4.5), presented: report(10, 1000) }), "the limit's frame on screen: at once");
  // Stale reports count for nothing: one from long ago, one from before a seek.
  assert(!at({ now: 2000, currentTime: clockAt(6), presented: report(9.95, 1000) }), "a second-old report: the clock, 6 vsyncs off");
  assert(!at({ currentTime: clockAt(30), presented: report(299 / 30, 1000) }), "a report from elsewhere (a seek since): the clock");
  // At 2×, the clock counts in wall time: 3 vsyncs are 6 of the media's frames' worth of vsyncs.
  assert(at({ rate: 2, currentTime: clockAt(3, 2) }), "2×: 3 vsyncs of wall time: go");
  assert(!at({ rate: 2, currentTime: clockAt(3.3, 2) }), "2×: 3.3, smooth: not yet");
  assert(at({ rate: 2, currentTime: clockAt(5, 2), presented: report(297 / 30, 1000) }), "2×: three frames are three vsyncs: go");
  // Nothing to limit, or not playing.
  assert(!at({ limit: Infinity, currentTime: 10 }), "no limit: never");
  assert(!at({ rate: 0, currentTime: 10 }), "a paused element: never");
  console.log("when it goes: ok");
}

// --- rough lately ---------------------------------------------------------------------------------
{
  const V = 1000 / 60;
  const steady = Array.from({ length: ROUGH_WINDOW }, () => V);
  // Reports of `fps` media presented on cadence `vsyncs` (each frame's vsyncs on screen), ending now at 1000.
  const presented = (fps: number, vsyncs: number[]): PresentedFrame[] => {
    let t = 1000;
    const out: PresentedFrame[] = [];
    for (let i = vsyncs.length - 1, k = 300; i >= -1; i--, k--) {
      out.unshift({ mediaTime: k / fps, expectedDisplayTime: t, at: t });
      if (i >= 0) t -= vsyncs[i] * V;
    }
    return out;
  };
  const rough = (o: Partial<Parameters<typeof presentationRough>[0]>) =>
    presentationRough({ intervals: steady, reports: presented(30, [2, 2, 2, 2, 2]), now: 1000, vsync: V, frame: 1 / 30, rate: 1, ...o });
  assert(!rough({}), "30 fps on a steady 2-vsync cadence, no missed frames: smooth");
  assert(rough({ intervals: [...steady.slice(1), 2 * V] }), "a missed animation frame: rough");
  assert(!rough({ intervals: [3 * V, ...steady] }), "one long past the window: smooth again");
  assert(rough({ reports: presented(30, [2, 2, 1, 2, 2]) }), "a frame up a vsync early: rough");
  assert(rough({ reports: presented(30, [2, 3, 2, 2]) }), "a frame up a vsync late: rough");
  assert(!rough({ reports: presented(24, [3, 2, 3, 2, 3]), frame: 1 / 24 }), "24 fps on its 3:2 cadence: smooth");
  assert(!rough({ reports: presented(25, [2, 3, 2, 3, 2]), frame: 1 / 25 }), "25 fps on 2s and 3s: smooth");
  assert(rough({ reports: presented(24, [3, 2, 4, 2]), frame: 1 / 24 }), "24 fps, a frame held a vsync longer: rough");
  assert(rough({ rate: 2, reports: presented(30, [1, 1, 1, 1]) }), "2×: a frame a vsync, its cadence slips all the time: rough");
  assert(rough({ reports: presented(60, [1, 1, 1]), frame: 1 / 60 }), "60 fps: rough");
  assert(rough({ reports: [] }), "no reports to tell: rough");
  assert(rough({ now: 2000 }), "reports from long ago: rough");
  console.log("rough lately: ok");
}

// --- against the pipeline: never late ---------------------------------------------------------------
{
  // A model of what the measurements showed. Vsyncs every V ms. The media's frames show on the vsync grid,
  // a frame of `perFrame` vsyncs each (the clock's phase anywhere). A change made in the animation frame at
  // vsync n reaches the screen at vsync n + L (L of 1 to 3). The element's clock reads up to a vsync behind
  // what's on screen (frames go up a vsync or so ahead of it), and it reports each frame as it reaches the
  // screen. The picture must be off the element before the limit's frame first shows. With reports, at any
  // latency and lag. By the clock alone, within what was measured: the lag and the latency together never put
  // the limit's frame on screen more than 3.85 vsyncs before the clock reached it (13,400 frames).
  const V = 1000 / 60;
  const early = new Map<number, number>();
  let cases = 0;
  for (const [fps, rate] of [[30, 1], [24, 1], [25, 1], [60, 1], [30, 2], [30000 / 1001, 1]]) {
    const frameS = 1 / fps;
    const perFrame = 1000 / fps / rate / V;
    for (const L of [1, 2, 3]) {
      for (let phase = 0; phase < 1; phase += 0.125) {
        for (const lag of [0, 0.5, 1]) {
          for (const reports of [true, false]) {
            const limitFrame = 600;
            const limit = limitFrame * frameS;
            // Frame k first shows at vsync firstShow(k).
            const firstShow = (k: number) => Math.ceil((k - 590) * perFrame + phase);
            const shownAt = (n: number) => {
              let k = 590;
              while (firstShow(k + 1) <= n) k++;
              return k;
            };
            const limitShows = firstShow(limitFrame);
            let acted: number | null = null;
            for (let n = 0; n < limitShows + 5 && acted === null; n++) {
              const k = shownAt(n);
              const media = (590 + (n - phase) / perFrame) * frameS - (lag * V * rate) / 1000;
              const history: PresentedFrame[] = [];
              if (reports) for (let j = Math.max(590, k - 6); j <= k; j++) history.push({ mediaTime: j * frameS, expectedDisplayTime: firstShow(j) * V, at: firstShow(j) * V });
              const due = pictureDue({
                now: n * V,
                vsync: V,
                limit,
                currentTime: media,
                rate,
                presented: history[history.length - 1] ?? null,
                frame: frameS,
                rough: presentationRough({ intervals: Array(ROUGH_WINDOW).fill(V), reports: history, now: n * V, vsync: V, frame: frameS, rate }),
              });
              if (due) acted = n;
            }
            const what = `${fps} fps ×${rate}, L ${L}, phase ${phase}, lag ${lag}${reports ? "" : ", no reports"}`;
            if (!reports && L + lag > 3.85) continue;
            assert(acted !== null, `${what}: it goes`);
            const lands = acted + L;
            assert(lands <= limitShows, `${what}: the picture goes by vsync ${limitShows} (${lands})`);
            // No earlier than the clock's margin and the latency allow (a vsync of rounding either way).
            const by = limitShows - lands;
            assert(by <= Math.ceil(HANDOVER_VSYNCS.ROUGH + lag) - L + 1, `${what}: ${by} vsyncs early`);
            early.set(by, (early.get(by) ?? 0) + 1);
            cases++;
          }
        }
      }
    }
  }
  const spread = [...early.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}: ${v}`).join(", ");
  console.log(`against the pipeline: ok (${cases} cases, never late; vsyncs early: ${spread})`);
}

// --- against the pipeline, frames off the grid: never late -----------------------------------------------
{
  // The review's case: a variable frame rate's frames 3–25 ms past their grid starts, and an end just before one of
  // them. The grid's limit (the next start on it) let that frame through in 644 of 2,040 cases; the element seen
  // presenting off the grid, the limit is the end itself (frameLimit's offGrid), and nothing is late. The same model
  // as above, with each frame's own time.
  const V = 1000 / 60;
  let cases = 0;
  let worst = 0;
  for (const fps of [30, 25, 30000 / 1001]) {
    const frameS = 1 / fps;
    for (let seed = 0; seed < 17; seed++) {
      // Frame k starts 3–25 ms past k/fps (a fixed pseudo-random pattern per seed).
      const t = (k: number) => k * frameS + 0.003 + 0.022 * (((k * 7919 + seed * 104729) % 1000) / 1000);
      for (const before of [0.0005, 0.002]) {
        const stop = t(600) - before;
        const limit = stop;
        for (const L of [1, 2, 3]) {
          for (const phase of [0, 0.25, 0.5, 0.75]) {
            for (const lag of [0, 1]) {
              for (const reports of [true, false]) {
                const firstShow = (k: number) => Math.ceil(((t(k) - t(590)) * 1000) / V + phase);
                const shownAt = (n: number) => {
                  let k = 590;
                  while (firstShow(k + 1) <= n) k++;
                  return k;
                };
                // The first frame from the end on (the one that mustn't show: 600), and when it first shows.
                let first = 590;
                while (t(first) < stop) first++;
                const limitShows = firstShow(first);
                let acted: number | null = null;
                for (let n = 0; n < limitShows + 5 && acted === null; n++) {
                  const k = shownAt(n);
                  const media = t(590) + ((n - phase) * V) / 1000 - (lag * V) / 1000;
                  const history: PresentedFrame[] = [];
                  if (reports) for (let j = Math.max(590, k - 6); j <= k; j++) history.push({ mediaTime: t(j), expectedDisplayTime: firstShow(j) * V, at: firstShow(j) * V });
                  const due = pictureDue({
                    now: n * V,
                    vsync: V,
                    limit,
                    currentTime: media,
                    rate: 1,
                    presented: history[history.length - 1] ?? null,
                    frame: frameS,
                    rough: presentationRough({ intervals: Array(ROUGH_WINDOW).fill(V), reports: history, now: n * V, vsync: V, frame: frameS, rate: 1 }),
                  });
                  if (due) acted = n;
                }
                if (!reports && L + lag > 3.85) continue;
                const what = `${fps.toFixed(2)} fps, seed ${seed}, ${before * 1000} ms before, L ${L}, phase ${phase}, lag ${lag}${reports ? "" : ", no reports"}`;
                assert(acted !== null, `${what}: it goes`);
                assert(acted + L <= limitShows, `${what}: the picture goes by vsync ${limitShows} (${acted + L})`);
                worst = Math.max(worst, limitShows - acted - L);
                cases++;
              }
            }
          }
        }
      }
    }
  }
  console.log(`against the pipeline off the grid: ok (${cases} cases, never late, at most ${worst} vsyncs early)`);
}

// --- the vsync estimate ---------------------------------------------------------------------------
{
  near(vsyncInterval([]), DEFAULT_VSYNC_MS, "nothing measured: 60 Hz");
  near(vsyncInterval([16.7, 16.6]), DEFAULT_VSYNC_MS, "too few: 60 Hz");
  near(vsyncInterval([8.3, 8.4, 8.3, 16.7, 8.3]), 8.3, "120 Hz, a missed frame among them: 8.3");
  near(vsyncInterval([16.7, 33.3, 16.6, 16.7]), (16.7 + 16.7) / 2, "60 Hz with a missed frame: the median");
  near(vsyncInterval([500, 16.7, 16.7, 16.7]), 16.7, "a hidden spell's gap doesn't count");
  near(vsyncInterval([1, 1, 1, 1]), 4, "clamped: no faster than 250 Hz");
  eq(HANDOVER_VSYNCS, { CALM: 3.1, ROUGH: 4.1, REPORTED: 3 }, "the measured margins");
  console.log("vsync estimate: ok");
}

console.log("ALL PICTURE HANDOVER TESTS PASSED");
