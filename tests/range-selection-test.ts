/**
 * Selecting and acting on a range of the timeline without the pointer's
 * pixels: I / O / X / Shift-click / drop points (lib/rangeSelection.ts), the
 * keyboard's map (components/editorKeys.ts), the range, copy and marker
 * menus (components/timeline/timelineMenu.ts), the commands they carry out
 * (components/timeline/timelineCommands.ts), and the same keys through the
 * store (components/timeline/clipActions.ts).
 * Run: bun tests/range-selection-test.ts
 */
import { editorKeyAction, repeatsWhenHeld, type KeyPress } from "../components/editorKeys";
import { retakeKeyAction } from "../components/retakes/reviewModel";
import { runTimelineCommand, type TimelineActions } from "../components/timeline/timelineCommands";
import { rangeRate, timelineMenu, type MenuEntry, type MenuState } from "../components/timeline/timelineMenu";
import { editClock, trackClock } from "../lib/clocks";
import { getClipSegments, getCutRanges, getKeepRanges } from "../lib/edits";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { dropPoint, extendRange, markIn, markOut, movesTo, rangeAt, selectionSpan, wordsBetween } from "../lib/rangeSelection";
import { rateMap } from "../lib/speed";
import { baseRange, insertionRange, rangeParts, rangeTrack, type TrackRange } from "../lib/trackRange";
import type { Insertion, Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}
function near(a: number | undefined, b: number, msg: string) {
  assert(a !== undefined && Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`);
}

const word = (id: number, start: number, end: number, deleted = false): Word => ({ id, text: `w${id}`, start, end, speaker: 0, deleted });
// 10 s: words every second; word 5 (4–5) cut; a 1 s pause at 2.5; a copy of [1, 2] played at 8.
const DURATION = 10;
const words = [
  word(1, 0.2, 0.9),
  word(2, 1.1, 1.9),
  word(3, 2.6, 3.4),
  word(4, 3.5, 3.9),
  word(5, 4, 5, true),
  word(6, 5.2, 6.8),
  word(7, 7.1, 7.9),
  word(8, 8.2, 9.5),
];
const insertions: Insertion[] = [
  { id: 1, at: 2.5, duration: 1, fill: { kind: "pause" } },
  copyInsertion(2, 8, { start: 1, end: 2 }),
];
const cuts = getCutRanges(words, DURATION, []);
const clips = getClipSegments(getKeepRanges(cuts, DURATION), []);
const placed = placeInsertions(insertions, cuts, DURATION);
const clock = trackClock(placed, DURATION, rateMap([]));
const edit = editClock(cuts, placed, rateMap([]));
const span = (r: TrackRange | null) => (r ? rangeTrack(clock, r) : null);

// Track: [0, 2.5] media, pause 2.5–3.5, media to 9 (cut 5–6 keeps its room), copy 9–10, media 10–12.
{
  eq(cuts, [{ start: 4, end: 5 }], "the cut");
  near(clock.length, 12, "track length");
  near(clock.span(2)?.start, 9, "the copy's room");
  console.log("scene: ok");
}

// --- I, O, X -------------------------------------------------------------------------------------
{
  eq(span(markIn(clock, null, 4)), { start: 4, end: 12 }, "I with nothing selected: to the end");
  eq(span(markOut(clock, null, 4)), { start: 0, end: 4 }, "O with nothing selected: from the start");
  const r = markIn(clock, null, 4)!;
  eq(span(markOut(clock, r, 7)), { start: 4, end: 7 }, "then O: the out at the playhead");
  eq(span(markIn(clock, markOut(clock, r, 7), 8)), { start: 8, end: 12 }, "I past the out: to the end again");
  eq(span(markOut(clock, markOut(clock, r, 7), 2)), { start: 0, end: 2 }, "O before the in: from the start");
  eq(markIn(clock, null, 12), null, "I at the very end: nothing");
  eq(markOut(clock, null, 0), null, "O at the very start: nothing");
  // The first clip runs 0–4 in original time (its track span takes in the pause).
  eq(span(rangeAt(clock, clips, 1)), { start: 0, end: 5 }, "X in the first clip: the clip, through its pause");
  eq(rangeAt(clock, clips, 3), insertionRange(placed[0]), "X in a pause: the pause");
  eq(rangeAt(clock, clips, 9.5), insertionRange(placed[1]), "X in a copy: the copy");
  eq(rangeAt(clock, clips, 5.5), null, "X in a cut: nothing");
  console.log("mark: ok");
}

// --- Shift-click, dropping, words ----------------------------------------------------------------
{
  eq(span(extendRange(clock, null, 2, 6)), { start: 2, end: 6 }, "from the playhead");
  eq(span(extendRange(clock, { start: 4, end: 6 }, 0, 8)), { start: 4, end: 8 }, "past the end: the end moves");
  eq(span(extendRange(clock, { start: 4, end: 6 }, 0, 1)), { start: 1, end: 6 }, "before the start: the start moves");
  eq(span(extendRange(clock, { start: 4, end: 8 }, 0, 5)), { start: 5, end: 8 }, "inside: the nearer end");
  near(dropPoint(clock, words, cuts, 1.3), 1.1, "inside word 2 (1.1–1.9): its nearer edge");
  near(dropPoint(clock, words, cuts, 2.9), 2.5, "over the pause, nearer its start: before it");
  near(dropPoint(clock, words, cuts, 3.4), 3.5, "nearer its end: after it");
  near(dropPoint(clock, words, cuts, 5.4), 5, "in the cut, nearer its start: where it's skipped");
  near(dropPoint(clock, words, cuts, 9.8), 10, "over the copy: past it");
  assert(!movesTo({ start: 4, end: 6 }, 5) && !movesTo({ start: 4, end: 6 }, 6) && movesTo({ start: 4, end: 6 }, 7), "not into itself");
  eq(wordsBetween(words, 6, 3), [3, 4, 5, 6], "words either way round");
  const sel = selectionSpan(clock, { timeRange: null, insertionId: 2, clip: null });
  eq(sel && [sel.start, sel.end], [9, 10], "a selected copy's span");
  const clipSel = selectionSpan(clock, { timeRange: null, insertionId: null, clip: clips[1] });
  eq(clipSel?.range, baseRange(clips[1]), "a selected clip as a range");
  console.log("extend and drop: ok");
}

// --- the keyboard's map ------------------------------------------------------------------------------
{
  const press = (key: string, more: Partial<KeyPress> = {}): KeyPress => ({ key, code: more.code ?? "", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...more });
  const place = { inPopup: false, ownSpace: false, onControl: false, review: false };
  const action = (p: KeyPress, at = place) => {
    const a = editorKeyAction(p, at);
    return a?.kind === "clip" ? a.action : a?.kind ?? null;
  };
  eq(["i", "o", "x", "d", "m", "s", "p", "q", "w"].map((k) => action(press(k))), ["mark-in", "mark-out", "select-clip", "duplicate", "add-marker", "split", "add-pause", "trim-start", "trim-end"], "letters");
  eq(action(press("I", { shiftKey: true })), "mark-in", "with Shift too");
  eq([action(press("M", { shiftKey: true })), action(press("B", { shiftKey: true })), action(press("b"))], ["mute", "bleep", null], "⇧M mutes, ⇧B bleeps; B alone is nothing");
  eq([action(press("/")), action(press("?", { shiftKey: true }))], ["play-range", "play-around"], "/ and ⇧/");
  eq([action(press("Escape")), action(press("Backspace")), action(press("Delete"))], ["clear-selection", "delete", "delete"], "Esc, ⌫");
  eq(action(press("Enter")), "rename-marker", "Return names the marker");
  eq(action(press("Enter"), { ...place, onControl: true }), null, "not on a button: it presses the button");
  eq(action(press(" ", { code: "Space" })), "play", "Space");
  eq(action(press(" ", { code: "Space" }), { ...place, ownSpace: true }), null, "a panel that keeps Space");
  eq(action(press("d"), { ...place, inPopup: true }), null, "no edits from a popup");
  eq(action(press(">"), { ...place, inPopup: true }), "rate", "but its transport keys");
  eq([action(press("z", { metaKey: true })), action(press("z", { ctrlKey: true, shiftKey: true }))], ["undo", "redo"], "undo, redo");
  eq(action(press("d", { metaKey: true })), null, "⌘D is the browser's");

  // The retake review open: D and P are its, from anywhere (focus on the timeline, the transcript).
  const reviewing = { ...place, review: true };
  const review = (p: KeyPress) => retakeKeyAction(p, { target: "other", hasSelection: false, popupOpen: false });
  eq([review(press("d")), review(press("p")), review(press("P", { shiftKey: true }))], ["skip", "play-original", "play-result"], "the review's D, P, ⇧P");
  eq([action(press("d"), reviewing), action(press("p"), reviewing), action(press("P", { shiftKey: true }), reviewing)], [null, null, null], "the editor leaves them to it");
  eq(
    ["s", "i", "x", "m", "/"].map((k) => action(press(k), reviewing)),
    ["split", "mark-in", "select-clip", "add-marker", "play-range"],
    "its other keys stay the editor's"
  );
  eq([action(press(" ", { code: "Space" }), reviewing), action(press("z", { metaKey: true }), reviewing)], ["play", "undo"], "Space, ⌘Z");
  eq([action(press("M", { shiftKey: true }), reviewing), action(press("D", { shiftKey: true }), reviewing)], ["mute", "duplicate"], "⇧M; ⇧D isn't the review's");
  // ⌫, Esc and Return act on a selection first (the editor's handler only takes them when there's one), then reach the review.
  eq([action(press("Backspace"), reviewing), action(press("Escape"), reviewing), action(press("Enter"), reviewing)], ["delete", "clear-selection", "rename-marker"], "selection first");
  // No key both take whatever is selected: the editor yields every other one the review answers to.
  for (const p of ["a", "d", "j", "k", "p", "P", "ArrowLeft", "ArrowRight"].map((k) => press(k, { shiftKey: k === "P" }))) {
    const ownsIt = retakeKeyAction(p, { target: "other", hasSelection: true, popupOpen: true }) !== null;
    assert(!ownsIt || action(p, reviewing) === null, `${p.key}: the review's alone`);
  }

  // Held down, a key does its thing once; only the speed steps and undo repeat.
  const held = (p: KeyPress) => action({ ...p, repeat: true });
  eq(
    [held(press("d")), held(press("M", { shiftKey: true })), held(press("p")), held(press("Backspace")), held(press(" ", { code: "Space" })), held(press("/"))],
    ["held", "held", "held", "held", "held", "held"],
    "no stacked copies, no mute toggling on every repeat"
  );
  eq([held(press(">")), held(press("<")), held(press("z", { metaKey: true })), held(press("z", { metaKey: true, shiftKey: true }))], ["rate", "rate", "undo", "redo"], "nudges and undo repeat");
  eq(held(press("j")), null, "not the editor's: not taken");
  assert(repeatsWhenHeld({ kind: "rate", direction: 1 }) && !repeatsWhenHeld({ kind: "clip", action: "duplicate" }), "repeatsWhenHeld");
  eq(action({ ...press("d"), repeat: true }, reviewing), null, "the review's keys, held: the review's (it doesn't repeat them either)");
  console.log("keys: ok");
}

// --- the menus for a range, a copy and a marker ----------------------------------------------------------
const base: Omit<MenuState, "target"> = {
  words,
  clips,
  cuts,
  manualCuts: [],
  sceneBoundaries: [],
  pauses: placed,
  regions: [],
  duration: DURATION,
  playhead: 1.5,
  insertPlayhead: null,
  range: null,
  markers: [{ id: 7, name: "Intro", at: 1 }],
  clock,
  edit,
  editedLength: 11,
};
const ids = (entries: MenuEntry[]) => entries.map((e) => (e.kind === "separator" ? "|" : e.kind === "item" ? e.id : e.kind));
{
  // 4–7 on the track: media 3–4, the cut 4–5, media 5–6.
  const range = rangeBetweenTrack(4, 7);
  const menu = timelineMenu({ ...base, range, target: { kind: "range" } });
  eq(
    ids(menu),
    ["play-range", "play-around", "|", "lengths", "add-marker", "|", "duplicate", "move-to-start", "copy-to-start", "|", "speed", "volume", "mute", "bleep", "|", "restore", "delete-range"],
    "a range with a cut in it"
  );
  const play = menu[0];
  eq(play.kind === "item" ? play.command : null, { type: "play", window: { from: 4, to: 6, loop: true, back: 4 } }, "play range: its edited span, looped");
  const speed = menu.find((e) => e.kind === "speed");
  assert(speed?.kind === "speed" && speed.current === 1 && speed.options.find((o) => o.current)?.rate === 1, "at normal speed");
  eq(speed.options.map((o) => o.rate), [0.5, 0.75, 1, 1.25, 1.5, 2], "the presets, normal among them");
  const del = menu[menu.length - 1];
  eq(del.kind === "item" ? [del.command.type, del.shortcut, del.destructive] : null, ["range-delete", "⌫", true], "delete: ⌫");
  // Only cut: restore only, where it brings something back. Words come back whole, so part of
  // the deleted word (4.1–4.9 of 4–5) is nothing to restore; all of it is.
  eq(ids(timelineMenu({ ...base, range: rangeBetweenTrack(5.1, 5.9), target: { kind: "range" } })), ["lengths", "add-marker"], "part of a deleted word: no restore");
  eq(ids(timelineMenu({ ...base, range: rangeBetweenTrack(5, 6), target: { kind: "range" } })), ["lengths", "add-marker", "|", "restore"], "all cut: restore");
  // A copy: the range over it.
  const copyMenu = timelineMenu({ ...base, target: { kind: "copy", id: 2, offset: 0.5 } });
  eq(ids(copyMenu).slice(0, 2), ["play-range", "play-around"], "a copy plays as a range");
  assert(!ids(copyMenu).includes("restore"), "nothing cut in a copy");
  // A marker: selected as its menu opens, so Return names it, ⇧/ plays around it, ⌫ deletes it.
  const markerMenu = timelineMenu({ ...base, target: { kind: "marker", id: 7 } });
  eq(ids(markerMenu), ["rename-marker", "play-around", "|", "delete-marker"], "a marker");
  eq(markerMenu.map((e) => (e.kind === "item" ? e.shortcut : "|")), ["↵", "⇧/", "|", "⌫"], "its keys");
  // A range's marker goes at its start (media 3 here): M only when the playhead is there.
  const markerKey = (playhead: number) => {
    const entry = timelineMenu({ ...base, playhead, range, target: { kind: "range" } }).find((e) => e.kind === "item" && e.id === "add-marker");
    return entry?.kind === "item" ? (entry.shortcut ?? "") : null;
  };
  eq([markerKey(1.5), markerKey(3)], ["", "M"], "M at the range's start");
  eq(timelineMenu({ ...base, target: { kind: "marker", id: 99 } }), [], "a marker that's gone");
  eq(timelineMenu({ ...base, target: { kind: "range" } }), [], "no range selected");
  // Mixed speed reads as none.
  const fast = trackClock(placed, DURATION, rateMap([{ id: 1, start: 0, end: 1, rate: 2 }]));
  eq(rangeRate(fast, rangeParts(fast, 0, 1)), null, "half at 2×, half at 1×: mixed");
  eq(rangeRate(fast, rangeParts(fast, 0, 0.5)), 2, "all at 2×");
  console.log("menus: ok");
}

function rangeBetweenTrack(a: number, b: number): TrackRange {
  return { from: { kind: "base", t: clock.fromTrack(a).t, side: "after" }, to: { kind: "base", t: clock.fromTrack(b).t, side: "before" } };
}

// --- the commands, through the store's actions ----------------------------------------------------------------
{
  const calls: string[] = [];
  const actions = new Proxy({} as TimelineActions, {
    get: (_, key) =>
      (...args: unknown[]) => {
        calls.push(`${String(key)}(${args.map((a) => JSON.stringify(a)).join(",")})`);
        return true as never;
      },
  });
  const r = baseRange({ start: 1, end: 2 });
  runTimelineCommand({ type: "duplicate", range: r }, actions);
  runTimelineCommand({ type: "speed", range: r, rate: 1.5 }, actions);
  runTimelineCommand({ type: "range-pause", range: r, seconds: 2 }, actions);
  runTimelineCommand({ type: "add-marker", anchor: { at: 3 } }, actions);
  runTimelineCommand({ type: "rename-marker", id: 4 }, actions);
  eq(
    calls.map((c) => c.slice(0, c.indexOf("("))),
    ["duplicateTimeRange", "setTimeRangeSpeed", "addPauseAfterRange", "addMarker", "editMarkerName"],
    "each to its action"
  );
  assert(calls[1].startsWith("setTimeRangeSpeed(1.5,"), "speed first, then the range");
  console.log("commands: ok");
}

// --- the same keys through the store ----------------------------------------------------------------------
async function throughTheStore() {
  const { useEditorStore } = await import("../lib/store");
  const { runClipAction, actionRange } = await import("../components/timeline/clipActions");
  const store = useEditorStore;
  store.setState({ duration: DURATION, mediaKind: "video", status: "ready" });
  store.getState().setWords(words.map((w) => ({ ...w, deleted: false })));
  const s = () => store.getState();
  // X: the clip under the playhead (the whole recording: no cuts).
  s().seekTo(3);
  assert(runClipAction("select-clip", s()), "X");
  eq(rangeTrack(trackClock([], DURATION), s().timeRange!), { start: 0, end: 10 }, "the one clip");
  assert(s().selectedWordIds.length === 8, "the transcript selects its words");
  // I and O.
  s().seekTo(2);
  runClipAction("mark-in", s());
  s().seekTo(4);
  runClipAction("mark-out", s());
  eq(rangeTrack(trackClock([], DURATION), s().timeRange!), { start: 2, end: 4 }, "I at 2, O at 4");
  eq(s().selectedWordIds, [3, 4], "the words wholly inside");
  // D duplicates it; the copy is selected and is what D acts on next.
  assert(runClipAction("duplicate", s()), "D");
  const copy = s().insertions.find((i) => i.fill.kind === "range");
  assert(copy && copy.fill.kind === "range" && copy.fill.start === 2 && copy.fill.end === 4, "a copy of 2–4");
  eq(actionRange(s()), insertionRange(copy), "the copy, selected");
  eq(s().past[s().past.length - 1].label, "history.duplicate", "one step: Duplicate");
  // Esc lets go; with nothing selected, D takes the clip under the playhead.
  assert(runClipAction("clear-selection", s()) && s().timeRange === null, "Esc");
  assert(!runClipAction("clear-selection", s()), "Esc with nothing selected: nothing");
  // M: a marker at the playhead, selected; ⌫ deletes it before anything else.
  s().seekTo(1);
  assert(runClipAction("add-marker", s()) && s().markers.length === 1 && s().selectedMarkerId === s().markers[0].id, "M");
  assert(runClipAction("delete", s()) && s().markers.length === 0, "⌫ deletes the marker");
  // ⇧M mutes the selection, again unmutes; ⇧B bleeps it.
  s().setTimeRange(baseRange({ start: 2, end: 4 }));
  assert(runClipAction("mute", s()) && s().volumeRegions.some((r) => r.muted && !r.bleep && r.start === 2 && r.end === 4), "⇧M: muted");
  assert(runClipAction("mute", s()) && !s().volumeRegions.some((r) => r.muted), "⇧M again: back on");
  assert(runClipAction("bleep", s()) && s().volumeRegions.some((r) => r.muted && r.bleep), "⇧B: bleeped");
  eq(s().past[s().past.length - 1].label, "history.bleep", "named Bleep");
  s().setTimeRange(null);
  // Speed from the menu bar: the clip under the playhead at 2×.
  s().seekTo(6);
  assert(runClipAction("speed-2", s()), "speed 2×");
  assert(s().speedRegions.some((r) => r.rate === 2), "a 2× region");
  console.log("store: ok");
}

// --- a word clicked on the timeline; the playhead at a pause's point --------------------------------------------
async function wordsAndThePlayhead() {
  const { useEditorStore } = await import("../lib/store");
  const { actionRange, deleteSelection, playAroundWindow, runClipAction } = await import("../components/timeline/clipActions");
  const { selectTarget } = await import("../components/timeline/targetSelection");
  const { spanX, trackScale } = await import("../components/timeline/geometry");
  const { selectEditClock, selectPlacedInsertions, selectPlayheadEdited, selectPlayheadTrack, selectSequence, selectTrackClock } =
    await import("../lib/editPlan");
  const { markerEdited, markerTrack } = await import("../lib/markers");
  const { locate, spotEdited } = await import("../lib/sequencePlayback");
  const s = () => useEditorStore.getState();
  s().setWords(words.map((w) => ({ ...w, deleted: false })));

  // A chip clicked selects the word as the transcript does: its range, on its own, so the keys act on it.
  s().setSelectedClipIndex(0);
  selectTarget({ kind: "word", wordId: 3, time: 2.6 });
  eq([s().selectedClipIndex, s().selectedWordIds], [null, [3]], "the word, and no clip");
  eq(actionRange(s()), baseRange({ start: 2.6, end: 3.4 }, true), "what D, ⇧M and / act on: the word");
  assert(runClipAction("duplicate", s()), "D");
  const dup = s().insertions.find((i) => i.fill.kind === "range");
  assert(dup?.fill.kind === "range" && dup.fill.start === 2.6 && dup.fill.end === 3.4, "D copied the word, not its clip");
  // Each kind of selection lets go of the others: no clip left behind words, no words behind a clip or a cut.
  s().setSelectedWords([3]);
  s().setSelectedClipIndex(0);
  eq([s().selectedWordIds, s().timeRange], [[], null], "a clip after words: the words go");
  s().setSelectedWords([3]);
  s().setSelectedCutIndex(0);
  eq([s().selectedWordIds, s().timeRange], [[], null], "a cut after words: likewise");
  console.log("word click: ok");

  // A 1 s pause at word 3's start, the playhead put at that start (a chip pressed there): it's after the pause, for
  // all of them: where the timeline draws it (the chip's left), where Play starts, where I marks and M adds, the readout.
  s().setWords(words.map((w) => ({ ...w, deleted: false })));
  const pauseId = s().addPause(2.6, 1)!;
  s().seekTo(2.6);
  const clock = selectTrackClock(s());
  near(selectPlayheadTrack(s()), spanX(trackScale(clock, 100), 2.6, 3.4).left / 100, "drawn where word 3's chip starts");
  near(selectPlayheadTrack(s()), 3.6, "after the pause");
  const seq = selectSequence(s());
  const spot = locate(seq, s(), selectEditClock(s()));
  near(spot ? spotEdited(seq, spot) : undefined, selectPlayheadEdited(s()), "Play starts where it's drawn");
  near(selectPlayheadEdited(s()), 3.6, "the readout: after the pause");
  assert(spot && seq.pieces[spot.index].kind === "media", "Play plays the word, not the pause");
  assert(runClipAction("mark-in", s()), "I");
  near(rangeTrack(clock, s().timeRange!)?.start, 3.6, "I marks in after the pause");
  eq(actionRange(s()) === s().timeRange, true, "the range I made is what the keys act on");
  s().setTimeRange(null);
  assert(runClipAction("select-clip", s()), "X");
  eq(s().timeRange?.from.kind, "base", "X takes the clip, not the pause behind the playhead");
  s().setTimeRange(null);
  assert(runClipAction("add-marker", s()), "M");
  const marker = s().markers[0];
  near(markerTrack(marker, selectPlacedInsertions(s()), clock, selectEditClock(s())), 3.6, "M marks where the playhead shows");
  // Before the pause is inside it, at its start: drawn there, and Play plays the pause.
  s().seekToInsertion(pauseId, 0);
  near(selectPlayheadTrack(s()), 2.6, "in the pause: at its start");
  const inPause = locate(seq, s(), selectEditClock(s()));
  assert(inPause && seq.pieces[inPause.index].kind === "hold", "Play plays the pause");

  // ⇧/ plays around the selected marker (the marker's menu shows ⇧/), wherever the playhead is.
  s().seekTo(8);
  s().selectMarker(marker.id);
  const around = playAroundWindow(s());
  near(around?.back, markerEdited(marker, selectPlacedInsertions(s()), selectEditClock(s())), "around the marker");
  // The header's Delete is ⌫: the selected marker goes.
  assert(deleteSelection(s()) && s().markers.length === 0, "Delete: the marker");
  console.log("playhead side: ok");
}

// --- the keys do what the menu shows: S, ⇧M, Shift+F10's ⌫; the skips; Control-click on a Mac --------------------
async function keysAsShown() {
  const { useEditorStore } = await import("../lib/store");
  const { deleteSelection, runClipAction, skipPlayhead } = await import("../components/timeline/clipActions");
  const { keyboardTarget, selectTarget } = await import("../components/timeline/targetSelection");
  const { runTimelineCommand } = await import("../components/timeline/timelineCommands");
  const { contextClick } = await import("../components/timeline/useTimelinePointer");
  const { trackScale } = await import("../components/timeline/geometry");
  const { selectCuts, selectPlayheadEdited, selectTrackClock } = await import("../lib/editPlan");
  const { contextMenuState } = await import("../components/contextMenuState");
  type Target = Parameters<typeof selectTarget>[0];
  const s = () => useEditorStore.getState();
  const clipsNow = () => getClipSegments(getKeepRanges(selectCuts(s()), s().duration), s().sceneBoundaries);
  /** The context menu for `target`, as the timeline decides it from the store (components/contextMenuState.ts). */
  const menuFor = (target: Target) => timelineMenu(contextMenuState(s(), target));
  const item = (entries: MenuEntry[], id: string) => entries.find((e) => e.kind === "item" && e.id === id) as Extract<MenuEntry, { kind: "item" }> | undefined;
  const regions = () => s().volumeRegions.map((r) => [r.start, r.end, r.muted, !!r.bleep]);
  s().setWords(words.map((w) => ({ ...w, deleted: false })));
  useEditorStore.setState({ volumeRegions: [] });

  // S inside a copy (the media's time is the source second it shows) or a pause (its point): that one split there,
  // never the recording at its source second or point.
  s().setTimeRange(baseRange({ start: 2.6, end: 3.4 }));
  assert(runClipAction("duplicate", s()), "a copy of word 3, played after it");
  const copy = s().insertions.find((i) => i.fill.kind === "range")!;
  s().seekToInsertion(copy.id, 0.4);
  near(s().currentTime, 3, "inside the copy: its source second");
  assert(runClipAction("split", s()) && s().sceneBoundaries.length === 0, "S in a copy: the copy split, nothing at its source");
  const halves = s().insertions.flatMap((i) => (i.fill.kind === "range" ? [i.fill] : []));
  assert(halves.length === 2 && Math.abs(halves[0].end - 3) < 1e-9 && Math.abs(halves[1].start - 3) < 1e-9, "into halves either side of second 3");
  s().undo();
  const pauseId = s().addPause(5.1, 1)!;
  s().seekToInsertion(pauseId, 0.5);
  assert(runClipAction("split", s()) && s().sceneBoundaries.length === 0 && s().insertions.length === 3, "S in a pause: the pause split, nothing at its point");
  s().undo();
  s().seekTo(1.5);
  assert(runClipAction("split", s()) && s().sceneBoundaries.some((b) => Math.abs(b.time - 1.5) < 1e-9), "S on the recording: there");

  // Back / Forward 5 s from inside the copy: through the edit, from where the playhead is in it.
  s().seekToInsertion(copy.id, 0.4);
  const inCopy = selectPlayheadEdited(s());
  skipPlayhead(s(), 5);
  near(selectPlayheadEdited(s()), inCopy + 5, "5 s on in the edit");
  skipPlayhead(s(), -5);
  near(selectPlayheadEdited(s()), inCopy, "and 5 s back: in the copy again");
  eq(s().insertPlayhead?.id, copy.id, "at the same spot in it");
  skipPlayhead(s(), -60);
  near(selectPlayheadEdited(s()), 0, "no further back than the start");

  // Shift+F10 with nothing selected: the menu's on what's at the playhead, selected (as a right-click selects), so ⌫ does
  // what its entry shows ⌫ for: the pause the playhead is in; the clip under it.
  s().setTimeRange(null);
  const scene = () => ({ scale: trackScale(selectTrackClock(s()), 100), words: s().words, clips: clipsNow(), cuts: selectCuts(s()), splits: [] });
  s().seekToInsertion(pauseId, 0.5);
  const onPause = keyboardTarget(s(), scene());
  eq(onPause, { kind: "pause", id: pauseId, offset: 0.5 }, "the pause the playhead is in, where it is in it");
  eq(item(menuFor(onPause), "delete-pause")?.shortcut, "⌫", "its menu shows ⌫ on Delete Pause");
  selectTarget(onPause);
  assert(deleteSelection(s()) && !s().insertions.some((i) => i.id === pauseId), "⌫: the pause goes");
  s().seekTo(6);
  const onClip = keyboardTarget(s(), scene());
  assert(onClip.kind === "clip", "the clip under the playhead");
  selectTarget(onClip);
  const clipCount = clipsNow().length;
  assert(deleteSelection(s()) && clipsNow().length === clipCount - 1, "⌫: the clip goes, as Delete Clip shows");
  s().undo();

  // A word muted from its menu, then ⇧M: back on in full, the edges the menu muted with it; and the other way round.
  const word4: Target = { kind: "word", wordId: 4, time: 3.6 };
  selectTarget(word4);
  const mute = item(menuFor(word4), "mute")!;
  eq(mute.shortcut, "⇧M", "Mute shows ⇧M");
  runTimelineCommand(mute.command, s());
  assert(regions().length > 0, "muted from the menu");
  assert(runClipAction("mute", s()) && !s().volumeRegions.some((r) => r.muted), "⇧M: back on, no slivers either side");
  assert(runClipAction("mute", s()) && item(menuFor(word4), "mute")?.checked, "⇧M, then the menu: muted, all of it");
  runTimelineCommand(item(menuFor(word4), "mute")!.command, s());
  eq(regions().filter((r) => r[2]), [], "and the menu brings it all back");

  // A clip with a copy in it (word 8, played between words 1 and 2 in the clip up to the split at 1.5): the menu's
  // Mute and ⇧M both take the copy's source too.
  const id = s().nextInsertionId;
  useEditorStore.setState({ volumeRegions: [], insertions: [...s().insertions, copyInsertion(id, 1, { start: 8.2, end: 9.5 })], nextInsertionId: id + 1 });
  const clip: Target = { kind: "clip", index: 0, time: 0.5 };
  selectTarget(clip);
  runTimelineCommand(item(menuFor(clip), "mute")!.command, s());
  const viaMenu = regions();
  eq(viaMenu, [[0, 1.5, true, false], [8.2, 9.5, true, false]], "the clip and the copy's source (word 8) muted");
  eq(s().selectedClipIndex, 0, "the clip still selected");
  s().seekTo(6);
  assert(runClipAction("mute", s()) && !s().volumeRegions.some((r) => r.muted), "⇧M: back on, copy's source and all");
  eq(s().selectedClipIndex, 0, "and still selected");
  assert(runClipAction("mute", s()), "⇧M again");
  eq(regions(), viaMenu, "⇧M: the same as the menu's Mute");

  // On a Mac, Control-click is the context click: the press itself doesn't seek or select.
  assert(contextClick({ button: 0, ctrlKey: true }, true), "Control-click on a Mac: a context click");
  assert(!contextClick({ button: 0, ctrlKey: true }, false), "elsewhere: a click");
  assert(!contextClick({ button: 0, ctrlKey: false }, true) && contextClick({ button: 2, ctrlKey: false }, false), "the buttons");
  console.log("keys as shown: ok");
}

void throughTheStore()
  .then(wordsAndThePlayhead)
  .then(keysAsShown)
  .then(() => console.log("ALL RANGE SELECTION TESTS PASSED"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
