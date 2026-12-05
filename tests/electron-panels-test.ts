/**
 * Which of the desktop app's panels and alerts has the keys
 * (electron/panels.ts), and Edit › Undo / Redo and Clip as the menu draws
 * them then (electron/menu.ts), against fakes that behave as AppKit and
 * Electron 45 do on macOS:
 * - every Save and Open panel for a window is a sheet on it, whoever shows
 *   it (the shell's Save panel, a download's, an <input type="file">'s);
 *   AppKit begins a sheet inside the call that shows it, shows one per
 *   window at a time (the next waits for it to end, and is attached by the
 *   time the call that ended it is over) and tells the window of each
 *   (`sheet-begin`, `sheet-end`); `isEnabled()` says whether one is attached;
 * - the sheet on the main window has the keys (Electron's `focus` and
 *   `blur` follow the main window), never one on a window in the Dock;
 * - alerts (the page's alert() and confirm(), the shell's message boxes)
 *   are sheets too, with nothing to undo; a free-standing one is modal
 *   inside the call;
 * - a window that closes takes its sheets with it.
 * And on Linux and Windows, which show no sheets, the menu is redrawn as
 * the shell's Save panel opens and closes, and alerts are shown at once.
 * Run: bun tests/electron-panels-test.ts
 */
import { EventEmitter } from "node:events";
import type {
  MenuItemConstructorOptions,
  MessageBoxOptions,
  MessageBoxReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";
import { buildAppMenu, drawnPage, type PageMenuState } from "../electron/menu";
import { watchPanels, type PanelDialogs } from "../electron/panels";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}
// A dialog that never comes would leave a step waiting forever: fail instead.
const watchdog = setTimeout(() => {
  console.error("electron-panels-test: a step waited for a dialog that never came");
  process.exit(1);
}, 20_000);

/** A dialog waiting for its answer. */
interface Pending {
  answer: (value: unknown) => void;
}

/** A window as Electron and AppKit have it: one sheet attached at a time, the ones asked for after it waiting. */
class Win extends EventEmitter {
  /** Sheets asked for: the first is attached, the rest wait. */
  sheets: Pending[] = [];
  /** What its page last told the menus. */
  page: PageMenuState | null = null;
  /** It can be seen: not in the Dock, hidden or not shown yet. */
  onScreen = true;
  constructor(readonly name: string) {
    super();
  }
}

/** A page in a window (Electron's WebContents). */
class Page extends EventEmitter {
  /** Electron shows the page no dialogs (turned off for it, or the user stopped them). */
  dialogsOff = false;
  /** Its dialogs up now (Electron's own bookkeeping, for `-cancel-dialogs`). */
  open = new Set<Pending>();
  constructor(readonly win: Win | null) {
    super();
  }
}

const app = new EventEmitter();
let redraws = 0;

/**
 * When AppKit tells a window of a sheet that has to wait for another: as it
 * begins (false), or already as it's asked for (true). Either way, inside
 * the call that shows the sheet when none is attached.
 */
let toldWhenAsked = false;

/** AppKit: begin a sheet on `win` inside this call, or once the one attached there ends. */
function beginSheet(win: Win, sheet: Pending): void {
  win.sheets.push(sheet);
  if (win.sheets.length === 1 || toldWhenAsked) win.emit("sheet-begin");
}

/** The sheet attached to `win` ends (answered, or ended as its window closes): the next one waiting begins. */
function endSheet(win: Win, value: unknown): void {
  const sheet = win.sheets.shift();
  assert(sheet, `${win.name} has a sheet up`);
  win.emit("sheet-end");
  if (win.sheets.length > 0 && !toldWhenAsked) win.emit("sheet-begin");
  sheet.answer(value);
}

/** macOS shows a window's dialogs as sheets; Linux and Windows as windows of their own. */
let sheetsOnWindows = true;
/** Dialogs up as windows of their own: free-standing ones, and every one on Linux and Windows. */
const ownWindows: Pending[] = [];

/** What the dialog API does with a dialog for `win`, or for no window. */
function show(win: Win | null): Promise<unknown> {
  return new Promise((answer) => {
    if (win && sheetsOnWindows) beginSheet(win, { answer });
    else ownWindows.push({ answer });
  });
}

/** What runs inside a free-standing message box on macOS (modal inside the call) until it's answered: the answer. */
let insideModal: () => number = () => 0;
/** Message boxes asked of the dialog API: the window, or null for a free-standing one. */
const boxesAsked: (Win | null)[] = [];

/** Electron's `dialog`, over AppKit as above. */
const dialog: PanelDialogs<Win> = {
  showSaveDialog(a: Win | SaveDialogOptions) {
    return show(a instanceof Win ? a : null) as Promise<SaveDialogReturnValue>;
  },
  showMessageBox(a: Win | MessageBoxOptions) {
    const win = a instanceof Win ? a : null;
    boxesAsked.push(win);
    if (win || !sheetsOnWindows) return show(win) as Promise<MessageBoxReturnValue>;
    return Promise.resolve({ response: insideModal(), checkboxChecked: false });
  },
};

/** What runs once the native call running now is over (`setImmediate`). */
const afterCall: (() => void)[] = [];
/** Let the native call running now finish, and what waits for that run. */
function callOver(): void {
  while (afterCall.length > 0) afterCall.shift()!();
}
/** Let the call that showed something finish: its microtasks run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const panels = watchPanels<Win, Page>({
  app,
  dialog,
  windowOf: (page) => page.win,
  sheetAttached: (win) => sheetsOnWindows && win.sheets.length > 0,
  onScreen: (win) => win.onScreen,
  onChange: () => redraws++,
  redrawNow: () => buildAppMenu(),
  later: (fn) => afterCall.push(fn),
});

/** A window as Electron makes it, with its page. */
function newWindow(name: string): { win: Win; page: Page } {
  const win = new Win(name);
  app.emit("browser-window-created", {}, win);
  return { win, page: newPage(win) };
}

/** A page as Electron makes it, with its own `-run-dialog` and `-cancel-dialogs` listeners. */
function newPage(win: Win | null): Page {
  const page = new Page(win);
  // Added as the page is made (before web-contents-created): alert() and confirm() become a message
  // box on the page's window (free-standing without one), unless Electron shows the page none.
  page.on("-run-dialog", (_info: unknown, callback: (ok?: unknown) => void) => {
    if (page.dialogsOff) return callback();
    const box = win ? dialog.showMessageBox(win, { message: "" }) : dialog.showMessageBox({ message: "" });
    const up = win?.sheets.at(-1);
    if (up) page.open.add(up);
    void box.then((value) => {
      if (up) page.open.delete(up);
      callback(value);
    });
  });
  // Navigating, or the renderer going: Electron closes the page's dialogs (the attached one ends).
  page.on("-cancel-dialogs", () => {
    for (const up of page.open) if (win && win.sheets[0] === up) endSheet(win, { response: 1 });
  });
  app.emit("web-contents-created", {}, page);
  return page;
}

/** The page asks for an alert() or confirm(); its answer, once given. */
function pageAlert(page: Page): { answered: () => boolean } {
  let answered = false;
  page.emit("-run-dialog", { dialogType: "confirm" }, () => (answered = true));
  return { answered: () => answered };
}

/** The main window: AppKit makes it the key one too, unless a sheet attached to it has the keys. */
let mainWin: Win | null = null;
/** AppKit makes a sheet key only after the call that attached it is over (the window still reported focused). */
let sheetKeyLate = false;
/** The window that's key now (`BrowserWindow.getFocusedWindow()`). */
const keyWindow = (): Win | null => (mainWin && (sheetKeyLate || mainWin.sheets.length === 0) ? mainWin : null);

/** AppKit makes `win` the main window (a click on it, or on its sheet). */
const focus = (win: Win) => {
  mainWin = win;
  app.emit("browser-window-focus", {}, win);
};
/** `win` stops being the main one. */
const blur = (win: Win) => {
  if (mainWin === win) mainWin = null;
  app.emit("browser-window-blur", {}, win);
};
/** `win` goes to the Dock: AppKit has it stop being the main one. */
const minimize = blur;
/** `win` comes back from the Dock as the main one. */
const restore = focus;
/** `win` closes (Electron's `closed`). */
const close = (win: Win) => {
  if (mainWin === win) mainWin = null;
  win.emit("closed");
};
/** A Save or Open panel that isn't the shell's: a download's, an <input type="file">'s. */
const pagePanel = (win: Win) => beginSheet(win, { answer: () => {} });

// The menu as electron/appMenu.ts draws it on macOS: for the key window, or with none, for nothing of
// the app's, unless one of its panels or alerts has the keys.
let installed: MenuItemConstructorOptions[] = [];
buildAppMenu({
  install: (template) => {
    installed = template;
  },
  appName: "Rescript",
  platform: "darwin",
  dispatch: () => {},
  newWindow: () => {},
  canExportProject: () => false,
  page: () => {
    const win = keyWindow();
    const view = win ? { page: win.page, contents: { isFocused: () => true, isDevToolsFocused: () => false } } : null;
    return drawnPage(view, panels.holder(win), "darwin", () => false);
  },
});

/** A page in the editor's body, with a step to undo and a Clip key live. */
const EDITING: PageMenuState = { focus: "editor", undo: "Split Clip", redo: null, clip: ["split"], speed: null, keys: { split: "S" } };

/** Edit › Undo and Redo as they're drawn now, without redrawing: the built-in roles, off and plainly named, or the editor's. */
function drawn(): "roles" | "off" | "editor" {
  const edit = installed.find((m) => m.label === "Edit")?.submenu as MenuItemConstructorOptions[];
  const [undo, redo] = edit;
  if (undo.role === "undo" && redo.role === "redo") return "roles";
  if (undo.enabled === true) {
    eq(undo.label, "Undo Split Clip", "the editor's, named after its step");
    return "editor";
  }
  assert(undo.role === undefined && undo.enabled === false && redo.role === undefined && redo.enabled === false, "off");
  eq([undo.label, redo.label], ["Undo", "Redo"], "named plainly");
  return "off";
}
/** The same, as the next redraw has them. */
function history(): "roles" | "off" | "editor" {
  buildAppMenu();
  return drawn();
}
/** Whether any Clip item is drawn on, or with a key that would act. */
function clipLive(): boolean {
  const clip = installed.find((m) => m.label === "Clip")?.submenu as MenuItemConstructorOptions[];
  const items = clip.flatMap((m) => (Array.isArray(m.submenu) ? [m, ...m.submenu] : [m]));
  return items.some((m) => m.type !== "separator" && (m.enabled === true || m.accelerator !== undefined));
}

// --- B6: a download's Save panel (Export › Transcript › Download .txt) --------------------------
{
  const { win } = newWindow("w1");
  let before = redraws;
  focus(win);
  assert(redraws > before, "redrawn as focus moves");
  // Nothing in front of the page: its menus. The About panel says nothing to the app: the same.
  assert(panels.holder(keyWindow()) === null, "no panel open");
  win.page = EDITING;
  eq(history(), "editor", "the editor's history");
  win.page = null;
  before = redraws;
  pagePanel(win);
  assert(redraws > before, "redrawn as it opens");
  eq(panels.holder(keyWindow()), "panel", "the download's Save panel has the keys");
  eq(history(), "roles", "⌘Z undoes the typing in its name field");
  assert(!clipLive(), "no Clip key behind it");
  before = redraws;
  endSheet(win, null);
  assert(panels.holder(keyWindow()) === null && redraws > before, "cancelled: gone, redrawn");
  // An <input type="file">'s Open panel is the same: a sheet Chromium shows on the page's window.
  pagePanel(win);
  eq(history(), "roles", "an Open panel: the roles");
  endSheet(win, null);
  close(win);
  console.log("a download's or a file input's panel: ok");
}

// --- the shell's own Save panel, on a window and free-standing ----------------------------------
{
  const { win } = newWindow("w2");
  focus(win);
  const before = redraws;
  const saved = panels.showSavePanel(win, { title: "Save" });
  assert(panels.holder(keyWindow()) === "panel" && redraws > before, "a sheet on its window, redrawn as it opens");
  const opened = redraws;
  endSheet(win, { canceled: false, filePath: "/tmp/a.m4a" });
  eq(await saved, { canceled: false, filePath: "/tmp/a.m4a" }, "its answer, as given");
  assert(panels.holder(keyWindow()) === null && redraws > opened, "closed: gone, redrawn");

  // Free-standing (no window), two at once: the roles until both have closed, main window or not.
  blur(win);
  const first = panels.showSavePanel(null, {});
  const second = panels.showSavePanel(null, {});
  eq(panels.holder(null), "panel", "free-standing panels: the roles");
  eq(history(), "roles", "drawn so");
  ownWindows.shift()!.answer({ canceled: true, filePath: "" });
  await first;
  eq(panels.holder(null), "panel", "one still open");
  ownWindows.shift()!.answer({ canceled: true, filePath: "" });
  eq(await second, { canceled: true, filePath: "" }, "cancelled, as given");
  assert(panels.holder(null) === null, "both closed: none");
  close(win);
  console.log("the shell's Save panel: ok");
}

// --- alerts: sheets with nothing to undo, the menu redrawn as they come up ----------------------
{
  const { win, page } = newWindow("w3");
  focus(win);
  win.page = EDITING;
  eq(history(), "editor", "the editor's Undo, Clip live");
  assert(clipLive(), "Clip's keys live in the editor");
  // The page's alert(): shown at once on the page's window, and the menu redrawn before the call is
  // over, so no key can reach the editor's Undo or a Clip key behind it.
  const alerted = pageAlert(page);
  eq(win.sheets.length, 1, "up as a sheet");
  eq(drawn(), "off", "Undo off at once, not on the next redraw");
  assert(!clipLive(), "Clip off at once");
  eq(panels.holder(keyWindow()), "alert", "an alert: no panel");
  // A download meanwhile waits for it, and is a panel once it begins.
  pagePanel(win);
  eq(panels.holder(keyWindow()), "alert", "the alert still up");
  endSheet(win, { response: 0 });
  await settle();
  assert(alerted.answered(), "the page has its answer");
  eq(panels.holder(keyWindow()), "panel", "then the download's panel, not taken for an alert");
  endSheet(win, null);
  eq(history(), "editor", "the editor's again once they're gone");

  // A dialog Electron turns away (dialogs off for the page): no sheet, nothing left over.
  page.dialogsOff = true;
  const turnedAway = pageAlert(page);
  page.dialogsOff = false;
  assert(turnedAway.answered() && win.sheets.length === 0, "answered, no sheet");
  eq(history(), "editor", "the menu as it was");
  pagePanel(win);
  eq(panels.holder(keyWindow()), "panel", "the next sheet is a panel");
  endSheet(win, null);

  // The shell's message box (the updater's, the quit confirmation): the same, redrawn at once.
  eq(history(), "editor", "the editor's");
  const box = panels.showMessageBox(win, { message: "Restart to update?" });
  eq(drawn(), "off", "off before the call is over");
  endSheet(win, { response: 1 });
  eq(await box, { response: 1 }, "its answer, as given");
  pagePanel(win);
  eq(panels.holder(keyWindow()), "panel", "a panel after it is a panel");
  endSheet(win, null);

  // AppKit makes the sheet key only once the call is over: the window still says it's focused, and
  // the alert attached to it has the keys all the same.
  sheetKeyLate = true;
  const late = panels.showMessageBox(win, { message: "Quit anyway?" });
  assert(keyWindow() === win, "still reported focused");
  eq(drawn(), "off", "Undo off");
  assert(!clipLive(), "and Clip");
  endSheet(win, { response: 1 });
  await late;
  eq(history(), "editor", "the page's once it's gone");
  sheetKeyLate = false;

  // Without a window it's free-standing, and modal inside the call, where nothing redraws the menu:
  // redrawn before, so Undo and Clip are off inside it, whatever the menu was drawn for.
  let inside: string | null = null;
  insideModal = () => {
    inside = `${drawn()}, Clip ${clipLive() ? "live" : "off"}`;
    return 0;
  };
  eq(history(), "editor", "drawn for the editor");
  eq(await panels.showMessageBox(null, { message: "Quit anyway?" }), { response: 0, checkboxChecked: false }, "its answer");
  eq(inside, "off, Clip off", "the menu inside it");
  eq(panels.holder(keyWindow()), null, "gone once answered");
  // So is a page's dialog with no window to show it on.
  eq(history(), "editor", "drawn for the editor again");
  inside = null;
  const loose = pageAlert(newPage(null));
  eq(inside, "off, Clip off", "drawn before it too");
  await settle();
  assert(loose.answered() && panels.holder(keyWindow()) === null, "answered, gone");
  insideModal = () => 0;
  close(win);
  console.log("alerts: ok");
}

// --- an alert asked for while a panel is up waits for it, here (finding 1) ----------------------
for (const told of [false, true]) {
  toldWhenAsked = told;
  const how = told ? "told when asked" : "told when begun";
  const { win, page } = newWindow(`q-${how}`);
  focus(win);
  // File › Delete All Projects (or leaving a project unsaved) while a download's Save panel is up.
  pagePanel(win);
  const deleteAll = pageAlert(page);
  eq(win.sheets.length, 1, `${how}: not left for AppKit to queue behind the panel`);
  eq(history(), "roles", `${how}: the panel keeps the keys`);
  endSheet(win, null);
  eq(win.sheets.length, 0, `${how}: shown only once the call that ended the panel is over`);
  callOver();
  eq(win.sheets.length, 1, `${how}: then up`);
  eq(panels.holder(keyWindow()), "alert", `${how}: and known for an alert`);
  eq(history(), "off", `${how}: Undo off`);
  endSheet(win, { response: 0 });
  await settle();
  assert(deleteAll.answered(), `${how}: answered`);
  eq(panels.holder(keyWindow()), null, `${how}: gone`);

  // The shell's message box behind the shell's Save panel; then two of the page's in a row.
  const saved = panels.showSavePanel(win, {});
  const box = panels.showMessageBox(win, { message: "" });
  const first = pageAlert(page);
  const second = pageAlert(page);
  eq(win.sheets.length, 1, `${how}: all three wait`);
  endSheet(win, { canceled: true, filePath: "" });
  await saved;
  callOver();
  eq([win.sheets.length, panels.holder(keyWindow())], [1, "alert"], `${how}: the box first, as asked`);
  endSheet(win, { response: 1 });
  eq(await box, { response: 1 }, `${how}: its answer`);
  callOver();
  eq(panels.holder(keyWindow()), "alert", `${how}: then the page's first`);
  endSheet(win, { response: 0 });
  callOver();
  endSheet(win, { response: 0 });
  await settle();
  assert(first.answered() && second.answered(), `${how}: both answered, one at a time`);
  eq(panels.holder(keyWindow()), null, `${how}: none left`);

  // B6, whatever happened to the alert that waited: a Save panel after it has the roles.
  // - Cancelled while waiting (its renderer went; a navigation can't commit while the page waits in its
  //   confirm()): never shown.
  pagePanel(win);
  const cancelled = pageAlert(page);
  page.emit("-cancel-dialogs", { resetState: false });
  endSheet(win, null);
  callOver();
  assert(win.sheets.length === 0 && !cancelled.answered(), `${how}: the cancelled one never shows`);
  pagePanel(win);
  eq(history(), "roles", `${how}: a Save panel after it: the roles`);
  endSheet(win, null);
  // - Dismissed: shown, answered, gone.
  pagePanel(win);
  pageAlert(page);
  endSheet(win, null);
  callOver();
  endSheet(win, { response: 1 });
  void panels.showSavePanel(win, {});
  eq(history(), "roles", `${how}: a Save panel after a dismissed one: the roles`);
  endSheet(win, { canceled: true, filePath: "" });
  // - A panel asked for meanwhile, unseen (an Open panel from File › Open, queued behind the first):
  //   it's AppKit's next, and a panel; the alert waits on behind it.
  pagePanel(win);
  pagePanel(win);
  const behindTwo = pageAlert(page);
  endSheet(win, null);
  callOver();
  eq(win.sheets.length, 1, `${how}: AppKit's next panel up, the alert still waiting`);
  eq(history(), "roles", `${how}: that panel has the roles`);
  endSheet(win, null);
  callOver();
  eq(history(), "off", `${how}: then the alert, off`);
  endSheet(win, { response: 0 });
  await settle();
  assert(behindTwo.answered(), `${how}: answered`);
  // - Turned away once its turn came (the page's dialogs were turned off meanwhile): no sheet, and the
  //   next waiting one is shown.
  pagePanel(win);
  const turnedAway = pageAlert(page);
  const after = pageAlert(page);
  page.dialogsOff = true;
  endSheet(win, null);
  callOver();
  page.dialogsOff = false;
  assert(turnedAway.answered() && after.answered(), `${how}: both answered (Electron turned them away)`);
  eq(win.sheets.length, 0, `${how}: no sheet`);
  pagePanel(win);
  eq(history(), "roles", `${how}: the next panel is a panel`);
  endSheet(win, null);
  close(win);
}
toldWhenAsked = false;
{
  // A sheet AppKit attached that was never seen to begin can't be told for an alert: a panel.
  const { win } = newWindow("unseen");
  focus(win);
  win.sheets.push({ answer: () => {} });
  eq(panels.holder(keyWindow()), "panel", "attached unseen: a panel");
  win.sheets.length = 0;
  eq(panels.holder(keyWindow()), null, "and AppKit says when it's gone");

  // A window that closes with alerts waiting: the page's go with it; the shell's shows free-standing.
  const { win: x, page } = newWindow("x");
  focus(x);
  pagePanel(x);
  const pages = pageAlert(page);
  const shells = panels.showMessageBox(x, { message: "Quit anyway?" });
  insideModal = () => 0;
  boxesAsked.length = 0;
  close(x);
  callOver();
  eq(await shells, { response: 0, checkboxChecked: false }, "the shell's: answered free-standing");
  eq(boxesAsked, [null], "the page's never shown");
  assert(!pages.answered(), "the page went with it");
  await settle();
  // The shell's on a window that can't be seen (every window in the Dock, the app hidden) would be a sheet nobody
  // sees, its question unanswered: free-standing, as Electron's modal box does. Also with a panel up there, which
  // it would otherwise wait for, and when its window went to the Dock while it waited.
  const { win: z } = newWindow("z");
  focus(z);
  z.page = EDITING;
  for (const panelUp of [false, true]) {
    if (panelUp) pagePanel(z);
    z.onScreen = false;
    minimize(z);
    boxesAsked.length = 0;
    let insideDock: string | null = null;
    insideModal = () => {
      insideDock = `${drawn()}, Clip ${clipLive() ? "live" : "off"}`;
      return 1;
    };
    const answer = panels.showMessageBox(z, { message: "Quit anyway?" });
    eq([boxesAsked, insideDock], [[null], "off, Clip off"], `in the Dock${panelUp ? ", a panel up there" : ""}: free-standing`);
    eq(await answer, { response: 1, checkboxChecked: false }, "answered");
    z.onScreen = true;
    restore(z);
    if (panelUp) endSheet(z, null);
  }
  pagePanel(z);
  const waited = panels.showMessageBox(z, { message: "Quit anyway?" });
  z.onScreen = false;
  minimize(z);
  boxesAsked.length = 0;
  endSheet(z, null);
  callOver();
  eq(boxesAsked, [null], "gone to the Dock while it waited: free-standing when its turn came");
  eq(await waited, { response: 1, checkboxChecked: false }, "answered");
  insideModal = () => 0;
  close(z);
  // A page that goes (destroyed) with an alert waiting on its window: never shown.
  const { win: y, page: gone } = newWindow("y");
  pagePanel(y);
  pageAlert(gone);
  gone.emit("destroyed");
  boxesAsked.length = 0;
  endSheet(y, null);
  callOver();
  eq(boxesAsked, [], "a gone page's alert never shows");
  close(y);
  close(win);

  // An Electron that shows a page's dialogs without that listener: left be.
  const bare = new Page(null);
  app.emit("web-contents-created", {}, bare);
  eq(bare.listenerCount("-run-dialog"), 0, "nothing taken over");
  console.log("an alert waits for the panel in front of it: ok");
}

// --- minimized windows; two panels at once -----------------------------------------------------
{
  const { win: a } = newWindow("a");
  const { win: b } = newWindow("b");
  focus(a);
  pagePanel(a);
  eq(panels.holder(keyWindow()), "panel", "a's panel has the keys");
  minimize(a);
  eq(panels.holder(keyWindow()), null, "a in the Dock: its sheet is hidden with it");
  eq(history(), "off", "Undo off with every window minimized");
  restore(a);
  eq(panels.holder(keyWindow()), "panel", "back: its panel has the keys again");

  // A download whose panel begins on a window already in the Dock (minimized while the page got
  // the file ready): hidden until the window is back.
  minimize(a);
  minimize(b);
  pagePanel(b);
  eq(panels.holder(keyWindow()), null, "b's panel waits in the Dock");
  eq(history(), "off", "Undo off");
  restore(b);
  eq(panels.holder(keyWindow()), "panel", "b back: its panel has the keys");

  // One panel per window: the main window's has the keys.
  blur(b);
  restore(a);
  eq(panels.holder(keyWindow()), "panel", "a main, its panel up");
  blur(b);
  eq(panels.holder(keyWindow()), "panel", "another window losing focus changes nothing");
  endSheet(a, null);
  eq(panels.holder(keyWindow()), null, "a's panel closed: b's is behind b, which isn't the main window");
  blur(a);
  focus(b);
  eq(panels.holder(keyWindow()), "panel", "a click on b: b's panel");

  // Two on one window: the second waits for the first, then has the keys.
  pagePanel(b);
  endSheet(b, null);
  eq(panels.holder(keyWindow()), "panel", "the second panel up as the first closes");
  endSheet(b, null);
  eq(panels.holder(keyWindow()), null, "both closed");

  // The same, told as each is asked for: what's up is still the one asked for first.
  toldWhenAsked = true;
  const saved = panels.showSavePanel(b, {});
  pagePanel(b);
  endSheet(b, { canceled: true, filePath: "" });
  await saved;
  eq(panels.holder(keyWindow()), "panel", "the download's panel up as the shell's closes");
  endSheet(b, null);
  eq(panels.holder(keyWindow()), null, "both closed");
  toldWhenAsked = false;
  close(a);
  close(b);
  console.log("minimized windows, two panels at once: ok");
}

// --- a window that closes while its panel is open ----------------------------------------------
{
  // Closed (File › Quit closes each window): Electron ends its sheets, then it goes.
  const { win: c } = newWindow("c");
  focus(c);
  pagePanel(c);
  eq(panels.holder(keyWindow()), "panel", "c's panel");
  endSheet(c, null);
  close(c);
  eq(panels.holder(keyWindow()), null, "c gone with its panel");
  eq(history(), "off", "no window left: Undo off");

  // Destroyed with its panel still up: no sheet-end, and nothing of it is left.
  const { win: d } = newWindow("d");
  focus(d);
  pagePanel(d);
  const before = redraws;
  close(d);
  assert(panels.holder(keyWindow()) === null && redraws > before, "d gone, its panel with it, redrawn");
  eq(history(), "off", "Undo off");
  const { win: e } = newWindow("e");
  focus(e);
  eq(panels.holder(keyWindow()), null, "the next main window has no panel of d's");
  // Another window closing leaves the main window's panel be.
  const { win: g } = newWindow("g");
  pagePanel(e);
  close(g);
  eq(panels.holder(keyWindow()), "panel", "another window closing changes nothing");
  endSheet(e, null);
  close(e);
  console.log("a window closing with its panel open: ok");
}

// --- Linux and Windows: no sheets --------------------------------------------------------------
{
  // The dialog is a window of its own, which takes the focus from the page's window (focus and
  // blur redraw the menu, which stays drawn for that window's page); the shell's Save panel
  // redraws it as it opens and closes as well. Alerts never wait: there's no sheet to wait for.
  sheetsOnWindows = false;
  const { win, page } = newWindow("f");
  focus(win);
  const opened = redraws;
  const saved = panels.showSavePanel(win, {});
  assert(redraws > opened, "redrawn as it opens");
  const closing = redraws;
  ownWindows.shift()!.answer({ canceled: false, filePath: "/tmp/b.txt" });
  eq(await saved, { canceled: false, filePath: "/tmp/b.txt" }, "its answer, as given");
  assert(redraws > closing, "redrawn as it closes");
  const confirmed = pageAlert(page);
  const box = panels.showMessageBox(win, { message: "" });
  eq(ownWindows.length, 2, "both shown at once");
  ownWindows.shift()!.answer({ response: 0 });
  ownWindows.shift()!.answer({ response: 1 });
  eq(await box, { response: 1 }, "the box's answer");
  await settle();
  assert(confirmed.answered(), "the page's answered");
  close(win);
  sheetsOnWindows = true;
  console.log("Linux and Windows: ok");
}

clearTimeout(watchdog);
console.log("ALL ELECTRON PANEL TESTS PASSED");
