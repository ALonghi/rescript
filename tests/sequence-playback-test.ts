/**
 * The preview's playback decisions (lib/sequencePlayback.ts): where the
 * playhead is in the edit's sequence — on the recording, in a cut, inside a
 * pause or a copy — what follows the end of each piece (play on, hold, jump,
 * end), where the standby element waits for the next jump, when a hidden tab
 * should wake, the stretch Play Around plays, and where the playhead goes
 * when an edit or an undo changes the pause or copy it's in.
 * Run: bun tests/sequence-playback-test.ts
 */
import { editClock } from "../lib/clocks";
import { getKeepRanges } from "../lib/edits";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { editSequence } from "../lib/sequence";
import {
  aroundWindow,
  continues,
  holdFrame,
  locate,
  nextJump,
  playheadAfterEdit,
  playheadAt,
  spotAtEdited,
  spotEdited,
  stepAfter,
  wakeIn,
} from "../lib/sequencePlayback";
import { rateMap } from "../lib/speed";
import type { Insertion, TimeRange } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}
function near(a: number, b: number, msg: string, eps = 1e-6) {
  assert(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
}

const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

/**
 * 10 s recording, [4, 5] cut, a 1 s pause at 2, a copy of [6, 7] played at 8,
 * and [8.5, 9.5] at 2×.
 */
const CUTS: TimeRange[] = [{ start: 4, end: 5 }];
const PLACED = placeInsertions([pause(1, 2, 1), copyInsertion(2, 8, { start: 6, end: 7 })], CUTS, 10);
const RATES = rateMap([{ id: 1, start: 8.5, end: 9.5, rate: 2 }]);
const SEQ = editSequence(getKeepRanges(CUTS, 10), PLACED, RATES);
const EDIT = editClock(CUTS, PLACED, RATES);
const at = (currentTime: number, insert: { id: number; offset: number } | null = null) => ({ currentTime, insertPlayhead: insert });

// The sequence: [0,2] pause [2,4] [5,8] copy[6,7] [8,8.5] [8.5,9.5]@2 [9.5,10]
eq(
  SEQ.pieces.map((p) => (p.kind === "hold" ? "hold" : `${p.start}-${p.end}${p.insertion ? "c" : ""}${p.rate !== 1 ? `@${p.rate}` : ""}`)),
  ["0-2", "hold", "2-4", "5-8", "6-7c", "8-8.5", "8.5-9.5@2", "9.5-10"],
  "the edit in play order"
);

// --- where the playhead is ------------------------------------------------------------------
{
  eq(locate(SEQ, at(1), EDIT), { index: 0, offset: 1 }, "on the recording");
  eq(locate(SEQ, at(4.5), EDIT), { index: 3, offset: 0 }, "inside the cut: where play goes on from");
  eq(locate(SEQ, at(2, { id: 1, offset: 0.4 }), EDIT), { index: 1, offset: 0.4 }, "inside the pause");
  eq(locate(SEQ, at(6.5, { id: 2, offset: 0.5 }), EDIT), { index: 4, offset: 0.5 }, "inside the copy (not at 6.5 on the recording)");
  eq(locate(SEQ, at(6.5), EDIT), { index: 3, offset: 1.5 }, "6.5 on the recording is the recording's own place");
  eq(locate(SEQ, at(9), EDIT), { index: 6, offset: 0.25 }, "in a 2× stretch, edited seconds are half");
  near(spotEdited(SEQ, { index: 6, offset: 0.25 }), 2 + 1 + 2 + 3 + 1 + 0.5 + 0.25, "its edited time");
  eq(spotAtEdited(SEQ, 2.5), { index: 1, offset: 0.5 }, "edited 2.5 is half way through the pause");
  eq(spotAtEdited(SEQ, 999), { index: 7, offset: 0.5 }, "past the end: the end");
  eq(playheadAt(SEQ, { index: 4, offset: 0.25 }), at(6.25, { id: 2, offset: 0.25 }), "a copy shows its own frame");
  eq(playheadAt(SEQ, { index: 1, offset: 0.3 }), at(2, { id: 1, offset: 0.3 }), "a pause shows the frame before it");
  eq(playheadAt(SEQ, { index: 6, offset: 0.25 }), at(9, null), "2×: twice as far into the recording");
  console.log("locate: ok");
}

// --- what follows the end of a piece ------------------------------------------------------------
{
  eq(stepAfter(SEQ, 0), { kind: "hold", index: 1 }, "into the pause");
  eq(stepAfter(SEQ, 1), { kind: "continue", index: 2 }, "out of it: on from the frame it held");
  eq(stepAfter(SEQ, 2), { kind: "jump", index: 3 }, "over the cut: a jump");
  eq(stepAfter(SEQ, 3), { kind: "jump", index: 4 }, "into the copy: a jump back");
  eq(stepAfter(SEQ, 4), { kind: "jump", index: 5 }, "out of the copy: back to where it was inserted");
  eq(stepAfter(SEQ, 5), { kind: "continue", index: 6 }, "into the 2× stretch: on, just faster");
  eq(stepAfter(SEQ, 7), { kind: "end" }, "the end");
  assert(continues(SEQ.pieces[5] as never, SEQ.pieces[6]), "a speed change continues");
  near(holdFrame(SEQ, 1), 2, "the pause holds the frame its media ends on");
  console.log("steps: ok");
}

// --- where the standby waits -------------------------------------------------------------------
{
  eq(nextJump(SEQ, 0), { index: 3, start: 5 }, "from the start: past the pause (same frame) to the cut's far side");
  eq(nextJump(SEQ, 2), { index: 3, start: 5 }, "before the cut: its far side");
  eq(nextJump(SEQ, 3), { index: 4, start: 6 }, "before the copy: its start");
  eq(nextJump(SEQ, 4), { index: 5, start: 8 }, "in the copy: back to the recording");
  eq(nextJump(SEQ, 5), null, "nothing but playing on after that");
  // A pause opening the edit holds the first frame; what follows needs no jump.
  const opening = editSequence([{ start: 1, end: 3 }], placeInsertions([pause(1, 0, 0.5)], [{ start: 0, end: 1 }], 3), rateMap([]));
  near(holdFrame(opening, 0), 1, "a pause opening the edit holds the first frame");
  eq(stepAfter(opening, 0), { kind: "continue", index: 1 }, "and plays on from it");
  console.log("prefetch: ok");
}

// --- a hidden tab's wake-up, Play Around ----------------------------------------------------------
{
  near(wakeIn(SEQ, { index: 1, offset: 0.25 }, 1), 0.75, "the rest of the pause");
  near(wakeIn(SEQ, { index: 1, offset: 0.25 }, 2), 0.375, "at 2× preview speed, half that");
  assert(wakeIn(SEQ, { index: 1, offset: 1 }, 1) >= 0.005, "never zero");
  eq(aroundWindow(5, 12), { from: 3, to: 7, loop: false, back: 5 }, "two seconds either side, back to the point");
  eq(aroundWindow(1, 12), { from: 0, to: 3, loop: false, back: 1 }, "not before the start");
  eq(aroundWindow(11, 12), { from: 9, to: 12, loop: false, back: 11 }, "nor past the end");
  console.log("wake and play around: ok");
}

// --- the playhead after an edit changes the pause or copy it's in ---------------------------------
{
  const p1 = pause(1, 2, 1);
  const c2 = copyInsertion(2, 8, { start: 6, end: 7 });
  const list = [p1, c2];
  assert(playheadAfterEdit(at(3), list, []) === null, "on the recording: stands");
  assert(playheadAfterEdit(at(2, { id: 1, offset: 0.4 }), list, list) === null, "nothing changed: stands");
  assert(playheadAfterEdit(at(2, { id: 1, offset: 0.4 }), list, [p1, { ...c2, at: 9 }]) === null, "another one changed: stands");
  eq(playheadAfterEdit(at(2, { id: 1, offset: 0.4 }), list, [c2]), at(2), "its pause gone (undone, deleted): on the frame it held");
  eq(playheadAfterEdit(at(6.5, { id: 2, offset: 0.5 }), list, [p1]), at(8), "its copy gone: at the copy's anchor, not in its source");
  eq(
    playheadAfterEdit(at(2, { id: 1, offset: 0.8 }), list, [{ ...p1, duration: 0.5 }, c2]),
    at(2, { id: 1, offset: 0.5 }),
    "its pause shortened: kept inside it"
  );
  eq(
    playheadAfterEdit(at(6.5, { id: 2, offset: 0.5 }), list, [p1, copyInsertion(2, 8, { start: 6.2, end: 7 })]),
    at(6.7, { id: 2, offset: 0.5 }),
    "its copy re-trimmed: the copy's own frame at that offset"
  );
  eq(
    playheadAfterEdit(at(6.9, { id: 2, offset: 0.9 }), list, [p1, copyInsertion(2, 8, { start: 6, end: 7 }, 2)]),
    at(7, { id: 2, offset: 0.5 }),
    "its copy sped up: within its new length, on its last frame"
  );
  console.log("playhead after an edit: ok");
}

console.log("ALL SEQUENCE PLAYBACK TESTS PASSED");
