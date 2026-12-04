/**
 * The timeline's context menu and what it acts on: hit-testing with pauses
 * taking room on the track (components/timeline/targets.ts), which entries
 * apply to each target with their shortcuts and previews, the playhead
 * shortcuts, and carrying a choice out (components/timeline/timelineMenu.ts).
 * Run: bun tests/timeline-menu-test.ts
 */
import { trackScale } from "../components/timeline/geometry";
import { targetSpanX, timelineTargetAt, wordChipAt, type TargetScene } from "../components/timeline/targets";
import { playheadCommand, runTimelineCommand, type TimelineActions, type TimelineCommand } from "../components/timeline/timelineCommands";
import { applyVolumeChange, selectionSpans, type VolumeRegion } from "../lib/audio/regions";
import { timelineMenu, type MenuEntry, type MenuState } from "../components/timeline/timelineMenu";
import { getClipSegments, getCutRanges, getKeepRanges } from "../lib/edits";
import { editClock, trackClock } from "../lib/clocks";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { NORMAL_SPEED } from "../lib/speed";
import { baseRange } from "../lib/trackRange";
import type { Insertion, SceneBoundary, Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq<T>(a: T, b: T, msg: string) {
  assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
}

const word = (id: number, start: number, end: number, deleted = false): Word => ({
  id,
  text: `w${id}`,
  start,
  end,
  speaker: 0,
  deleted,
});
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

// 10 s of media: words every second, word 5 (4–5 s) cut, a split at 7 s, a 1 s pause at 2.5 s.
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
const sceneBoundaries: SceneBoundary[] = [{ id: 1, time: 7 }];
const cuts = getCutRanges(words, DURATION, []);
const keeps = getKeepRanges(cuts, DURATION);
const clips = getClipSegments(keeps, sceneBoundaries);
const pauses = placeInsertions([pause(1, 2.5, 1)], cuts, DURATION);
const PPS = 100;
const scale = trackScale(trackClock(pauses, DURATION), PPS);
const scene: TargetScene = { scale, words, clips, cuts, splits: sceneBoundaries };

const base: Omit<MenuState, "target"> = {
  words,
  clips,
  cuts,
  manualCuts: [],
  sceneBoundaries,
  pauses,
  regions: [],
  duration: DURATION,
  playhead: 1.5,
  insertPlayhead: null,
  range: null,
  markers: [],
  clock: trackClock(pauses, DURATION),
  edit: editClock(cuts, pauses, NORMAL_SPEED),
  editedLength: DURATION - 1 + 1,
};
const ids = (entries: MenuEntry[]) => entries.map((e) => (e.kind === "separator" ? "|" : e.kind === "item" ? e.id : e.kind));
/** Each entry's key, by id ("lengths" for a row of them; "" for none). */
const shortcuts = (entries: MenuEntry[]): Record<string, string> =>
  Object.fromEntries(
    entries.flatMap((e) => (e.kind === "item" ? [[e.id, e.shortcut ?? ""]] : e.kind === "lengths" ? [["lengths", e.shortcut ?? ""]] : []))
  );

// --- hit-testing over a track with a pause on it ---------------------------------
{
  eq(cuts, [{ start: 4, end: 5 }], "the cut");
  const inPause = timelineTargetAt(260, "track", scene);
  assert(inPause.kind === "pause" && inPause.id === 1 && Math.abs(inPause.offset - 0.1) < 1e-9, "the pause's block, in any lane, and how far in");
  eq(timelineTargetAt(300, "words", scene).kind, "pause", "its block in the word lane too");
  const clip = timelineTargetAt(150, "track", scene);
  assert(clip.kind === "clip" && clip.index === 0 && Math.abs(clip.time - 1.5) < 1e-9, "a clip before the pause");
  const later = timelineTargetAt(400, "track", scene);
  assert(later.kind === "clip" && Math.abs(later.time - 3) < 1e-9, "past the pause: 1 s earlier in the media");
  const cut = timelineTargetAt(560, "track", scene);
  assert(cut.kind === "cut" && cut.index === 0, "the cut, shifted by the pause");
  const split = timelineTargetAt(803, "track", scene);
  assert(split.kind === "split" && split.id === 1, "a split, within reach");
  assert(timelineTargetAt(803, "words", scene).kind !== "split", "splits are hit on the track lane");
  eq(wordChipAt(140, scene)?.id, 2, "a word chip");
  eq(wordChipAt(370, scene)?.id, 3, "a chip past the pause");
  const empty = timelineTargetAt(1200, "track", scene);
  assert(empty.kind === "empty", "past the end");
  eq(targetSpanX({ kind: "pause", id: 1, offset: 0 }, scene), { left: 250, width: 100 }, "a pause's span");
  eq(targetSpanX({ kind: "clip", index: 0, time: 1 }, scene), { left: 0, width: 500 }, "a clip's span (through its pause)");
}

// --- which entries apply ----------------------------------------------------------
{
  const clipMenu = timelineMenu({ ...base, target: { kind: "clip", index: 0, time: 0.5 } });
  eq(
    ids(clipMenu),
    [
      "play-around", "|",
      "split", "lengths", "add-marker", "|",
      "trim-start", "trim-end", "|",
      "duplicate", "copy-to-start", "|",
      "speed", "volume", "mute", "bleep", "|",
      "delete-clip",
    ],
    "a clip with the playhead in it (the first: nothing to move to the start)"
  );
  const around = clipMenu[0];
  eq(around.kind === "item" ? around.command : null, { type: "play", window: { from: 0, to: 2.5, loop: false, back: 0.5 } }, "play around the point pressed");
  // Pressed at 0.5, the playhead at 1.5: S, P, M and ⇧/ would act at the playhead, so they don't show;
  // the clip is selected when its menu opens, so the selection's keys do what their entries do.
  eq(
    shortcuts(clipMenu),
    { "play-around": "", split: "", lengths: "", "add-marker": "", "trim-start": "Q", "trim-end": "W", duplicate: "D", "copy-to-start": "", mute: "⇧M", bleep: "⇧B", "delete-clip": "⌫" },
    "only the keys that do the same"
  );
  const split = clipMenu[2];
  assert(split.kind === "item" && split.command.type === "split" && split.command.at === 0.2, "split at the nearer word edge");
  const del = clipMenu[clipMenu.length - 1];
  assert(del.kind === "item" && del.destructive && del.shortcut === "⌫", "delete: destructive, ⌫");
  eq(del.kind === "item" ? del.preview : null, { kind: "cut", ranges: [{ start: 0, end: 4 }] }, "delete previews the cut");
  const trim = clipMenu.find((e) => e.kind === "item" && e.id === "trim-start");
  eq(trim?.kind === "item" ? trim.command : null, { type: "trim", edge: "in", from: 0, to: 1.5 }, "trim start to the playhead");
  eq(trim?.kind === "item" ? trim.shortcut : null, "Q", "trim start: Q");

  const outside = timelineMenu({ ...base, playhead: 6, target: { kind: "clip", index: 0, time: 0.5 } });
  assert(!ids(outside).includes("trim-start"), "no trims when the playhead isn't in the clip");
  const inPause = timelineMenu({ ...base, playhead: null, target: { kind: "clip", index: 0, time: 0.5 } });
  assert(!ids(inPause).includes("trim-start"), "no trims while the playhead is in a pause");

  // At the playhead (as ⇧F10 opens it): S, P, M and ⇧/ do what the entries do.
  const atHead = timelineMenu({ ...base, playhead: 2.2, target: { kind: "clip", index: 0, time: 2.2 } });
  eq(
    [shortcuts(atHead)["play-around"], shortcuts(atHead).split, shortcuts(atHead).lengths, shortcuts(atHead)["add-marker"]],
    ["⇧/", "S", "P", "M"],
    "the playhead's keys, at the playhead"
  );
  // Inside a word, P takes the nearer edge and S splits right there: P's lengths show P, the split (at the edge) no S.
  const inWord = shortcuts(timelineMenu({ ...base, playhead: 1.2, target: { kind: "clip", index: 0, time: 1.2 } }));
  eq([inWord.split, inWord.lengths, inWord["add-marker"]], ["", "P", "M"], "P's edge, M's point, not S's");
  const wordAtEdge = shortcuts(timelineMenu({ ...base, playhead: 1.1, target: { kind: "word", wordId: 2, time: 1.2 } }));
  eq([wordAtEdge.split, wordAtEdge.lengths], ["S", "P"], "a word's edge with the playhead on it");
  const wordElsewhere = shortcuts(timelineMenu({ ...base, target: { kind: "word", wordId: 2, time: 1.2 } }));
  eq([wordElsewhere.split, wordElsewhere.lengths, wordElsewhere.mute, wordElsewhere["delete-word"]], ["", "", "⇧M", "⌫"], "a word, the playhead elsewhere");
  const splitAtHead = shortcuts(timelineMenu({ ...base, playhead: 7, target: { kind: "split", id: 1, time: 7 } }));
  const splitElsewhere = shortcuts(timelineMenu({ ...base, target: { kind: "split", id: 1, time: 7 } }));
  eq([splitAtHead.lengths, splitAtHead["play-around"], splitElsewhere.lengths, splitElsewhere["play-around"]], ["P", "⇧/", "", ""], "a split");
  eq(shortcuts(timelineMenu({ ...base, playhead: null, target: { kind: "clip", index: 0, time: 2.2 } })).lengths, "", "the playhead in a pause: P lengthens that");
  eq(shortcuts(timelineMenu({ ...base, target: { kind: "pause", id: 1, offset: 0.5 } }))["play-around"], "⇧/", "the selected pause: ⇧/ plays around it");
  // The retake review open: P and D are its keys (components/editorKeys.ts). P's lengths show none,
  // Duplicate ⇧D, which still duplicates; the rest as ever.
  const inReview = shortcuts(timelineMenu({ ...base, review: true, playhead: 2.2, target: { kind: "clip", index: 0, time: 2.2 } }));
  eq([inReview.lengths, inReview.duplicate, inReview.split, inReview["add-marker"], inReview["delete-clip"]], ["", "⇧D", "S", "M", "⌫"], "the review's keys left out");
  eq(shortcuts(atHead).duplicate, "D", "closed again: D");

  // Lengths add a pause between words, at the nearer edge.
  const lengths = clipMenu[3];
  assert(lengths.kind === "lengths", "pause lengths");
  eq(lengths.kind === "lengths" ? lengths.options.map((o) => o.command) : [], [
    { type: "add-pause", at: 0.2, seconds: 0.5 },
    { type: "add-pause", at: 0.2, seconds: 1 },
    { type: "add-pause", at: 0.2, seconds: 2 },
  ], "add-pause commands");

  const pauseMenu = timelineMenu({ ...base, target: { kind: "pause", id: 1, offset: 0.43 } });
  eq(ids(pauseMenu), ["lengths", "|", "split", "|", "play-around", "|", "delete-pause"], "a pause");
  const splitPause = pauseMenu[2];
  eq(splitPause.kind === "item" ? splitPause.command : null, { type: "split-insertion", id: 1, offset: 0.45 }, "split where pressed, on the pause grid");
  eq(shortcuts(pauseMenu).split, "", "the playhead elsewhere: no S");
  const atPauseHead = timelineMenu({ ...base, playhead: null, insertPlayhead: { id: 1, offset: 0.43 }, target: { kind: "pause", id: 1, offset: 0.43 } });
  const splitAtPauseHead = atPauseHead.find((e) => e.kind === "item" && e.id === "split");
  eq(splitAtPauseHead?.kind === "item" ? [splitAtPauseHead.command, splitAtPauseHead.shortcut] : null, [{ type: "split-insertion", id: 1, offset: 0.43 }, "S"], "opened at the playhead: split there, as S does");
  eq(ids(timelineMenu({ ...base, target: { kind: "pause", id: 1, offset: 0.05 } })).includes("split"), false, "too near its start for a half: no split");
  const aroundPause = pauseMenu[4];
  eq(aroundPause.kind === "item" ? aroundPause.command : null, { type: "play", window: { from: 0.5, to: 5.5, loop: false, back: 2.5 } }, "around the pause: 2 s either side of it");
  const lengthsOfPause = pauseMenu[0];
  eq(
    lengthsOfPause.kind === "lengths" ? lengthsOfPause.options.map((o) => [o.seconds, o.current]) : [],
    [[0.5, false], [1, true], [2, false]],
    "its own length checked"
  );

  eq(ids(timelineMenu({ ...base, target: { kind: "cut", index: 0, time: 4.5 } })), ["restore", "|", "play-around"], "a cut");
  const aroundCut = timelineMenu({ ...base, target: { kind: "cut", index: 0, time: 4.5 } })[2];
  eq(aroundCut.kind === "item" ? aroundCut.command : null, { type: "play", window: { from: 3, to: 7, loop: false, back: 5 } }, "around the cut's junction");
  eq(ids(timelineMenu({ ...base, target: { kind: "split", id: 1, time: 7 } })), ["lengths", "|", "join", "|", "play-around"], "a split");
  eq(
    ids(timelineMenu({ ...base, target: { kind: "word", wordId: 2, time: 1.2 } })),
    ["split", "lengths", "|", "volume", "mute", "bleep", "|", "delete-word"],
    "a kept word"
  );
  eq(ids(timelineMenu({ ...base, target: { kind: "word", wordId: 5, time: 4.5 } })), ["restore-word"], "a cut word");
  eq(timelineMenu({ ...base, target: { kind: "empty", time: 11 } }), [], "nothing past the end");
  eq(timelineMenu({ ...base, target: { kind: "pause", id: 99, offset: 0 } }), [], "a pause that's gone");

  // A pause sitting on a split offers the join too.
  const onSplit = placeInsertions([pause(2, 7, 1)], cuts, DURATION);
  const splitClock = { clock: trackClock(onSplit, DURATION), edit: editClock(cuts, onSplit, NORMAL_SPEED) };
  eq(
    ids(timelineMenu({ ...base, ...splitClock, pauses: onSplit, target: { kind: "pause", id: 2, offset: 0.5 } })),
    ["lengths", "|", "split", "join", "|", "play-around", "|", "delete-pause"],
    "pause on a split"
  );
}

// --- sound on a clip: stepper, mute, bleep ----------------------------------------------
{
  // The clip as a range of the track, as ⇧M finds it with the clip selected (its menu selects it).
  const range = baseRange({ start: 0, end: 4 });
  const muted = timelineMenu({
    ...base,
    regions: [{ id: 1, start: 0, end: 4, gainDb: 0, muted: true }],
    target: { kind: "clip", index: 0, time: 0.5 },
  });
  const mute = muted.find((e) => e.kind === "item" && e.id === "mute");
  assert(mute?.kind === "item" && mute.checked, "mute checked when the clip is muted");
  eq(mute.command, { type: "range-sound", range, change: { gainDb: 0, muted: false }, clip: 0 }, "unmutes (the clip stays selected)");
  const vol = timelineMenu({
    ...base,
    regions: [{ id: 1, start: 0, end: 4, gainDb: 12, muted: false }],
    target: { kind: "clip", index: 0, time: 0.5 },
  }).find((e) => e.kind === "volume");
  assert(vol?.kind === "volume" && vol.up === null && vol.down !== null, "louder disabled at the top");
  eq(vol.down, { type: "range-sound", range, change: { gainDb: 11, muted: false }, clip: 0 }, "a decibel down");

  // Steps keep the menu open, and each sets a level, not a change of one: the
  // menu is decided again after a step (Timeline's refreshMenu), so the next
  // goes on from the new level. A step from the menu as first decided would
  // set the same level again.
  type Step = Extract<TimelineCommand, { type: "range-sound" }>;
  const stepper = (regions: VolumeRegion[]) => {
    const v = timelineMenu({ ...base, regions, target: { kind: "clip", index: 0, time: 0.5 } }).find((e) => e.kind === "volume");
    assert(v?.kind === "volume" && v.down?.type === "range-sound", "a stepper");
    return v as Extract<MenuEntry, { kind: "volume" }> & { down: Step };
  };
  // The clip's media (no copies in it here).
  const press = (regions: VolumeRegion[], down: Step) => applyVolumeChange(regions, [{ start: 0, end: 4 }], down.change, 10).regions;
  const first = stepper([]);
  const once = press([], first.down);
  eq(press(once, first.down), once, "the first menu's step again: no further");
  const again = stepper(once);
  assert(again.level.gainDb === -1, "decided again: the reading shows the step");
  assert(press(once, again.down)[0].gainDb === -2, "and the next step goes on from it");
}

// --- the sound the menu's volume, Mute and Bleep change is the one ⇧M and ⇧B do ----------------------------
{
  const MUTE = { gainDb: 0, muted: true };
  const muteIn = (entries: MenuEntry[]) => {
    const m = entries.find((e) => e.kind === "item" && e.id === "mute");
    return m?.kind === "item" ? m : null;
  };
  const wordMenu = (regions: VolumeRegion[]) => timelineMenu({ ...base, regions, target: { kind: "word", wordId: 2, time: 1.2 } });
  // A word: its words, padded into the pauses either side as the transcript's volume does, not the word alone.
  eq(muteIn(wordMenu([]))?.command, { type: "words-volume", ids: [2], change: MUTE }, "a word: the words' volume");
  const asWord = selectionSpans(words, [2], DURATION).map((r, i) => ({ id: i + 1, ...r, ...MUTE }));
  assert(asWord[0].start < 1.1 && asWord[0].end > 1.9, "padded past the word");
  assert(muteIn(wordMenu(asWord))?.checked, "muted with its edges: checked");
  assert(!muteIn(wordMenu([{ id: 1, start: 1.1, end: 1.9, ...MUTE }]))?.checked, "the word alone muted: not all of it");
  // Words selected (a range marked words): their words too; a range dragged on the track: the range.
  const wordsRange = baseRange({ start: 1.1, end: 3.4 }, true);
  eq(muteIn(timelineMenu({ ...base, range: wordsRange, target: { kind: "range" } }))?.command, { type: "words-volume", ids: [2, 3], change: MUTE }, "words selected");
  const dragged = baseRange({ start: 1.1, end: 3.4 });
  eq(muteIn(timelineMenu({ ...base, range: dragged, target: { kind: "range" } }))?.command, { type: "range-sound", range: dragged, change: MUTE }, "a range");
  // A clip with a copy in it: what the copy plays is the clip's sound too (from its source, word 8).
  const withCopy = placeInsertions([pause(1, 2.5, 1), copyInsertion(3, 1, { start: 8.2, end: 9.5 })], cuts, DURATION);
  const copyIn = { pauses: withCopy, clock: trackClock(withCopy, DURATION), edit: editClock(cuts, withCopy, NORMAL_SPEED) };
  const clipMute = muteIn(
    timelineMenu({ ...base, ...copyIn, regions: [{ id: 1, start: 0, end: 4, ...MUTE }], target: { kind: "clip", index: 0, time: 0.5 } })
  );
  assert(clipMute && !clipMute.checked, "its own media muted, the copy's not: not all of it");
  eq(clipMute.command, { type: "range-sound", range: baseRange({ start: 0, end: 4 }), change: MUTE, clip: 0 }, "the clip's range, copies and all");
}

// --- the playhead shortcuts ---------------------------------------------------------------
{
  const s = { words, clips, pauses, cuts, sceneBoundaries, duration: DURATION, currentTime: 1.5, insertPlayhead: null };
  eq(playheadCommand("s", s), { type: "split", at: 1.5 }, "S at the playhead");
  // Inside a pause, the media's time is its point; inside a copy, the source second it shows: elsewhere in the edit.
  eq(playheadCommand("s", { ...s, currentTime: 2.5, insertPlayhead: { id: 1, offset: 0.3 } }), { type: "split-insertion", id: 1, offset: 0.3 }, "S in a pause: splits it there");
  eq(playheadCommand("s", { ...s, currentTime: 2.5, insertPlayhead: { id: 1, offset: 0.95 } }), null, "too near its end for a half: nothing");
  eq(playheadCommand("s", { ...s, currentTime: 4 }), null, "S on a cut's edge: nothing");
  eq(playheadCommand("s", { ...s, currentTime: 7 }), null, "S on a split: nothing");
  eq(playheadCommand("p", { ...s, currentTime: 2.2 }), { type: "add-pause", at: 2.2, seconds: 1 }, "P between words");
  eq(playheadCommand("p", { ...s, currentTime: 1.2 }), { type: "add-pause", at: 1.1, seconds: 1 }, "P inside a word: its edge");
  eq(playheadCommand("p", { ...s, insertPlayhead: { id: 1, offset: 0.3 } }), { type: "add-pause", at: 2.5, seconds: 1, into: 1 }, "P in a pause lengthens that one");
  eq(playheadCommand("q", s), { type: "trim", edge: "in", from: 0, to: 1.5 }, "Q");
  eq(playheadCommand("w", s), { type: "trim", edge: "out", from: 4, to: 1.5 }, "W");
  eq(playheadCommand("q", { ...s, currentTime: 4.5 }), null, "Q in a cut: nothing");
  eq(playheadCommand("w", { ...s, insertPlayhead: { id: 1, offset: 0.3 } }), null, "W in a pause: nothing");
}

// --- carrying a choice out ----------------------------------------------------------------------
{
  const calls: string[] = [];
  const log =
    (name: string) =>
    (...args: unknown[]) => {
      // A trailing argument left out and one passed as undefined are the same call.
      while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
      calls.push(`${name}(${args.map((a) => JSON.stringify(a)).join(",")})`);
      return true as never;
    };
  const actions = new Proxy({} as TimelineActions, { get: (_, key) => log(String(key)) });
  runTimelineCommand({ type: "delete-clip", index: 2 }, actions);
  runTimelineCommand({ type: "add-pause", at: 3, seconds: 2 }, actions);
  runTimelineCommand({ type: "add-pause", at: 3, seconds: 1, into: 5 }, actions);
  runTimelineCommand({ type: "words-volume", ids: [4], change: { gainDb: 0, muted: true, bleep: true } }, actions);
  runTimelineCommand({ type: "restore-cut", index: 0 }, actions);
  runTimelineCommand({ type: "split-insertion", id: 3, offset: 0.5 }, actions);
  runTimelineCommand({ type: "join-insertions", first: 3, second: 9 }, actions);
  eq(
    calls,
    [
      "setSelectedClipIndex(2)",
      "deleteSelectedClip()",
      "addPause(3,2)",
      "addPause(3,1,5)",
      'setWordsVolume([4],{"gainDb":0,"muted":true,"bleep":true})',
      "setSelectedCutIndex(0)",
      "restoreSelectedCut()",
      "splitInsertion(3,0.5)",
      "joinInsertions(3,9)",
    ],
    "through the store's actions"
  );
}

// --- Restore on a range: only where it brings something back ---------------------------------
{
  // Word 5 (4–5) is deleted. Words come back whole: part of it is nothing to restore (the store's
  // restoreRange is null there), all of it is.
  const part = ids(timelineMenu({ ...base, range: baseRange({ start: 4.2, end: 4.8 }), target: { kind: "range" } }));
  assert(!part.includes("restore"), `part of a deleted word: no Restore (${part.join(" ")})`);
  const whole = ids(timelineMenu({ ...base, range: baseRange({ start: 3.95, end: 5.05 }), target: { kind: "range" } }));
  assert(whole.includes("restore"), `the whole word: Restore (${whole.join(" ")})`);
  // A manual cut there comes back in part.
  const manual = ids(timelineMenu({ ...base, manualCuts: [{ id: 1, start: 4, end: 5 }], range: baseRange({ start: 4.2, end: 4.8 }), target: { kind: "range" } }));
  assert(manual.includes("restore"), `part of a manual cut: Restore (${manual.join(" ")})`);
  console.log("restore on a range: ok");
}

console.log("ALL TIMELINE MENU TESTS PASSED");
