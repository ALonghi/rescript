/**
 * The frame a pause holds, the same in the preview as in the export
 * (lib/pauseFrames.ts): for every pause, the source frame the export's grid
 * (lib/frameGrid.ts, through lib/exportArgs.ts `exportGrid`) renders through
 * it — with splits partway through a frame, at 30 fps and NTSC, pauses
 * opening the edit and ending it, after a copy, a sped range, past the
 * picture's end — the media time the preview's element waits on to show it
 * (the frame's middle), and the caption moment burned on it. Then the
 * player's decisions around it (lib/sequencePlayback.ts): where the element
 * waits, the standby taking the pause's frame and the media after it, and
 * sound alone, which has no frame and plays straight on. And the edit's end:
 * the frame it ends on is the export's last, the element shows it there and
 * the standby waits on it.
 * Run: bun tests/pause-frames-test.ts
 */
import { captionMoments } from "../lib/captionFrames";
import { selectSequence } from "../lib/editPlan";
import { exportGrid, type FrameRate } from "../lib/exportArgs";
import { getKeepRanges } from "../lib/edits";
import { gridSourceFrames, type FrameGrid } from "../lib/frameGrid";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { setPictureEnd, setVideoFrameRate } from "../lib/media";
import { heldFrames, selectFrameEdited, selectHeldFrames, selectShownTime, type GridSource, type HeldFrame } from "../lib/pauseFrames";
import { editSequence, exportLayout, type EditSequence } from "../lib/sequence";
import { atEditEnd, holdFrame, holdTimes, nextJump, shownTime, spotAtEdited, stepAfter } from "../lib/sequencePlayback";
import { rateMap } from "../lib/speed";
import type { Insertion, SpeedRegion, TimeRange, Word } from "../lib/types";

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

/** The edit of a `duration` s recording with `cuts`, `insertions` and speed `regions`. */
function edit(duration: number, cuts: TimeRange[], insertions: Insertion[], regions: SpeedRegion[] = []): EditSequence {
  return editSequence(getKeepRanges(cuts, duration), placeInsertions(insertions, cuts, duration), rateMap(regions));
}

/** The grid frames the export renders through the hold at piece `index`. */
function holdSlots(seq: EditSequence, grid: FrameGrid, index: number): number[] {
  const place = exportLayout(seq).places[index];
  const s = grid.segments[place.range];
  const [from, count] = place.held === "first" ? [s.frame, s.lead] : [s.frame + s.lead + s.frames, s.hold];
  return Array.from({ length: count }, (_, k) => from + k);
}

/**
 * Every hold of `seq` against a render of its grid: the frame it holds is
 * the one the export shows on each of its frames, the preview waits on that
 * frame's middle, and its caption moment is the one the export burns there.
 * Returns the held frames, by piece index.
 */
function checkAgainstGrid(seq: EditSequence, source: GridSource, what: string): Map<number, HeldFrame> {
  const held = heldFrames(seq, source);
  const { ranges } = exportLayout(seq);
  const grid = exportGrid(ranges, source);
  const rendered = gridSourceFrames(grid);
  const moment = captionMoments(grid, ranges);
  const { num, den } = grid.rate;
  seq.pieces.forEach((piece, i) => {
    if (piece.kind !== "hold") {
      assert(!held.has(i), `${what}: no held frame for media (piece ${i})`);
      return;
    }
    const h = held.get(i);
    assert(h, `${what}: a held frame for the pause at piece ${i}`);
    for (const slot of holdSlots(seq, grid, i)) {
      eq(rendered[slot], h.frame, `${what}: piece ${i}'s grid frame ${slot} renders the frame the preview holds`);
      near(moment(slot), h.moment, `${what}: piece ${i}'s grid frame ${slot} burns the caption the preview shows`);
    }
    near(h.time, ((h.frame + 0.5) * den) / num, `${what}: the element waits on the middle of frame ${h.frame}`);
  });
  return held;
}

// --- the report: a split 5 ms into source frame 282 at 30 fps -------------------------------------
{
  // [0, 9.405] then a 0.567 s pause dragged open at the split, then the rest.
  const seq = edit(20, [], [pause(1, 9.405, 0.567)]);
  const source = { frameRate: FPS30, duration: 20 };
  const held = checkAgainstGrid(seq, source, "split at 9.405 s");
  const h = held.get(1)!;
  eq(h.frame, 281, "the pause holds 281, the last frame the range before it ends on");
  near(h.time, 281.5 / 30, "the preview waits on 281's middle");
  // What the preview showed before: the frame at its point, a millisecond before it.
  eq(Math.floor((9.405 - 0.001) * 30), 282, "the moment before the point is in frame 282");
  eq(holdSlots(seq, exportGrid(exportLayout(seq).ranges, source), 1), Array.from({ length: 17 }, (_, k) => 282 + k), "output frames 282–298");
  near(h.moment, 281.5 / 30, "its caption: the moment 281's middle plays (no cut before it: edited = source)");
  console.log("the report: ok");
}

// --- splits all through a frame, at 30 fps and NTSC ----------------------------------------------
{
  let differs = 0;
  for (const rate of [FPS30, NTSC]) {
    const frameS = rate.den / rate.num;
    for (const k of [1, 47, 282, 1799]) {
      // Each millisecond through frame k (and on its very edges).
      for (let ms = 0; ms <= Math.ceil(frameS * 1000); ms++) {
        const at = Math.round((k * frameS + ms / 1000) * 1000) / 1000;
        const seq = edit(80, [], [pause(1, at, 0.5)]);
        const h = checkAgainstGrid(seq, { frameRate: rate, duration: 80 }, `${rate.num}/${rate.den} split at ${at}`).get(1)!;
        // The grid's last frame of the range before: the one whose middle its sound reaches.
        assert(h.frame === k || h.frame === k - 1, `${rate.num}/${rate.den} split at ${at}: frame ${h.frame} next to ${k}`);
        if (h.frame !== Math.floor((at - 0.001) / frameS)) differs++;
      }
    }
  }
  assert(differs > 0, "some splits hold another frame than the one a millisecond before the point (the bug)");
  console.log(`mid-frame splits (30 fps, NTSC): ok — ${differs} would have shown another frame`);
}

// --- pauses opening and ending the edit ----------------------------------------------------------
{
  for (const rate of [FPS30, NTSC]) {
    const name = `${rate.num}/${rate.den}`;
    // The first range starts partway through a frame (a cut before it); two pauses open the edit.
    const opening = edit(12, [{ start: 0, end: 1.2345 }], [pause(1, 0.4, 0.5), pause(2, 0.4, 0.25)]);
    const first = checkAgainstGrid(opening, { frameRate: rate, duration: 12 }, `${name} opening`);
    const { ranges } = exportLayout(opening);
    const grid = exportGrid(ranges, { frameRate: rate, duration: 12 });
    const firstOwn = gridSourceFrames(grid)[grid.segments[0].frame + grid.segments[0].lead];
    eq(first.get(0)!.frame, firstOwn, `${name}: a pause opening the edit holds the first frame the range after it shows`);
    eq(first.get(1)!.frame, firstOwn, `${name}: as does the one after it`);
    eq(first.get(0)!.moment, first.get(1)!.moment, `${name}: one caption for the two`);
    // A pause at the edit's end: the range before it runs to the media's end.
    const ending = edit(12, [], [pause(1, 12, 1)]);
    const last = checkAgainstGrid(ending, { frameRate: rate, duration: 12 }, `${name} ending`).get(1)!;
    eq(last.frame, Math.ceil(12 / (rate.den / rate.num) - 0.5) - 1, `${name}: a pause ending the edit holds the media's last frame`);
    // The picture ends before the sound (lib/pictureEnd.ts): the picture's last frame, not one past it.
    const pictureEnd = 11.9;
    const short = checkAgainstGrid(ending, { frameRate: rate, duration: 12, pictureEnd }, `${name} ending, picture short`).get(1)!;
    eq(short.frame, Math.ceil(pictureEnd / (rate.den / rate.num) - 0.5) - 1, `${name}: the picture's last frame`);
    assert(short.time < pictureEnd, `${name}: the element waits inside the picture (${short.time} < ${pictureEnd})`);
  }
  console.log("pauses opening and ending the edit: ok");
}

// --- after a copy, a sped range, a cut, and a pause too short to show ------------------------------
{
  const source = { frameRate: NTSC, duration: 30 };
  // A copy of [6.0123, 7.0456] played at 12, then a pause there: the copy's last frame, not the frame at 12.
  const afterCopy = edit(30, [], [copyInsertion(2, 12, { start: 6.0123, end: 7.0456 }), pause(3, 12, 0.8)]);
  const copyHeld = checkAgainstGrid(afterCopy, source, "after a copy");
  const copyPause = [...copyHeld.values()][0];
  // One of the copy's own frames (up to the one its cut-out falls in), nowhere near the recording's at 12 s.
  const ntscS = NTSC.den / NTSC.num;
  assert(copyPause.frame >= Math.floor(6.0123 / ntscS) && copyPause.frame <= Math.ceil(7.0456 / ntscS) - 1, `after a copy: the copy's last frame (${copyPause.frame})`);
  // A 2× range ending partway through a frame, then a pause.
  checkAgainstGrid(edit(30, [], [pause(1, 9.9876, 0.6)], [{ id: 1, start: 5.0031, end: 9.9876, rate: 2 }]), source, "after a 2× range");
  checkAgainstGrid(edit(30, [], [pause(1, 9.9876, 0.6)], [{ id: 1, start: 5.0031, end: 9.9876, rate: 0.5 }]), source, "after a slowed range");
  // A pause either side of a cut: one run, held on the frame before the cut.
  const run = edit(30, [{ start: 4.0167, end: 6.5 }], [pause(1, 4.0167, 0.4), pause(2, 6.5, 0.3)]);
  const both = checkAgainstGrid(run, source, "a run across a cut");
  const [a, b] = [...both.values()];
  eq(a, b, "a run across a cut: one frame, one caption");
  // Shorter than half a frame: the export shows none of it; the preview holds the same frame for its moment.
  const blink = edit(30, [], [pause(1, 3.0049, 0.01)]);
  const tiny = checkAgainstGrid(blink, source, "a pause too short for a frame").get(1)!;
  eq(holdSlots(blink, exportGrid(exportLayout(blink).ranges, source), 1).length, 0, "no frame of it in the render");
  eq(tiny.frame, gridSourceFrames(exportGrid(exportLayout(blink).ranges, source))[89], "the range's last frame before it");
  console.log("after a copy, speed, a cut, a blink: ok");
}

// --- through the store's view: selectors, sound alone ---------------------------------------------
{
  const words: Word[] = [
    { id: 1, text: "one", start: 0.5, end: 0.8, speaker: 0, deleted: false },
    { id: 2, text: "two", start: 9.5, end: 9.8, speaker: 0, deleted: false },
  ];
  const file = new File([new Uint8Array(4)], "clip.mov", { type: "video/quicktime" });
  setVideoFrameRate(file, FPS30);
  setPictureEnd(file, 19.99);
  const base = {
    words,
    manualCuts: [],
    duration: 20,
    speedRegions: [],
    insertions: [pause(1, 0, 0.5), pause(2, 0, 0.5), pause(3, 9.405, 0.567), pause(4, 9.405, 0.3)],
    videoFile: file,
    mediaKind: "video" as const,
  };
  const state = (insertPlayhead: { id: number; offset: number } | null, currentTime = 9.405) =>
    ({ ...base, currentTime, insertPlayhead }) as unknown as Parameters<typeof selectFrameEdited>[0];
  const frames = selectHeldFrames(state(null));
  assert(frames, "video: held frames");
  const seq = selectSequence(state(null));
  const holds = seq.pieces.flatMap((p, i) => (p.kind === "hold" ? [i] : []));
  eq(holds.length, 4, "four pauses");
  // The two at 9.405 hold 281, like the report, a second later for the 1 s of lead.
  const late = frames.get(holds[2])!;
  eq(late.frame, 281, "the store's edit holds 281 too");
  eq(frames.get(holds[3]), late, "the split pause's other half: the same frame");
  near(selectShownTime(state({ id: 3, offset: 0.2 })), 281.5 / 30, "the element shows it, paused in the pause");
  near(selectShownTime(state({ id: 4, offset: 0.1 })), 281.5 / 30, "and in its other half");
  near(selectShownTime(state(null, 3.25)), 3.25, "on the recording, the playhead's own time");
  near(selectFrameEdited(state({ id: 3, offset: 0.2 })), late.moment, "its caption is the frame's");
  near(selectFrameEdited(state({ id: 4, offset: 0.2 })), late.moment, "the same through the second, not a moment inside the first");
  near(late.moment, 1 + 281.5 / 30, "281's middle, a second of lead later");
  near(selectFrameEdited(state({ id: 1, offset: 0.2 }, 0)), frames.get(holds[0])!.moment, "opening the edit: the first frame's caption");
  near(selectFrameEdited(state({ id: 2, offset: 0.2 }, 0)), frames.get(holds[0])!.moment, "for both of them");
  near(selectFrameEdited(state(null, 3.25)), 1 + 3.25, "on the recording: the playhead's own place");
  assert(selectHeldFrames(state(null)) === frames, "memoised: the same map while nothing changes");

  // Sound alone: no frame. The element waits where the media before a pause ends, and plays on from there.
  const sound = { ...base, mediaKind: "audio" as const };
  const soundState = { ...sound, currentTime: 9.405, insertPlayhead: { id: 3, offset: 0.2 } } as unknown as Parameters<typeof selectFrameEdited>[0];
  eq(selectHeldFrames(soundState), null, "sound alone: none");
  near(selectShownTime(soundState), 9.405, "it waits at the point, where the media after it starts");
  near(selectFrameEdited(soundState), 1 + 9.405 + 0.2, "and its playhead is its own place");
  console.log("selectors and sound alone: ok");
}

// --- the player's decisions around a pause ---------------------------------------------------------
{
  // [0, 9.405] pause [9.405, 15] cut [16, 20], at 30 fps.
  const seq = edit(20, [{ start: 15, end: 16 }], [pause(1, 9.405, 0.567)]);
  const video = holdTimes(seq, heldFrames(seq, { frameRate: FPS30, duration: 20 }));
  const sound = holdTimes(seq, null);
  near(video(1), 281.5 / 30, "video: the element waits on the frame the export holds");
  near(sound(1), 9.405, "sound alone: where the media before it ends");
  near(sound(1), holdFrame(seq, 1), "(the room tone's media too)");
  // Playing towards the pause, the standby waits on its frame, then on the media after it.
  eq(nextJump(seq, 0, video), { index: 1, start: 281.5 / 30 }, "video: the standby waits on the pause's frame");
  eq(nextJump(seq, 1, video), { index: 2, start: 9.405 }, "in the pause: on where the media after it starts");
  eq(nextJump(seq, 0, sound), { index: 3, start: 16 }, "sound alone: past the pause, played straight through, to the cut's far side");
  eq(stepAfter(seq, 0, video), { kind: "hold", index: 1 }, "into the pause: hold");
  eq(stepAfter(seq, 1, video), { kind: "jump", index: 2 }, "video, out of it: a jump, from the frame it held");
  eq(stepAfter(seq, 1, sound), { kind: "continue", index: 2 }, "sound alone: on from where it waited");
  const head = { currentTime: 9.405, insertPlayhead: { id: 1, offset: 0.25 } };
  near(shownTime(seq, head, video), 281.5 / 30, "a playhead in the pause: the held frame");
  near(shownTime(seq, { currentTime: 12, insertPlayhead: null }, video), 12, "on the recording: its own time");
  near(shownTime(seq, { currentTime: 6.5, insertPlayhead: { id: 99, offset: 0 } }, video), 6.5, "in something gone: its own time");
  // A copy is media: the playhead in it shows the copy's own frame.
  const withCopy = edit(20, [], [copyInsertion(2, 12, { start: 6, end: 7 })]);
  near(shownTime(withCopy, { currentTime: 6.4, insertPlayhead: { id: 2, offset: 0.4 } }, holdTimes(withCopy, null)), 6.4, "in a copy: its frame");
  console.log("player decisions: ok");
}

// --- the edit's end: the export's last frame, where the element waits and shows it -----------------
{
  for (const rate of [FPS30, NTSC]) {
    const name = `${rate.num}/${rate.den}`;
    // A tail cut partway through a frame, a pause in the middle, a copy before the end.
    const seq = edit(30, [{ start: 27.4999, end: 30 }], [pause(1, 9.405, 0.5), copyInsertion(2, 20, { start: 3, end: 3.5 })]);
    const frames = heldFrames(seq, { frameRate: rate, duration: 30 });
    const last = frames.get(seq.pieces.length);
    assert(last, `${name}: a frame for the edit's end`);
    const grid = exportGrid(exportLayout(seq).ranges, { frameRate: rate, duration: 30 });
    const rendered = gridSourceFrames(grid);
    eq(last.frame, rendered[rendered.length - 1], `${name}: the export's last frame`);
    near(last.time, ((last.frame + 0.5) * rate.den) / rate.num, `${name}: the element waits on its middle`);
    const heldAt = holdTimes(seq, frames);
    near(heldAt(seq.pieces.length), last.time, `${name}: where the element waits once the edit's over`);
    // The playhead at the end shows it, not the frame at 27.4999 (the first cut).
    const lastPiece = seq.pieces[seq.pieces.length - 1];
    assert(lastPiece.kind === "media" && !lastPiece.insertion, `${name}: ends on the recording`);
    const end = { currentTime: lastPiece.end, insertPlayhead: null };
    assert(atEditEnd(seq, end), `${name}: the playhead at the end is at the end`);
    near(shownTime(seq, end, heldAt), last.time, `${name}: the edit's end shows its last frame`);
    assert(!atEditEnd(seq, { currentTime: 28, insertPlayhead: null }), `${name}: a playhead put inside the cut isn't at the end`);
    near(shownTime(seq, { currentTime: 28, insertPlayhead: null }, heldAt), 28, `${name}: and shows its own frame`);
    // The standby waits on it while the last piece plays.
    const lastIndex = seq.pieces.length - 1;
    eq(nextJump(seq, lastIndex, heldAt), { index: seq.pieces.length, start: last.time }, `${name}: the standby waits on the edit's last frame`);
  }
  // An edit ending in a copy: the copy's own last frame.
  const copyEnd = edit(10, [{ start: 6, end: 10 }], [copyInsertion(1, 6, { start: 2, end: 2.4567 })]);
  const copyAt = holdTimes(copyEnd, heldFrames(copyEnd, { frameRate: FPS30, duration: 10 }));
  const copy = copyEnd.pieces[copyEnd.pieces.length - 1];
  assert(copy.kind === "media" && copy.insertion, "ends in the copy");
  const inCopy = { currentTime: copy.end, insertPlayhead: { id: copy.insertion.id, offset: copy.length } };
  assert(atEditEnd(copyEnd, inCopy), "at the copy's end, the edit's");
  near(shownTime(copyEnd, inCopy, copyAt), 73.5 / 30, "the copy's last frame (73: 2.4567 is 20 ms into it)");
  // An edit ending in a pause: its own frame, nothing past it to wait on.
  const pauseEnd = edit(10, [], [pause(1, 10, 1)]);
  const pauseAt = holdTimes(pauseEnd, heldFrames(pauseEnd, { frameRate: FPS30, duration: 10 }));
  near(pauseAt(pauseEnd.pieces.length), pauseAt(1), "an edit ending in a pause ends on its frame");
  eq(nextJump(pauseEnd, 1, pauseAt), null, "nothing to wait on after it");
  // A final range under half a frame renders nothing (the review's: [5, 9.99] cut from 10 s, a 10 ms tail): the export
  // ends on the frame before it, 149, and so does the preview, caption and all; never the tail's own frame, 299.
  for (const [cut, rate] of [[{ start: 5, end: 9.99 }, FPS30], [{ start: 5, end: 9.995 }, NTSC], [{ start: 4.2, end: 9.99 }, FPS30]] as const) {
    const sliver = edit(10, [cut], []);
    const source = { frameRate: rate, duration: 10 };
    const ranges = exportLayout(sliver).ranges;
    const grid = exportGrid(ranges, source);
    eq(grid.segments[grid.segments.length - 1].frames, 0, `(${cut.start}–${cut.end}: the tail renders no frame)`);
    const rendered = gridSourceFrames(grid);
    const end = heldFrames(sliver, source).get(sliver.pieces.length)!;
    eq(end.frame, rendered[rendered.length - 1], `${cut.start}–${cut.end}: the edit ends on the export's last frame`);
    near(end.moment, captionMoments(grid, ranges)(grid.frames - 1), `${cut.start}–${cut.end}: with its caption`);
  }
  // Sound alone: no frame. The element ends where its media does, as ever.
  const sound = holdTimes(copyEnd, null);
  near(shownTime(copyEnd, inCopy, sound), copy.end, "sound alone: the copy's end");
  eq(nextJump(copyEnd, copyEnd.pieces.length - 1, sound), null, "sound alone: nothing to wait on");
  const endSpot = spotAtEdited(copyEnd, copyEnd.length)!;
  eq(endSpot.index, copyEnd.pieces.length - 1, "(the end's spot: the copy)");
  near(endSpot.offset, copy.length, "(at its end)", 1e-9);
  console.log("the edit's end: ok");
}

console.log("ALL PAUSE FRAME TESTS PASSED");
