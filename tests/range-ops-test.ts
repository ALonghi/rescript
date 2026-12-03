/**
 * The edits a range of the timeline is given (lib/rangeOps.ts), as pure
 * functions of the edit: delete and restore, volume (copies sound like their
 * source), a pause after it, duplicate (media at its speed, pauses too),
 * move (in at the target, out where it was, never into itself), copy and
 * move to the start, and speed (a copy split where the range cuts it).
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
import { baseRange, insertionRange, rangeScene, type TrackRange } from "../lib/trackRange";
import type { Insertion, Word } from "../lib/types";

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
const STATE: RangeEditState = {
  words: WORDS,
  manualCuts: [],
  sceneBoundaries: [],
  insertions: [],
  speedRegions: [],
  volumeRegions: [],
  duration: 10,
  nextManualCutId: 1,
  nextInsertionId: 1,
  nextSpeedRegionId: 1,
  nextVolumeRegionId: 1,
};
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });
/** The state with an edit's changes applied. */
function apply(s: RangeEditState, edit: RangeEdit | null): RangeEditState {
  assert(edit, "an edit");
  const changes: Partial<RangeEdit> = { ...edit };
  delete changes.select;
  return { ...s, ...changes };
}
const brief = (list: Insertion[]) =>
  list.map((i) => (i.fill.kind === "range" ? `copy@${round(i.at)}[${round(i.fill.start)}-${round(i.fill.end)}]x${i.fill.rate}` : `pause@${round(i.at)}:${i.duration}`));
const cuts = (s: RangeEditState) => getCutRanges(s.words, s.duration, s.manualCuts).map((c) => [round(c.start), round(c.end)]);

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
  const s: RangeEditState = { ...STATE, insertions: [pause(1, 3, 2), copyInsertion(2, 6, { start: 1, end: 3 })], nextInsertionId: 3 };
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
  const s: RangeEditState = { ...STATE, insertions: [copyInsertion(1, 5, { start: 1, end: 2 })], nextInsertionId: 2 };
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
  const busy: RangeEditState = { ...STATE, insertions: [pause(1, 3, 1)], nextInsertionId: 2, speedRegions: [{ id: 1, start: 4, end: 6, rate: 2 }], nextSpeedRegionId: 2 };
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
  const opening: RangeEditState = { ...STATE, insertions: [pause(1, 0, 1)], nextInsertionId: 2 };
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
  const withCopy: RangeEditState = { ...STATE, insertions: [copyInsertion(1, 5, { start: 1, end: 3 })], nextInsertionId: 2 };
  const half: TrackRange = { from: { kind: "insert", id: 1, offset: 1 }, to: { kind: "insert", id: 1, offset: 2 } };
  const split = rangeSpeed(withCopy, half, 2);
  eq(brief(apply(withCopy, split).insertions), ["copy@5[1-2]x1", "copy@5[2-3]x2"], "the copy split where the range starts, its second half at 2×");
  assert(split?.select && split.select.from.kind === "insert", "the re-timed piece selected");
  console.log("speed: ok");
}

console.log("ALL RANGE OPS TESTS PASSED");
