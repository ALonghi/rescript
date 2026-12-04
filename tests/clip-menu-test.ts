/**
 * What a page tells the desktop menus (components/desktopMenuState.ts),
 * through the real editor store:
 * - each Clip item is on exactly when its click would act: the menu's
 *   command runs `runClipAction` (components/timeline/clipActions.ts), and
 *   for every item, in editor states from nothing selected to a cut, a copy,
 *   a split pause, mixed speeds and the review open, the page's answer is
 *   what running it says, nothing changes where it's off, and an edit that's
 *   on changes the project (a play plays);
 * - working that out changes nothing in the store;
 * - Speed ticks what the timeline's context menu ticks for the same range;
 * - where the keys go (lib/keyboard.ts `editorKeyPlace`, the editor's own
 *   rule): a text field, the editor's body, a popup or a menu, a modal
 *   dialog; nothing to undo and no Clip item behind a modal; the keys Clip
 *   shows, the retake review's D and P left out.
 * Run: bun tests/clip-menu-test.ts
 */
import type { Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}

const words: Word[] = Array.from({ length: 10 }, (_, k) => ({
  id: k + 1,
  text: `w${k}`,
  start: k * 2,
  end: k * 2 + 1.5,
  speaker: 0,
  deleted: false,
}));

/** A stand-in for a DOM element, as lib/keyboard.ts reads one: in a menu, a popup panel, on a control. */
function element(opts: { tag?: string; type?: string; editable?: boolean; popup?: "menu" | "dialog"; ownSpace?: boolean; control?: boolean; attrs?: string[] } = {}) {
  const popup = opts.popup
    ? { getAttribute: (name: string) => (name === "role" ? opts.popup : null), hasAttribute: (name: string) => name === "data-own-space" && !!opts.ownSpace }
    : null;
  return {
    tagName: opts.tag ?? "DIV",
    type: opts.type ?? "",
    isContentEditable: !!opts.editable,
    hasAttribute: (name: string) => (opts.attrs ?? []).includes(name),
    closest: (selector: string) => (selector.includes("role=\"menu\"") ? popup : selector.startsWith("button") && opts.control ? {} : null),
  } as unknown as EventTarget;
}

async function main() {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));

  const { useEditorStore, registerAutosaveScheduler } = await import("../lib/store");
  const { clipMenuActs, clipMenuState, clipMenuKeys, CLIP_MENU_ITEMS, runClipMenuAction } = await import("../components/clipMenuState");
  const { menuFocus, pageMenuState } = await import("../components/desktopMenuState");
  const { actionRange, runClipAction } = await import("../components/timeline/clipActions");
  const { timelineMenu } = await import("../components/timeline/timelineMenu");
  const { contextMenuState } = await import("../components/contextMenuState");
  const { editorKeyPlace, modalOpen } = await import("../lib/keyboard");
  const { baseRange, insertionRange } = await import("../lib/trackRange");
  registerAutosaveScheduler(() => {});
  const store = useEditorStore;
  type State = ReturnType<typeof store.getState>;

  /** A fresh project: ten words, two seconds apart, on twenty seconds of media; nothing selected. */
  const fresh = () => {
    store.getState().reset();
    store.setState({ duration: 20, mediaKind: "video", status: "ready" });
    store.getState().setWords(words);
  };
  const s = () => store.getState();
  const lastInsertion = () => s().insertions[s().insertions.length - 1].id;

  const scenarios: Array<[name: string, build: () => void]> = [
    ["nothing selected, the playhead in a word", () => s().seekTo(3.2)],
    ["nothing selected, the playhead between words", () => s().seekTo(5.75)],
    ["the playhead at the start", () => s().seekTo(0)],
    ["the playhead at the end", () => s().seekTo(20)],
    ["the playhead on a split", () => {
      s().splitAt(8);
      s().seekTo(8);
    }],
    ["a clip selected", () => {
      s().splitAt(8);
      s().seekTo(12);
      s().setSelectedClipIndex(1);
    }],
    ["a range selected", () => {
      s().seekTo(6);
      s().setTimeRange(baseRange({ start: 4, end: 9.5 }));
    }],
    ["words selected", () => {
      s().seekTo(1);
      s().setSelectedWords([3, 4]);
    }],
    ["a cut selected", () => {
      s().deleteWords([4]);
      s().setSelectedCutIndex(0);
    }],
    ["the playhead in a cut", () => {
      s().deleteWords([4]);
      s().seekTo(6.7);
    }],
    ["a cut range selected, all of it cut", () => {
      s().deleteWords([4]);
      s().setTimeRange(baseRange({ start: 6.3, end: 7.2 }));
    }],
    ["a pause selected", () => {
      s().seekTo(3.2);
      s().addPause(5.75, 1);
    }],
    ["the playhead in a pause", () => {
      const id = s().addPause(5.75, 1)!;
      s().selectInsertion(null);
      s().seekToInsertion(id, 0.5);
    }],
    ["a range of only a pause", () => {
      const id = s().addPause(5.75, 1)!;
      s().setTimeRange(insertionRange(s().insertions.find((i) => i.id === id)!));
    }],
    ["the playhead in a split pause", () => {
      const id = s().addPause(5.75, 2)!;
      s().splitInsertion(id, 1);
      s().selectInsertion(null);
      s().seekToInsertion(lastInsertion(), 0.4);
    }],
    ["a copy selected", () => {
      s().duplicateTimeRange(baseRange({ start: 2, end: 3.5 }));
    }],
    ["the playhead in a copy", () => {
      s().duplicateTimeRange(baseRange({ start: 2, end: 3.5 }));
      s().setTimeRange(null);
      s().seekToInsertion(lastInsertion(), 0.4);
    }],
    ["a marker selected", () => {
      s().seekTo(3.2);
      s().addMarker();
    }],
    ["a range at 1.5×", () => {
      s().setTimeRangeSpeed(1.5, baseRange({ start: 0, end: 7.5 }));
      s().seekTo(3.2);
    }],
    ["a range of mixed speeds", () => {
      s().setTimeRangeSpeed(1.5, baseRange({ start: 0, end: 3.5 }));
      s().setTimeRange(baseRange({ start: 2, end: 7.5 }));
    }],
    ["nothing selected, the clip under the playhead at 2×", () => {
      s().setTimeRangeSpeed(2, baseRange({ start: 0, end: 20 }));
      s().setTimeRange(null);
      s().seekTo(3.2);
    }],
    ["the retake review open", () => {
      s().seekTo(3.2);
      store.setState({ retakeReview: { open: true, activeId: null } });
    }],
    ["transcribing", () => {
      s().seekTo(3.2);
      store.setState({ status: "transcribing" });
    }],
  ];

  /** What the action's key would say, `runClipAction` on a copy of the store's state (nothing changes). */
  const runClipActionDry = (action: (typeof CLIP_MENU_ITEMS)[number]) => {
    const keep = s();
    const said = runClipAction(action, { ...keep, playWindowed: () => {} });
    store.setState(keep, true);
    return said;
  };
  /** What a click can change, by value. */
  const looks = (x: State) =>
    JSON.stringify([
      x.words, x.manualCuts, x.sceneBoundaries, x.insertions, x.speedRegions, x.volumeRegions, x.markers,
      x.timeRange, x.selectedWordIds, x.selectedClipIndex, x.selectedCutIndex, x.selectedInsertionId, x.selectedMarkerId,
    ]);
  /** The items that, on, have to change the project (or play); the others select, which may be what's selected already. */
  const EDITS = new Set(["split", "trim-start", "trim-end", "duplicate", "move-to-start", "copy-to-start", "delete", "speed-0.5", "speed-0.75", "speed-1", "speed-1.25", "speed-1.5", "speed-2"]);
  const PLAYS = new Set(["play-range", "play-around"]);

  let checks = 0;
  const seen = new Map<string, number>();
  for (const [name, build] of scenarios) {
    fresh();
    build();
    const before = s();
    const menu = clipMenuState(before);
    assert(s() === before, `${name}: working it out changes nothing`);
    for (const action of CLIP_MENU_ITEMS) {
      // What its key would say, then the click, as the menu's command runs it
      // (hooks/useDesktopMenu.ts), playing into a counter.
      const keyActs = runClipActionDry(action);
      let plays = 0;
      const said = runClipMenuAction(action, { ...s(), playWindowed: () => void plays++ });
      const changed = looks(s()) !== looks(before);
      const on = menu.enabled.includes(action);
      assert(on === clipMenuActs(action, before), `${name}: ${action}: the menu and its click ask the same`);
      if (!on) assert(!changed && plays === 0 && !said, `${name}: ${action} is off, yet its click ${plays ? "plays" : "changed something"}`);
      // Off: its key, if it has one, does nothing either, and isn't taken.
      if (!on && clipMenuKeys(before.retakeReview.open)[action]) assert(!keyActs, `${name}: ${action} is off, yet its key says it acted`);
      // On: its key acts too, and is taken (hooks/useEditorShortcuts.ts), so a menu key equivalent never sees it.
      if (on) assert(said && keyActs, `${name}: ${action} is on, so its key acts too`);
      if (on && EDITS.has(action)) assert(changed && s().past.length === before.past.length + 1, `${name}: ${action} is on, so its click is an edit`);
      if (on && PLAYS.has(action)) assert(plays === 1, `${name}: ${action} is on, so its click plays`);
      if (on && !EDITS.has(action) && !PLAYS.has(action)) assert(changed || said, `${name}: ${action} is on, so its click selects or adds`);
      if (on) seen.set(action, (seen.get(action) ?? 0) + 1);
      store.setState(before, true);
      checks++;
    }

    // Speed ticks what the context menu ticks for the same range.
    const range = actionRange(before);
    const speedEntry = range && timelineMenu(contextMenuState(before, { kind: "range" }, range)).find((e) => e.kind === "speed");
    const speeds = menu.enabled.filter((a) => a.startsWith("speed-"));
    if (speeds.length > 0 && speedEntry?.kind === "speed") {
      eq(menu.speed, speedEntry.current, `${name}: the context menu's tick`);
    } else {
      assert(menu.speed === null, `${name}: no speed to change, no tick`);
    }
  }
  // Every item was on somewhere and off somewhere, or the cases prove little.
  for (const action of CLIP_MENU_ITEMS) {
    const on = seen.get(action) ?? 0;
    assert(on > 0 && on < scenarios.length, `${action}: on in ${on} of ${scenarios.length} cases`);
  }
  console.log(`clip items, ${checks} clicks against the menu's answer: ok`);

  // The cases the reports came from.
  {
    fresh();
    s().seekTo(3.2);
    let menu = clipMenuState(s());
    assert(!menu.enabled.includes("delete"), "nothing selected: Delete Selection off");
    assert(["split", "trim-start", "trim-end", "add-pause", "add-marker", "duplicate", "play-around"].every((a) => menu.enabled.includes(a as never)), "the clip under the playhead: its items on");
    eq(menu.speed, 1, "it plays at 1×");
    assert(!menu.enabled.includes("speed-1") && menu.enabled.includes("speed-2"), "1× changes nothing; 2× does");
    s().setTimeRangeSpeed(1.5, baseRange({ start: 0, end: 3.5 }));
    s().setTimeRange(baseRange({ start: 2, end: 7.5 }));
    menu = clipMenuState(s());
    assert(menu.speed === null && ["speed-0.5", "speed-0.75", "speed-1", "speed-1.25", "speed-1.5", "speed-2"].every((a) => menu.enabled.includes(a as never)), "mixed: no tick, every speed on");
    assert(menu.enabled.includes("delete"), "a range selected: Delete Selection on");
    // The toolbar's Delete and Restore follow the same answer (selectionDeleteKind).
    const { selectionDeleteKind } = await import("../components/timeline/clipActions");
    eq(selectionDeleteKind(s()), "delete", "a range with media in it: Delete");
    s().deleteTimeRange();
    s().setTimeRange(baseRange({ start: 2, end: 7.5 }));
    eq(selectionDeleteKind(s()), "restore", "the same range, all cut now: Restore");
    useEditorStore.setState({ timeRange: null, selectedWordIds: [] });
    eq(selectionDeleteKind(s()), null, "nothing selected: neither");
    // The toolbar's answer (TimelineEditButtons' deleteAction) follows every selection and edit change, and
    // costs next to nothing as the playhead moves (every frame while playing).
    const { deleteAction } = await import("../components/timeline/TimelineEditButtons");
    eq(deleteAction(s()), null, "toolbar: nothing selected");
    s().setTimeRange(baseRange({ start: 8, end: 9.5 }));
    eq(deleteAction(s()), "delete", "toolbar: a range selected");
    s().deleteTimeRange();
    s().setTimeRange(baseRange({ start: 8, end: 9.5 }));
    eq(deleteAction(s()), "restore", "toolbar: the range cut");
    s().undo();
    s().setTimeRange(baseRange({ start: 8, end: 9.5 }));
    eq(deleteAction(s()), "delete", "toolbar: the cut undone");
    const t0 = performance.now();
    for (let i = 0; i < 300; i++) {
      useEditorStore.setState({ currentTime: 8.1 + i * 0.004 });
      deleteAction(s());
    }
    const perFrame = (performance.now() - t0) / 300;
    assert(perFrame < 0.5, `toolbar: ${perFrame.toFixed(3)} ms per playhead move`);
    useEditorStore.setState({ timeRange: null });
    console.log("reported cases: ok");
  }

  // Where the keys go: the editor's own rule (lib/keyboard.ts), which the menu reads too.
  {
    const body = element();
    eq(editorKeyPlace(body, false), { inPopup: false, ownSpace: false, onControl: false }, "the editor's body");
    eq(editorKeyPlace(element({ control: true }), false), { inPopup: false, ownSpace: false, onControl: true }, "a button in it");
    eq(editorKeyPlace(element({ popup: "dialog", ownSpace: true }), false), { inPopup: true, ownSpace: true, onControl: false }, "a popup panel");
    assert(editorKeyPlace(element({ popup: "menu" }), false) === null, "a menu keeps its keys");
    assert(editorKeyPlace(element({ tag: "INPUT", type: "text" }), false) === null, "a text field keeps them");
    assert(editorKeyPlace(element({ editable: true }), false) === null, "so does an editable");
    assert(editorKeyPlace(body, true) === null, "a modal dialog open: none reach the editor, focus on the body or not");
    assert(editorKeyPlace(null, false) !== null, "nothing focused: the body");
    assert(editorKeyPlace(element({ tag: "INPUT", type: "file" }), false) !== null, "a file input isn't typing");
    const page = (selectors: string[]) => ({ querySelector: (q: string) => (selectors.includes(q) ? ({} as Element) : null) });
    assert(modalOpen(page(['[aria-modal="true"]'])) && !modalOpen(page(['[role="dialog"]'])) && !modalOpen(undefined), "a modal is aria-modal");

    eq(menuFocus(body, true, false), "editor", "ready, the body has them");
    eq(menuFocus(body, false, false), "other", "nothing to edit: not the editor's");
    eq(menuFocus(element({ tag: "TEXTAREA" }), true, false), "typing", "a text field");
    eq(menuFocus(element({ tag: "INPUT", type: "text" }), true, true), "typing", "a text field in a modal dialog");
    eq(menuFocus(element({ popup: "dialog" }), true, false), "other", "a popup panel: transport keys only");
    eq(menuFocus(element({ popup: "menu" }), true, false), "other", "a menu");
    eq(menuFocus(body, true, true), "other", "a modal dialog has them");
    // The transcript's text layer is a textarea whose undo is the project's: Edit's named steps, no Clip keys.
    eq(menuFocus(element({ tag: "TEXTAREA", attrs: ["data-transcript-text"] }), true, false), "other", "the transcript's text layer");
    console.log("where the keys go: ok");
  }

  // The whole report.
  {
    fresh();
    s().seekTo(3.2);
    s().splitAt(3.2);
    const name = (label: string) => `[${label}]`;
    let report = pageMenuState(s(), { active: element(), modal: false, name });
    eq([report.focus, report.undo, report.redo], ["editor", "[history.splitClip]", null], "the editor's body, a split to undo");
    eq(report.clip, clipMenuState(s()).enabled, "Clip's items as worked out");
    eq(report.keys, clipMenuKeys(false), "and their keys");
    s().undo();
    report = pageMenuState(s(), { active: element(), modal: false, name });
    eq([report.undo, report.redo], [null, "[history.splitClip]"], "undone: redo it");
    report = pageMenuState(s(), { active: element({ tag: "INPUT", type: "search" }), modal: false, name });
    eq(report.focus, "typing", "typing");
    report = pageMenuState(s(), { active: element(), modal: true, name });
    eq([report.focus, report.undo, report.redo, report.clip, report.speed], ["other", null, null, [], null], "behind a modal: nothing for the editor");
    store.setState({ retakeReview: { open: true, activeId: null } });
    report = pageMenuState(s(), { active: element(), modal: false, name });
    assert(report.keys["add-pause"] === undefined && report.keys.duplicate === "Shift+D", "the review has D and P");
    store.setState({ status: "idle" });
    report = pageMenuState(s(), { active: element(), modal: false, name });
    eq([report.focus, report.clip], ["other", []], "no project ready");
    console.log("the page's report: ok");
  }

  console.warn = warn;
  eq(warnings, [], "no Clip item left undecided");
  console.log("ALL CLIP MENU TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
