/**
 * The edits a range of the timeline is given (lib/rangeOps.ts), as pure
 * functions of the edit: delete and restore, volume (copies sound like their
 * source), a pause after it, duplicate (media at its speed, pauses too),
 * move (in at the target, out where it was, never into itself), copy and
 * move to the start, and speed (a copy split where the range cuts it). Each
 * applied as the store applies it (lib/store/history.ts): the markers and the
 * playhead inside a pause or copy it splits, trims, re-speeds or moves go
 * where its carry takes them, together.
 * Run: bun tests/range-ops-test.ts
 */
import { getCutRanges } from "../lib/edits";
import {
  copyRangeToStart,
  deleteRange,
  duplicateRange,
  moveRange,
  moveRangeToStart,
  pauseAfterRange,
  rangeSpeed,
  rangeVolume,
  restoreRange,
  type RangeEdit,
  type RangeEditState,
} from "../lib/rangeOps";
import { copyInsertion } from "../lib/insertions";
import { commitEdit, type HistoryState } from "../lib/store/history";
import { baseRange, insertionRange, rangeScene, type TrackRange } from "../lib/trackRange";
import type { Insertion, Marker, Word } from "../lib/types";

/** The edit state, and what the history carries with it: the markers, and the playhead. */
type State = RangeEditState & Pick<HistoryState, "markers" | "currentTime" | "insertPlayhead">;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}:\n  got  ${x}\n  want ${y}`);
}
const round = (n: number) => Math.round(n * 1000) / 1000;

const word = (id: number, start: number): Word => ({ id, text: `w${id}`, start, end: start + 0.8, speaker: 0, deleted: false });
// 10 s: a word each second, from 0.1 to 0.9, 1.1 to 1.9, …
const WORDS = Array.from({ length: 10 }, (_, i) => word(i + 1, i + 0.1));
const STATE: State = {
  words: WORDS,
  manualCuts: [],
  sceneBoundaries: [],
  insertions: [],
  speedRegions: [],
  volumeRegions: [],
  markers: [],
  duration: 10,
  nextManualCutId: 1,
  nextInsertionId: 1,
  nextSpeedRegionId: 1,
  nextVolumeRegionId: 1,
};
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });
/** The state with an edit applied as the store applies it: one undo step, the markers and the playhead carried. */
function apply(s: State, edit: RangeEdit | null): State {
  assert(edit, "an edit");
  const changes: Partial<RangeEdit> = { ...edit };
  delete changes.select;
  delete changes.carry;
  const history: HistoryState = { ...s, speakers: [], past: [], future: [], gestureActive: false };
  const update = commitEdit(history, changes, "history.edit", edit.carry);
  return { ...s, ...update };
}
const brief = (list: Insertion[]) =>
  list.map((i) => (i.fill.kind === "range" ? `copy@${round(i.at)}[${round(i.fill.start)}-${round(i.fill.end)}]x${i.fill.rate}` : `pause@${round(i.at)}:${i.duration}`));
const cuts = (s: State) => getCutRanges(s.words, s.duration, s.manualCuts).map((c) => [round(c.start), round(c.end)]);

// --- delete and restore ---------------------------------------------------------------------
{
  const range = baseRange({ start: 2, end: 4 });
  const deleted = apply(STATE, deleteRange(STATE, range));
  eq(cuts(deleted), [[2, 4]], "the stretch cut");
  eq(deleted.words.filter((w) => w.deleted).map((w) => w.id), [3, 4], "the words inside it");
  eq(deleteRange(STATE, range)?.select, null, "nothing selected after");
  const back = apply(deleted, restoreRange(deleted, range));
  eq(cuts(back), [], "restored");
  eq(restoreRange(STATE, range), null, "nothing cut: nothing to restore");
  // A range taking part of a pause and part of a copy: the pause shorter, the copy trimmed.
  const s: State = { ...STATE, insertions: [pause(1, 3, 2), copyInsertion(2, 6, { start: 1, end: 3 })], nextInsertionId: 3 };
  const scene = rangeScene(s);
  const pauseSpan = scene.clock.span(1)!;
  eq([pauseSpan.start, pauseSpan.end], [3, 5], "the pause's room");
  const r: TrackRange = { from: { kind: "insert", id: 1, offset: 1.5 }, to: { kind: "insert", id: 2, offset: 0.5 } };
  const carved = apply(s, deleteRange(s, r));
  eq(brief(carved.insertions), ["pause@3:1.5", "copy@6[1.5-3]x1"], "the pause's last half second and the copy's first gone, with the media between");
  eq(cuts(carved), [[3, 6]], "and the recording between them cut");
  console.log("delete and restore: ok");
}

// --- volume, a pause after --------------------------------------------------------------------
{
  const s: State = { ...STATE, insertions: [copyInsertion(1, 5, { start: 1, end: 2 })], nextInsertionId: 2 };
  const muted = apply(s, rangeVolume(s, insertionRange(s.insertions[0]), { gainDb: 0, muted: true }));
  eq(muted.volumeRegions.map((r) => [r.start, r.end, r.muted]), [[1, 2, true]], "muting a copy mutes its source: it sounds like it wherever it plays");
  const after = apply(STATE, pauseAfterRange(STATE, baseRange({ start: 1, end: 3.3 }), 1));
  eq(brief(after.insertions), ["pause@3.1:1"], "ending inside a word: the pause goes to its nearer edge");
  console.log("volume and pauses: ok");
}

// --- duplicate -------------------------------------------------------------------------------------
{
  const dup = duplicateRange(STATE, baseRange({ start: 1, end: 2 }));
  const s = apply(STATE, dup);
  eq(brief(s.insertions), ["copy@2[1-2]x1"], "played again right after it");
  eq(dup?.select, insertionRange(s.insertions[0]), "the copy selected");
  // What plays, as it plays: a pause inside it, a fast stretch.
  const busy: State = { ...STATE, insertions: [pause(1, 3, 1)], nextInsertionId: 2, speedRegions: [{ id: 1, start: 4, end: 6, rate: 2 }], nextSpeedRegionId: 2 };
  const r: TrackRange = baseRange({ start: 2.5, end: 5 });
  const copied = apply(busy, duplicateRange(busy, r));
  eq(
    brief(copied.insertions),
    ["pause@3:1", "copy@5[2.5-3]x1", "pause@5:1", "copy@5[3-4]x1", "copy@5[4-5]x2"],
    "media, the pause, media at its own speed, in order after the range"
  );
  eq(duplicateRange(STATE, { from: { kind: "insert", id: 9, offset: 0 }, to: { kind: "insert", id: 9, offset: 1 } }), null, "a range whose ends are gone: nothing");
  console.log("duplicate: ok");
}

// --- move ------------------------------------------------------------------------------------------------
{
  const range = baseRange({ start: 6, end: 7 });
  const moved = moveRange(STATE, range, 1.7);
  const s = apply(STATE, moved);
  eq(brief(s.insertions), ["copy@1.9[6-7]x1"], "in at the target (out of word 2, at its nearer edge)");
  eq(cuts(s), [[6, 7]], "out where it was");
  eq(moved?.select, insertionRange(s.insertions[0]), "the moved section selected");
  eq(moveRange(STATE, range, 6.5), null, "not into itself");
  // Moving a copy moves the copy: no cut.
  const withCopy = apply(STATE, duplicateRange(STATE, baseRange({ start: 1, end: 2 })));
  const copyAgain = apply(withCopy, moveRange(withCopy, insertionRange(withCopy.insertions[0]), 8));
  // Track second 8 is 7 s into the recording (the copy took a second of room before it).
  eq(brief(copyAgain.insertions), ["copy@7[1-2]x1"], "a copy moved is the copy, somewhere else");
  eq(cuts(copyAgain), [], "nothing of the recording cut");
  const toStart = apply(STATE, moveRangeToStart(STATE, baseRange({ start: 4, end: 5 })));
  eq([brief(toStart.insertions), cuts(toStart)], [["copy@0[4-5]x1"], [[4, 5]]], "Move to Start: first, and gone from where it was");
  eq(moveRangeToStart(STATE, baseRange({ start: 0, end: 1 })), null, "already at the start");
  const teaser = apply(STATE, copyRangeToStart(STATE, baseRange({ start: 4, end: 5 })));
  eq([brief(teaser.insertions), cuts(teaser)], [["copy@0[4-5]x1"], []], "Copy to Start: first, and still where it was");
  // Before a pause that opens the edit, too.
  const opening: State = { ...STATE, insertions: [pause(1, 0, 1)], nextInsertionId: 2 };
  eq(brief(apply(opening, copyRangeToStart(opening, baseRange({ start: 4, end: 5 }))).insertions), ["copy@0[4-5]x1", "pause@0:1"], "ahead of an opening pause");
  console.log("move: ok");
}

// --- speed ---------------------------------------------------------------------------------------------
{
  const fast = rangeSpeed(STATE, baseRange({ start: 2, end: 4 }), 1.5);
  const s = apply(STATE, fast);
  eq(s.speedRegions.map((r) => [r.start, r.end, r.rate]), [[2, 4, 1.5]], "the stretch at 1.5×");
  eq(fast?.select, baseRange({ start: 2, end: 4 }), "the range stays selected");
  const normal = apply(s, rangeSpeed(s, baseRange({ start: 2, end: 4 }), 1));
  eq(normal.speedRegions, [], "1× takes it off");
  // Part of a copy: split there.
  const withCopy: State = { ...STATE, insertions: [copyInsertion(1, 5, { start: 1, end: 3 })], nextInsertionId: 2 };
  const half: TrackRange = { from: { kind: "insert", id: 1, offset: 1 }, to: { kind: "insert", id: 1, offset: 2 } };
  const split = rangeSpeed(withCopy, half, 2);
  eq(brief(apply(withCopy, split).insertions), ["copy@5[1-2]x1", "copy@5[2-3]x2"], "the copy split where the range starts, its second half at 2×");
  assert(split?.select && split.select.from.kind === "insert", "the re-timed piece selected");
  console.log("speed: ok");
}

// --- markers inside a copy go with the second of the recording they mark ------------------------
{
  // A minute of media; copy 7 plays [20, 30] at 5. Marker 1 is 8 s into it: it marks second 28.
  const copy = copyInsertion(7, 5, { start: 20, end: 30 });
  const marker: Marker = { id: 1, name: "M", at: 5, insertion: 7, offset: 8 };
  const s: State = { ...STATE, duration: 60, insertions: [copy], nextInsertionId: 8, markers: [marker] };
  const inCopy = (from: number, to: number): TrackRange => ({ from: { kind: "insert", id: 7, offset: from }, to: { kind: "insert", id: 7, offset: to } });
  /** Each marker as the copy it's in and the second it marks, or its time on the recording. */
  const marks = (st: State) =>
    st.markers.map((m) => {
      const i = st.insertions.find((x) => x.id === m.insertion);
      return i?.fill.kind === "range" ? `${i.id}:${round(i.fill.start + (m.offset ?? 0) * i.fill.rate)}` : `rec@${round(m.at)}`;
    });

  // Seconds 2–5 of it deleted: two pieces, and the marker on the one playing 28 (not clamped into the first).
  const split = apply(s, deleteRange(s, inCopy(2, 5)));
  eq(brief(split.insertions), ["copy@5[20-22]x1", "copy@5[25-30]x1"], "split around what went");
  eq(marks(split), ["8:28"], "the marker on the piece that plays its second");
  // Its head deleted: what's left keeps the id, and the marker is read against what that plays.
  const headless = apply(s, deleteRange(s, inCopy(0, 5)));
  eq([brief(headless.insertions), marks(headless)], [["copy@5[25-30]x1"], ["7:28"]], "the id on the tail, the marker on its second");
  // In what went: at the junction it leaves.
  const inGap: State = { ...s, markers: [{ ...marker, offset: 3 }] };
  eq(marks(apply(inGap, deleteRange(inGap, inCopy(2, 5)))), ["8:25"], "taken out from under it: at the junction");
  // All of it: back on the recording, at its time.
  const gone = apply(s, deleteRange(s, insertionRange(copy)));
  eq([gone.insertions.length, gone.markers], [0, [{ id: 1, name: "M", at: 5 }]], "the copy gone: on the recording");

  // Part of it at another speed: on the piece playing its second.
  const sped = apply(s, rangeSpeed(s, inCopy(2, 5), 2));
  eq(brief(sped.insertions), ["copy@5[20-22]x1", "copy@5[22-25]x2", "copy@5[25-30]x1"], "three pieces");
  eq(marks(sped), ["9:28"], "the marker on the last one");
  eq(marks(apply(inGap, rangeSpeed(inGap, inCopy(2, 5), 2))), ["8:23"], "one in the re-timed piece, at its speed");
  const whole = apply(s, rangeSpeed(s, insertionRange(copy), 2));
  eq([whole.markers[0].insertion, whole.markers[0].offset], [7, 4], "all of it at 2×: 4 s in is still 28");

  // Moved: the marker goes along, its time where the copy is now (track 40 is second 30).
  const moved = apply(s, moveRange(s, insertionRange(copy), 40));
  eq([brief(moved.insertions), marks(moved), moved.markers[0].at], [["copy@30[20-30]x1"], ["8:28"], 30], "moved, the marker with it");
  // Part of it moved: what's in that part goes, the rest stays with what's left.
  const two: State = { ...s, markers: [{ ...marker, offset: 3 }, { ...marker, id: 2, offset: 8 }] };
  const part = apply(two, moveRange(two, inCopy(2, 5), 40));
  eq(brief(part.insertions), ["copy@5[20-22]x1", "copy@5[25-30]x1", "copy@30[22-25]x1"], "the part moved");
  eq(marks(part), ["9:28", "8:23"], "each marker with its second");
  console.log("markers in copies: ok");
}

// --- markers inside a pause, and edits that change nothing ------------------------------------------
{
  // A 2 s pause at 3, a marker 1.5 s into it.
  const s: State = { ...STATE, insertions: [pause(3, 3, 2)], nextInsertionId: 4, markers: [{ id: 1, name: "", at: 3, insertion: 3, offset: 1.5 }] };
  const inPause = (from: number, to: number): TrackRange => ({ from: { kind: "insert", id: 3, offset: from }, to: { kind: "insert", id: 3, offset: to } });
  const shorter = apply(s, deleteRange(s, inPause(0.5, 1)));
  eq([brief(shorter.insertions), shorter.markers[0].offset], [["pause@3:1.5"], 1], "half a second before it gone: it moves up");
  eq(apply(s, deleteRange(s, inPause(1, 2))).markers[0].offset, 1, "in what went: at the junction");
  // Track 8 is second 6, between words.
  const moved = apply(s, moveRange(s, insertionRange(s.insertions[0]), 8));
  eq([brief(moved.insertions), moved.markers], [["pause@6:2"], [{ id: 1, name: "", at: 6, insertion: 4, offset: 1.5 }]], "the pause moved, the marker in it");

  // Muting what's muted, deleting what's cut: nothing to undo, so no edit.
  const muted = apply(STATE, rangeVolume(STATE, baseRange({ start: 1, end: 2 }), { gainDb: 0, muted: true }));
  eq(rangeVolume(muted, baseRange({ start: 1, end: 2 }), { gainDb: 0, muted: true }), null, "muting a muted range");
  const cut: State = { ...STATE, manualCuts: [{ id: 1, start: 2, end: 6 }], nextManualCutId: 2 };
  eq(deleteRange(cut, baseRange({ start: 3, end: 4 })), null, "deleting inside a cut");
  eq(cuts(apply(cut, deleteRange(cut, baseRange({ start: 5, end: 7 })))), [[2, 7]], "one reaching past it still cuts");
  console.log("markers in pauses, no-op edits: ok");
}

// --- the playhead goes where a marker at it goes: one carry for both ---------------------------------
{
  // [4, 8) duplicated: copy 1 plays [4, 8]. The playhead and a marker 3 s into it, on second 7.
  const dup = apply(STATE, duplicateRange(STATE, baseRange({ start: 4, end: 8 })));
  const copy = dup.insertions[0];
  eq(brief(dup.insertions), ["copy@8[4-8]x1"], "the copy");
  const s: State = {
    ...dup,
    markers: [{ id: 1, name: "", at: copy.at, insertion: copy.id, offset: 3 }],
    insertPlayhead: { id: copy.id, offset: 3 },
    currentTime: 7,
  };
  const inCopy = (from: number, to: number): TrackRange => ({ from: { kind: "insert", id: copy.id, offset: from }, to: { kind: "insert", id: copy.id, offset: to } });
  /** Where the playhead is and where the marker is (insertion, offset), and the second the playhead shows. */
  const both = (st: State) => [st.insertPlayhead, { id: st.markers[0].insertion, offset: st.markers[0].offset }, st.currentTime];

  // 2× on its first 2 s: second 7 is the second piece's now, 1 s in (not the first piece's end, second 6).
  const sped = apply(s, rangeSpeed(s, inCopy(0, 2), 2));
  eq(brief(sped.insertions), ["copy@8[4-6]x2", "copy@8[6-8]x1"], "split where the range ends");
  eq(both(sped), [{ id: 2, offset: 1 }, { id: 2, offset: 1 }, 7], "re-sped: both on second 7");
  // Its head deleted: both on second 7 of what's left (not the playhead clamped to its end, second 8).
  const headless = apply(s, deleteRange(s, inCopy(0, 2)));
  eq(brief(headless.insertions), ["copy@8[6-8]x1"], "the tail keeps the id");
  eq(both(headless), [{ id: 1, offset: 1 }, { id: 1, offset: 1 }, 7], "head deleted: both on second 7");
  // Taken out from under them: both at the junction it leaves.
  const gap = apply(s, deleteRange(s, inCopy(2, 3.5)));
  eq(both(gap), [{ id: 2, offset: 0 }, { id: 2, offset: 0 }, 7.5], "taken out from under them: both at the junction");
  // Moved: both go with it (track 1.7 is out of word 2, at its nearer edge).
  const moved = apply(s, moveRange(s, insertionRange(copy), 1.7));
  eq(brief(moved.insertions), ["copy@1.9[4-8]x1"], "moved");
  eq(both(moved), [{ id: 2, offset: 3 }, { id: 2, offset: 3 }, 7], "moved: both with it");

  // In a pause: half a second before them taken out, both move up; moved, both go along, on its frame.
  const p: State = {
    ...STATE,
    insertions: [pause(3, 3, 2)],
    nextInsertionId: 4,
    markers: [{ id: 1, name: "", at: 3, insertion: 3, offset: 1.5 }],
    insertPlayhead: { id: 3, offset: 1.5 },
    currentTime: 3,
  };
  const inPause = (from: number, to: number): TrackRange => ({ from: { kind: "insert", id: 3, offset: from }, to: { kind: "insert", id: 3, offset: to } });
  eq(both(apply(p, deleteRange(p, inPause(0.5, 1)))), [{ id: 3, offset: 1 }, { id: 3, offset: 1 }, 3], "a pause carved before them: both move up");
  eq(both(apply(p, moveRange(p, insertionRange(p.insertions[0]), 8))), [{ id: 4, offset: 1.5 }, { id: 4, offset: 1.5 }, 6], "a pause moved: both in it, on its frame");
  console.log("playhead with the markers: ok");
}

console.log("ALL RANGE OPS TESTS PASSED");
