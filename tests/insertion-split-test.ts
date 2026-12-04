/**
 * Splitting a pause or a copy, and joining one back (lib/insertionSplit.ts):
 * - the model: the halves (a pause's add up to it exactly), the shortest a
 *   half can be, where the points inside go, which neighbours are a split,
 *   and a join putting back exactly what was split;
 * - nothing that plays the edit changes until a half does: placement at a
 *   shared anchor, a saved project read back, the clocks, the sequence the
 *   preview plays (a copy's halves play straight on, with no jump; the jumps
 *   into and out of it where they were), the export's ranges and both
 *   engines' filtergraphs, the words heard and the burned-in captions, and
 *   every interchange file;
 * - through the store: S at the playhead inside a copy and a pause, one
 *   named undo step, the playhead and markers where they were, the
 *   selection, each half deleted, trimmed, sped, duplicated and moved on its
 *   own, P growing the half it's in, and joining back.
 * Run: bun tests/insertion-split-test.ts
 */
import { captionScript } from "../lib/captionFrames";
import { buildCaptionTrack, captionBurnIn } from "../lib/captionTrack";
import { DEFAULT_CAPTION_SETTINGS } from "../lib/captionStyle";
import { editClock, trackClock } from "../lib/clocks";
import { getCutRanges, getKeepRanges } from "../lib/edits";
import { buildAudioExport, buildVideoExport, exportGrid, type HeldRange } from "../lib/exportArgs";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { copyInsertion, MIN_COPY_S, MIN_PAUSE_S, normalizeInsertions, placeInsertions } from "../lib/insertions";
import { canSplitInsertion, insertionSplits, joinable, joinInsertions, splitHalves, splitInsertion } from "../lib/insertionSplit";
import { carryMarkers, markerChapters, markerEdited } from "../lib/markers";
import { playedWords } from "../lib/playedWords";
import { rangeSpeed } from "../lib/rangeOps";
import { insertionRange } from "../lib/trackRange";
import { editSequence, exportRanges } from "../lib/sequence";
import { holdTone, locate, nextJump, spotEdited, stepAfter } from "../lib/sequencePlayback";
import { serializeReaperRpp, serializeSamplitudeEdl, serializeTimelineXml, type TimelineExportOptions } from "../lib/serializeTimeline";
import { aafPlan } from "../lib/aaf/aafPlan";
import { planBlend } from "../lib/blend/blendPlan";
import { rateMap } from "../lib/speed";
import type { Insertion, Marker, Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
/** JSON with numbers to the nanosecond: what a split may change is a last bit of a sum, never more. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_, x) => (typeof x === "number" ? Math.round(x * 1e9) / 1e9 : x));
}
function same(a: unknown, b: unknown, msg: string) {
  const x = canon(a);
  const y = canon(b);
  if (x !== y) throw new Error(`${msg}\n  before ${y}\n  after  ${x}`);
}
function exact(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}\n  expected ${y}\n  actual   ${x}`);
}
function near(a: number, b: number, msg: string, eps = 1e-9) {
  assert(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
}

const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

// --- the halves -----------------------------------------------------------------------------------
{
  // A copy of [2, 7] at 1.25×, split 1.7 s in: its source either side of second 4.125, at its speed.
  const copy = copyInsertion(1, 10, { start: 2, end: 7 }, 1.25);
  const [a, b] = splitHalves(copy, 1.7, 9)!;
  exact([a.id, a.at, a.fill, b.id, b.at, b.fill], [1, 10, { kind: "range", start: 2, end: 4.125, rate: 1.25 }, 9, 10, { kind: "range", start: 4.125, end: 7, rate: 1.25 }], "a copy's halves");
  near(a.duration + b.duration, copy.duration, "as long as it was");
  // A pause's halves add up to it to the last bit, whichever is longer.
  for (const [d, o] of [[1, 0.3], [1, 0.7], [1.7, 0.25], [29.95, 12.345], [0.3, 0.1], [2.2, 1.1], [0.35, 0.2]]) {
    const [x, y] = splitHalves(pause(2, 3, d), o, 9)!;
    assert(x.duration + y.duration === d, `a ${d} s pause split ${o} s in: ${x.duration} + ${y.duration}`);
    near(x.duration, o, "the first as long as the split's offset");
  }
  // Not shorter than a half can be: what a saved project would drop or stretch.
  assert(splitHalves(copy, (MIN_COPY_S - 0.001) / 1.25, 9) === null && splitHalves(copy, (5 - MIN_COPY_S + 0.001) / 1.25, 9) === null, "a copy's half too short");
  assert(splitHalves(copy, MIN_COPY_S / 1.25 + 1e-6, 9) !== null, "a copy's shortest half");
  assert(splitHalves(pause(2, 3, 1), MIN_PAUSE_S - 0.01, 9) === null && splitHalves(pause(2, 3, 1), 1 - MIN_PAUSE_S + 0.01, 9) === null, "a pause's half too short");
  assert(!canSplitInsertion(pause(2, 3, 0.15), 0.075), "a pause too short to split");
  for (const bad of [-1, 0, 4, NaN, Infinity]) assert(!canSplitInsertion(copy, bad), `no split ${bad} s in`);
  console.log("halves: ok");
}

// --- splitting in a list, and where the points inside go -------------------------------------------
{
  const list = [copyInsertion(1, 10, { start: 2, end: 7 }, 1.25), pause(2, 10, 1.5), pause(3, 17, 2)];
  const split = splitInsertion(list, 1, 1.7, 7)!;
  exact(split.insertions.map((i) => i.id), [1, 7, 2, 3], "the second half right after the first, the rest as they were");
  assert(split.insertions[2] === list[1] && split.insertions[3] === list[2], "the others untouched");
  const into = (id: number, offset: number) => split.carry(id, offset);
  exact(into(1, 0.5), { id: 1, offset: 0.5 }, "before the split: in the first half, as far in");
  const later = into(1, 3)!;
  assert(later.id === 7 && Math.abs(later.offset - 1.3) < 1e-9, "after it: in the second, on the same second of the recording");
  const onIt = into(1, 1.7)!;
  assert(onIt.id === 7 && Math.abs(onIt.offset) < 1e-9, "on the split: the second half's start (as X takes the piece after a split)");
  exact(into(2, 0.5), undefined, "other insertions: left alone");
  const p = splitInsertion(list, 2, 0.6, 7)!;
  exact(p.carry(2, 0.3), { id: 2, offset: 0.3 }, "a pause: before the split, as far in");
  const pastIt = p.carry(2, 1.2)!;
  assert(pastIt.id === 7 && Math.abs(pastIt.offset - 0.6) < 1e-9, "after it, that far into the second half");
  assert(splitInsertion(list, 99, 1, 7) === null && splitInsertion(list, 2, 1.45, 7) === null, "no such one, or too near its end");
  console.log("split in a list: ok");
}

// --- what's a split, and joining back -------------------------------------------------------------------
{
  const whole = copyInsertion(1, 10, { start: 2, end: 7 }, 1.25);
  const p = pause(2, 10, 1.5);
  const list = [whole, p, pause(3, 17, 2)];
  const copySplit = splitInsertion(list, 1, 1.7, 7)!;
  const both = splitInsertion(copySplit.insertions, 2, 0.6, 8)!;
  const placed = placeInsertions(both.insertions, [], 20);
  exact(insertionSplits(placed).map((s) => [s.first.id, s.second.id]), [[1, 7], [2, 8]], "the two splits, in play order");
  const [a, b] = copySplit.halves;
  assert(joinable(a, b) && !joinable(b, a), "a copy's halves, in order");
  assert(!joinable(a, { ...b, at: 11 }), "not at one anchor: not a split (a cut's junction joins them only for now)");
  assert(!joinable(a, copyInsertion(7, 10, { start: 4.2, end: 7 }, 1.25)), "source that doesn't touch");
  assert(!joinable(a, copyInsertion(7, 10, { start: 4.125, end: 7 }, 1)), "another speed");
  assert(!joinable(a, pause(7, 10, 1)) && !joinable(pause(7, 10, 1), a), "a pause and a copy");
  assert(joinable(pause(1, 3, 10), pause(2, 3, 20)) && !joinable(pause(1, 3, 10), pause(2, 3, 20.5)), "two pauses: no longer than a pause can be");
  // Joined back: exactly what was split, and the second half's points go on into it.
  const joined = joinInsertions(copySplit.insertions, 1, 7)!;
  exact(joined.insertions, list, "the copy as it was");
  const back = joined.carry(7, 1.3)!;
  assert(back.id === 1 && Math.abs(back.offset - 3) < 1e-9, "a point in the second half: as far into the whole");
  const pauseSplit = splitInsertion(list, 2, 0.6, 8)!;
  exact(joinInsertions(pauseSplit.insertions, 2, 8)!.insertions, list, "the pause as it was, to the last bit");
  exact(joinInsertions(pauseSplit.insertions, 2, 8)!.carry(8, 0.4), { id: 2, offset: 1 }, "the second half's points, past the first's length");
  assert(joinInsertions(pauseSplit.insertions, 8, 2) === null, "not the other way round");
  const between = [pauseSplit.insertions[0], pauseSplit.insertions[1], pause(9, 10, 1), pauseSplit.insertions[2]];
  assert(joinInsertions(between, 2, 8) === null, "not with another at their anchor between them");
  assert(joinInsertions(list, 1, 2) === null, "a copy and a pause: no");
  console.log("joining: ok");
}

// --- a half re-sped whole keeps its own ends ----------------------------------------------------------
{
  // Its ends worked out from offsets on the track times its speed come out a bit off (6.250000000000001):
  // then it no longer meets its other half, nor joins back into what was split.
  const words: Word[] = Array.from({ length: 12 }, (_, k) => ({ id: k + 1, text: `w${k + 1}`, start: k + 0.5, end: k + 1, speaker: 0, deleted: false }));
  const [h1, h2] = splitHalves(copyInsertion(1, 6.25, { start: 4.247682773919753, end: 6.25 }), 0.849860848320855, 3)!;
  const state = {
    words,
    manualCuts: [],
    sceneBoundaries: [],
    speedRegions: [],
    volumeRegions: [],
    duration: 12,
    insertions: [h1, h2, pause(2, 8.25, 0.6), pause(4, 8.25, 0.9)],
    nextManualCutId: 1,
    nextInsertionId: 5,
    nextSpeedRegionId: 1,
    nextVolumeRegionId: 1,
  };
  const sped = rangeSpeed(state, insertionRange(h2), 1.5)!.insertions!.find((i) => i.id === h2.id)!;
  exact(sped.fill, { ...h2.fill, rate: 1.5 }, "its source as it was, at the new speed");
  const back = rangeSpeed({ ...state, insertions: state.insertions.map((i) => (i.id === sped.id ? sped : i)) }, insertionRange(sped), 1)!;
  exact(joinInsertions(back.insertions!, h1.id, h2.id)?.insertions[0], copyInsertion(1, 6.25, { start: 4.247682773919753, end: 6.25 }), "back at 1×: joins into the copy");
  console.log("re-sped half: ok");
}

// --- nothing that plays the edit changes -------------------------------------------------------------
{
  const DURATION = 20;
  // Words every second; word 6 (5.1–5.8) cut; [12, 15] at 1.5×.
  const words: Word[] = Array.from({ length: 20 }, (_, k) => ({ id: k + 1, text: `w${k + 1}`, start: k + 0.1, end: k + 0.8, speaker: 0, deleted: k === 5 }));
  const cuts = getCutRanges(words, DURATION, []);
  const keeps = getKeepRanges(cuts, DURATION);
  const speed = [{ id: 1, start: 12, end: 15, rate: 1.5 }];
  const rates = rateMap(speed);
  // At 10: a copy of [2, 7] at 1.25× and a 1.5 s pause after it; at 17, a 2 s pause.
  const before = [copyInsertion(1, 10, { start: 2, end: 7 }, 1.25), pause(2, 10, 1.5), pause(3, 17, 2)];
  // Split the copy 1.7 s in (second 4.125, inside word 5), the pause 0.6 s in, the other pause 1.3 s in.
  let after = splitInsertion(before, 1, 1.7, 4)!;
  const carries = [after.carry];
  after = { ...after, ...splitInsertion(after.insertions, 2, 0.6, 5)! };
  carries.push(after.carry);
  after = { ...after, ...splitInsertion(after.insertions, 3, 1.3, 6)! };
  carries.push(after.carry);
  const markersBefore: Marker[] = [
    { id: 1, name: "in the copy", at: 10, insertion: 1, offset: 2.5 },
    { id: 2, name: "in the pause", at: 10, insertion: 2, offset: 1 },
    { id: 3, name: "on the recording", at: 15.5 },
  ];
  let markersAfter = markersBefore;
  for (const carry of carries) markersAfter = carryMarkers(markersAfter, carry, after.insertions);
  exact(markersAfter.map((m) => [m.insertion, m.offset !== undefined ? Number(m.offset.toFixed(9)) : undefined]), [[4, 0.8], [5, 0.4], [undefined, undefined]], "the markers into the halves");

  // Placement at the shared anchor, and a saved project read back.
  const placedBefore = placeInsertions(before, cuts, DURATION);
  const placedAfter = placeInsertions(after.insertions, cuts, DURATION);
  exact(placedAfter.map((p) => p.id), [1, 4, 2, 5, 3, 6], "played in order: each half where the one was");
  exact(normalizeInsertions(JSON.parse(JSON.stringify(after.insertions)), DURATION), after.insertions, "a saved project's halves read back as they were");

  // The clocks.
  const trackBefore = trackClock(placedBefore, DURATION, rates);
  const trackAfter = trackClock(placedAfter, DURATION, rates);
  const editBefore = editClock(cuts, placedBefore, rates);
  const editAfter = editClock(cuts, placedAfter, rates);
  near(trackAfter.length, trackBefore.length, "the track as long");
  for (const t of [0, 3, 5.5, 9.99, 10, 12.5, 16, 17, 19.9]) {
    for (const side of ["before", "after"] as const) {
      near(trackAfter.toTrack(t, side), trackBefore.toTrack(t, side), `track time of ${t} ${side}`);
      near(editAfter.toEdited(t, side), editBefore.toEdited(t, side), `edited time of ${t} ${side}`);
    }
  }
  near(editAfter.atInsertion(4, 0.8)!, editBefore.atInsertion(1, 2.5)!, "2.5 s into the copy: 0.8 s into its second half");
  near(editAfter.atInsertion(5, 0.4)!, editBefore.atInsertion(2, 1)!, "1 s into the pause: 0.4 s into its second half");

  // The sequence the preview plays.
  const seqBefore = editSequence(keeps, placedBefore, rates);
  const seqAfter = editSequence(keeps, placedAfter, rates);
  near(seqAfter.length, seqBefore.length, "the edit as long");
  const at = (id: number) => seqAfter.pieces.findIndex((p) => p.insertion?.id === id);
  exact(stepAfter(seqAfter, at(1)), { kind: "continue", index: at(4) }, "the copy's first half plays straight on into its second: no jump, no fade");
  exact(stepAfter(seqAfter, at(2)), { kind: "hold", index: at(5) }, "the pause's halves: held on");
  const into = (seq: typeof seqBefore, id: number) => seq.pieces.findIndex((p) => p.insertion?.id === id) - 1;
  exact(nextJump(seqAfter, into(seqAfter, 1)), { index: at(1), start: 2 }, "the jump into the copy: where it was");
  exact(nextJump(seqBefore, into(seqBefore, 1))?.start, 2, "(as before)");
  exact(nextJump(seqAfter, at(1))?.start, nextJump(seqBefore, into(seqBefore, 1) + 1)?.start, "from its first half, the next jump is the one after the copy, standby parked there");
  same(holdTone(seqAfter, { index: at(2), offset: 0.2 }, () => 0.5), holdTone(seqBefore, { index: at(2) - 1, offset: 0.2 }, () => 0.5), "room tone through both halves as one run");
  // A playhead carried into a half is where it was in the edit.
  const head = { currentTime: 2 + 2.5 * 1.25, insertPlayhead: { id: 1, offset: 2.5 } };
  const carried = { currentTime: head.currentTime, insertPlayhead: after.carry(1, 2.5) ?? carries[0](1, 2.5)! };
  near(spotEdited(seqAfter, locate(seqAfter, { currentTime: head.currentTime, insertPlayhead: carries[0](1, 2.5)! }, editAfter)!), spotEdited(seqBefore, locate(seqBefore, head, editBefore)!), "the playhead in the edit");
  assert(carried.insertPlayhead.id === 4, "in the copy's second half");

  // The export: the same ranges, so both engines' filtergraphs are the same.
  const tone = (point: number) => (point > 9 ? 0.25 : null);
  const rangesBefore = exportRanges(seqBefore, tone);
  const rangesAfter = exportRanges(seqAfter, tone);
  same(rangesAfter, rangesBefore, "the ranges the export renders");
  exact(rangesAfter.filter((r) => r.rate === 1.25), [{ start: 2, end: 7, rate: 1.25, holdAfter: { seconds: 1.5 } }], "the copy one range and the pause one hold, to the bit");
  const graph = (ranges: HeldRange[]) => [
    buildVideoExport(ranges, {}, WASM_ENCODER_TUNING, null, undefined, { sourcePath: "input.mp4" }),
    buildVideoExport(ranges, { format: "webm" }, { x264Preset: "veryfast" }, null, undefined, { sourcePath: "/media/talk.mp4" }),
    buildAudioExport(ranges, { format: "m4a" }, undefined, { sourcePath: "/media/talk.mp4" }),
  ].map((plan) => [plan.inputArgs, plan.filter, plan.streamArgs]);
  exact(graph(rangesAfter), graph(rangesBefore), "the web engine's and the desktop's ffmpeg arguments");

  // The words heard, and the captions burned in.
  const heardBefore = playedWords(words, cuts, { pauses: placedBefore, rates });
  const heardAfter = playedWords(words, cuts, { pauses: placedAfter, rates });
  same(heardAfter, heardBefore, "every word heard, when and in which copy");
  const split = heardAfter.find((w) => w.word.id === 5 && w.insertion !== null)!;
  exact([split.sourceStart, split.sourceEnd, split.insertion], [4.1, 4.8, 1], "the word the split falls in: heard once, whole");
  const style = DEFAULT_CAPTION_SETTINGS.style;
  const frame = { width: 1280, height: 720 };
  same(buildCaptionTrack(words, cuts, style, frame, placedAfter, rates).cues, buildCaptionTrack(words, cuts, style, frame, placedBefore, rates).cues, "the caption cues");
  const burn = (placed: typeof placedBefore, ranges: HeldRange[]) =>
    captionScript(captionBurnIn(words, cuts, style, frame, placed, rates)!, ranges, exportGrid(ranges, { frameRate: { num: 25, den: 1 } }));
  exact(burn(placedAfter, rangesAfter), burn(placedBefore, rangesBefore), "the burned-in caption scripts");

  // Chapters and every interchange file.
  const untitled = (n: number) => `Chapter ${n}`;
  same(markerChapters(markersAfter, placedAfter, editAfter, seqAfter.length, untitled), markerChapters(markersBefore, placedBefore, editBefore, seqBefore.length, untitled), "the chapters");
  const options = (ranges: HeldRange[], markers: Marker[], placed: typeof placedBefore, edit: typeof editBefore): TimelineExportOptions => ({
    keepRanges: ranges,
    markers: markers.map((m) => ({ start: markerEdited(m, placed, edit), name: m.name })),
    duration: DURATION,
    mediaFileName: "talk.mp4",
    frameRate: "25",
    withVideo: true,
    withAudio: true,
  });
  const optionsBefore = options(rangesBefore, markersBefore, placedBefore, editBefore);
  const optionsAfter = options(rangesAfter, markersAfter, placedAfter, editAfter);
  for (const format of ["fcpx", "premiere", "resolve"] as const) {
    exact(serializeTimelineXml(optionsAfter, format), serializeTimelineXml(optionsBefore, format), `the ${format} file`);
  }
  // Reaper's GUIDs are new on every write.
  const rpp = (o: TimelineExportOptions) => serializeReaperRpp(o).replace(/\{[0-9A-F-]{36}\}/g, "{GUID}");
  exact(rpp(optionsAfter), rpp(optionsBefore), "the Reaper project");
  exact(serializeSamplitudeEdl(optionsAfter), serializeSamplitudeEdl(optionsBefore), "the Samplitude EDL");
  same(aafPlan(rangesAfter, { num: 25, den: 1 }, { duration: DURATION }, optionsAfter.markers), aafPlan(rangesBefore, { num: 25, den: 1 }, { duration: DURATION }, optionsBefore.markers), "the AAF's plan, markers too");
  const both = { video: true, audio: true };
  same(planBlend(rangesAfter, { num: 25, den: 1 }, { duration: 500 }, both), planBlend(rangesBefore, { num: 25, den: 1 }, { duration: 500 }, both), "the Blender strips");
  console.log("a split changes nothing that plays: ok");
}

// --- through the store ------------------------------------------------------------------------------
async function main() {
  const { useEditorStore, registerAutosaveScheduler } = await import("../lib/store");
  const { selectEditPlan, selectPlacedInsertions, selectPlayheadEdited } = await import("../lib/editPlan");
  const { historyLabels } = await import("../lib/store/history");
  const { baseRange } = await import("../lib/trackRange");
  const { runClipAction, deleteSelection } = await import("../components/timeline/clipActions");
  let saves = 0;
  registerAutosaveScheduler(() => saves++);
  const store = useEditorStore;
  const s = () => store.getState();
  const words: Word[] = [0, 1, 2, 3, 4].map((k) => ({ id: k + 1, text: `w${k}`, start: k * 2, end: k * 2 + 1.5, speaker: 0, deleted: false }));
  store.setState({ duration: 10, mediaKind: "video", status: "ready" });
  s().setWords(words);
  const undoName = () => historyLabels(s()).undo;

  // A copy of [2, 6] after second 6, selected; the playhead 1.5 s into it, a marker 3 s in.
  assert(s().duplicateTimeRange(baseRange({ start: 2, end: 6 })), "copied");
  const copy = s().insertions[0];
  const marker = s().addMarker({ at: copy.at, insertion: copy.id, offset: 3 })!;
  s().setTimeRange(insertionRange(copy));
  s().seekToInsertion(copy.id, 1.5);
  const plan = selectEditPlan(s());
  const edited = selectPlayheadEdited(s());
  const steps = s().past.length;
  const before = saves;

  // S: the copy split at the playhead, one named step, nothing heard any different.
  assert(runClipAction("split", s()), "S splits the copy");
  const [first, second] = s().insertions;
  assert(s().insertions.length === 2 && first.id === copy.id && second.fill.kind === "range" && second.fill.start === 3.5, "two halves either side of second 3.5");
  assert(s().past.length === steps + 1 && undoName() === "history.splitCopy" && saves > before, "one step, Split Copy, saved");
  same(selectEditPlan(s()).ranges, plan.ranges, "the export's ranges as they were");
  near(selectPlayheadEdited(s()), edited, "the playhead where it was in the edit");
  exact(s().insertPlayhead, { id: second.id, offset: 0 }, "at the second half's start");
  const m = () => s().markers.find((x) => x.id === marker)!;
  assert(m().insertion === second.id && Math.abs(m().offset! - 1.5) < 1e-9, "the marker in the second half, on the same second");
  exact(s().timeRange, insertionRange(first), "the copy selected whole: its first half, as a split clip's first part");
  assert(!runClipAction("split", s()), "S again on the split: nothing (too near an end)");

  // Undo puts the playhead back in the whole copy; redo, at the split.
  s().undo();
  const undone = s().insertions;
  assert(undone.length === 1 && undone[0].fill.kind === "range" && undone[0].fill.end === 6, "undone: one copy");
  exact(s().insertPlayhead, { id: copy.id, offset: 1.5 }, "the playhead in it, where it was");
  s().redo();
  exact(s().insertPlayhead, { id: second.id, offset: 0 }, "redone: at the split again");

  // Each half on its own: selected (X), its speed, back, and its edge trimmed.
  assert(runClipAction("select-clip", s()), "X");
  exact(s().timeRange, insertionRange(second), "X takes the half the playhead is in");
  assert(s().setTimeRangeSpeed(2), "the second half at 2×");
  const sped = s().insertions.find((i) => i.id === second.id)!;
  assert(sped.fill.kind === "range" && sped.fill.rate === 2 && selectPlacedInsertions(s()).length === 2, "re-sped, the first half as it was");
  exact(sped.fill, { kind: "range", start: 3.5, end: 6, rate: 2 }, "its source to the bit");
  // At another speed it's no split; back at the first half's, it is again, and joins back into the copy exactly.
  assert(!s().joinInsertions(first.id, second.id), "two speeds: nothing to join");
  s().setTimeRange(insertionRange(sped));
  assert(s().setTimeRangeSpeed(1) && s().joinInsertions(first.id, second.id), "back at 1×: joined");
  exact(s().insertions, [copy], "the copy, exactly");
  s().undo();
  s().undo();
  s().undo();
  s().setCopySource(first.id, 2, 3.2);
  const [trimmedEnd, untouched] = s().insertions.map((i) => i.fill);
  assert(trimmedEnd.kind === "range" && trimmedEnd.end === 3.2 && untouched.kind === "range" && untouched.start === 3.5, "the first half's end trimmed, the second's start as it was");
  s().undo();

  // Duplicate a half: the copy of it right after it, between the halves.
  s().setTimeRange(insertionRange(first));
  assert(runClipAction("duplicate", s()), "D on the first half");
  exact(s().insertions.map((i) => i.id), [first.id, s().nextInsertionId - 1, second.id], "the duplicate between the halves");
  s().undo();
  // Move one: to the edit's start.
  s().setTimeRange(insertionRange(second));
  assert(runClipAction("move-to-start", s()), "the second half moved to the start");
  assert(s().insertions.some((i) => i.at === 0) && !s().insertions.some((i) => i.id === second.id), "played first instead");
  s().undo();
  // Delete one: the other plays on its own.
  s().setTimeRange(insertionRange(first));
  assert(deleteSelection(s()) && s().insertions.length === 1 && s().insertions[0].id === second.id, "⌫ on the first half");
  s().undo();

  // Joined back: the copy as it was, one named step; the playhead and the marker with it.
  const pre = s().past.length;
  assert(s().joinInsertions(first.id, second.id), "joined");
  exact(s().insertions, [copy], "the copy as it was");
  assert(s().past.length === pre + 1 && undoName() === "history.joinCopies", "one step, Join Copies");
  assert(m().insertion === copy.id && Math.abs(m().offset! - 3) < 1e-9, "the marker back 3 s in");
  near(selectPlayheadEdited(s()), edited, "the playhead where it was in the edit");
  assert(!s().joinInsertions(copy.id, 99), "nothing to join with");

  // Split at an offset that isn't round, a half re-sped and back: they join into the copy exactly.
  s().setWords(words);
  assert(s().duplicateTimeRange(baseRange({ start: 4.25, end: 6.25 })), "copied");
  const c2 = s().insertions[0];
  s().seekToInsertion(c2.id, 0.849860848320855);
  assert(runClipAction("split", s()), "split there");
  const [h1, h2] = s().insertions;
  s().setTimeRange(insertionRange(h2));
  assert(s().setTimeRangeSpeed(1.5), "its second half at 1.5×");
  const fast = s().insertions.find((i) => i.id === h2.id)!;
  assert(fast.fill.kind === "range" && h2.fill.kind === "range" && fast.fill.end === 6.25 && fast.fill.start === h2.fill.start, "its ends as they were");
  s().setTimeRange(insertionRange(fast));
  assert(s().setTimeRangeSpeed(1) && s().joinInsertions(h1.id, h2.id), "back at 1×, joined");
  exact(s().insertions, [c2], "the copy, exactly");

  // A pause: S splits it, P grows the half the playhead is in, ⌫ takes a half, and they join back.
  s().setWords(words);
  const p = s().addPause(3.75, 1)!;
  s().seekToInsertion(p, 0.4);
  assert(runClipAction("split", s()) && undoName() === "history.splitPause", "S splits the pause: Split Pause");
  const [pa, pb] = s().insertions;
  assert(pa.duration + pb.duration === 1 && Math.abs(pa.duration - 0.4) < 1e-9, "halves adding up to it");
  exact(s().insertPlayhead, { id: pb.id, offset: 0 }, "the playhead at the second half's start");
  assert(runClipAction("add-pause", s()), "P");
  assert(s().insertions.find((i) => i.id === pb.id)!.duration === 1.6 && s().insertions.find((i) => i.id === pa.id)!.duration === pa.duration, "P grows the half it's in");
  s().undo();
  s().selectInsertion(pa.id);
  assert(deleteSelection(s()) && s().insertions.length === 1 && s().insertions[0].id === pb.id, "⌫ on a half: the other stays");
  s().undo();
  s().selectInsertion(pb.id);
  assert(s().joinInsertions(pa.id, pb.id) && undoName() === "history.joinPauses", "joined: Join Pauses");
  exact(s().insertions, [{ id: p, at: 3.75, duration: 1, fill: { kind: "pause" } }], "the pause as it was");
  assert(s().selectedInsertionId === null, "a half selected: let go, as joining clips lets go of the clip");

  s().reset();
  console.log("through the store: ok");
  console.log("ALL INSERTION SPLIT TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
