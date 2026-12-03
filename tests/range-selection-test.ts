/**
 * Selecting and acting on a range of the timeline without the pointer's
 * pixels: I / O / X / Shift-click / drop points (lib/rangeSelection.ts), the
 * keyboard's map (components/editorKeys.ts), the range, copy and marker
 * menus (components/timeline/timelineMenu.ts), the commands they carry out
 * (components/timeline/timelineCommands.ts), and the same keys through the
 * store (components/timeline/clipActions.ts).
 * Run: bun tests/range-selection-test.ts
 */
import { editorKeyAction, type KeyPress } from "../components/editorKeys";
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
  const place = { inPopup: false, ownSpace: false, onControl: false };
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
  console.log("keys: ok");
}

// --- the menus for a range, a copy and a marker ----------------------------------------------------------
const base: Omit<MenuState, "target"> = {
  words,
  clips,
  cuts,
  sceneBoundaries: [],
  pauses: placed,
  regions: [],
  duration: DURATION,
  playhead: 1.5,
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
  // Only cut: restore only.
  eq(ids(timelineMenu({ ...base, range: rangeBetweenTrack(5.1, 5.9), target: { kind: "range" } })), ["lengths", "add-marker", "|", "restore"], "all cut: restore");
  // A copy: the range over it.
  const copyMenu = timelineMenu({ ...base, target: { kind: "copy", id: 2, offset: 0.5 } });
  eq(ids(copyMenu).slice(0, 2), ["play-range", "play-around"], "a copy plays as a range");
  assert(!ids(copyMenu).includes("restore"), "nothing cut in a copy");
  // A marker.
  eq(ids(timelineMenu({ ...base, target: { kind: "marker", id: 7 } })), ["rename-marker", "play-around", "|", "delete-marker"], "a marker");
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

void throughTheStore()
  .then(() => console.log("ALL RANGE SELECTION TESTS PASSED"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
