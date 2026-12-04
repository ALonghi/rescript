/**
 * Pauses added to the edit (lib/insertions.ts): where they play once cut
 * around, the timeline's track clock and the edited clock with them, the
 * ranges and holds the export renders, the transcript's marks, and where a
 * pause asked for at a time goes. (How the preview plays them:
 * tests/sequence-playback-test.ts.)
 * Run: bun tests/insertions-test.ts
 */
import {
  clampPauseDuration,
  copyInsertion,
  END_OF_TRANSCRIPT,
  formatPauseDuration,
  mapPausesToWords,
  MAX_PAUSE_S,
  MIN_PAUSE_S,
  normalizeInsertions,
  pauseGapNear,
  pausePointNear,
  pausesOutside,
  placeInsertions,
  sameInsertions,
  withinMedia,
  type PlacedInsertion,
} from "../lib/insertions";
import { editClock, trackClock } from "../lib/clocks";
import { editSequence, exportRanges } from "../lib/sequence";
import { NORMAL_SPEED } from "../lib/speed";
import { getCutRanges, getKeepRanges, originalToEdited } from "../lib/edits";
import type { Insertion, TimeRange, Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function near(a: number, b: number, msg: string, eps = 1e-6) {
  assert(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
}
/** JSON with object keys sorted, so key order doesn't matter. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x
  );
}
function eq<T>(a: T, b: T, msg: string) {
  assert(canon(a) === canon(b), `${msg}: ${canon(a)} vs ${canon(b)}`);
}

/** The export's ranges for kept ranges and placed pauses (lib/sequence.ts). */
const heldRanges = (keeps: TimeRange[], placed: PlacedInsertion[], tone?: (point: number) => number | null) =>
  exportRanges(editSequence(keeps, placed, NORMAL_SPEED), tone);
const editedLength = (keeps: TimeRange[], placed: PlacedInsertion[]) => editSequence(keeps, placed, NORMAL_SPEED).length;

const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });
const word = (id: number, start: number, end: number, deleted = false): Word => ({
  id,
  text: `w${id}`,
  start,
  end,
  speaker: 0,
  deleted,
});

// --- placement: a cut that takes a pause in leaves it at the junction ----------
{
  const cuts: TimeRange[] = [{ start: 2, end: 3 }];
  const placed = placeInsertions([pause(1, 1, 0.5), pause(2, 2.5, 1), pause(3, 3, 1), pause(4, 2, 1), pause(5, 9, 1)], cuts, 10);
  eq(
    placed.map((p) => [p.id, p.point]),
    [[1, 1], [4, 2], [2, 2], [3, 2], [5, 9]],
    "inside a cut or on either edge: its start, in the order they were anchored; elsewhere where it was"
  );
  eq(placed.map((p) => p.at), [1, 2, 2.5, 3, 9], "anchors untouched: restoring the cut puts them back");
  eq(placeInsertions([pause(1, 12, 1)], [], 10)[0].point, 10, "past the end clamps to it");
  eq(placeInsertions([], cuts, 10), [], "none");
  // Several at one point play in the order of their anchors, then as listed.
  eq(placeInsertions([pause(7, 2.2, 1), pause(3, 2.8, 1)], cuts, 10).map((p) => p.id), [7, 3], "same point: by anchor");
  eq(placeInsertions([pause(7, 2.5, 1), pause(3, 2.5, 1)], cuts, 10).map((p) => p.id), [7, 3], "same anchor: as listed");
}

// --- the track clock: pauses take room on the timeline -------------------------
{
  const placed = placeInsertions([pause(1, 2, 1), pause(2, 5, 0.5)], [], 10);
  const clock = trackClock(placed, 10);
  near(clock.length, 11.5, "length = media + pauses");
  near(clock.toTrack(1), 1, "before any pause");
  near(clock.toTrack(2, "before"), 2, "media ending at a pause sits ahead of it");
  near(clock.toTrack(2, "after"), 3, "media starting there sits past it");
  near(clock.toTrack(4), 5, "after the first pause");
  near(clock.toTrack(6), 7.5, "after both");
  eq(clock.spans.map((s) => [s.insertion.id, s.start, s.end]), [[1, 2, 3], [2, 6, 6.5]], "spans");
  const inside = clock.fromTrack(2.4);
  assert(inside.span?.insertion.id === 1, "inside the first pause");
  near(inside.offset, 0.4, "how far in");
  near(inside.t, 2, "at its point");
  const after = clock.fromTrack(5);
  assert(after.span === null, "on media");
  near(after.t, 4, "track 5 is original 4");
  near(clock.fromTrack(11.5).t, 10, "the end");
  for (const t of [0, 1.5, 2.0001, 3.7, 5.2, 9.99]) near(clock.fromTrack(clock.toTrack(t)).t, t, `round trip ${t}`);
  assert(clock.span(2)?.start === 6 && clock.span(9) === null, "span by id");
}

// --- the edited clock: cuts removed, pauses added -------------------------------
{
  const cuts: TimeRange[] = [{ start: 1, end: 2 }, { start: 6, end: 7 }];
  const placed = placeInsertions([pause(1, 4, 1), pause(2, 6.5, 2)], cuts, 10);
  const clock = editClock(cuts, placed);
  near(clock.toEdited(0.5), 0.5, "before everything");
  near(clock.toEdited(3), 2, "after the first cut");
  near(clock.toEdited(4, "before"), 3, "ending at a pause: before it");
  near(clock.toEdited(4, "after"), 4, "starting there: after it");
  near(clock.toEdited(5), 5, "past the pause");
  // The second pause was inside the second cut: it plays at the junction, before the media after it.
  near(clock.toEdited(6, "before"), 6, "the junction, before its pause");
  near(clock.toEdited(7), 8, "after the cut and its pause");
  near(clock.atInsertion(2, 0.5)!, 6.5, "inside the second pause");
  assert(clock.atInsertion(99, 0) === null, "no such pause");
  assert(clock.inCut(1.5) && !clock.inCut(2), "in a cut");
  // Without pauses it is originalToEdited.
  const plain = editClock(cuts, []);
  for (const t of [0, 0.9, 1.5, 2, 3, 6.2, 8]) near(plain.toEdited(t), originalToEdited(t, cuts), `matches originalToEdited at ${t}`);
}

// --- what the export renders -----------------------------------------------------
{
  const keeps: TimeRange[] = [{ start: 0, end: 4 }, { start: 5, end: 8 }];
  // Inside the first range, at its end, and inside the cut between (which plays at that cut's start).
  const placed = placeInsertions([pause(1, 2, 1), pause(2, 4, 0.5), pause(3, 4.5, 0.25)], [{ start: 4, end: 5 }], 8);
  const ranges = heldRanges(keeps, placed, (point) => (point === 2 ? 0.8 : null));
  eq(
    ranges,
    [
      { start: 0, end: 2, holdAfter: { seconds: 1, tone: 0.8 } },
      { start: 2, end: 4, holdAfter: { seconds: 0.75 } },
      { start: 5, end: 8 },
    ],
    "split where a pause falls inside; holds after the piece before; several at one point add up"
  );
  near(editedLength(keeps, placed), 7 + 1.75, "edited length: kept media + pauses");

  // A pause that opens the edit holds the first frame; one at the very end, the last.
  const opening = placeInsertions([pause(1, 0, 1), pause(2, 1.5, 2)], [{ start: 0, end: 1 }], 3);
  eq(
    heldRanges([{ start: 1, end: 3 }], opening),
    [{ start: 1, end: 1.5, holdBefore: { seconds: 1 }, holdAfter: { seconds: 2 } }, { start: 1.5, end: 3 }],
    "leading pause: held before the first range"
  );
  eq(
    heldRanges([{ start: 0, end: 3 }], placeInsertions([pause(1, 3, 2)], [], 3)),
    [{ start: 0, end: 3, holdAfter: { seconds: 2 } }],
    "trailing pause"
  );
  eq(heldRanges([], placeInsertions([pause(1, 1, 1)], [], 3)), [], "no media, nothing to hold");
  near(editedLength([], placeInsertions([pause(1, 1, 1)], [], 3)), 0, "no media, no length");
  eq(heldRanges(keeps, []), keeps, "no pauses: the keep ranges");
}

// --- normalising saved pauses -----------------------------------------------------
{
  const read = normalizeInsertions([
    { id: 2, at: 3, duration: 1, fill: { kind: "pause" } },
    { id: 1, at: 1, duration: 99, fill: { kind: "pause" } },
    { id: 3, at: 2, duration: 1, fill: { kind: "range", start: 0, end: 1 } },
    { id: 2, at: 5, duration: 1, fill: { kind: "pause" } },
    { id: 4, at: -1, duration: 1, fill: { kind: "pause" } },
    { id: 5, at: 1, duration: 0, fill: { kind: "pause" } },
    null,
    "x",
  ]);
  eq(read.map((i) => [i.id, i.at, i.duration]), [[1, 1, MAX_PAUSE_S], [3, 2, 1], [2, 3, 1]], "valid ones kept, clamped, sorted");
  // Copies: their length is the range over its speed, whatever was saved.
  const copies = normalizeInsertions([
    { id: 1, at: 2, duration: 99, fill: { kind: "range", start: 4, end: 7, rate: 1.5 } },
    { id: 2, at: 2, duration: 1, fill: { kind: "range", start: 4, end: 4.01 } },
    { id: 3, at: 2, duration: 1, fill: { kind: "range", start: 5, end: 3 } },
    { id: 4, at: 1, duration: 1, fill: { kind: "range", start: 0, end: 2, rate: 40 } },
    { id: 5, at: 2, duration: 1, fill: { kind: "clip" } },
  ]);
  eq(copies.map((i) => [i.id, i.duration]), [[4, 0.5], [1, 2]], "copies: derived length, too short or reversed dropped, rate clamped");
  eq(copies[1].fill, { kind: "range", start: 4, end: 7, rate: 1.5 }, "the copied range and its speed");
  eq(normalizeInsertions(undefined), [], "older saves have none");
  assert(sameInsertions(read, normalizeInsertions(read)), "round trip");
  assert(!sameInsertions(read, [read[0]]), "differ");
}

// --- copies stay inside the media: read back, and as played -----------------------------------
{
  const past = copyInsertion(1, 2, { start: 50, end: 70 });
  const beyond = copyInsertion(2, 2, { start: 5000, end: 6000 });
  eq(withinMedia(past, 60), copyInsertion(1, 2, { start: 50, end: 60 }), "cut back to the media's end, its length with it");
  assert(withinMedia(beyond, 60) === null, "wholly past it: none");
  assert(withinMedia(past, 0) === past, "the media's length not known yet: as it is");
  const p = pause(3, 80, 1);
  assert(withinMedia(p, 60) === p, "a pause: as it is (it plays where it's placed)");
  // A saved project or a bundle can't carry one past the end.
  const saved = [past, beyond].map((c) => JSON.parse(JSON.stringify(c)) as unknown);
  eq(normalizeInsertions(saved, 60).map((i) => [i.id, i.duration]), [[1, 10]], "read against the media: cut back, or dropped");
  eq(normalizeInsertions(saved).length, 2, "without its length: as saved");
  // As placed (what the preview and both exports play from): never past the end.
  const placed = placeInsertions([past, beyond, pause(4, 1, 1)], [], 60);
  eq(placed.map((x) => [x.id, x.duration]), [[4, 1], [1, 10]], "cut back; one wholly past it doesn't play");
  assert(heldRanges([{ start: 0, end: 60 }], placed).every((r) => r.end <= 60), "the export is never asked for more than there is");
}

// --- lengths ------------------------------------------------------------------------
{
  near(clampPauseDuration(0.01), MIN_PAUSE_S, "at least the minimum");
  near(clampPauseDuration(1000), MAX_PAUSE_S, "at most the maximum");
  near(clampPauseDuration(1.234), 1.25, "snapped to 0.05 s");
  near(clampPauseDuration(NaN), 1, "a default for nonsense");
  eq([formatPauseDuration(0.5), formatPauseDuration(1), formatPauseDuration(1.25)], ["0.5s", "1s", "1.25s"], "labels");
}

// --- where a pause asked for at a time goes --------------------------------------------
{
  const words = [word(1, 0, 1), word(2, 1.5, 2.5), word(3, 2.5, 3)];
  near(pausePointNear(0.2, words), 0, "inside a word: its nearer edge (start)");
  near(pausePointNear(0.8, words), 1, "inside a word: its nearer edge (end)");
  near(pausePointNear(1.2, words), 1.2, "between words: where asked");
  near(pausePointNear(5, words), 5, "after the last");

  // Pulling one open: the middle of a gap, or a shared edge, or a split.
  near(pauseGapNear(1.2, words, [], [], 0.3)!, 1.25, "middle of the gap");
  near(pauseGapNear(2.45, words, [], [], 0.1)!, 2.5, "touching words: their shared edge");
  assert(pauseGapNear(0.4, words, [], [], 0.1) === null, "nothing close");
  near(pauseGapNear(0.55, words, [0.5], [], 0.1)!, 0.5, "a split");
  // A split a hair from the gap's middle (1.24 vs 1.25), the pointer nearer the middle: the split,
  // where the grip shows; a pause beside it would play a sliver of the next clip first.
  near(pauseGapNear(1.249, words, [1.24], [], 0.3)!, 1.24, "a split in reach wins over the gap's middle");
  near(pauseGapNear(1.2, words, [1.6], [], 0.3)!, 1.25, "one out of reach doesn't");
  assert(pauseGapNear(1.25, words, [], [{ start: 1.1, end: 1.4 }], 0.3) === null, "not inside a cut");

  // On a cut's edge: the junction it leaves, which is where a pause there
  // plays (the cut's start), and only offered there — a grip on the far edge
  // would open a pause the cut's width away, then show again over it.
  const cut = [word(1, 0, 1), word(2, 1, 2, true), word(3, 2, 3)];
  const cuts = getCutRanges(cut, 3, []);
  eq(cuts, [{ start: 1, end: 2 }], "the cut word");
  near(pauseGapNear(1.02, cut, [], cuts, 0.1)!, 1, "its near edge: the junction");
  assert(pauseGapNear(1.98, cut, [], cuts, 0.1) === null, "its far edge: nothing there to open");
  const placed = placeInsertions([pause(1, pauseGapNear(1.02, cut, [], cuts, 0.1)!, 1)], cuts, 3);
  near(placed[0].point, 1, "a pause opened there plays where its grip was");
  const opening = [word(1, 0, 1, true), word(2, 1, 2)];
  near(pauseGapNear(0.02, opening, [], getCutRanges(opening, 2, []), 0.1)!, 0, "a cut opening the edit: its junction is the start");
}

// --- the transcript's marks ---------------------------------------------------------------
{
  const words = [word(1, 0, 1), word(2, 1.5, 2.5), word(3, 3, 4)];
  const placed = placeInsertions([pause(1, 1.2, 1), pause(2, 2.7, 1), pause(3, 2.7, 0.5), pause(4, 5, 1), pause(5, 0.8, 1)], [], 6);
  const marks = mapPausesToWords(words, placed);
  eq(marks.get(2)?.map((p) => p.id), [5, 1], "before the next word (one late in a word reads after it)");
  eq(marks.get(3)?.map((p) => p.id), [2, 3], "several in order");
  assert(!marks.has(1), "none before the first");
  eq(marks.get(END_OF_TRANSCRIPT)?.map((p) => p.id), [4], "after the last word: at the end");
}

// --- deleting a clip takes the pauses inside it ------------------------------------------------
{
  const list = [pause(1, 1, 1), pause(2, 2, 1), pause(3, 3, 1)];
  eq(pausesOutside(list, [{ start: 1, end: 3 }]).map((p) => p.id), [1, 3], "strictly inside goes; edges stay");
  assert(pausesOutside(list, [{ start: 5, end: 6 }]) === list, "unchanged: the same array");
}

// --- cutting words around a pause keeps it, at the junction ------------------------------------
{
  const words = [word(1, 0, 1), word(2, 1.2, 2, true), word(3, 2.1, 3, true), word(4, 3.2, 4)];
  const cuts = getCutRanges(words, 5, []);
  const placed = placeInsertions([pause(1, 2.05, 1)], cuts, 5);
  near(placed[0].point, cuts[0].start, "plays where the cut starts");
  const keeps = getKeepRanges(cuts, 5);
  eq(heldRanges(keeps, placed)[0].holdAfter, { seconds: 1 }, "held after the media before the cut");
}

console.log("ALL INSERTIONS TESTS PASSED");
