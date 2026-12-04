/**
 * Markers following the edit (lib/markers.ts) — where one plays when its
 * time is kept, cut, or played by a copy; its track and edited times through
 * pauses and speed; names; saved lists; as chapters — and the speed map they
 * and everything else run on (lib/speed.ts): regions set and merged, typed
 * speeds, and original ↔ played time.
 * Run: bun tests/markers-speed-test.ts
 */
import { editClock, trackClock } from "../lib/clocks";
import { intoPieces, pauseCarved } from "../lib/insertionCarry";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import {
  anchoredMarkers,
  carryMarkers,
  cleanMarkerName,
  MAX_MARKER_NAME,
  markerAnchorAt,
  markerChapters,
  markerEdited,
  markerPlace,
  markerTrack,
  normalizeMarkers,
} from "../lib/markers";
import { formatRate, normalizeSpeedRegions, parseRate, rateMap, setSpeed, speedWithin } from "../lib/speed";
import type { Insertion, Marker, TimeRange } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}:\n  got  ${x}\n  want ${y}`);
}
function near(a: number, b: number, msg: string) {
  assert(Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);
}

// --- the speed map -----------------------------------------------------------------------------------
{
  const map = rateMap([{ id: 1, start: 2, end: 4, rate: 2 }]);
  near(map.stretch(1), 1, "before it: as recorded");
  near(map.stretch(3), 2.5, "half way through: half the time");
  near(map.stretch(5), 4, "after it: a second saved");
  near(map.unstretch(2.5), 3, "and back");
  near(map.unstretch(4), 5, "and back after it");
  eq([map.rateAt(1), map.rateAt(3), map.rateAt(4)], [1, 2, 1], "the rate at a time (its end is past it)");
  eq(map.split(1, 5), [{ start: 1, end: 2, rate: 1 }, { start: 2, end: 4, rate: 2 }, { start: 4, end: 5, rate: 1 }], "cut where the rate changes");
  const slow = rateMap([{ id: 1, start: 0, end: 1, rate: 0.5 }]);
  near(slow.stretch(2), 3, "half speed: a second takes two");
  // Set, merge, split.
  let r = setSpeed([], { start: 2, end: 4 }, 2, 1);
  r = setSpeed(r.regions, { start: 4, end: 5 }, 2, r.nextId);
  eq(r.regions.map((g) => [g.start, g.end, g.rate]), [[2, 5, 2]], "touching at the same speed: one");
  r = setSpeed(r.regions, { start: 3, end: 4 }, 1, r.nextId);
  eq(r.regions.map((g) => [g.start, g.end, g.rate]), [[2, 3, 2], [4, 5, 2]], "normal speed in the middle splits it");
  assert(new Set(r.regions.map((g) => g.id)).size === 2, "with ids of their own");
  eq(setSpeed([], { start: 1, end: 1.001 }, 2, 1).regions, [], "too short to keep");
  eq(speedWithin([{ id: 1, start: 2, end: 4, rate: 2 }], { start: 3, end: 6 }), [{ id: 1, start: 3, end: 4, rate: 2 }], "clipped to a range");
  eq(
    normalizeSpeedRegions([{ id: 1, start: 2, end: 4, rate: 2 }, { id: 2, start: 3, end: 6, rate: 1.5 }, { id: 3, start: "x" }, null]),
    [{ id: 1, start: 2, end: 4, rate: 2 }],
    "saved lists: an overlapping one dropped (first come, first served), junk dropped"
  );
  // Typed and shown.
  eq(["1.5", "1,5", "150%", "x2", "2×", " 0.75 "].map(parseRate), [1.5, 1.5, 1.5, 2, 2, 0.75], "typed speeds");
  eq(["0", "-1", "5", "abc", ""].map(parseRate), [null, null, null, null, null], "not speeds");
  eq([formatRate(1.5), formatRate(0.75), formatRate(2), formatRate(1.333333)], ["1.5×", "0.75×", "2×", "1.33×"], "shown");
  console.log("speed: ok");
}

// --- where markers play -----------------------------------------------------------------------------
{
  // 10 s; [4, 6] cut; a 1 s pause at 2; a copy of [4.5, 5.5] played at 8; [6, 8] at 2×.
  const cuts: TimeRange[] = [{ start: 4, end: 6 }];
  const insertions: Insertion[] = [{ id: 1, at: 2, duration: 1, fill: { kind: "pause" } }, copyInsertion(2, 8, { start: 4.5, end: 5.5 })];
  const placed = placeInsertions(insertions, cuts, 10);
  const rates = rateMap([{ id: 1, start: 6, end: 8, rate: 2 }]);
  const clock = trackClock(placed, 10, rates);
  const edit = editClock(cuts, placed, rates);
  const at = (t: number, more: Partial<Marker> = {}): Marker => ({ id: 1, name: "", at: t, ...more });
  const inCut = (t: number) => cuts.some((c) => t > c.start && t < c.end);

  eq(markerPlace(at(1), placed, inCut), { kind: "base", t: 1 }, "kept: its own place");
  const moved = markerPlace(at(5), placed, inCut);
  assert(moved.kind === "insert" && moved.insertion.id === 2 && Math.abs(moved.offset - 0.5) < 1e-9, "cut, but a copy plays it: there (a moved section takes its markers)");
  eq(markerPlace(at(4.2), placed, inCut), { kind: "base", t: 4.2 }, "cut and played nowhere: at the cut's junction");

  near(markerTrack(at(1), placed, clock, edit), 1, "before the pause");
  near(markerTrack(at(3), placed, clock, edit), 4, "after the pause: a second later on the track");
  near(markerEdited(at(3), placed, edit), 4, "and in the edit");
  near(markerEdited(at(7), placed, edit), 7 + 1 - 2 - 0.5, "past the cut and into the 2× stretch: +1 pause, −2 cut, −0.5 faster");
  near(markerEdited(at(5), placed, edit), edit.atInsertion(2, 0.5)!, "a marker the copy plays: inside the copy");
  near(markerEdited(at(0, { at: 2, insertion: 1, offset: 0.25 }), placed, edit), 2.25, "anchored inside the pause");
  eq(markerAnchorAt(clock, 2.5), { at: 2, insertion: 1, offset: 0.5 }, "a marker dropped into the pause is anchored there");
  eq(markerAnchorAt(clock, 6), { at: 5 }, "one dropped on the recording, at its time");

  // As chapters: where they play, named.
  const chapters = markerChapters([at(3, { id: 1, name: "Two" }), at(1, { id: 2, name: "" })], placed, edit, 20, (n) => `Chapter ${n}`);
  eq(chapters, [{ start: 1, title: "Chapter 1" }, { start: 4, title: "Two" }], "in order, the unnamed one named");
  console.log("markers: ok");
}

// --- names and saved lists -------------------------------------------------------------------------
{
  eq(cleanMarkerName("  Intro\n\tpart\u0007 one  "), "Intro part one", "one line, trimmed");
  eq(cleanMarkerName("x".repeat(500)).length, MAX_MARKER_NAME, "capped");
  eq(
    normalizeMarkers([{ id: 2, name: "B", at: 5 }, { id: 1, name: " A ", at: 1 }, { id: 3, at: -1, name: "bad" }, { id: "4", at: 2 }, { id: 5, name: "In", at: 2, insertion: 7, offset: 0.5 }]),
    [{ id: 1, at: 1, name: "A" }, { id: 5, at: 2, name: "In", insertion: 7, offset: 0.5 }, { id: 2, at: 5, name: "B" }],
    "read leniently: in time order, junk dropped, names cleaned"
  );
  eq(normalizeMarkers("nope"), [], "not a list");
    // Cut on whole characters: an emoji straddling the limit goes, not half of it.
  {
    const { cutText } = await import("../lib/cutText");
    const { cleanChapterTitle, MAX_CHAPTER_TITLE } = await import("../lib/chapters");
    const long = "a".repeat(199) + "😀b";
    const name = cleanMarkerName(long);
    assert(name === "a".repeat(199) && !/[\ud800-\udbff]$/.test(name), `a marker name never ends in half an emoji (${name.length})`);
    assert(cleanChapterTitle("a".repeat(MAX_CHAPTER_TITLE - 1) + "😀") === "a".repeat(MAX_CHAPTER_TITLE - 1), "nor a chapter title");
    assert(cutText("ab😀", 4) === "ab😀" && cutText("ab😀", 3) === "ab" && cutText("héllo", 2) === "hé", "cutText");
  }
  console.log("names: ok");
}

// --- markers carried through edits of the pauses and copies they're in ---------------------------
{
  const insertions: Insertion[] = [{ id: 1, at: 2, duration: 1, fill: { kind: "pause" } }, copyInsertion(5, 7, { start: 1, end: 3 })];
  const list: Marker[] = [
    { id: 1, name: "A", at: 1 },
    { id: 2, name: "B", at: 2, insertion: 1, offset: 0.5 },
    { id: 3, name: "C", at: 4, insertion: 9, offset: 0.5 },
  ];
  // Inside an insertion the edit doesn't have (a save from before, a stale anchor): on the recording.
  eq(anchoredMarkers(list, insertions), [list[0], list[1], { id: 3, name: "C", at: 4 }], "back on the recording at its time");
  const fine = list.slice(0, 2);
  assert(anchoredMarkers(fine, insertions) === fine, "none of them: the same array");
  // Carried into another insertion: its time is that one's (the list kept in time order).
  const moved = carryMarkers(list, (id, offset) => (id === 1 ? { id: 5, offset: offset * 2 } : undefined), insertions);
  eq(moved, [list[0], list[2], { id: 2, name: "B", at: 7, insertion: 5, offset: 1 }], "into copy 5, in order");
  assert(carryMarkers(list, () => undefined, insertions) === list, "nothing carried: the same array");
  assert(carryMarkers(fine, () => ({ id: 1, offset: 0.5 + 1e-12 }), insertions) === fine, "carried to where it is: the same array");

  // A copy's points go by source time: onto the piece playing that second, else to the junction.
  const copy = copyInsertion(7, 0, { start: 20, end: 30 });
  const pieces = [copyInsertion(7, 0, { start: 20, end: 22 }), copyInsertion(8, 0, { start: 25, end: 30 }, 2)];
  const into = intoPieces(copy, pieces);
  eq([into(1), into(8), into(4), into(99)], [{ id: 7, offset: 1 }, { id: 8, offset: 1.5 }, { id: 8, offset: 0 }, { id: 8, offset: 2.5 }], "kept, sped up, cut away, past the end");
  eq(intoPieces(copy, [])(1), null, "none left");
  // A pause's by how far in: [1, 1.5] of a 2 s pause taken out.
  const carved = pauseCarved({ id: 1, at: 0, duration: 2, fill: { kind: "pause" } }, 1, 1.5, { id: 1, at: 0, duration: 1.5, fill: { kind: "pause" } });
  eq([carved(0.5), carved(1.2), carved(1.8)], [{ id: 1, offset: 0.5 }, { id: 1, offset: 1 }, { id: 1, offset: 1.3 }], "before, in it, after");
  console.log("carried markers: ok");
}

console.log("ALL MARKERS AND SPEED TESTS PASSED");
