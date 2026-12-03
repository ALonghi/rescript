/**
 * Named undo (lib/store/history.ts): every step carries what it's called,
 * undo and redo carry it across, a drag's step is named by its first edit,
 * an outer `labelled` wins over the edits inside it, and the store's actions
 * name their steps as the undo button, its tooltip and the desktop Edit menu
 * show them. Every edit, undo and redo also keeps the playhead out of a pause
 * or copy that's gone, and within one that got shorter; every edit keeps the
 * markers out of one that's gone too. An edit that changes nothing is no
 * step, and a drag back where it began ends on the arrays it began with.
 * Run: bun tests/history-test.ts
 */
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
  assert(s.insertPlayhead?.id === 1 && s.insertPlayhead.offset === 0.5, "undo the shortening: still in the pause");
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
  console.log("ALL HISTORY TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
