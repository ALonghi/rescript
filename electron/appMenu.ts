/**
 * The application menu (./menu.ts draws it), kept in step with the windows.
 * Hides:
 * - which window it's drawn for: on macOS the focused one only, as its menu
 *   bar outlives every window. Before any page, one of the app's Save or
 *   Open panels (./panels.ts tells, wherever the panel came from) or its
 *   alerts may have the keys: Edit's history is the built-in roles in a
 *   panel, off in an alert, and Clip is off in both. With none focused and
 *   no panel of the app's, its DevTools may have them (the roles), or
 *   nothing of the app's (windows minimized, the About panel): Undo and Redo
 *   off, as Electron leaves the roles on with nothing to act on. Elsewhere
 *   the window whose menu bar it is, the preferred one, whose dialogs leave
 *   its menu bar as it was;
 * - what each window's page last said about its menus (menu:state, checked
 *   by `parsePageMenuState`), kept until it navigates or goes;
 * - when to redraw: when the page it's drawn for says something new, when
 *   focus moves between windows or leaves them, when a panel opens or
 *   closes, at once as an alert comes up, when a window closes, and when the
 *   recent projects change.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, webContents, type WebContents } from "electron";
import {
  buildAppMenu,
  drawnPage,
  parsePageMenuState,
  setRecentProjects,
  type MenuCommand,
  type PageMenuState,
  type RecentProject,
} from "./menu";
import { watchPanels } from "./panels";

/** What each window's page last said about its menus. */
const pages = new WeakMap<WebContents, PageMenuState>();

/** What the menu needs from the rest of the main process. */
export interface AppMenuDeps {
  dispatch: (command: MenuCommand) => void;
  newWindow: () => void;
  /** Whether the focused window has a project saved and open. */
  canExportProject: () => boolean;
  /** The window commands go to when none is focused: the last focused, else any. */
  preferredWindow: () => BrowserWindow | undefined;
}

let preferredWindow: () => BrowserWindow | undefined = () => undefined;

/** The app's panels and alerts, from the first window on: which of them has the keys. */
const panels = watchPanels<BrowserWindow, WebContents>({
  app,
  dialog,
  windowOf: (page) => BrowserWindow.fromWebContents(page),
  // macOS's isEnabled() is `[window attachedSheet] == nil` (Electron's
  // NativeWindowMac::IsEnabled); elsewhere a dialog disables its window, and
  // there are no sheets.
  sheetAttached: (win) => process.platform === "darwin" && !win.isDestroyed() && !win.isEnabled(),
  onScreen: (win) => !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
  onChange: refreshSoon,
  redrawNow: refreshAppMenu,
  later: (fn) => setImmediate(fn),
});

/** The Save panel, as a sheet on `win` when there is one; the menu's Undo and Redo act on its fields. */
export const showSavePanel = panels.showSavePanel;
/**
 * A message box, as a sheet on `win` when there is one and it can be seen
 * (once no other sheet is on it); an alert to the menu, which has nothing to
 * undo there.
 */
export const showMessageBox = panels.showMessageBox;

/** Whether the app's DevTools have the keys (docked, or in their own window). */
function devToolsFocused(): boolean {
  return webContents.getAllWebContents().some((c) => !c.isDestroyed() && c.isDevToolsFocused());
}

/** The window the menu is drawn for (see the module's note). */
function menuWindow(): BrowserWindow | undefined {
  if (process.platform !== "darwin") return preferredWindow();
  const focused = BrowserWindow.getFocusedWindow();
  return focused && !focused.isDestroyed() ? focused : undefined;
}

/** Redraw the menu for the windows as they are now. */
export function refreshAppMenu(): void {
  buildAppMenu();
}

/** Forget what a page said (it's navigating, or gone) and redraw. */
export function forgetPage(contents: WebContents): void {
  pages.delete(contents);
  buildAppMenu();
}

/**
 * Listen for what pages tell the menu. Before any window exists, and after
 * the IPC sender check is installed (main.ts).
 */
export function registerAppMenuIpc(): void {
  // Where a page's keys go, its undo steps, its Clip items: redrawn when it's
  // the page the menu is for.
  ipcMain.on("menu:state", (event, value: unknown) => {
    const state = parsePageMenuState(value);
    if (state === undefined) return;
    if (state === null) pages.delete(event.sender);
    else pages.set(event.sender, state);
    if (menuWindow()?.webContents === event.sender) buildAppMenu();
  });
  // The saved projects live in the renderer's IndexedDB; it pushes a snapshot
  // whenever the list changes so the File menu can list them.
  ipcMain.on("menu:set-recents", (_event, value: unknown) => {
    if (!Array.isArray(value)) return;
    const recents: RecentProject[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue;
      const { id, name } = entry as { id?: unknown; name?: unknown };
      if (typeof id !== "string" || typeof name !== "string") continue;
      recents.push({ id, name });
    }
    setRecentProjects(recents);
  });
}

/** Make it the application menu (once the app is ready), redrawn as focus moves. */
export function installAppMenu(deps: AppMenuDeps): void {
  preferredWindow = deps.preferredWindow;
  buildAppMenu({
    install: (template) => Menu.setApplicationMenu(Menu.buildFromTemplate(template)),
    appName: app.name,
    platform: process.platform,
    dispatch: deps.dispatch,
    newWindow: deps.newWindow,
    canExportProject: deps.canExportProject,
    page: () => {
      const win = menuWindow();
      const held = process.platform === "darwin" || !win ? panels.holder(win ?? null) : null;
      const view = win ? { page: pages.get(win.webContents) ?? null, contents: win.webContents } : null;
      return drawnPage(view, held, process.platform, devToolsFocused);
    },
  });
  // Once focus has moved, never inside the move: on macOS a window becomes
  // the main one and the key one in two steps, and ./panels.ts follows the
  // main window from these same events.
  app.on("browser-window-focus", refreshSoon);
  app.on("browser-window-blur", refreshSoon);
  // Docked DevTools take the keys inside the same window, with no window blur
  // and no change on the page: redraw as focus moves between them, once it
  // has moved (rebuilding Linux's in-window menu bar inside the change, as
  // Alt moves focus onto it, crashes Electron). Not as the page loses focus
  // on Linux and Windows: that's the menu bar taking it, which a redraw would
  // pull out from under the keyboard (withKeysWhere leaves it alone there).
  const events = process.platform === "darwin" ? ["focus", "blur", "devtools-focused", "devtools-closed"] : ["focus", "devtools-focused", "devtools-closed"];
  app.on("web-contents-created", (_event, contents) => {
    for (const event of events) contents.on(event as "focus", refreshSoon);
  });
}

let refreshPending = false;

/** Redraw the menu once focus has settled: after the event that moved it, never inside it. */
function refreshSoon(): void {
  if (refreshPending) return;
  refreshPending = true;
  setImmediate(() => {
    refreshPending = false;
    buildAppMenu();
  });
}

