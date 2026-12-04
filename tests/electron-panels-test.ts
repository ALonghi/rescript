/**
 * Which of the desktop app's panels has the keys while none of its windows
 * does (electron/panels.ts), and Edit › Undo / Redo as the menu draws them
 * then (electron/menu.ts), against fakes that behave as AppKit and Electron
 * 45 do on macOS:
 * - every Save and Open panel for a window is a sheet on it, whoever shows
 *   it (the shell's Save panel, a download's, an <input type="file">'s);
 *   AppKit begins a sheet inside the call that shows it, shows one per
 *   window at a time (the next waits for it to end) and tells the window of
 *   each (`sheet-begin`, `sheet-end`);
 * - the sheet on the main window has the keys (Electron's `focus` and
 *   `blur` follow the main window), never one on a window in the Dock;
 * - alerts (the page's alert() and confirm(), the shell's message boxes)
 *   are sheets too, with nothing to undo;
 * - a window that closes takes its sheets with it.
 * And on Linux and Windows, which show no sheets, the menu is redrawn as
 * the shell's Save panel opens and closes.
 * Run: bun tests/electron-panels-test.ts
 */
import { EventEmitter } from "node:events";
import type {
  MenuItemConstructorOptions,
  MessageBoxOptions,
  MessageBoxReturnValue,
  MessageBoxSyncOptions,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";
import { buildAppMenu, unfocusedPage } from "../electron/menu";
import { watchPanels, type PanelDialogs } from "../electron/panels";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}

/** A dialog waiting for its answer. */
interface Pending {
  answer: (value: unknown) => void;
}

/** A window as Electron and AppKit have it: one sheet up at a time, the ones asked for after it waiting. */
class Win extends EventEmitter {
  /** Sheets asked for: the first is up, the rest wait. */
  sheets: Pending[] = [];
  constructor(readonly name: string) {
    super();
  }
}

/** A page in a window (Electron's WebContents). */
class Page extends EventEmitter {
  /** Electron shows the page no dialogs (turned off for it, or the user stopped them). */
  dialogsOff = false;
  constructor(readonly win: Win) {
    super();
  }
}

const app = new EventEmitter();
let redraws = 0;

/**
 * When AppKit tells a window of a sheet that has to wait for another: as it
 * begins (false), or already as it's asked for (true). Either way, inside
 * the call that shows the sheet when none is up.
 */
let toldWhenAsked = false;

/** AppKit: begin a sheet on `win` inside this call, or once the one up there ends. */
function beginSheet(win: Win, sheet: Pending): void {
  win.sheets.push(sheet);
  if (win.sheets.length === 1 || toldWhenAsked) win.emit("sheet-begin");
}

/** The sheet up on `win` ends (answered, or ended as its window closes): the next one waiting begins. */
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

/** What runs inside a modal message box until it's answered (`showMessageBoxSync`): the answer. */
let insideModal: () => number = () => 0;

/** Electron's `dialog`, over AppKit as above. */
const dialog: PanelDialogs<Win> = {
  showSaveDialog(a: Win | SaveDialogOptions) {
    return show(a instanceof Win ? a : null) as Promise<SaveDialogReturnValue>;
  },
  showMessageBox(a: Win | MessageBoxOptions) {
    return show(a instanceof Win ? a : null) as Promise<MessageBoxReturnValue>;
  },
  showMessageBoxSync(a: Win | MessageBoxSyncOptions) {
    if (!(a instanceof Win)) return insideModal();
    // A sheet, and a modal loop until it's answered.
    let response = -1;
    beginSheet(a, { answer: (value) => (response = value as number) });
    endSheet(a, insideModal());
    return response;
  },
};

const panels = watchPanels<Win, Page>({ app, dialog, windowOf: (page) => page.win, onChange: () => redraws++ });

/** A window as Electron makes it, with its page. */
function newWindow(name: string): { win: Win; page: Page } {
  const win = new Win(name);
  app.emit("browser-window-created", {}, win);
  const page = new Page(win);
  // Electron's own listener, added as the page is made (before web-contents-created): alert() and
  // confirm() become a message box on the page's window, unless it shows the page none.
  page.on("-run-dialog", (_info: unknown, callback: () => void) => {
    if (page.dialogsOff) return callback();
    void dialog.showMessageBox(win, { message: "" }).then(callback);
  });
  app.emit("web-contents-created", {}, page);
  return { win, page };
}

/** AppKit makes `win` the main window (a click on it, or on its sheet). */
const focus = (win: Win) => app.emit("browser-window-focus", {}, win);
/** `win` stops being the main one. */
const blur = (win: Win) => app.emit("browser-window-blur", {}, win);
/** `win` goes to the Dock: AppKit has it stop being the main one. */
const minimize = blur;
/** `win` comes back from the Dock as the main one. */
const restore = focus;
/** `win` closes (Electron's `closed`). */
const close = (win: Win) => win.emit("closed");
/** A Save or Open panel that isn't the shell's: a download's, an <input type="file">'s. */
const pagePanel = (win: Win) => beginSheet(win, { answer: () => {} });
/** Let the call that showed something finish: its microtasks run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// The menu as it's drawn with no window of the app focused (electron/appMenu.ts): with a sheet up,
// every window minimized or closed, or the About panel in front.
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
  page: () => unfocusedPage(panels.haveKeys(), false),
});
/** Edit › Undo and Redo as they're drawn now: the built-in roles, or off and plainly named. */
function history(): "roles" | "off" {
  buildAppMenu();
  const edit = installed.find((m) => m.label === "Edit")?.submenu as MenuItemConstructorOptions[];
  const [undo, redo] = edit;
  if (undo.role === "undo" && redo.role === "redo") return "roles";
  assert(undo.role === undefined && undo.enabled === false && redo.role === undefined && redo.enabled === false, "off");
  eq([undo.label, redo.label], ["Undo", "Redo"], "named plainly");
  return "off";
}

// --- B6: a download's Save panel (Export › Transcript › Download .txt) --------------------------
{
  const { win } = newWindow("w1");
  let before = redraws;
  focus(win);
  assert(redraws > before, "redrawn as focus moves");
  // Nothing in front of the page, or only the About panel (which says nothing to the app): no panel.
  assert(!panels.haveKeys(), "no panel open");
  eq(history(), "off", "the About panel in front: Undo off");
  before = redraws;
  pagePanel(win);
  assert(redraws > before, "redrawn as it opens");
  assert(panels.haveKeys(), "the download's Save panel has the keys");
  eq(history(), "roles", "⌘Z undoes the typing in its name field");
  before = redraws;
  endSheet(win, null);
  assert(!panels.haveKeys() && redraws > before, "cancelled: gone, redrawn");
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
  assert(panels.haveKeys() && redraws > before, "a sheet on its window, redrawn as it opens");
  const opened = redraws;
  endSheet(win, { canceled: false, filePath: "/tmp/a.m4a" });
  eq(await saved, { canceled: false, filePath: "/tmp/a.m4a" }, "its answer, as given");
  assert(!panels.haveKeys() && redraws > opened, "closed: gone, redrawn");

  // Free-standing (no window), two at once: the roles until both have closed, main window or not.
  blur(win);
  const first = panels.showSavePanel(null, {});
  const second = panels.showSavePanel(null, {});
  assert(panels.haveKeys(), "free-standing panels: the roles");
  eq(history(), "roles", "drawn so");
  ownWindows.shift()!.answer({ canceled: true, filePath: "" });
  await first;
  assert(panels.haveKeys(), "one still open");
  ownWindows.shift()!.answer({ canceled: true, filePath: "" });
  eq(await second, { canceled: true, filePath: "" }, "cancelled, as given");
  assert(!panels.haveKeys(), "both closed: none");
  close(win);
  console.log("the shell's Save panel: ok");
}

// --- alerts: sheets with nothing to undo -------------------------------------------------------
{
  const { win, page } = newWindow("w3");
  focus(win);
  // The page's alert(): Electron shows it on the page's window.
  page.emit("-run-dialog", { dialogType: "alert" }, () => {});
  eq(win.sheets.length, 1, "up as a sheet");
  assert(!panels.haveKeys(), "an alert: no panel");
  eq(history(), "off", "Undo off in an alert");
  // A download meanwhile waits for it, and is a panel once it begins.
  await settle();
  pagePanel(win);
  assert(!panels.haveKeys(), "the alert still up");
  endSheet(win, { response: 0 });
  assert(panels.haveKeys(), "then the download's panel, not taken for an alert");
  endSheet(win, null);

  // A dialog Electron turns away (dialogs off for the page): no sheet, and nothing is left over to
  // take the next sheet for one.
  page.dialogsOff = true;
  page.emit("-run-dialog", { dialogType: "alert" }, () => {});
  page.dialogsOff = false;
  eq(win.sheets.length, 0, "no sheet");
  await settle();
  pagePanel(win);
  assert(panels.haveKeys(), "the next panel is a panel");
  endSheet(win, null);

  // The shell's message boxes (the updater's, the quit confirmation).
  const box = panels.showMessageBox(win, { message: "Restart to update?" });
  assert(!panels.haveKeys(), "the shell's message box: an alert");
  endSheet(win, { response: 1 });
  eq(await box, { response: 1 }, "its answer, as given");
  let during: boolean | null = null;
  insideModal = () => {
    during = panels.haveKeys();
    return 1;
  };
  eq(panels.showMessageBoxSync(win, { message: "Quit anyway?" }), 1, "the modal one's answer");
  eq(during, false, "an alert while it's up");
  pagePanel(win);
  assert(panels.haveKeys(), "a panel after it is a panel");
  endSheet(win, null);
  // Without a window they're free-standing: alerts still, not panels.
  const loose = panels.showMessageBox(null, { message: "Restart to update?" });
  assert(!panels.haveKeys(), "a free-standing alert: no panel");
  ownWindows.shift()!.answer({ response: 0 });
  await loose;
  insideModal = () => (panels.haveKeys() ? 2 : 3);
  eq(panels.showMessageBoxSync(null, { message: "" }), 3, "nor a free-standing modal one");

  // An alert that has to wait for a panel begins once the panel ends, and AppKit doesn't say
  // that's the alert: it passes for a panel (Undo and Redo on, with nothing to act on).
  pagePanel(win);
  const waiting = panels.showMessageBox(win, { message: "" });
  assert(panels.haveKeys(), "the panel up first");
  endSheet(win, null);
  assert(panels.haveKeys(), "the alert that waited passes for a panel");
  endSheet(win, { response: 0 });
  await waiting;
  close(win);
  console.log("alerts: ok");
}

// --- minimized windows; two panels at once -----------------------------------------------------
{
  const { win: a } = newWindow("a");
  const { win: b } = newWindow("b");
  focus(a);
  pagePanel(a);
  assert(panels.haveKeys(), "a's panel has the keys");
  minimize(a);
  assert(!panels.haveKeys(), "a in the Dock: its sheet is hidden with it");
  eq(history(), "off", "Undo off with every window minimized");
  restore(a);
  assert(panels.haveKeys(), "back: its panel has the keys again");

  // A download whose panel begins on a window already in the Dock (minimized while the page got
  // the file ready): hidden until the window is back.
  minimize(a);
  minimize(b);
  pagePanel(b);
  assert(!panels.haveKeys(), "b's panel waits in the Dock");
  eq(history(), "off", "Undo off");
  restore(b);
  assert(panels.haveKeys(), "b back: its panel has the keys");

  // One panel per window: the main window's has the keys.
  blur(b);
  restore(a);
  assert(panels.haveKeys(), "a main, its panel up");
  blur(b);
  assert(panels.haveKeys(), "another window losing focus changes nothing");
  endSheet(a, null);
  assert(!panels.haveKeys(), "a's panel closed: b's is behind b, which isn't the main window");
  blur(a);
  focus(b);
  assert(panels.haveKeys(), "a click on b: b's panel");

  // Two on one window: the second waits for the first, then has the keys.
  pagePanel(b);
  endSheet(b, null);
  assert(panels.haveKeys(), "the second panel up as the first closes");
  endSheet(b, null);
  assert(!panels.haveKeys(), "both closed");

  // The same, told as each is asked for: what's up is still the one asked for first.
  toldWhenAsked = true;
  pagePanel(b);
  const box = panels.showMessageBox(b, { message: "" });
  assert(panels.haveKeys(), "the panel up, the alert waiting");
  endSheet(b, null);
  assert(!panels.haveKeys(), "then the alert, known for one from when it was asked for");
  endSheet(b, { response: 0 });
  await box;
  const saved = panels.showSavePanel(b, {});
  pagePanel(b);
  endSheet(b, { canceled: true, filePath: "" });
  await saved;
  assert(panels.haveKeys(), "the download's panel up as the shell's closes");
  endSheet(b, null);
  assert(!panels.haveKeys(), "both closed");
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
  assert(panels.haveKeys(), "c's panel");
  endSheet(c, null);
  close(c);
  assert(!panels.haveKeys(), "c gone with its panel");
  eq(history(), "off", "no window left: Undo off");

  // Destroyed with its panel still up: no sheet-end, and nothing of it is left.
  const { win: d } = newWindow("d");
  focus(d);
  pagePanel(d);
  const before = redraws;
  close(d);
  assert(!panels.haveKeys() && redraws > before, "d gone, its panel with it, redrawn");
  eq(history(), "off", "Undo off");
  const { win: e } = newWindow("e");
  focus(e);
  assert(!panels.haveKeys(), "the next main window has no panel of d's");
  // Another window closing leaves the main window's panel be.
  const { win: g } = newWindow("g");
  pagePanel(e);
  close(g);
  assert(panels.haveKeys(), "another window closing changes nothing");
  endSheet(e, null);
  close(e);
  console.log("a window closing with its panel open: ok");
}

// --- Linux and Windows: no sheets --------------------------------------------------------------
{
  // The dialog is a window of its own, which takes the focus from the page's window (focus and
  // blur redraw the menu, which stays drawn for that window's page); the shell's Save panel
  // redraws it as it opens and closes as well.
  sheetsOnWindows = false;
  const { win } = newWindow("f");
  focus(win);
  const opened = redraws;
  const saved = panels.showSavePanel(win, {});
  assert(redraws > opened, "redrawn as it opens");
  const closing = redraws;
  ownWindows.shift()!.answer({ canceled: false, filePath: "/tmp/b.txt" });
  eq(await saved, { canceled: false, filePath: "/tmp/b.txt" }, "its answer, as given");
  assert(redraws > closing, "redrawn as it closes");
  close(win);
  sheetsOnWindows = true;
  console.log("Linux and Windows: ok");
}

console.log("ALL ELECTRON PANEL TESTS PASSED");
