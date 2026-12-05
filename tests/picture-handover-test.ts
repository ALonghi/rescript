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
import { exportFrames, heldFrames } from "../lib/pauseFrames";
import {
  bridgeFrame,
  bridgeOver,
  DEFAULT_VSYNC_MS,
  firstFrameFrom,
  frameLimit,
  goesOn,
  HANDOVER_VSYNCS,
  DRAWN_FRAMES,
  framesDrawing,
  HIDE_FRAMES,
  MARGIN_VSYNC_MS,
  mayRepark,
  ONWARD_VSYNCS,
  onwardDue,
  offFrameGrid,
  PAUSE_VSYNCS,
  pauseOnwardDue,
  pictureDeadline,
  pictureDue,
  pictureStyle,
  pictureTarget,
  presentationRough,
  vsyncInterval,
  ROUGH_WINDOW,
  SAFETY_VSYNCS,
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

// --- the picture on screen and off it -------------------------------------------------------------
{
  const on = { opacity: "1", visibility: "visible", pointerEvents: "" };
  eq(pictureStyle(true, true), on, "on screen: opaque, and it takes the clicks");
  eq(pictureStyle(true, false), on, "on screen for the first time: the same");
  // Off, once its picture has been on screen: transparent, never hidden (nor merely covered), so the
  // compositor keeps the frame it's parked on and shows it the first refresh it's back.
  eq(pictureStyle(false, true), { opacity: "0", visibility: "visible", pointerEvents: "none" }, "off screen: transparent, not hidden");
  // Off before its picture has ever been on screen (its media just loaded): hidden, so the first time it's
  // shown, the page's frame waits for its picture.
  eq(pictureStyle(false, false), { opacity: "0", visibility: "hidden", pointerEvents: "none" }, "never on screen yet: hidden");
  console.log("picture style: ok");
}

// --- re-parking an element only once it's off the screen ------------------------------------------
{
  // Just taken off screen (its style changed in this animation frame or the last few): the screen may still show
  // it for 1–3 refreshes; seeked now, the frame it's parked on could show there first.
  for (let framesOff = 0; framesOff < HIDE_FRAMES; framesOff++) assert(!mayRepark(framesOff, true), `off for ${framesOff} frames: not yet`);
  assert(mayRepark(HIDE_FRAMES, true), "off long enough: park it");
  assert(HIDE_FRAMES >= 4, "past the 1–3 refreshes a change takes to reach the screen");
  // Sound alone has no picture to show: waiting would only hold the standby back, and a piece of a word or two
  // between cuts ended before it was seeked, a seek at the jump (the jump before it not started early either).
  assert(mayRepark(0, false), "sound alone: at once");
  // Due before the wait and the handover margin are over, it's seeked at once: waiting, it wouldn't be there in
  // time, and the frame past the end would show (29.97 fps: a played stretch ending 30 ms past a cut, 2 frames
  // after the standby went off screen). Not so for the next jump a second and a half ahead, or 200 ms.
  const v60 = 1000 / 60;
  assert(mayRepark(2, true, 30, v60), "due in 30 ms, off for 2 frames: at once");
  assert(mayRepark(0, true, (HIDE_FRAMES + 4) * v60, v60), "due within the wait and the margin: at once");
  assert(!mayRepark(0, true, (HIDE_FRAMES + 4.2) * v60, v60), "due just after them: waits");
  assert(!mayRepark(2, true, 200, v60) && !mayRepark(0, true, 1500, v60), "due later: waits");
  // At 120 Hz the margin's vsyncs are still 60 Hz ones (MARGIN_VSYNC_MS).
  assert(mayRepark(0, true, 130, 1000 / 120), "120 Hz: due in 130 ms, at once");
  // A hidden page has no animation frames to count, and shown again, Chromium draws its last frame first, with
  // whatever frame each element holds by then: one on screen there (off it for fewer than HIDE_FRAMES when the page
  // went hidden) is seeked only once what it's parked for is due within what it needs to be there and started —
  // seeked on at once, it showed that later piece's frame for the first 50–110 ms back (8 of 32 returns).
  assert(!mayRepark(0, true, 2400, v60, 180), "hidden, on screen in its last frame, due in 2.4 s: waits");
  assert(!mayRepark(2, true, 181, v60, 180), "hidden, due just past what it needs: waits");
  assert(mayRepark(2, true, 180, v60, 180), "hidden, due within what it needs: at once");
  assert(mayRepark(HIDE_FRAMES, true, 2400, v60, 180), "hidden, off screen before the page went hidden: at once");
  assert(mayRepark(0, false, 2400, v60, 180), "hidden, sound alone: at once");
  console.log("re-park: ok");
}

// --- drawn: on screen long enough with a frame to show ----------------------------------------------
{
  // A paused standby shown (it presents no frame, so no report says it's drawn): three animation frames on screen
  // with its frame there count it as drawn, and it isn't shown hidden the next time.
  const paused = { readyState: 4, seeking: false };
  let on = 0;
  for (let i = 0; i < DRAWN_FRAMES; i++) on = framesDrawing(on, paused);
  assert(on >= DRAWN_FRAMES, "a paused element on screen three frames: drawn");
  // Not while it has nothing to show: still seeking, its data not there, no element.
  eq([framesDrawing(2, { readyState: 4, seeking: true }), framesDrawing(2, { readyState: 1, seeking: false }), framesDrawing(2, null)], [0, 0, 0], "nothing to show: starts again");
  console.log("drawn: ok");
}

// --- where the picture goes next, and the frame the element playing mustn't show ------------------
{
  // [0, 2.505] cut [2.7566, 20], at 30 fps (the review's cut). The export's frames: 72, 73, 74, then 83, 84 — frame 75
  // (its middle, 2.5167, past the cut) and 82 (middle 2.75, before the in point) aren't shown. Before the cut: its
  // far side, and nothing from 75 on. The first from the end on, 76, let 75 show.
  const cutSeq = edit(20, [{ start: 2.505, end: 2.7566 }], []);
  const cutAt = video(cutSeq, 20);
  const cutFrames = exportFrames(cutSeq, { frameRate: FPS30, duration: 20 })!;
  eq([cutFrames.last(0), cutFrames.first(1)], [74, 83], "the export's frames either side of the cut");
  const cut = pictureTarget(cutSeq, { index: 0, offset: 1 }, cutAt, null)!;
  eq(cut, { at: 2.505, start: 2.7566, index: 1, window: false }, "before the cut: the media past it");
  near(frameLimit(cutSeq, cut, cutAt, FPS30, false, cutFrames), 75 / 30, "the cut: nothing from 75 on");
  near(frameLimit(cutSeq, cut, cutAt, FPS30), 76 / 30, "(without the export's frames: from the first frame past the end)");
  // A played stretch ending mid-piece, at 1.71 s: the export's frame before it (50), nothing from 51 on.
  const stretch = pictureTarget(cutSeq, { index: 0, offset: 1 }, cutAt, rangeWindow(1, 1.71))!;
  // A stretch going back (Play Around) stops on the frame a stopped preview shows there (lib/stoppedFrame.ts), which
  // the standby waits on; one going round plays on from its start's own time.
  const rest = () => 1.2345;
  const goesBack = pictureTarget(cutSeq, { index: 0, offset: 1 }, cutAt, { from: 1, to: 1.71, loop: false, back: 1.2 }, true, rest)!;
  eq([goesBack.window, goesBack.start], [true, 1.2345], "going back: on the stopped picture's frame");
  const goesRound = pictureTarget(cutSeq, { index: 0, offset: 1 }, cutAt, rangeWindow(1, 1.71), true, rest)!;
  eq([goesRound.window, goesRound.start], [true, 1], "going round: from its start's own time");
  eq([stretch.window, cutFrames.around(1.71, "before"), cutFrames.around(1.71, "after")], [true, 50, 51], "(a stretch to 1.71)");
  near(frameLimit(cutSeq, stretch, cutAt, FPS30, false, cutFrames), 51 / 30, "a stretch's end: nothing past the export's frame before it");
  // Speed: 1× to 3.01, 2× to 6, then 1×. Into the 2× range the export goes on from 89 to 90: what the element plays
  // past the change is what follows (handed over with playback). Out of it, the export skips 179 (178, then 180): a
  // frame between the export's, as all through the 2× range — handed over with playback too, and no still of 180 in
  // the standby's place (held back to it, the picture froze 30–50 ms at every change from 2× to 1×).
  const sped = edit(10, [], [], [{ id: 1, start: 3.01, end: 6, rate: 2 }]);
  const spedAt = video(sped, 10);
  const spedFrames = exportFrames(sped, { frameRate: FPS30, duration: 10 })!;
  eq([spedFrames.last(0), spedFrames.first(1), spedFrames.last(1), spedFrames.first(2)], [89, 90, 178, 180], "the export's frames at the changes");
  const faster = pictureTarget(sped, { index: 0, offset: 2.9 }, spedAt, null)!;
  eq(frameLimit(sped, faster, spedAt, FPS30, false, spedFrames), Infinity, "1× to 2×, no frame skipped: on with playback");
  const slower = pictureTarget(sped, { index: 1, offset: 1.4 }, spedAt, null)!;
  eq(frameLimit(sped, slower, spedAt, FPS30, false, spedFrames), Infinity, "2× to 1×, 179 skipped: on with playback all the same");
  eq(bridgeFrame(sped, slower, spedFrames, FPS30, null), null, "no still at a speed change");
  // 2× from 3.02 to 6.02: the export starts the 2× range on 92 and the 1× after it on 181, where the standby waits on 90
  // and 180 — frames of what plays on all the same, no still of the export's in their place.
  const sped2 = edit(10, [], [], [{ id: 1, start: 3.02, end: 6.02, rate: 2 }]);
  const sped2At = video(sped2, 10);
  const sped2Frames = exportFrames(sped2, { frameRate: FPS30, duration: 10 })!;
  eq([sped2Frames.first(1), sped2Frames.first(2)], [92, 181], "(the export's first frames past the changes)");
  const into2x = pictureTarget(sped2, { index: 0, offset: 2.9 }, sped2At, null)!;
  const outOf2x = pictureTarget(sped2, { index: 1, offset: 1.4 }, sped2At, null)!;
  eq([bridgeFrame(sped2, into2x, sped2Frames, FPS30, null), bridgeFrame(sped2, outOf2x, sped2Frames, FPS30, null)], [null, null], "no still at either change");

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
  // The bridge: the standby waits on the in point, 2.7566, in frame 82 — the export's first is 83. A still of 83
  // shows until the standby, playing, presents 83 (or its clock is on it).
  eq(bridgeFrame(cutSeq, cut, cutFrames, FPS30, null), 83, "past its frame's middle: a still of the export's first");
  eq([bridgeOver(83, 82, null), bridgeOver(83, 83, null), bridgeOver(83, null, 83), bridgeOver(83, null, 82)], [false, true, true, false], "the standby shows once on 83");
  // Reporting frames, the clock isn't gone by: it jumps ahead as the element starts (the caller passes none).
  eq(bridgeOver(83, 82, null), false, "presented 82, its clock maybe on 83: not yet");
  // An in point before its frame's middle: its frame is the export's first; no still.
  const early = edit(20, [{ start: 2.505, end: 2.74 }], []);
  const earlyFrames = exportFrames(early, { frameRate: FPS30, duration: 20 })!;
  const toEarly = pictureTarget(early, { index: 0, offset: 1 }, video(early, 20), null)!;
  eq([earlyFrames.first(1), bridgeFrame(early, toEarly, earlyFrames, FPS30, null)], [82, null], "in point 2.74 (82's middle 2.75): 82 is the export's, no still");
  // Not for a pause's frame or the edit's last (the export's own), sound alone, or media off the frame grid.
  eq(bridgeFrame(seq, hold, null, FPS30, null), null, "(no export's frames: none)");
  const holdFrames = exportFrames(seq, { frameRate: FPS30, duration: 20 })!;
  eq([bridgeFrame(seq, hold, holdFrames, FPS30, null), bridgeFrame(seq, end, holdFrames, FPS30, null)], [null, null], "a pause's frame, the edit's last: none");
  eq([bridgeFrame(cutSeq, cut, cutFrames, null, null), bridgeFrame(cutSeq, cut, cutFrames, FPS30, null, true)], [null, null], "sound alone, off the grid: none");
  // Play Range round from 1.0166 (frame 30's middle at 1.0167: its first frame 31... the start in 30's first half: 30).
  const loopFrom = rangeWindow(1.0175, 2);
  const roundAt = pictureTarget(cutSeq, { index: 0, offset: 1.9 }, cutAt, loopFrom)!;
  eq([roundAt.window, cutFrames.around(1.0175, "after"), bridgeFrame(cutSeq, roundAt, cutFrames, FPS30, loopFrom)], [true, 31, 31], "round to 1.0175 (past 30's middle): a still of 31");
  const loopEarly = rangeWindow(1.005, 2);
  const roundEarly = pictureTarget(cutSeq, { index: 0, offset: 1.9 }, cutAt, loopEarly)!;
  eq(bridgeFrame(cutSeq, roundEarly, cutFrames, FPS30, loopEarly), null, "round to 1.005: its frame 30 is the first");
  eq(bridgeFrame(cutSeq, roundAt, cutFrames, FPS30, aroundWindow(1.5, cutSeq.length, 0.5)), null, "a stretch going back: none");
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
  // Into a 2× stretch with no cut (the media going on, only faster): handed over to the element waiting there, at
  // the new speed — but nothing past the end to keep off screen (what plays past it is what the stretch starts with),
  // so the picture goes over with playback, not early: early, it held the stretch's first frame, frozen.
  const respeed = edit(20, [], [], [{ id: 1, start: 5, end: 9, rate: 2 }]);
  const rsAt = video(respeed, 20);
  const into = pictureTarget(respeed, { index: 0, offset: 4 }, rsAt, null)!;
  eq([into.index, into.start], [1, 5], "into the 2× stretch: the element waiting where it starts");
  eq(frameLimit(respeed, into, rsAt, FPS30), Infinity, "no frame past it to keep off screen");
  assert(goesOn(respeed, into), "the media goes on there");
  const out = pictureTarget(respeed, { index: 1, offset: 1 }, rsAt, null)!;
  eq([out.index, out.start, frameLimit(respeed, out, rsAt, FPS30)], [2, 9, Infinity], "out of it: the same");
  assert(!goesOn(fast, ft), "a cut: it doesn't");
  // The picture goes over 2 vsyncs ahead (the middle of the latency): by the element's clock, at its speed.
  assert(onwardDue(5, 5 - 0.033, 1, 1000 / 60), "2 vsyncs ahead at 1×: over");
  assert(!onwardDue(5, 5 - 0.05, 1, 1000 / 60), "3 ahead: not yet");
  assert(onwardDue(5, 5 - 0.066, 2, 1000 / 60), "at 2×, the clock runs twice as fast: 66 ms of media is 2 vsyncs");
  eq(ONWARD_VSYNCS, 2, "the middle of the 1–3");
  // Out of a pause into a jump: nothing plays past a pause's end, and the element after it, started early, runs from
  // its frame as the pause ends. Its picture went up at the takeover, 1–3 vsyncs late: its first 1–3 frames went by
  // unseen (2–5 at 2×), the held frame up over its sound. Gone over 2 vsyncs ahead (as at a speed change), it was
  // still a vsync late a third of the time (2–3 frames unseen at 2×). 3 ahead, the most a change takes, it's never
  // late; early, it's on the held frame's last vsyncs.
  eq(PAUSE_VSYNCS, 3, "the most a page's change takes to reach the screen");
  const paused = edit(20, [{ start: 6, end: 7 }], [pause(1, 4, 0.3)]);
  const pausedAt = video(paused, 20);
  const inPause = (offset: number) => ({ index: 1, offset });
  const fromPause = pictureTarget(paused, inPause(0.2), pausedAt, null)!;
  eq([paused.pieces[1].kind, fromPause.index, fromPause.start], ["hold", 2, 4], "a 0.3 s pause at 4 s: the media from 4 waits on the standby");
  assert(pauseOnwardDue(paused, inPause(0.26), fromPause, 1, 1000 / 60), "40 ms before its end at 60 Hz: over");
  assert(!pauseOnwardDue(paused, inPause(0.24), fromPause, 1, 1000 / 60), "60 ms before: not yet");
  assert(pauseOnwardDue(paused, inPause(0.21), fromPause, 2, 1000 / 60), "at 2× the pause runs twice as fast: 90 ms of it is 45 ms");
  assert(pauseOnwardDue(paused, inPause(0.26), fromPause, 1, 1000 / 120), "at 120 Hz as long as at 60 (a change takes 2–3 of its refreshes)");
  // A pause entered with the edit ahead waits that long at its start (lib/preroll.ts `holdEntry`): it ends that much
  // later, and the picture goes over that much later too.
  assert(!pauseOnwardDue(paused, inPause(0.26), fromPause, 1, 1000 / 60, 20), "40 ms before its end, still waiting 20 at its start: not yet");
  assert(pauseOnwardDue(paused, inPause(0.27), fromPause, 1, 1000 / 60, 15), "30 ms before, 15 still to wait: over");
  assert(!pauseOnwardDue(paused, { index: 0, offset: 3.99 }, pictureTarget(paused, { index: 0, offset: 3.99 }, pausedAt, null)!, 1, 1000 / 60), "media: not this rule (frameLimit's)");
  // A run of pauses (0.3 s, then 20 ms): the last one goes over. Gone over in the first, stepping into the next put
  // the held frame back up, then over again: a flicker.
  const run = edit(20, [], [pause(1, 4, 0.3), pause(2, 4, 0.02)]);
  const runAt = video(run, 20);
  const runOut = pictureTarget(run, { index: 1, offset: 0.29 }, runAt, null)!;
  eq([run.pieces[1].kind, run.pieces[2].kind, runOut.index], ["hold", "hold", 3], "(two pauses back to back, then media)");
  assert(!pauseOnwardDue(run, { index: 1, offset: 0.29 }, runOut, 1, 1000 / 60), "10 ms before the first's end, 30 before the run's: not in the first");
  assert(pauseOnwardDue(run, { index: 2, offset: 0 }, pictureTarget(run, { index: 2, offset: 0 }, runAt, null)!, 1, 1000 / 60), "in the last: over");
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

  // The deadline the bridge's still goes on screen by of itself (on the compositor's clock, the page held up or not):
  // the earliest the limit's frame could be up, by the frame presented last (whole vsyncs on), less 2.5 vsyncs.
  const deadline = (o: Partial<HandoverView>) => pictureDeadline({ ...base, ...o });
  near(deadline({ currentTime: 298 / 30, presented: report(298 / 30, 1000) })!, 1000 + 4 * V - SAFETY_VSYNCS * V, "298 up at 1000, the limit (300) 4 vsyncs on: 2.5 before that");
  near(deadline({ ...fps24, currentTime: 298 / 24, presented: report(298 / 24, 1000) })!, 1000 + 5 * V - SAFETY_VSYNCS * V, "24 fps: whole vsyncs (5 for two frames), as it's due");
  near(deadline({ vsync: 1000 / 120, currentTime: 298 / 30, presented: report(298 / 30, 1000) })!, 1000 + 8 * (1000 / 120) - SAFETY_VSYNCS * V, "120 Hz: 60 Hz's vsyncs before it");
  eq(deadline({ currentTime: 298 / 30 }), null, "no report: none (the clock doesn't say when the screen gets there)");
  eq(deadline({ now: 2000, currentTime: 298 / 30, presented: report(298 / 30, 1000) }), null, "a stale report: none");
  eq(deadline({ limit: Infinity, presented: report(298 / 30, 1000) }), null, "no limit: none");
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
  // vsync n reaches the screen at vsync n + L. The element's clock reads up to `lag` vsyncs behind what's on
  // screen (frames go up a vsync or so ahead of it), and it reports each frame as it reaches the screen. The
  // picture must be off the element before the limit's frame first shows. With reports, at any latency and
  // lag. By the clock alone, within what was measured at 60 Hz: the lag and the latency together never put the
  // limit's frame on screen more than 3.85 vsyncs (64 ms) before the clock reached it (13,400 frames). At 120 Hz
  // the same times in its refreshes: a change took 2–3 of them to reach a ProMotion screen, as long as at 60 Hz
  // or longer, never half.
  const MS60 = 1000 / 60;
  const run = (V: number, latencies: number[], lags: number[]) => {
    const early = new Map<number, number>();
    let cases = 0;
    for (const [fps, rate] of [[30, 1], [24, 1], [25, 1], [60, 1], [30, 2], [30000 / 1001, 1]]) {
      const frameS = 1 / fps;
      const perFrame = 1000 / fps / rate / V;
      for (const L of latencies) {
        for (let phase = 0; phase < 1; phase += 0.125) {
          for (const lag of lags) {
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
              const what = `${(1000 / V).toFixed(0)} Hz, ${fps} fps ×${rate}, L ${L}, phase ${phase}, lag ${lag}${reports ? "" : ", no reports"}`;
              if (!reports && ((L + lag) * V) / MS60 > 3.85) continue;
              assert(acted !== null, `${what}: it goes`);
              const lands = acted + L;
              assert(lands <= limitShows, `${what}: the picture goes by vsync ${limitShows} (${lands})`);
              // No earlier than the clock's margin and the latency allow (a vsync of rounding either way).
              const by = limitShows - lands;
              const unit = Math.max(V, MARGIN_VSYNC_MS);
              assert(by * V <= Math.ceil(((HANDOVER_VSYNCS.ROUGH * unit) / V + lag)) * V - L * V + V + 1e-6, `${what}: ${by} vsyncs early`);
              early.set(by, (early.get(by) ?? 0) + 1);
              cases++;
            }
          }
        }
      }
    }
    return { cases, spread: [...early.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}: ${v}`).join(", ") };
  };
  const at60 = run(MS60, [1, 2, 3], [0, 0.5, 1]);
  console.log(`against the pipeline, 60 Hz: ok (${at60.cases} cases, never late; vsyncs early: ${at60.spread})`);
  const at120 = run(1000 / 120, [2, 3, 4, 5, 6], [0, 1, 2]);
  console.log(`against the pipeline, 120 Hz: ok (${at120.cases} cases, never late; refreshes early: ${at120.spread})`);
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
