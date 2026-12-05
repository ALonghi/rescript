/**
 * What a stopped preview shows (lib/stoppedFrame.ts): the export's frame at
 * the playhead's edited time — where it waits for it (the playhead's own
 * time when that's well inside that frame, else the frame's middle), whether
 * a play from there would first show another frame (the still's cue), when
 * that still comes down — and the burned-in caption with it
 * (lib/pauseFrames.ts `selectFrameEdited`). At 29.97 fps, after a cut, in a
 * pause, at the edit's end, for sound alone and for media off the frame grid.
 * Run: bun tests/stopped-frame-test.ts
 */
import { getKeepRanges } from "../lib/edits";
import type { FrameRate } from "../lib/exportArgs";
import { placeInsertions } from "../lib/insertions";
import { setVideoFrameRate } from "../lib/media";
import { exportFrames, heldFrames, selectFrameEdited } from "../lib/pauseFrames";
import { editSequence } from "../lib/sequence";
import { holdTimes, spotEdited } from "../lib/sequencePlayback";
import { rateMap } from "../lib/speed";
import { startShowsAnother, STILL_MAX_MS, stillOver, stoppedPicture } from "../lib/stoppedFrame";
import { stillDue, stoppedStill } from "../lib/stoppedStill";
import type { Insertion } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function near(a: number, b: number, msg: string, eps = 1e-9) {
  assert(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
}

const NTSC: FrameRate = { num: 30000, den: 1001 };
const middle = (frame: number, r: FrameRate) => ((2 * frame + 1) * r.den) / (2 * r.num);

// --- after a cut, 29.97 fps ------------------------------------------------------------------------
{
  // A cut at [3, 3.4] of a 10 s recording: the range after it starts at edited 3.0 s, on grid frame 90; grid frame 89
  // (from 2.9696 s) is the range before's last, its source frame 89.
  const seq = editSequence(getKeepRanges([{ start: 3, end: 3.4 }], 10), placeInsertions([], [], 10), rateMap([]));
  const source = { frameRate: NTSC, duration: 10, pictureEnd: null };
  const frames = exportFrames(seq, source);
  const heldAt = holdTimes(seq, heldFrames(seq, source));
  // A click on the cut's first word (a millisecond past it): the export shows 89 there, the frame before the cut;
  // the element waits on 89's middle, not on 3.401 (frame 101, which playback goes on from).
  const atCut = stoppedPicture(seq, { index: 1, offset: 0.001 }, heldAt, frames);
  assert(atCut.frame === 89, `at the cut: the export's frame, 89 (${atCut.frame})`);
  near(atCut.rest, middle(89, NTSC), "waited on at its middle");
  near(atCut.from, 3.401, "playback goes on from the playhead's own time");
  near(atCut.until!, (90 * 1001) / 30000, "the export shows it up to grid frame 90", 2e-4);
  assert(startShowsAnother(atCut), "a play from there would first show 101: the still holds 89 over it");
  // 40 ms in: 103 both ways — the element waits on the playhead's own time, and plays on from there.
  const inside = stoppedPicture(seq, { index: 1, offset: 0.04 }, heldAt, frames);
  assert(inside.frame === 103, `40 ms in: 103 (${inside.frame})`);
  near(inside.rest, 3.44, "waited on at the playhead's own time");
  assert(!startShowsAnother(inside), "nothing to hold over a start");
  // 70 ms in (0.8 % into grid frame 92): the export shows 104 from that frame's middle; the playhead's own time is in
  // 103 — the frame a stopped preview showed before, one before the export's.
  const behind = stoppedPicture(seq, { index: 1, offset: 0.07 }, heldAt, frames);
  assert(behind.frame === 104, `70 ms in: the export's 104 (${behind.frame})`);
  near(behind.rest, middle(104, NTSC), "waited on at 104's middle");
  assert(startShowsAnother(behind), "a play would first show 103");
  near(behind.until!, spotEdited(seq, { index: 1, offset: 0.07 }) + ((93 * 1001) / 30000 - (3 + 0.07)), "up to grid frame 93", 2e-4);
  // Within a millisecond of a frame's edge, the playhead's own time doesn't count as inside it (a time base's
  // rounding moves a frame's start that much): its middle.
  const edge = stoppedPicture(seq, { index: 1, offset: (104 * 1001) / 30000 - 3.4 + 0.0005 }, heldAt, frames);
  assert(edge.frame === 104 || edge.frame === 105, `(near 104's start: ${edge.frame})`);
  near(edge.rest, middle(edge.frame!, NTSC), "half a millisecond into its frame: its middle");
  // At the media's very start (0 s): its first frame, nothing before it — waited on there.
  const startSeq = editSequence(getKeepRanges([], 10), placeInsertions([], [], 10), rateMap([]));
  const atZero = stoppedPicture(startSeq, { index: 0, offset: 0 }, holdTimes(startSeq, null), exportFrames(startSeq, source));
  assert(atZero.frame === 0 && atZero.rest === 0 && !startShowsAnother(atZero), `at 0 s: on the first frame, there (${atZero.rest})`);
  // Media seen presenting frames off the grid: a frame number says nothing of where it starts — always its middle.
  const off = stoppedPicture(seq, { index: 1, offset: 0.04 }, heldAt, frames, true);
  near(off.rest, middle(103, NTSC), "off the grid: the frame's middle");
  console.log("after a cut: ok");
}

// --- in a pause, at the edit's end, sound alone -------------------------------------------------------
{
  const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });
  // [0, 4] a 0.5 s pause [4, 10], at 29.97 fps.
  const seq = editSequence(getKeepRanges([], 10), placeInsertions([pause(1, 4, 0.5)], [], 10), rateMap([]));
  const source = { frameRate: NTSC, duration: 10, pictureEnd: null };
  const frames = exportFrames(seq, source);
  const held = heldFrames(seq, source);
  const heldAt = holdTimes(seq, held);
  const inPause = stoppedPicture(seq, { index: 1, offset: 0.2 }, heldAt, frames);
  assert(inPause.frame === held.get(1)!.frame, `in the pause: the frame it holds (${inPause.frame})`);
  near(inPause.rest, heldAt(1), "waited on where it holds it");
  assert(!startShowsAnother(inPause), "playing on holds it too");
  // The edit's end: its last frame, where playback stops anyway.
  const last = seq.pieces.length - 1;
  const atEnd = stoppedPicture(seq, { index: last, offset: seq.pieces[last].length }, heldAt, frames);
  assert(atEnd.frame === held.get(seq.pieces.length)!.frame, `the edit's end: its last frame (${atEnd.frame})`);
  near(atEnd.rest, heldAt(seq.pieces.length), "waited on there");
  // Sound alone: no frame; where playback goes on from.
  const sound = stoppedPicture(seq, { index: 0, offset: 1.23 }, holdTimes(seq, null), null);
  assert(sound.frame === null && sound.until === null && !startShowsAnother(sound), "sound alone: no frame");
  near(sound.rest, 1.23, "its own time");
  console.log("pause, end, sound alone: ok");
}

// --- the still over a start ----------------------------------------------------------------------------
{
  // Down once the edit's clock is past the export's frame, the element on one the export shows there.
  assert(!stillOver(3.003, 3.001, true, 50), "the clock still in the frame (its sound starting): held");
  assert(!stillOver(3.003, 3.004, false, 120), "past it, the element still on the frame before the piece's first: held");
  assert(stillOver(3.003, 3.004, true, 120), "past it, on a frame the export shows: down");
  assert(stillOver(3.003, 3.001, false, STILL_MAX_MS + 1), "however it stands, never held past its cap");
  // Its own piece's frame (103, the element behind it at the start): down only once the element presents 103 itself —
  // as it starts its clock runs ~20 ms ahead of what it shows, and 102 came up under the stopped 103.
  const st = stoppedStill();
  st.on = true;
  st.frame = 103;
  st.until = 3.06;
  st.own = true;
  st.startedAt = 1000;
  const el = { currentTime: 3.48, seeking: false } as unknown as HTMLMediaElement;
  const reported = (frame: number) => [{ mediaTime: frame / 30, expectedDisplayTime: 1100, at: 1090 }];
  const g30 = { num: 30, den: 1 };
  assert(!stillDue(st, el, reported(102), 90, g30, 3.07, 1100), "past its frame by the clock, 102 presented: held");
  assert(stillDue(st, el, reported(103), 90, g30, 3.07, 1100), "103 presented: down");
  // Another piece's frame (a cut's): any frame the export shows of the piece playing does.
  st.own = false;
  assert(stillDue(st, el, reported(95), 90, g30, 3.07, 1100), "a cut's frame: down on the piece's own");
  console.log("the still: ok");
}

// --- the caption: the export's, on the frame it shows ---------------------------------------------------
{
  // The store's view of a 10 s clip (29.97 fps) with a cut at [3, 3.4] (two words either side of it, one cut).
  const file = new File([new Uint8Array(4)], "clip.mov", { type: "video/quicktime" });
  setVideoFrameRate(file, NTSC);
  const words = [
    { id: 1, text: "one", start: 2.5, end: 2.9, speaker: 0, deleted: false },
    { id: 2, text: "two", start: 3.4, end: 3.8, speaker: 0, deleted: false },
  ];
  const base = { words, manualCuts: [{ id: 1, start: 3, end: 3.4 }], duration: 10, speedRegions: [], insertions: [], videoFile: file, mediaKind: "video" as const };
  const state = (currentTime: number) => ({ ...base, currentTime, insertPlayhead: null }) as unknown as Parameters<typeof selectFrameEdited>[0];
  const seq = editSequence(getKeepRanges([{ start: 3, end: 3.4 }], 10), placeInsertions([], [], 10), rateMap([]));
  const frames = exportFrames(seq, { frameRate: NTSC, duration: 10, pictureEnd: null })!;
  // A millisecond past the cut: the export's frame there is 89, the range before's last; its caption is that
  // frame's, from before the cut — not the second word's.
  near(selectFrameEdited(state(3.401)), frames.at(1, 0.001)!.moment, "at the cut: the caption of the frame shown, 89");
  assert(selectFrameEdited(state(3.401)) < 3, `(a moment before the cut: ${selectFrameEdited(state(3.401))})`);
  // 70 ms in: 104's, its middle's moment.
  near(selectFrameEdited(state(3.47)), frames.at(1, 0.07)!.moment, "70 ms in: 104's caption");
  // Sound alone: the playhead's own place.
  const sound = { ...state(3.47), mediaKind: "audio" as const } as unknown as Parameters<typeof selectFrameEdited>[0];
  near(selectFrameEdited(sound), 3.07, "sound alone: the playhead's own place");
  console.log("captions: ok");
}

console.log("ALL STOPPED FRAME TESTS PASSED");
