/**
 * The desktop app's menu (electron/menu.ts), drawn for macOS, Linux and
 * Windows against fakes for the main process and for what the page in the
 * window it acts on says (`PageMenuState`, components/desktopMenuState.ts):
 * - Edit › Undo / Redo: the editor's history in its body, named after the
 *   step and off with none to take (or behind a modal dialog, which the page
 *   folds in); the built-in roles while a text field has the keys (in the
 *   page, in DevTools, in one of the app's Save or Open panels:
 *   tests/electron-panels-test.ts tells when one has them); off and plainly
 *   named with no page to act on (an alert of the app's in front, every
 *   window minimized or closed, the About panel in front: Electron draws the
 *   roles on even there);
 * - Clip: each item on exactly as the page says its click would act, every
 *   item off with no page; Speed's radio items tick the page's speed, none
 *   when it's mixed, and a click leaves the tick to the page;
 * - the keys Clip shows, each the key that does exactly that in the editor
 *   (components/editorKeys.ts via components/menuShortcuts.ts): drawn but
 *   not registered on Linux and Windows; on macOS real key equivalents, and
 *   only while the editor's body has the keys. A bare key pressed then is
 *   acted on once at most, by the page (which takes it), and never by the
 *   menu: not while typing, not where the page leaves the key alone (a
 *   modal dialog, a popup, the retake review's D and P), not held down;
 * - what a page says, checked at the IPC boundary; which commands may open
 *   a window to run in.
 * Run: bun tests/electron-menu-test.ts
 */
import type { MenuItemConstructorOptions } from "electron";
import { clipMenuKeys, CLIP_MENU_ITEMS } from "../components/clipMenuState";
import { editorKeyAction, type KeyPlace, type KeyPress } from "../components/editorKeys";
import { clipShortcutGlyphs, clipShortcuts, glyphKeyName, MENU_KEYS, shortcutGlyph } from "../components/menuShortcuts";
import { SHORTCUTS } from "../components/timeline/timelineMenu";
import {
  buildAppMenu,
  CLIP_MENU_ACTIONS,
  opensWindow,
  parseClipShortcuts,
  parsePageMenuState,
  shownShortcut,
  type ClipMenuAction,
  type MenuCommand,
  type PageMenuState,
  drawnPage,
  ELSEWHERE_PAGE,
  withKeysWhere,
} from "../electron/menu";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}

const PLATFORMS: NodeJS.Platform[] = ["darwin", "linux", "win32"];

let installed: MenuItemConstructorOptions[] = [];
let installs = 0;
const sent: MenuCommand[] = [];
const state = { platform: "linux" as NodeJS.Platform, saved: false, page: null as PageMenuState | null };
buildAppMenu({
  install: (template) => {
    installed = template;
    installs++;
  },
  appName: "Rescript",
  get platform() {
    return state.platform;
  },
  dispatch: (command) => sent.push(command),
  newWindow: () => {},
  canExportProject: () => state.saved,
  page: () => state.page,
});

/** The editor's body has the keys, nothing to undo, nothing to act on: change what a case needs. */
const PAGE: PageMenuState = { focus: "editor", undo: null, redo: null, clip: [], speed: null, keys: {} };

/** Redraw the menu for the main process as it now stands, as ./appMenu.ts does on each change. */
function rebuild(next: Partial<typeof state>): void {
  Object.assign(state, next);
  buildAppMenu();
}

/** The items of top-level menu `menu` (English labels, the default), submenus' items included. */
function items(menu: string): MenuItemConstructorOptions[] {
  const top = installed.find((m) => m.label === menu);
  const flat = (list: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    list.flatMap((i) => (Array.isArray(i.submenu) ? [i, ...flat(i.submenu)] : [i]));
  return flat((top?.submenu as MenuItemConstructorOptions[] | undefined) ?? []);
}

/** The item called `label` in the top-level menu `menu`. */
function item(menu: string, label: string): MenuItemConstructorOptions {
  const found = items(menu).find((i) => i.label === label);
  assert(found, `no ${menu} › ${label}`);
  return found;
}

const click = (entry: MenuItemConstructorOptions) => (entry.click as unknown as () => void)();

/** Clip's items that do something (not the Speed submenu, which holds them). */
const clipItems = () => items("Clip").filter((i) => i.click);

/** What a Clip item does: the action its click sends. */
function actionOf(entry: MenuItemConstructorOptions): ClipMenuAction {
  click(entry);
  const command = sent.at(-1);
  assert(command?.type === "clip", `${entry.label} sends a clip action`);
  return command.action;
}

/** The key press an accelerator names, on a US layout, worked out apart from the menu's own table. */
function pressOf(accelerator: string): KeyPress {
  const parts = accelerator.split("+");
  const name = parts.at(-1)!;
  const shiftKey = parts.includes("Shift");
  const press = { shiftKey, ctrlKey: parts.includes("CmdOrCtrl"), metaKey: false, altKey: false };
  if (name === "Backspace" || name === "Delete") return { ...press, key: name, code: name };
  if (name === "/") return { ...press, key: shiftKey ? "?" : "/", code: "Slash" };
  // macOS's key equivalent for ⇧/ is the character it types (electron/menu.ts MAC_KEY_EQUIVALENTS).
  if (name === "?") return { ...press, key: "?", code: "Slash", shiftKey: true };
  if (/^[0-9]$/.test(name)) return { ...press, key: name, code: `Digit${name}` };
  assert(/^[A-Z]$/.test(name), `a key the test knows: ${accelerator}`);
  return { ...press, key: shiftKey ? name : name.toLowerCase(), code: `Key${name}` };
}

const BODY: KeyPlace = { inPopup: false, ownSpace: false, onControl: false, review: false };

/** Every key a US keyboard types or names, bare and with Shift: what any shortcut could be on. */
const EVERY_KEY: KeyPress[] = (() => {
  const named = ["Backspace", "Delete", "Enter", "Escape", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Insert"];
  const keys: KeyPress[] = [];
  const add = (key: string, code: string, shiftKey: boolean) => keys.push({ key, code, shiftKey, metaKey: false, ctrlKey: false, altKey: false });
  for (let c = 0x21; c < 0x7f; c++) {
    const ch = String.fromCharCode(c);
    add(ch, /[a-z]/i.test(ch) ? `Key${ch.toUpperCase()}` : "Other", false);
    add(ch, /[a-z]/i.test(ch) ? `Key${ch.toUpperCase()}` : "Other", true);
  }
  for (const name of [...named, ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`)]) {
    add(name, name, false);
    add(name, name, true);
  }
  add(" ", "Space", false);
  return keys;
})();

/** The keys a page reports for its editor, as main.ts takes them in. */
const reported = (review: boolean) => parseClipShortcuts(clipMenuKeys(review))!;

// --- the page's actions and the menu's are the same list -------------------------------------
{
  eq([...CLIP_MENU_ITEMS].sort(), [...CLIP_MENU_ACTIONS].sort(), "the page reports exactly the menu's items");
  rebuild({ platform: "linux", page: { ...PAGE, clip: [...CLIP_MENU_ACTIONS] } });
  eq(clipItems().map(actionOf).sort(), [...CLIP_MENU_ACTIONS].sort(), "each item sends its own action, every action has an item");
  console.log("clip actions: ok");
}

// --- Edit › Undo / Redo -----------------------------------------------------------------------
for (const platform of PLATFORMS) {
  // No page to act on: no window focused, the last one closed (macOS keeps the menu bar), or a
  // page that hasn't said yet. Off, plainly named: macOS 27 leaves the built-in roles on there.
  rebuild({ platform, page: null });
  for (const [label, accelerator] of [["Undo", "CmdOrCtrl+Z"], ["Redo", "Shift+CmdOrCtrl+Z"]] as const) {
    const entry = item("Edit", label);
    assert(entry.role === undefined && entry.enabled === false && entry.accelerator === accelerator, `${platform}, no page: ${label} off`);
  }
  // The app has the keys elsewhere (a Save or Open panel's field, its DevTools in their own window): the roles act there.
  rebuild({ platform, page: ELSEWHERE_PAGE });
  assert(item("Edit", "Undo").role === "undo" && item("Edit", "Redo").role === "redo", `${platform}, a sheet or DevTools: the roles`);
  // A text field has the keys: its own undo, as the roles do it.
  rebuild({ page: { ...PAGE, focus: "typing", undo: "Add Pause", redo: "Split Clip" } });
  assert(item("Edit", "Undo").role === "undo" && item("Edit", "Redo").role === "redo", `${platform}, typing: the roles, plainly named`);
  // The editor's body, nothing to undo or redo: the editor's, off, plainly named.
  rebuild({ page: { ...PAGE } });
  for (const [label, accelerator] of [["Undo", "CmdOrCtrl+Z"], ["Redo", "Shift+CmdOrCtrl+Z"]] as const) {
    const entry = item("Edit", label);
    assert(entry.role === undefined && entry.enabled === false && entry.accelerator === accelerator, `${platform}, empty history: ${label} off`);
  }
  // Steps to take: on, named after them, sent to the page.
  rebuild({ page: { ...PAGE, undo: "Add Pause", redo: null } });
  assert(item("Edit", "Undo Add Pause").enabled === true && item("Edit", "Redo").enabled === false, `${platform}: undo named and on, redo off`);
  click(item("Edit", "Undo Add Pause"));
  eq(sent.at(-1), { type: "edit", action: "undo" }, "sent to the page");
  // Focus in a popup or a menu: still the editor's history (⌘Z there undoes it).
  rebuild({ page: { ...PAGE, focus: "other", undo: null, redo: "Split Clip" } });
  assert(item("Edit", "Undo").enabled === false && item("Edit", "Redo Split Clip").enabled === true, `${platform}, elsewhere: the editor's`);
}
// A stale menu's click (or its accelerator) has nothing to act on without a window.
assert(!opensWindow({ type: "edit", action: "undo" }) && !opensWindow({ type: "edit", action: "redo" }), "no window opened for it");
console.log("edit menu: ok");

// --- Clip: each item on exactly when the page says its click would act -------------------------
for (const platform of PLATFORMS) {
  rebuild({ platform, saved: false, page: null });
  assert(clipItems().every((i) => i.enabled === false), `${platform}, no page: every Clip item off`);
  assert(item("Clip", "Speed").enabled === false, "and Speed");

  // Nothing selected, the playhead inside a clip: everything but what needs a selection.
  const atPlayhead: ClipMenuAction[] = ["split", "add-pause", "add-marker", "trim-start", "trim-end", "mark-in", "mark-out", "select-clip", "duplicate", "copy-to-start", "play-range", "play-around", "speed-0.5", "speed-0.75", "speed-1.25", "speed-1.5", "speed-2"];
  rebuild({ page: { ...PAGE, clip: atPlayhead, speed: 1 } });
  for (const entry of clipItems()) {
    const action = actionOf(entry);
    assert(entry.enabled === atPlayhead.includes(action), `${platform}: ${entry.label} ${atPlayhead.includes(action) ? "on" : "off"}`);
  }
  assert(item("Clip", "Delete Selection").enabled === false, "nothing selected: Delete Selection off");
  assert(item("Clip", "Move to Start").enabled === false, "already at the start: Move to Start off");
  assert(item("File", "Export Project…").enabled === false, "Export Project still needs it saved");
  rebuild({ saved: true });
  assert(item("File", "Export Project…").enabled === true, "saved: on");

  // Speed: radio items, the page's speed ticked; at 1× that one's off, as setting it changes nothing.
  const speedItems = () => (item("Clip", "Speed").submenu as MenuItemConstructorOptions[]);
  assert(speedItems().every((i) => i.type === "radio"), "radio items");
  eq(speedItems().filter((i) => i.checked).map((i) => i.label), ["1×"], "1× ticked");
  assert(item("Clip", "1×").enabled === false && item("Clip", "2×").enabled === true && item("Clip", "Speed").enabled === true, "the others on");
  rebuild({ page: { ...PAGE, clip: ["speed-0.5", "speed-0.75", "speed-1", "speed-1.25", "speed-1.5", "speed-2"], speed: null } });
  eq(speedItems().filter((i) => i.checked).map((i) => i.label), [], "mixed speeds: none ticked");
  assert(speedItems().every((i) => i.enabled === true), "every speed changes something");
  rebuild({ page: { ...PAGE, clip: ["speed-0.5", "speed-0.75", "speed-1", "speed-1.25", "speed-2"], speed: 1.5 } });
  eq(speedItems().filter((i) => i.checked).map((i) => i.label), ["1.5×"], "1.5× ticked");
  // A click sends the speed and leaves the tick to the page: Electron ticks a clicked radio item
  // in place, and the page may not have changed (redrawn from what it said).
  const before = installs;
  click(item("Clip", "2×"));
  eq(sent.at(-1), { type: "clip", action: "speed-2" }, "sent");
  assert(installs === before + 1, "redrawn");
  eq(speedItems().filter((i) => i.checked).map((i) => i.label), ["1.5×"], "still the page's tick until it says otherwise");

  // Behind a modal dialog, or with no project ready, the page says nothing would act.
  rebuild({ page: { ...PAGE, focus: "other", clip: [] } });
  assert(clipItems().every((i) => i.enabled === false) && item("Clip", "Speed").enabled === false, `${platform}: all off`);
  assert(!opensWindow({ type: "clip", action: "split" }), "and never opens a window for it");
}
console.log("clip menu: ok");

// --- the keys Clip shows: exactly what they do in the editor ----------------------------------
for (const platform of PLATFORMS) {
  const mac = platform === "darwin";
  rebuild({ platform, page: { ...PAGE, clip: [...CLIP_MENU_ACTIONS], keys: {} } });
  assert(clipItems().every((i) => i.accelerator === undefined), `${platform}: before the page reports its keys, none`);

  rebuild({ page: { ...PAGE, clip: [...CLIP_MENU_ACTIONS], keys: reported(false) } });
  const shown: Partial<Record<ClipMenuAction, string>> = {};
  for (const entry of clipItems()) {
    const action = actionOf(entry);
    if (entry.accelerator === undefined) {
      assert(entry.registerAccelerator === undefined, `${entry.label}: no key, nothing to register`);
      // No key does it, or the menu would be hiding a shortcut.
      for (const press of EVERY_KEY) {
        const does = editorKeyAction(press, BODY);
        assert(!(does?.kind === "clip" && does.action === action), `${press.key} does ${action}, but ${entry.label} shows no key`);
      }
      continue;
    }
    const accelerator = String(entry.accelerator);
    // Linux and Windows draw it and leave the key to the page; macOS makes it the key equivalent.
    assert(entry.registerAccelerator === (mac ? undefined : false), `${platform}, ${entry.label}: ${accelerator} ${mac ? "a key equivalent" : "drawn, not registered"}`);
    eq(editorKeyAction(pressOf(accelerator), BODY), { kind: "clip", action }, `${entry.label}: ${accelerator} does exactly that`);
    shown[action] = accelerator;
  }
  eq(
    shown,
    { split: "S", "add-pause": "P", "add-marker": "M", "mark-in": "I", "mark-out": "O", "select-clip": "X", "trim-start": "Q", "trim-end": "W", duplicate: "D", "play-range": "/", "play-around": mac ? "?" : "Shift+/", delete: "Backspace" },
    `${platform}: the keys Clip shows`
  );

  // The retake review has D and P (⇧P too): Add Pause shows none, Duplicate ⇧D, which still duplicates.
  rebuild({ page: { ...PAGE, clip: [...CLIP_MENU_ACTIONS], keys: reported(true) } });
  const review: KeyPlace = { ...BODY, review: true };
  assert(item("Clip", "Add Pause at Playhead").accelerator === undefined, "the review's P: Add Pause shows no key");
  eq(item("Clip", "Duplicate").accelerator, "Shift+D", "Duplicate shows ⇧D");
  eq(editorKeyAction(pressOf("Shift+D"), review), { kind: "clip", action: "duplicate" }, "⇧D duplicates with the review open");
  eq([editorKeyAction(pressOf("D"), review), editorKeyAction(pressOf("P"), review), editorKeyAction(pressOf("Shift+P"), review)], [null, null, null], "D, P, ⇧P are the review's");

  // Anywhere but the editor's body: macOS shows none (they'd capture typing), the others still draw them.
  for (const focus of ["typing", "other"] as const) {
    rebuild({ page: { ...PAGE, focus, clip: [...CLIP_MENU_ACTIONS], keys: reported(false) } });
    const keyed = clipItems().filter((i) => i.accelerator !== undefined).length;
    assert(mac ? keyed === 0 : keyed === 12, `${platform}, ${focus}: ${keyed} keys shown`);
  }
  rebuild({ page: null });
  assert(clipItems().every((i) => i.accelerator === undefined), `${platform}: no page, no keys`);
}
console.log("clip keys: ok");

// --- macOS: a bare key acts once at most, and never through the menu --------------------------
{
  /**
   * One key press on macOS, as electron_api_web_contents_mac.mm has it: the page first; a key it
   * leaves alone (no preventDefault) goes on to the menu bar's key equivalents, where an item
   * that's on acts and one that's off takes the key and does nothing. `pageActs`: the page's
   * own handling of it. Returns who acted on it.
   */
  const press = (key: KeyPress, pageActs: boolean): { page: boolean; menu: ClipMenuAction | null } => {
    if (pageActs) return { page: true, menu: null };
    const match = clipItems().find((i) => {
      if (i.accelerator === undefined) return false;
      const p = pressOf(String(i.accelerator));
      return p.key === key.key && p.shiftKey === key.shiftKey;
    });
    return { page: false, menu: match && match.enabled ? actionOf(match) : null };
  };
  const subsets: ClipMenuAction[][] = [[], [...CLIP_MENU_ACTIONS], ["split", "add-marker", "play-around"], ["delete", "duplicate", "trim-start"]];
  let presses = 0;
  for (const focus of ["editor", "typing", "other"] as const) {
    for (const review of [false, true]) {
      for (const clip of subsets) {
        rebuild({ platform: "darwin", page: { ...PAGE, focus, clip, keys: reported(review) } });
        for (const key of EVERY_KEY) {
          for (const repeat of [false, true]) {
            // The page's side (hooks/useEditorShortcuts.ts): only in its editor's body, a clip key
            // that applies (the page's `clip` is what its click and its key would do), or any repeat
            // of one of its keys (`held`, taken). In a field, a popup or a modal it leaves the key.
            const does = focus === "editor" ? editorKeyAction({ ...key, repeat }, { ...BODY, review }) : null;
            const pageActs = does?.kind === "held" || (does?.kind === "clip" && (clip as string[]).includes(does.action));
            const who = press(key, pageActs);
            presses++;
            assert(who.menu === null, `${focus}${review ? ", review" : ""}, ${key.shiftKey ? "⇧" : ""}${key.key}${repeat ? " held" : ""}: the menu acted (${who.menu}) where the page ${pageActs ? "already had" : "leaves the key"}`);
          }
        }
      }
    }
  }
  console.log(`bare keys on macOS, ${presses} presses: ok`);
}

// --- Edit's keys: Undo and Redo show the keys that undo and redo, and keep them registered ----
{
  rebuild({ platform: "linux", page: { ...PAGE, undo: "Add Pause", redo: "Split Clip" } });
  for (const [label, kind] of [["Undo Add Pause", "undo"], ["Redo Split Clip", "redo"]] as const) {
    const entry = item("Edit", label);
    assert(entry.registerAccelerator === undefined, `${label} stays registered`);
    eq(editorKeyAction(pressOf(String(entry.accelerator)), BODY), { kind }, `${label}: ${String(entry.accelerator)} does it`);
  }
  console.log("edit keys: ok");
}

// --- the same keys as the timeline's context menu draws them -------------------------------------
{
  eq(["S", "/", "Shift+/", "Shift+D", "Backspace", "Delete"].map(shortcutGlyph), ["S", "/", "⇧/", "⇧D", "⌫", "⌦"], "glyphs");
  eq(["S", "/", "⇧/", "⇧D", "⇧M", "⌫", "⌦", "↵"].map(glyphKeyName), ["S", "/", "Shift+?", "Shift+D", "Shift+M", "Backspace", "Delete", "Enter"], "aria-keyshortcuts names");
  // Out of the review: what the context menu draws today, key for key.
  const glyphs = clipShortcutGlyphs(false);
  eq(
    [glyphs.split, glyphs["add-pause"], glyphs["trim-start"], glyphs["trim-end"], glyphs.delete, glyphs.duplicate, glyphs["add-marker"], glyphs["play-range"], glyphs["play-around"], glyphs.mute, glyphs.bleep],
    [SHORTCUTS.split, SHORTCUTS.pause, SHORTCUTS.trimStart, SHORTCUTS.trimEnd, SHORTCUTS.delete, SHORTCUTS.duplicate, SHORTCUTS.marker, SHORTCUTS.playRange, SHORTCUTS.playAround, SHORTCUTS.mute, SHORTCUTS.bleep],
    "the context menu's glyphs"
  );
  // In it: P is the review's, D too, and ⇧D still duplicates.
  const review = clipShortcutGlyphs(true);
  eq([review["add-pause"], review.duplicate, review.split], [undefined, "⇧D", "S"], "the review's keys left out");
  console.log("context menu glyphs: ok");
}

// --- how a key is shown, per platform ----------------------------------------------------------
{
  for (const live of [true, false]) {
    eq(shownShortcut("S", "linux", live), { accelerator: "S", registerAccelerator: false }, "Linux: drawn, not registered");
    eq(shownShortcut("Shift+/", "win32", live), { accelerator: "Shift+/", registerAccelerator: false }, "Windows: the same");
    eq(shownShortcut(undefined, "linux", live), {}, "no key, nothing shown");
    eq(shownShortcut(undefined, "darwin", live), {}, "no key, nothing shown");
  }
  eq(shownShortcut("S", "darwin", true), { accelerator: "S" }, "macOS, the editor's body has the keys: a key equivalent");
  eq(shownShortcut("S", "darwin", false), {}, "macOS, anywhere else: none");
  // AppKit drops "/" + ⇧ when the menu first shows (macOS 27, Electron 45.5): "?" shows and fires on ⇧/ alone.
  eq(shownShortcut("Shift+/", "darwin", true), { accelerator: "?" }, "macOS: ⇧/ as ?");
  eq(shownShortcut("/", "darwin", true), { accelerator: "/" }, "macOS: / as itself");
  console.log("shown keys: ok");
}

// --- what a page says, checked at the IPC boundary ---------------------------------------------
{
  // Every key the page can name passes: the boundary and the page agree.
  for (const [accelerator] of MENU_KEYS) eq(parseClipShortcuts({ split: accelerator }), { split: accelerator }, `${accelerator} accepted`);
  const all = clipShortcuts(false);
  const parsed = parseClipShortcuts(all)!;
  assert(all.mute === "Shift+M" && !("mute" in parsed) && !("bleep" in parsed), "actions the menu doesn't have are dropped");
  eq(Object.keys(parsed).filter((a) => !CLIP_MENU_ACTIONS.includes(a as ClipMenuAction)), [], "only the menu's actions");
  for (const bad of ["CmdOrCtrl+Q", "Alt+F4", "Shift+Backspace", "s", "S\n", "", "Ctrl+S", "F5", "Escape", 5, null]) {
    eq(parseClipShortcuts({ split: bad, delete: "Backspace" }), { delete: "Backspace" }, `${JSON.stringify(bad)} refused`);
  }
  eq(parseClipShortcuts({ reload: "R" }), {}, "an action the menu doesn't have");
  for (const notAMap of [null, undefined, "S", 1, ["S"]]) assert(parseClipShortcuts(notAMap) === null, `${JSON.stringify(notAMap)}: not a map`);

  const good = { focus: "editor", undo: "Add Pause", redo: null, clip: ["split", "delete"], speed: 1.25, keys: { split: "S" } };
  eq(parsePageMenuState(good), good, "a state as the page sends it");
  assert(parsePageMenuState(null) === null, "null: forget it");
  eq(parsePageMenuState({ ...good, undo: "Add\nPause\u0007", redo: "  " }), { ...good, undo: "Add Pause", redo: null }, "names: one line, no control characters, blank is none");
  assert(parsePageMenuState({ ...good, undo: "x".repeat(500) })?.undo?.length === 80, "names capped");
  eq(parsePageMenuState({ ...good, clip: ["split", "reload", 3, "delete", "split"] })?.clip, ["split", "delete"], "Clip's actions only, each once, in the menu's order");
  eq(parsePageMenuState({ ...good, keys: { split: "CmdOrCtrl+Q", delete: "Backspace" } })?.keys, { delete: "Backspace" }, "keys checked as above");
  for (const [what, bad] of [
    ["a focus it doesn't know", { ...good, focus: "menu" }],
    ["a name that isn't text", { ...good, undo: 1 }],
    ["Clip not a list", { ...good, clip: "split" }],
    ["keys not a map", { ...good, keys: ["S"] }],
    ["a speed of nothing", { ...good, speed: 0 }],
    ["a speed past what plays", { ...good, speed: 1000 }],
    ["a speed that isn't one", { ...good, speed: "1" }],
    ["no speed at all", { ...good, speed: undefined }],
    ["not a map", "editor"],
    ["a list", [good]],
  ] as const) {
    assert(parsePageMenuState(bad) === undefined, `${what}: ignored`);
  }
  // The keys as they are: docked DevTools have them (typing, its own undo), or the page hasn't.
  const at = (focused: boolean, devtools: boolean) => ({ isFocused: () => focused, isDevToolsFocused: () => devtools });
  const live = good as PageMenuState;
  for (const platform of PLATFORMS) {
    eq(withKeysWhere(live, at(true, false), platform), live, `${platform}: the page has the keys: as it said`);
    eq(withKeysWhere(live, at(false, true), platform).focus, "typing", `${platform}: its DevTools have them: typing, so no Clip key is live and the undo is theirs`);
    eq(withKeysWhere({ ...live, focus: "typing" }, at(false, false), platform).focus, "typing", `${platform}: typing stays typing`);
    eq(withKeysWhere(live, at(false, true), platform).undo, "Add Pause", `${platform}: the rest as it said`);
  }
  // Neither has them: on macOS something else in the window (a sheet is the panels' to say, below), so the roles act
  // there; on Linux and Windows the window's own menu bar (Alt), where Edit › Undo has to stay the editor's.
  eq(withKeysWhere(live, at(false, false), "darwin").focus, "typing", "macOS, neither: typing");
  eq(withKeysWhere(live, at(false, false), "linux"), live, "Linux, the menu bar has them: as the page said");
  eq(withKeysWhere(live, at(false, false), "win32"), live, "Windows: the same");
  // Who the menu is drawn for: one of the app's Save or Open panels or alerts (electron/panels.ts tells) before any page;
  // then the page in the window it's drawn for; with no window, the app's DevTools, or nothing of the app's (every
  // window closed or minimized, the About panel in front).
  const shown = { page: live, contents: at(true, false) };
  const noDevTools = () => false;
  const devTools = () => true;
  for (const platform of PLATFORMS) {
    eq(drawnPage(shown, null, platform, noDevTools), live, `${platform}: the page, as it said`);
    eq(drawnPage(shown, "panel", platform, noDevTools), ELSEWHERE_PAGE, `${platform}: a panel in front of it: the roles`);
    eq(drawnPage(shown, "alert", platform, noDevTools), null, `${platform}: an alert in front of it: Undo, Redo and Clip off`);
    eq(drawnPage({ page: null, contents: at(true, false) }, null, platform, devTools), null, `${platform}: a page that hasn't said: none`);
  }
  eq(drawnPage(null, "panel", "darwin", noDevTools), ELSEWHERE_PAGE, "no window focused, a Save or Open panel has the keys: the roles");
  eq(drawnPage(null, null, "darwin", devTools), ELSEWHERE_PAGE, "only DevTools: the roles");
  eq(drawnPage(null, "panel", "darwin", devTools), ELSEWHERE_PAGE, "a panel and DevTools: the roles");
  eq(drawnPage(null, "alert", "darwin", devTools), null, "an alert has them, not DevTools: off");
  eq(drawnPage(null, null, "darwin", noDevTools), null, "no window left, all minimized or the About panel: Undo and Redo off");
  console.log("page states at the IPC boundary: ok");
}

// --- which commands open a window when none is open ---------------------------------------------
{
  const opening: MenuCommand[] = [
    { type: "open-file" },
    { type: "open-project", id: "p1" },
    { type: "import-project" },
    { type: "show-projects" },
    { type: "delete-all-projects" },
  ];
  for (const command of opening) assert(opensWindow(command), `File's ${command.type} opens one`);
  const onOpen: MenuCommand[] = [{ type: "export-project" }, { type: "close-project" }];
  for (const command of onOpen) assert(!opensWindow(command), `${command.type} acts on an open project: dropped`);
  console.log("commands and windows: ok");
}

console.log("ALL ELECTRON MENU TESTS PASSED");
