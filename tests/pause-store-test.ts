/**
 * Pauses through the editor store (lib/store/insertionsSlice.ts): adding,
 * growing, resizing in a drag (one undo step, none for a drag that ends where
 * it started), removing, undo and redo, selection, a deleted clip taking the
 * pauses inside it, a saved project's pauses coming back, the playback
 * flags a pause relies on (lib/store/playbackSlice.ts), and the playhead
 * never left inside a pause or copy an edit, an undo or a new transcript
 * took away.
 * Run: bun tests/pause-store-test.ts
 */
import type { Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const words: Word[] = [0, 1, 2, 3, 4].map((k) => ({
  id: k + 1,
  text: `w${k}`,
  start: k * 2,
  end: k * 2 + 1.5,
  speaker: 0,
  deleted: false,
}));

async function main() {
  const { useEditorStore, registerAutosaveScheduler } = await import("../lib/store");
  const { insertionsStateFromProject } = await import("../lib/store/insertionsSlice");
  const { selectEditPlan, selectPlacedInsertions } = await import("../lib/editPlan");
  const { insertionRange } = await import("../lib/trackRange");
  const { frameSeekTime } = await import("../lib/sequencePlayback");
  let saves = 0;
  registerAutosaveScheduler(() => saves++);
  const store = useEditorStore;
  store.setState({ duration: 10, mediaKind: "video", status: "ready" });
  store.getState().setWords(words);

  // Add: one undo step, selected, saved.
  const before = saves;
  const id = store.getState().addPause(1.75, 1)!;
  let s = store.getState();
  assert(s.insertions.length === 1 && s.insertions[0].at === 1.75 && s.insertions[0].duration === 1, "added");
  assert(s.selectedInsertionId === id && s.selectedClipIndex === null, "selected, alone");
  assert(s.past.length === 1 && saves > before, "an undo step, saved");
  assert(s.past[0].insertions.length === 0, "the snapshot before it has none");

  // Adding at the same point grows that pause.
  assert(store.getState().addPause(1.7505, 0.5) === id, "same point: same pause");
  assert(store.getState().insertions[0].duration === 1.5, "grown");

  // The export sees it: split range, held, longer edit.
  const plan = selectEditPlan(store.getState());
  assert(plan.ranges.length === 2 && plan.ranges[0].end === 1.75, `split at the pause ${JSON.stringify(plan.ranges)}`);
  assert(plan.ranges[0].holdAfter?.seconds === 1.5, "held");
  assert(Math.abs(plan.editedDuration - 11.5) < 1e-9, "edit runs 1.5 s longer");

  // Undo / redo.
  store.getState().undo();
  assert(store.getState().insertions[0].duration === 1, "undo the growth");
  store.getState().undo();
  s = store.getState();
  assert(s.insertions.length === 0 && s.selectedInsertionId === null, "undo the add; selection cleared");
  store.getState().redo();
  store.getState().redo();
  assert(store.getState().insertions[0]?.duration === 1.5, "redo both");

  // Resizing in a drag is one undo step.
  const steps = store.getState().past.length;
  store.getState().beginGesture();
  for (const d of [1.6, 1.9, 2.4, 2.2]) store.getState().setPauseDuration(id, d);
  store.getState().endGesture();
  s = store.getState();
  assert(s.insertions[0].duration === 2.2 && s.past.length === steps + 1, "one step for the drag");
  // A drag that ends where it started leaves no step.
  store.getState().beginGesture();
  store.getState().setPauseDuration(id, 3);
  store.getState().setPauseDuration(id, 2.2);
  store.getState().endGesture();
  assert(store.getState().past.length === steps + 1, "a round-trip drag adds nothing");
  // Pulling one open and pushing it shut again: nothing either.
  store.getState().beginGesture();
  const opened = store.getState().addPause(5.75, 0.4)!;
  store.getState().removeInsertion(opened);
  store.getState().endGesture();
  assert(store.getState().past.length === steps + 1 && store.getState().insertions.length === 1, "opened and shut: nothing");
  // Lengths are clamped and snapped.
  store.getState().setPauseDuration(id, 0.01);
  assert(store.getState().insertions[0].duration === 0.1, "at least 0.1 s");
  store.getState().setPauseDuration(id, 1.23);
  assert(store.getState().insertions[0].duration === 1.25, "snapped");

  // Selecting something else clears the pause's selection, and the other way round.
  store.getState().selectInsertion(id);
  store.getState().setSelectedClipIndex(0);
  assert(store.getState().selectedInsertionId === null, "clip selection clears it");
  store.getState().selectInsertion(id);
  assert(store.getState().selectedClipIndex === null, "and it clears the clip");

  // Deleting a clip takes the pauses inside it; one on its edge stays at the junction.
  store.getState().addPause(4, 1); // the gap 3.5–4: at word 3's start, the edge of nothing yet
  store.getState().splitAt(3.75);
  const edge = store.getState().addPause(3.75, 0.5)!;
  const clipIdx = store.getState().selectedClipIndex;
  assert(clipIdx === null, "addPause selects the pause");
  // The clip from 3.75 to 10 holds the pause at 4 inside it; the one at 3.75 is on its edge.
  store.getState().setSelectedClipIndex(1);
  assert(store.getState().deleteSelectedClip(), "clip deleted");
  s = store.getState();
  const left = s.insertions.map((i) => i.at);
  assert(left.includes(1.75) && left.includes(3.75) && !left.includes(4), `inner pause gone, edge one kept: ${left}`);
  const placed = selectPlacedInsertions(s);
  assert(placed.find((p) => p.id === edge)?.point === 3.75, "edge pause plays after the clip before");
  store.getState().undo();
  assert(store.getState().insertions.some((i) => i.at === 4), "undo brings the inner pause back");

  // A saved project's pauses come back as saved; older saves have none.
  const restored = insertionsStateFromProject({
    insertions: [
      { id: 4, at: 2, duration: 1, fill: { kind: "pause" } },
      { id: 9, at: 1, duration: 2, fill: { kind: "pause" } },
    ],
  });
  assert(restored.insertions.length === 2 && restored.nextInsertionId === 10, "restored, next id past them");
  assert(insertionsStateFromProject({}).insertions.length === 0, "older saves: none");

  // A new transcript starts a fresh edit.
  store.getState().setWords(words);
  assert(store.getState().insertions.length === 0, "setWords clears pauses");

  // The shortcuts and the desktop's Clip menu (components/timeline/clipActions.ts).
  const { runClipAction, deleteSelection } = await import("../components/timeline/clipActions");
  store.getState().seekTo(2.4); // inside w1 (2–3.5): its nearer edge
  assert(runClipAction("add-pause", store.getState()), "P adds a pause");
  assert(store.getState().insertions[0]?.at === 2, "between words");
  assert(deleteSelection(store.getState()) && store.getState().insertions.length === 0, "⌫ deletes the selected pause");
  store.getState().seekTo(5);
  assert(runClipAction("trim-start", store.getState()), "Q trims the clip under the playhead");
  assert(store.getState().manualCuts.some((c) => c.start === 0 && c.end === 5), "start trimmed to the playhead");
  assert(!runClipAction("trim-start", store.getState()), "nothing left to trim at its new start");
  // A trim selects its clip, alone: ⌫ then takes the clip, not a pause selected before.
  const kept = store.getState().addPause(2, 0.5)!; // in the trimmed-off start, outside the clip
  store.getState().seekTo(9);
  assert(store.getState().selectedInsertionId === kept && runClipAction("trim-end", store.getState()), "W trims");
  s = store.getState();
  assert(s.selectedInsertionId === null && s.selectedClipIndex !== null, "the trimmed clip is the selection");
  assert(deleteSelection(store.getState()) && store.getState().insertions.some((i) => i.id === kept), "⌫ took the clip; the pause stays");
  assert(!runClipAction("nonsense" as never, store.getState()), "an unknown action does nothing");
  store.getState().setWords(words);

  // Playback: seeking into a pause puts the playhead at its point, the
  // element on the frame the export holds there; edited time reaches it too;
  // a seek on the recording leaves it. (The player keeps `playing` through
  // the pauses it makes itself: hooks/useSequencePlayer.ts.)
  const held = store.getState().addPause(4, 1)!;
  store.getState().seekToInsertion(held, 0.2);
  let h = store.getState();
  assert(h.insertPlayhead?.id === held && h.insertPlayhead.offset === 0.2 && h.currentTime === 4, "into the pause, at its point");
  store.getState().seekToEdited(4.5);
  h = store.getState();
  assert(h.insertPlayhead?.id === held && Math.abs(h.insertPlayhead.offset - 0.5) < 1e-9, "edited 4.5 is half way through it");
  store.getState().seekToEdited(5.5);
  h = store.getState();
  assert(h.insertPlayhead === null && Math.abs(h.currentTime - 4.5) < 1e-9, "past it, back on the recording");
  // Into a pause while playing, the element is left playing on its frame: the
  // player pauses it to hold the pause, as a pause of its own. One from the
  // store would reach the player as the viewer's, and stop playback.
  let storePauses = 0;
  const media = { paused: false, currentTime: 0, playbackRate: 1, play: async () => {}, pause: () => void storePauses++ };
  store.setState({ videoEl: media as unknown as HTMLMediaElement, playing: true });
  store.getState().seekToInsertion(held, 0.2);
  // The last frame before 4 s on the export's grid (30 fps without a frame rate read), in its middle (a seek's
  // microsecond on: lib/sequencePlayback.ts `frameSeekTime`): 119.
  assert(storePauses === 0 && Math.abs(media.currentTime - frameSeekTime(119.5 / 30)) < 1e-9, `seeking into a pause: on the frame it holds, not paused from the store (${media.currentTime})`);
  store.getState().seekToEdited(4.5);
  store.getState().playWindowed({ from: 4.5, to: 5.5, loop: false });
  h = store.getState();
  assert(storePauses === 0 && h.playing && h.playWindow?.to === 5.5, "nor by edited time, nor by a stretch starting in it");
  store.setState({ videoEl: null, playWindow: null });
  store.setState({ playing: true });
  store.getState().setPlaying(false);
  assert(!store.getState().playing, "a pause from the element stops playback");
  store.getState().seekTo(3);
  assert(store.getState().insertPlayhead === null && store.getState().currentTime === 3, "seek leaves any pause");

  // The playhead inside a pause or a copy that goes: back on the recording,
  // so the trims (which wait while it's in one) work again.
  store.getState().setWords(words);
  const gone = store.getState().addPause(4, 1)!;
  store.getState().seekToInsertion(gone, 0.6);
  assert(!runClipAction("trim-start", store.getState()), "no trim while inside a pause");
  store.getState().setPauseDuration(gone, 0.3);
  h = store.getState();
  assert(h.insertPlayhead?.id === gone && Math.abs(h.insertPlayhead.offset - 0.3) < 1e-9, "shortened: still inside it, at its end");
  store.getState().undo();
  h = store.getState();
  assert(h.insertPlayhead?.id === gone && Math.abs(h.insertPlayhead.offset - 0.6) < 1e-9, "the shortening undone: back where it was in it, as the edit had moved it");
  store.getState().undo();
  h = store.getState();
  assert(h.insertions.length === 0 && h.insertPlayhead === null && h.currentTime === 4, "undone: out of it, on its frame");
  assert(runClipAction("trim-start", store.getState()), "Q trims to the playhead again");
  store.getState().setWords(words);
  assert(store.getState().duplicateTimeRange({ from: { kind: "base", t: 2, side: "after" }, to: { kind: "base", t: 3.5, side: "before" } }), "duplicated");
  const copy = store.getState().insertions[0];
  store.getState().seekToInsertion(copy.id, 0.5);
  assert(store.getState().currentTime === 2.5, "inside the copy, on its own frame");
  assert(store.getState().deleteTimeRange(insertionRange(copy)), "the copy deleted");
  h = store.getState();
  assert(h.insertions.length === 0 && h.insertPlayhead === null && h.currentTime === copy.at, "out of it, where it was, not in its source");
  store.getState().undo();
  store.getState().seekToInsertion(copy.id, 0.5);
  store.getState().setWords(words);
  assert(store.getState().insertPlayhead === null, "a new transcript: no copy left to be inside");

  // Adding at a pause as long as a pause gets: it's selected, and there's nothing to undo.
  store.getState().setWords(words);
  const full = store.getState().addPause(4, 30)!;
  const atFull = store.getState().past.length;
  store.getState().selectInsertion(null);
  assert(store.getState().addPause(4, 1) === full && store.getState().selectedInsertionId === full, "the full pause, selected");
  assert(store.getState().past.length === atFull && store.getState().insertions[0].duration === 30, "no step for a pause that can't grow");

  // A copy re-trimmed keeps a marker inside it on the second it marks; a drag
  // that goes back puts it back, and leaves no step.
  const { baseRange } = await import("../lib/trackRange");
  store.getState().setWords(words);
  assert(store.getState().duplicateTimeRange(baseRange({ start: 2, end: 3.5 })), "copied");
  const dup = store.getState().insertions[0];
  const mark = store.getState().addMarker({ at: dup.at, insertion: dup.id, offset: 1 })!; // second 3
  const markIn = () => store.getState().markers.find((m) => m.id === mark)!;
  store.getState().setCopySource(dup.id, 2.5, 3.5);
  assert(markIn().insertion === dup.id && Math.abs(markIn().offset! - 0.5) < 1e-9, "half a second off its head: still on second 3");
  const trimmed = store.getState().past.length;
  store.getState().beginGesture();
  store.getState().setCopySource(dup.id, 3.2, 3.5);
  assert(markIn().offset === 0, "trimmed past it: at the edge");
  store.getState().setCopySource(dup.id, 2.5, 3.5);
  store.getState().endGesture();
  assert(Math.abs(markIn().offset! - 0.5) < 1e-9 && store.getState().past.length === trimmed, "dragged back: where it was, no step");
  // Deleted, the copy leaves the marker on the recording; undo puts it back inside.
  assert(store.getState().deleteTimeRange(insertionRange(store.getState().insertions[0])), "the copy deleted");
  assert(markIn().insertion === undefined && markIn().at === dup.at, "on the recording, where the copy was");
  store.getState().undo();
  assert(markIn().insertion === dup.id, "undone: inside it again");

  // The playhead in a copy whose head is re-sped goes where a marker at it goes: second 7, on the piece playing it.
  store.getState().setWords(words);
  assert(store.getState().duplicateTimeRange(baseRange({ start: 4, end: 8 })), "[4, 8) copied");
  const four = store.getState().insertions[0];
  store.getState().seekToInsertion(four.id, 3);
  const pin = store.getState().addMarker()!;
  const head = { from: { kind: "insert" as const, id: four.id, offset: 0 }, to: { kind: "insert" as const, id: four.id, offset: 2 } };
  assert(store.getState().setTimeRangeSpeed(2, head), "its first 2 s at 2×");
  h = store.getState();
  const pinned = h.markers.find((m) => m.id === pin)!;
  assert(pinned.insertion !== four.id && Math.abs(pinned.offset! - 1) < 1e-9, "the marker on the second piece, 1 s in");
  const inside = h.insertPlayhead;
  assert(inside && inside.id === pinned.insertion && Math.abs(inside.offset - 1) < 1e-9 && h.currentTime === 7, "the playhead with it, on second 7");

  // Pressing a pause's grip and letting go without moving (or dragging it back) leaves redo as it was.
  store.getState().setWords(words);
  const grip = store.getState().addPause(4, 1)!;
  store.getState().setPauseDuration(grip, 2);
  store.getState().undo();
  const redoName = () => store.getState().future[0]?.label ?? null;
  assert(redoName() === "history.pauseLength", "something to redo");
  store.getState().beginGesture();
  store.getState().endGesture();
  assert(redoName() === "history.pauseLength", "pressed and let go: redo still there");
  store.getState().beginGesture();
  store.getState().setPauseDuration(grip, 1.5);
  store.getState().setPauseDuration(grip, 1);
  store.getState().endGesture();
  assert(redoName() === "history.pauseLength", "dragged and back: redo still there");
  store.getState().redo();
  assert(store.getState().insertions[0].duration === 2, "and it redoes");

  // A pause whose anchor a cut took in holds the frame where the cut ends; split at the playhead
  // and joined back, the playhead stays on that frame, not on the anchor inside the cut.
  {
    const { runClipAction } = await import("../components/timeline/clipActions");
    const evenly: Word[] = Array.from({ length: 5 }, (_, k) => ({ id: k + 1, text: `w${k}`, start: k * 2, end: k * 2 + 1.5, speaker: 0, deleted: false }));
    store.getState().reset();
    store.setState({ duration: 10, mediaKind: "video", status: "ready" });
    store.getState().setWords(evenly);
    const held = store.getState().addPause(5.5, 1)!;
    store.getState().deleteWords([3]);
    const point = selectPlacedInsertions(store.getState()).find((p) => p.id === held)!.point;
    assert(point === 4, `the cut takes the anchor in: it holds 4 (${point})`);
    store.getState().seekToInsertion(held, 0.4);
    assert(runClipAction("split", store.getState()), "S splits the pause");
    s = store.getState();
    assert(s.insertPlayhead?.offset === 0 && s.currentTime === 4, `split: on the held frame (${s.currentTime})`);
    const [a, b] = s.insertions;
    s.joinInsertions(a.id, b.id);
    s = store.getState();
    assert(s.insertPlayhead?.id === a.id && Math.abs(s.insertPlayhead.offset - 0.4) < 1e-9 && s.currentTime === 4, `joined: still on it (${s.currentTime})`);
  }

  store.getState().reset();
  s = store.getState();
  assert(s.insertions.length === 0 && s.nextInsertionId === 1 && s.insertPlayhead === null, "reset");
  console.log("ALL PAUSE STORE TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
