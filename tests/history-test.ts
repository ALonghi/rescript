/**
 * Named undo (lib/store/history.ts): every step carries what it's called,
 * undo and redo carry it across, a drag's step is named by its first edit,
 * an outer `labelled` wins over the edits inside it, and the store's actions
 * name their steps as the undo button, its tooltip and the desktop Edit menu
 * show them. Every edit, undo and redo also keeps the playhead out of a pause
 * or copy that's gone, and within one that got shorter; every edit keeps the
 * markers out of one that's gone too. An edit that changes nothing is no
 * step, and a drag back where it began ends on the arrays it began with,
 * and leaves redo as it was. A word-edge drag compares only the words it
 * moves.
 * Run: bun tests/history-test.ts
 */
import { applyWordBounds } from "../lib/edits";
import { copyInsertion } from "../lib/insertions";
import { joinInsertions, splitInsertion } from "../lib/insertionSplit";
import {
  beginGestureEdit,
  commitEdit,
  endGestureEdit,
  historyLabels,
  labelled,
  MAX_UNDO_STEPS,
  redoEdit,
  undoEdit,
  type HistoryState,
} from "../lib/store/history";
import type { Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const empty: HistoryState = {
  words: [],
  speakers: [],
  manualCuts: [],
  sceneBoundaries: [],
  volumeRegions: [],
  insertions: [],
  speedRegions: [],
  markers: [],
  past: [],
  future: [],
  gestureActive: false,
};

// --- pure bookkeeping ------------------------------------------------------
{
  let s: HistoryState = { ...empty };
  assert(historyLabels(s).undo === null && historyLabels(s).redo === null, "nothing to name");
  s = { ...s, ...commitEdit(s, { manualCuts: [{ id: 1, start: 0, end: 1 }] }, "history.deleteRange") };
  s = { ...s, ...commitEdit(s, { sceneBoundaries: [{ id: 1, time: 2 }] }, "history.splitClip") };
  assert(historyLabels(s).undo === "history.splitClip", "the last step names undo");
  s = { ...s, ...undoEdit(s)! };
  assert(historyLabels(s).undo === "history.deleteRange", "undo moves to the step before");
  assert(historyLabels(s).redo === "history.splitClip", "and redo is called what was undone");
  assert(!("label" in s && (s as { label?: unknown }).label), "the label stays on the entry, not the state");
  s = { ...s, ...redoEdit(s)! };
  assert(historyLabels(s).undo === "history.splitClip" && historyLabels(s).redo === null, "redo carries it back");

  // A drag is named by its first edit, whatever follows.
  s = { ...s, ...beginGestureEdit(s)! };
  assert(historyLabels(s).undo === "history.edit", "unnamed until the drag edits");
  s = { ...s, ...commitEdit(s, { insertions: [{ id: 1, at: 1, duration: 0.5, fill: { kind: "pause" } }] }, "history.addPause") };
  s = { ...s, ...commitEdit(s, { insertions: [{ id: 1, at: 1, duration: 0.8, fill: { kind: "pause" } }] }, "history.pauseLength") };
  assert(historyLabels(s).undo === "history.addPause", `the drag's first edit names it (${historyLabels(s).undo})`);
  const ended = endGestureEdit(s)!;
  s = { ...s, ...ended.update };
  assert(ended.changed && s.past.length === 3, "one step for the drag");

  // A drag can be named up front too.
  s = { ...s, ...beginGestureEdit(s, "history.trimClip")! };
  s = { ...s, ...commitEdit(s, { manualCuts: [] }, "history.deleteRange") };
  assert(historyLabels(s).undo === "history.trimClip", "named at the start, kept");
  s = { ...s, ...endGestureEdit(s)!.update };

  // An outer label wins over the edits inside it, nested or not.
  const cut = [{ id: 9, start: 4, end: 5 }];
  const inner = labelled("history.removeSilences", () =>
    labelled("history.shortenPauses", () => commitEdit(s, { manualCuts: cut }, "history.deleteRange"))
  );
  assert(inner.past?.[inner.past.length - 1].label === "history.removeSilences", "the outermost name wins");
  const after = commitEdit(s, { manualCuts: cut }, "history.deleteRange");
  assert(after.past?.[after.past.length - 1].label === "history.deleteRange", "and only inside it");

  // The cap keeps names with their steps.
  let many: HistoryState = { ...empty };
  for (let i = 0; i < MAX_UNDO_STEPS + 5; i++) {
    many = { ...many, ...commitEdit(many, { sceneBoundaries: [{ id: i, time: i }] }, i % 2 ? "history.splitClip" : "history.joinClips") };
  }
  assert(many.past.length === MAX_UNDO_STEPS, "capped");
  assert(historyLabels(many).undo === "history.joinClips", "the newest step keeps its name");
  console.log("history bookkeeping: ok");
}

// --- the playhead never stays inside a pause that's gone ----------------------
{
  const p1 = { id: 1, at: 1, duration: 1, fill: { kind: "pause" as const } };
  let s: HistoryState = { ...empty, currentTime: 1, insertPlayhead: null };
  s = { ...s, ...commitEdit(s, { insertions: [p1] }, "history.addPause") };
  s = { ...s, insertPlayhead: { id: 1, offset: 0.8 } };
  s = { ...s, ...commitEdit(s, { insertions: [{ ...p1, duration: 0.5 }] }, "history.pauseLength") };
  assert(s.insertPlayhead?.offset === 0.5, "shortened under the playhead: it stays inside");
  s = { ...s, ...undoEdit(s)! };
  assert(s.insertPlayhead?.id === 1 && s.insertPlayhead.offset === 0.8, "undo the shortening: back where it was before it");
  // Moved after the shortening: undo leaves it where it was moved to.
  let moved: HistoryState = { ...s, ...redoEdit(s)! };
  assert(moved.insertPlayhead?.offset === 0.5, "redone: where the shortening left it");
  moved = { ...moved, insertPlayhead: { id: 1, offset: 0.2 } };
  moved = { ...moved, ...undoEdit(moved)! };
  assert(moved.insertPlayhead?.id === 1 && moved.insertPlayhead.offset === 0.2, "moved since: undo leaves it there");
  s = { ...s, ...undoEdit(s)! };
  assert(s.insertions.length === 0 && s.insertPlayhead === null && s.currentTime === 1, "undo the add: out of it, on its frame");
  s = { ...s, ...redoEdit(s)! };
  s = { ...s, insertPlayhead: { id: 1, offset: 0.2 } };
  s = { ...s, ...beginGestureEdit(s)! };
  s = { ...s, ...commitEdit(s, { insertions: [] }, "history.deletePause") };
  assert(s.insertPlayhead === null, "inside a drag too (one pushed back shut)");
  const plain = commitEdit(empty, { manualCuts: [] }, "history.deleteRange");
  assert(!("insertPlayhead" in plain), "an edit that leaves insertions alone leaves the playhead alone");
  console.log("history playhead: ok");
}

// --- nothing changed, no step; no marker left inside what's gone ----------------
{
  const cuts = [{ id: 1, start: 1, end: 2 }];
  const redo = { ...empty, label: "history.splitClip" as const };
  const s: HistoryState = { ...empty, manualCuts: cuts, future: [redo] };
  const same = commitEdit(s, { manualCuts: [{ id: 1, start: 1, end: 2 }], selectedClipIndex: null }, "history.deleteRange");
  assert(!("past" in same) && !("future" in same), "the same content: no step, and redo still redoes");
  assert(!("manualCuts" in same) && same.selectedClipIndex === null, "the state keeps its own array; the rest still applies");
  assert(commitEdit(s, { manualCuts: [{ id: 1, start: 1, end: 3 }] }, "history.trimClip").past?.length === 1, "a change is a step");

  // A drag back where it began ends on the arrays it began with, so it's dropped.
  let g: HistoryState = { ...s, future: [] };
  g = { ...g, ...beginGestureEdit(g)! };
  g = { ...g, ...commitEdit(g, { manualCuts: [{ id: 1, start: 1, end: 3 }] }, "history.trimClip") };
  g = { ...g, ...commitEdit(g, { manualCuts: [{ id: 1, start: 1, end: 2 }] }, "history.trimClip") };
  assert(g.manualCuts === cuts && endGestureEdit(g)?.changed === false, "the very array it began with: no step");

  // A pause or copy taken away takes no marker inside it along: back on the recording, at its time.
  const p = { id: 3, at: 1, duration: 1, fill: { kind: "pause" as const } };
  const h: HistoryState = { ...empty, insertions: [p], markers: [{ id: 1, name: "", at: 1, insertion: 3, offset: 0.5 }] };
  const removed = commitEdit(h, { insertions: [] }, "history.deletePause");
  assert(JSON.stringify(removed.markers) === JSON.stringify([{ id: 1, name: "", at: 1 }]), "out of the pause that's gone");
  assert(removed.past?.[0].markers === h.markers, "and undo puts it back in");
  assert(!("markers" in commitEdit(h, { insertions: [p, { ...p, id: 4 }] }, "history.addPause")), "one that stays keeps its markers");
  console.log("history no-ops and markers: ok");
}

// --- the markers and the playhead go one way: the edit's carry, else the rules every edit follows -----
{
  // Copy 1 plays [4, 8]; the playhead and a marker 3 s into it, on second 7.
  const copy = copyInsertion(1, 8, { start: 4, end: 8 });
  const s: HistoryState = {
    ...empty,
    insertions: [copy],
    markers: [{ id: 1, name: "", at: 8, insertion: 1, offset: 3 }],
    currentTime: 7,
    insertPlayhead: { id: 1, offset: 3 },
  };
  const both = (st: HistoryState) => [st.insertPlayhead, { id: st.markers[0].insertion, offset: st.markers[0].offset }];
  // Split by an edit that says where second 7 went: both there.
  const pieces = [copyInsertion(1, 8, { start: 4, end: 6 }, 2), copyInsertion(2, 8, { start: 6, end: 8 })];
  const split = { ...s, ...commitEdit(s, { insertions: pieces }, "history.speed", (id, offset) => (id === 1 ? { id: 2, offset: offset - 2 } : undefined)) };
  assert(JSON.stringify(both(split)) === JSON.stringify([{ id: 2, offset: 1 }, { id: 2, offset: 1 }]), `split: both where it said (${JSON.stringify(both(split))})`);
  // Re-sped with no word on it: both stay on the second they marked.
  const sped = { ...s, ...commitEdit(s, { insertions: [copyInsertion(1, 8, { start: 4, end: 8 }, 2)] }, "history.speed") };
  assert(JSON.stringify(both(sped)) === JSON.stringify([{ id: 1, offset: 1.5 }, { id: 1, offset: 1.5 }]) && sped.currentTime === 7, "re-sped: both on second 7");
  // Undone, the playhead goes back onto that second too (the markers come back from the step).
  const undone = { ...sped, ...undoEdit(sped)! };
  assert(undone.insertPlayhead?.offset === 3 && undone.currentTime === 7 && undone.markers === s.markers, "undone: back on second 7");
  console.log("history carries markers and playhead together: ok");
}

// --- a drag past the playhead and back leaves it where it was ----------------------------------------
{
  // Copy 1 plays [4, 8] at 8; the playhead 3 s into it, on second 7.
  const copy = (start: number, end: number) => [copyInsertion(1, 8, { start, end })];
  const head = (st: HistoryState) => JSON.stringify([st.currentTime, st.insertPlayhead]);
  let s: HistoryState = { ...empty, insertions: copy(4, 8), currentTime: 7, insertPlayhead: { id: 1, offset: 3 } };
  s = { ...s, ...beginGestureEdit(s)! };
  // Its start dragged past second 7: the playhead goes to the new start, as any trim leaves it.
  s = { ...s, ...commitEdit(s, { insertions: copy(7.5, 8) }, "history.trimClip") };
  assert(head(s) === JSON.stringify([7.5, { id: 1, offset: 0 }]), `trimmed past it: at the start (${head(s)})`);
  // Dragged back: second 7 is in the copy again, and so is the playhead.
  s = { ...s, ...commitEdit(s, { insertions: copy(5, 8) }, "history.trimClip") };
  assert(head(s) === JSON.stringify([7, { id: 1, offset: 2 }]), `back over it: on second 7 again (${head(s)})`);
  // Its end dragged in past it and out again: the same.
  s = { ...s, ...commitEdit(s, { insertions: copy(5, 6.5) }, "history.trimClip") };
  assert(head(s) === JSON.stringify([6.5, { id: 1, offset: 1.5 }]), `end trimmed past it: at the end (${head(s)})`);
  s = { ...s, ...commitEdit(s, { insertions: copy(4, 8) }, "history.trimClip") };
  assert(head(s) === JSON.stringify([7, { id: 1, offset: 3 }]), `back where the drag began (${head(s)})`);
  const ended = endGestureEdit(s)!;
  assert(!ended.changed, "and the drag that ends where it began is no step");

  // Played on while it's dragged: carried from where playback has it, not pulled back.
  let p: HistoryState = { ...empty, insertions: copy(4, 8), currentTime: 7, insertPlayhead: { id: 1, offset: 3 } };
  p = { ...p, ...beginGestureEdit(p)! };
  p = { ...p, ...commitEdit(p, { insertions: copy(7.5, 8) }, "history.trimClip") };
  p = { ...p, currentTime: 7.75, insertPlayhead: { id: 1, offset: 0.25 } };
  p = { ...p, ...commitEdit(p, { insertions: copy(5, 8) }, "history.trimClip") };
  assert(head(p) === JSON.stringify([7.75, { id: 1, offset: 2.75 }]), `moved by playback: from where it played to (${head(p)})`);

  // A pause shortened under the playhead and lengthened again: as far in as it was.
  const pause = (duration: number) => [{ id: 2, at: 3, duration, fill: { kind: "pause" as const } }];
  let q: HistoryState = { ...empty, insertions: pause(2), currentTime: 3, insertPlayhead: { id: 2, offset: 1.5 } };
  q = { ...q, ...beginGestureEdit(q)! };
  q = { ...q, ...commitEdit(q, { insertions: pause(1) }, "history.pauseLength") };
  assert(q.insertPlayhead?.offset === 1, "shortened under it: at its end");
  q = { ...q, ...commitEdit(q, { insertions: pause(1.8) }, "history.pauseLength") };
  assert(q.insertPlayhead?.offset === 1.5 && q.currentTime === 3, `lengthened past it again: where it was (${head(q)})`);
  console.log("history drag past the playhead and back: ok");
}

// --- undo and redo put the playhead back where it was --------------------------------------------
{
  // Copy 1 plays [4, 8] at 8, the playhead 3 s in (second 7); split at 2 s, the playhead goes into the second half.
  const whole = copyInsertion(1, 8, { start: 4, end: 8 });
  const halves = [copyInsertion(1, 8, { start: 4, end: 6 }), copyInsertion(2, 8, { start: 6, end: 8 })];
  const head = (st: HistoryState) => JSON.stringify([st.currentTime, st.insertPlayhead]);
  let s: HistoryState = { ...empty, insertions: [whole], currentTime: 7, insertPlayhead: { id: 1, offset: 3 } };
  s = { ...s, ...commitEdit(s, { insertions: halves }, "history.splitClip", (id, offset) => (id === 1 ? (offset < 2 ? { id: 1, offset } : { id: 2, offset: offset - 2 }) : undefined)) };
  assert(head(s) === JSON.stringify([7, { id: 2, offset: 1 }]), `split: in the second half, on second 7 (${head(s)})`);
  s = { ...s, ...undoEdit(s)! };
  assert(head(s) === JSON.stringify([7, { id: 1, offset: 3 }]), `undone: back in the copy, not on the recording (${head(s)})`);
  s = { ...s, ...redoEdit(s)! };
  assert(head(s) === JSON.stringify([7, { id: 2, offset: 1 }]), `redone: in the second half again (${head(s)})`);
  // Moved after the edit, further into the half undo takes away: as far into the whole copy (second 7.5).
  s = { ...s, currentTime: 7.5, insertPlayhead: { id: 2, offset: 1.5 } };
  s = { ...s, ...undoEdit(s)! };
  assert(head(s) === JSON.stringify([7.5, { id: 1, offset: 3.5 }]), `undone: on the same second, in the whole copy (${head(s)})`);
  s = { ...s, ...redoEdit(s)! };
  assert(head(s) === JSON.stringify([7.5, { id: 2, offset: 1.5 }]), `redone: in the second half again (${head(s)})`);
  // Moved after the edit somewhere the undone state still has: undo leaves it there.
  s = { ...s, currentTime: 4.5, insertPlayhead: { id: 1, offset: 0.5 } };
  s = { ...s, ...undoEdit(s)! };
  assert(head(s) === JSON.stringify([4.5, { id: 1, offset: 0.5 }]), `undone: where it was moved to, still in the copy (${head(s)})`);
  s = { ...s, ...redoEdit(s)! };
  assert(head(s) === JSON.stringify([4.5, { id: 1, offset: 0.5 }]), `redone: still there, in the first half (${head(s)})`);
  // A step taken without a playhead to remember (no playhead in the state) carries it as before.
  const bare: HistoryState = { ...empty, insertions: [whole] };
  const split = { ...bare, ...commitEdit(bare, { insertions: halves }, "history.splitClip") };
  assert(split.past[0].playhead === undefined, "nothing to remember");
  console.log("history undo puts the playhead back: ok");
}

// --- moved since the step: undo and redo keep it on the same moment, through splits and joins -------
{
  const near = (st: HistoryState, t: number, id: number, offset: number, what: string) =>
    assert(
      Math.abs(st.currentTime! - t) < 1e-9 && st.insertPlayhead?.id === id && Math.abs(st.insertPlayhead.offset - offset) < 1e-9,
      `${what} (${JSON.stringify([st.currentTime, st.insertPlayhead])})`
    );
  // Copy 1 plays [4, 8]; split 2 s in, then joined back.
  const whole = copyInsertion(1, 8, { start: 4, end: 8 });
  let s: HistoryState = { ...empty, insertions: [whole], currentTime: 4, insertPlayhead: { id: 1, offset: 0 } };
  const split = splitInsertion(s.insertions, 1, 2, 2)!;
  s = { ...s, ...commitEdit(s, { insertions: split.insertions }, "history.splitCopy", split.carry) };
  const join = joinInsertions(s.insertions, 1, 2)!;
  s = { ...s, ...commitEdit(s, { insertions: join.insertions }, "history.joinCopies", join.carry) };
  // Clicked 3.2 s into the joined copy (second 7.2), then undo the join: the second half, 1.2 s in.
  s = { ...s, currentTime: 7.2, insertPlayhead: { id: 1, offset: 3.2 } };
  s = { ...s, ...undoEdit(s)! };
  near(s, 7.2, 2, 1.2, "undo a join after moving: the same second, in the half that plays it");
  // Undo the split too, move, redo it: into the half again.
  s = { ...s, ...undoEdit(s)! };
  s = { ...s, currentTime: 7.5, insertPlayhead: { id: 1, offset: 3.5 } };
  s = { ...s, ...redoEdit(s)! };
  near(s, 7.5, 2, 1.5, "redo a split after moving: the same second, in its second half");

  // Pause halves 0.4 + 0.6 joined; moved 0.8 s in; undo: 0.4 s into the second half.
  const p = (id: number, d: number) => ({ id, at: 3, duration: d, fill: { kind: "pause" as const } });
  let q: HistoryState = { ...empty, insertions: [p(1, 0.4), p(2, 0.6)], currentTime: 3, insertPlayhead: { id: 2, offset: 0.1 } };
  const pj = joinInsertions(q.insertions, 1, 2)!;
  q = { ...q, ...commitEdit(q, { insertions: pj.insertions }, "history.joinPauses", pj.carry) };
  q = { ...q, currentTime: 3, insertPlayhead: { id: 1, offset: 0.8 } };
  q = { ...q, ...undoEdit(q)! };
  near(q, 3, 2, 0.4, "undo a pause join after moving: as far in, in the second half");

  // A copy re-sped (1× to 0.5×), the playhead moved 6 s in (second 7): undo keeps second 7.
  let r: HistoryState = { ...empty, insertions: [whole], currentTime: 4, insertPlayhead: { id: 1, offset: 0 } };
  r = { ...r, ...commitEdit(r, { insertions: [copyInsertion(1, 8, { start: 4, end: 8 }, 0.5)] }, "history.speed") };
  r = { ...r, currentTime: 7, insertPlayhead: { id: 1, offset: 6 } };
  r = { ...r, ...undoEdit(r)! };
  near(r, 7, 1, 3, "undo a speed change after moving: on the same second");
  // Its start trimmed out to 2, moved to second 7 (5 s in): undo keeps second 7.
  let t: HistoryState = { ...empty, insertions: [whole], currentTime: 4.5, insertPlayhead: { id: 1, offset: 0.5 } };
  t = { ...t, ...commitEdit(t, { insertions: [copyInsertion(1, 8, { start: 2, end: 8 })] }, "history.trimClip") };
  t = { ...t, currentTime: 7, insertPlayhead: { id: 1, offset: 5 } };
  t = { ...t, ...undoEdit(t)! };
  near(t, 7, 1, 3, "undo a trim after moving: on the same second");
  // At the very end of a pause no step touched, moved there since: undo leaves it.
  const closing = { id: 5, at: 12, duration: 2, fill: { kind: "pause" as const } };
  let e: HistoryState = { ...empty, insertions: [closing], currentTime: 2.5, insertPlayhead: null };
  e = { ...e, ...commitEdit(e, { manualCuts: [{ id: 1, start: 6, end: 7 }] }, "history.deleteWords") };
  e = { ...e, currentTime: 12, insertPlayhead: { id: 5, offset: 2 } };
  e = { ...e, ...undoEdit(e)! };
  near(e, 12, 5, 2, "undo an unrelated step at a pause's end: left there");
  // Two pauses (or copies) side by side that aren't a split: a step that changes the first by the second's
  // length doesn't make them one. The playhead moved into the second stays there.
  const pp = (d1: number) => [p(1, d1), p(2, 1)];
  let w: HistoryState = { ...empty, insertions: pp(1), currentTime: 3, insertPlayhead: null };
  w = { ...w, ...commitEdit(w, { insertions: pp(2) }, "history.pauseLength") };
  w = { ...w, ...undoEdit(w)! };
  w = { ...w, currentTime: 3, insertPlayhead: { id: 2, offset: 0.3 } };
  w = { ...w, ...redoEdit(w)! };
  near(w, 3, 2, 0.3, "redo of the first's length, moved into the second: still there");
  w = { ...w, ...undoEdit(w)! };
  near(w, 3, 2, 0.3, "and undo again: still there");
  const pair = (aStart: number) => [copyInsertion(1, 8, { start: aStart, end: 6 }), copyInsertion(2, 8, { start: 6, end: 8 })];
  let c: HistoryState = { ...empty, insertions: pair(2), currentTime: 2, insertPlayhead: { id: 1, offset: 0 } };
  c = { ...c, ...commitEdit(c, { insertions: pair(4) }, "history.trimClip") };
  c = { ...c, currentTime: 6.5, insertPlayhead: { id: 2, offset: 0.5 } };
  c = { ...c, ...undoEdit(c)! };
  near(c, 6.5, 2, 0.5, "undo a head trim of the first copy, moved into the second: still on second 6.5");
  console.log("history undo after moving the playhead: ok");
}

// --- a drag that changes nothing leaves redo as it was ---------------------------------------------
{
  const cut = [{ id: 1, start: 1, end: 2 }];
  let s: HistoryState = { ...empty };
  s = { ...s, ...commitEdit(s, { manualCuts: cut }, "history.deleteRange") };
  s = { ...s, ...undoEdit(s)! };
  assert(historyLabels(s).redo === "history.deleteRange", "something to redo");
  // Pressed and let go without moving (a pause's or a copy's grip).
  s = { ...s, ...beginGestureEdit(s)! };
  assert(historyLabels(s).redo === "history.deleteRange", "pressed: redo still there");
  let ended = endGestureEdit(s)!;
  s = { ...s, ...ended.update };
  assert(!ended.changed && s.past.length === 0 && historyLabels(s).redo === "history.deleteRange", "let go: no step, redo as it was");
  // Moved and back where it began: its first change takes redo away, its end gives it back.
  s = { ...s, ...beginGestureEdit(s)! };
  s = { ...s, ...commitEdit(s, { sceneBoundaries: [{ id: 1, time: 3 }] }, "history.splitClip") };
  assert(historyLabels(s).redo === null, "a change takes redo away while it stands");
  s = { ...s, ...commitEdit(s, { sceneBoundaries: [] }, "history.splitClip") };
  ended = endGestureEdit(s)!;
  s = { ...s, ...ended.update };
  assert(!ended.changed && s.past.length === 0 && historyLabels(s).redo === "history.deleteRange", "back where it began: redo back too");
  s = { ...s, ...redoEdit(s)! };
  assert(s.manualCuts === cut, "and it redoes");
  // One that changes something: redo is gone for good, and its step holds none of it.
  s = { ...s, ...undoEdit(s)! };
  s = { ...s, ...beginGestureEdit(s)! };
  s = { ...s, ...commitEdit(s, { sceneBoundaries: [{ id: 1, time: 3 }] }, "history.splitClip") };
  ended = endGestureEdit(s)!;
  s = { ...s, ...ended.update };
  assert(ended.changed && historyLabels(s).redo === null && historyLabels(s).undo === "history.splitClip", "a step: redo gone");
  assert(s.past.every((e) => e.heldRedo === undefined), "nothing held back in the step");

  // Redo or undo pressed mid-press: the press closes first, as letting go would — no empty step.
  let m: HistoryState = { ...empty };
  m = { ...m, ...commitEdit(m, { manualCuts: cut }, "history.deleteRange") };
  m = { ...m, ...commitEdit(m, { sceneBoundaries: [{ id: 1, time: 3 }] }, "history.splitClip") };
  m = { ...m, ...undoEdit(m)! };
  m = { ...m, ...beginGestureEdit(m)! };
  m = { ...m, ...redoEdit(m)! };
  assert(m.past.length === 2 && !m.gestureActive && m.sceneBoundaries.length === 1, "redo mid-press: redone, the press no step");
  m = { ...m, ...beginGestureEdit(m)! };
  m = { ...m, ...undoEdit(m)! };
  assert(m.past.length === 1 && m.sceneBoundaries.length === 0 && historyLabels(m).redo === "history.splitClip", "undo mid-press: the step before it undone");

  // At the cap, a press that changes nothing takes no step off the far end either.
  let full: HistoryState = { ...empty };
  for (let i = 0; i < MAX_UNDO_STEPS; i++) full = { ...full, ...commitEdit(full, { sceneBoundaries: [{ id: i, time: i }] }, "history.splitClip") };
  const oldest = full.past[0];
  full = { ...full, ...beginGestureEdit(full)! };
  full = { ...full, ...endGestureEdit(full)!.update };
  assert(full.past.length === MAX_UNDO_STEPS && full.past[0] === oldest, "a press at the cap: the oldest step kept");
  full = { ...full, ...beginGestureEdit(full)! };
  full = { ...full, ...commitEdit(full, { manualCuts: cut }, "history.trimClip") };
  full = { ...full, ...endGestureEdit(full)!.update };
  assert(full.past.length === MAX_UNDO_STEPS && full.past[0] !== oldest, "a drag that makes a step: back within the cap");
  console.log("history redo across drags: ok");
}

// --- a word-edge drag on a long transcript compares only the words it moves -------------------------
{
  let reads = 0;
  // A word that counts reads of its fields: comparing it field by field reads them.
  const watched = (w: Word): Word =>
    new Proxy(w, {
      get: (target, key, receiver) => {
        reads++;
        return Reflect.get(target, key, receiver);
      },
    });
  const words = Array.from({ length: 5000 }, (_, i) => watched({ id: i + 1, text: `w${i}`, start: i, end: i + 0.5, speaker: 0, deleted: false }));
  let s: HistoryState = { ...empty, words };
  s = { ...s, ...beginGestureEdit(s)! };
  for (const end of [2500.6, 2500.7, 2500.5]) {
    const next = applyWordBounds(s.words, 2501, 2500, end, 5001)!;
    reads = 0;
    s = { ...s, ...commitEdit(s, { words: next }, "history.adjustTiming") };
    assert(reads < 30, `one word moved: that one compared, not all 5000 (${reads} field reads)`);
  }
  assert(s.words === words && endGestureEdit(s)?.changed === false, "dragged back: the array it began with, no step");
  console.log("word drag compares what moved: ok");
}

// --- one press, one step: the page and the desktop menu both see ⌘Z -----------
{
  const { samePress, SAME_PRESS_MS } = await import("../lib/editMenu");
  const key = { source: "key" as const, action: "undo" as const, at: 1000 };
  assert(samePress(key, "menu", "undo", 1000 + 40), "the menu's copy of a key press is dropped");
  assert(!samePress(key, "key", "undo", 1000 + 40), "key repeat is never dropped");
  assert(!samePress(key, "menu", "redo", 1000 + 40), "a different action isn't the same press");
  assert(!samePress(key, "menu", "undo", 1000 + SAME_PRESS_MS + 1), "a later menu click is its own");
  const menu = { source: "menu" as const, action: "redo" as const, at: 50 };
  assert(samePress(menu, "key", "redo", 60), "the page's copy after the menu acted is dropped too");
  assert(!samePress(null, "menu", "undo", 0), "nothing before: run it");
  console.log("edit menu presses: ok");
}

// --- the desktop menus' edits stand down behind a modal, as the keys do -------
{
  const { behindModal } = await import("../lib/editMenu");
  const page = (selectors: string[]) => ({ querySelector: (q: string) => (selectors.includes(q) ? ({} as Element) : null) });
  assert(behindModal(true, page([])), "the Export dialog open: nothing reaches the project behind it");
  assert(behindModal(false, page(['[aria-modal="true"]'])), "nor behind any other modal dialog");
  assert(!behindModal(false, page(['[role="dialog"]'])), "a popup panel isn't modal: the menus still edit");
  assert(!behindModal(false, page([])), "nothing open: they edit");
  assert(!behindModal(false, undefined), "no page to look in: only the Export dialog counts");
  console.log("edit menu behind a modal: ok");
}

// --- the store names what it does ---------------------------------------------
async function main() {
  const { useEditorStore, registerAutosaveScheduler } = await import("../lib/store");
  registerAutosaveScheduler(() => {});
  const store = useEditorStore;
  const words: Word[] = [0, 1, 2, 3].map((k) => ({ id: k + 1, text: `w${k}`, start: k * 2, end: k * 2 + 1.5, speaker: 0, deleted: false }));
  store.setState({ duration: 8, mediaKind: "video", status: "ready" });
  store.getState().setWords(words);
  const undoName = () => historyLabels(store.getState()).undo;

  store.getState().splitAt(3);
  assert(undoName() === "history.splitClip", `split: ${undoName()}`);
  store.getState().addPause(1.75, 1);
  assert(undoName() === "history.addPause", "add pause");
  store.getState().deleteWords([2]);
  assert(undoName() === "history.deleteWords", "delete words");
  store.getState().setWordsVolume([3], { gainDb: 0, muted: true });
  assert(undoName() === "history.mute", "mute");
  store.getState().setWordsVolume([3], { gainDb: 0, muted: false });
  assert(undoName() === "history.unmute", "unmute what was muted");
  store.getState().setWordsBleeped([4], true);
  assert(undoName() === "history.bleep", "bleep");
  store.getState().setRangeVolume({ start: 0, end: 1 }, { gainDb: 3, muted: false });
  assert(undoName() === "history.volume", "volume");
  // A range of the timeline is named as words are: taking a mute off is Unmute.
  const { baseRange } = await import("../lib/trackRange");
  const range = baseRange({ start: 4, end: 5.5 });
  assert(store.getState().setTimeRangeVolume({ gainDb: 0, muted: true }, range) && undoName() === "history.mute", "mute a range");
  assert(store.getState().setTimeRangeVolume({ gainDb: 0, muted: false }, range), "unmuted");
  assert(undoName() === "history.unmute", `unmute a range: ${undoName()}`);
  store.getState().setTimeRangeVolume({ gainDb: 4, muted: false }, range);
  assert(undoName() === "history.volume", "volume on a range");
  store.getState().renameSpeaker(0, "Ada");
  assert(undoName() === "history.renameSpeaker", "rename speaker (the speakers slice)");
  store.getState().setSelectedClipIndex(0);
  store.getState().deleteSelectedClip();
  assert(undoName() === "history.deleteClip", `a clip deleted is called that, not a range (${undoName()})`);
  store.getState().shortenPauses(0.2, 0.1);
  assert(undoName() === "history.shortenPauses", `shorten pauses (${undoName()})`);
  store.getState().undo();
  assert(historyLabels(store.getState()).redo === "history.shortenPauses", "redo names what undo took back");
  console.log("store labels: ok");

  // A copy's edge dragged past the playhead and back, through the store: the playhead ends where it was.
  store.getState().setWords(words);
  assert(store.getState().duplicateTimeRange(baseRange({ start: 2, end: 3.5 })), "copied");
  const copy = store.getState().insertions[0];
  store.getState().seekToInsertion(copy.id, 1); // second 3
  store.getState().beginGesture();
  store.getState().setCopySource(copy.id, 3.2, 3.5);
  let h = store.getState();
  assert(h.insertPlayhead?.offset === 0 && Math.abs(h.currentTime - 3.2) < 1e-9, "trimmed past it: at the edge");
  store.getState().setCopySource(copy.id, 2.5, 3.5);
  store.getState().setCopySource(copy.id, 2, 3.5);
  store.getState().endGesture();
  h = store.getState();
  assert(h.insertPlayhead?.id === copy.id && Math.abs(h.insertPlayhead.offset - 1) < 1e-9 && Math.abs(h.currentTime - 3) < 1e-9, `back on second 3 (${JSON.stringify(h.insertPlayhead)})`);
  console.log("store drag past the playhead and back: ok");

  // Edit > Undo from the menu: a text field's own history, but the transcript's text layer
  // (a textarea that takes no edits of its own) undoes the project.
  {
    const { runMenuEdit, SAME_PRESS_MS } = await import("../lib/editMenu");
    const field = (attrs: string[]) => ({ tagName: "TEXTAREA", isContentEditable: false, hasAttribute: (n: string) => attrs.includes(n) });
    const texts = { n: 0 };
    const textEdits = (): number => texts.n;
    const g = globalThis as { document?: unknown };
    const had = g.document;
    const at = (active: unknown) => (g.document = { activeElement: active, execCommand: () => void texts.n++, querySelector: () => null });
    store.getState().setWords(words);
    store.getState().deleteWords([2]);
    const steps = store.getState().past.length;
    at(field(["data-transcript-text"]));
    runMenuEdit("undo", 1_000);
    assert(store.getState().past.length === steps - 1 && textEdits() === 0, "the transcript's text layer: the project's undo");
    at(field([]));
    runMenuEdit("redo", 1_000 + SAME_PRESS_MS * 2);
    assert(store.getState().past.length === steps - 1 && textEdits() === 1, "a text field: its own");
    g.document = had;
    console.log("menu undo by focus: ok");
  }
  console.log("ALL HISTORY TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
