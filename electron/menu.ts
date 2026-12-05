/**
 * The application menu. No runtime import of "electron" here (./appMenu.ts
 * hands in how to install it), so tests/electron-menu-test.ts can build it
 * under plain Bun, for any platform.
 */
import type { MenuItemConstructorOptions } from "electron";
import { desktopText as t } from "./locale";
import type { KeysHolder } from "./panels";
import { cutText } from "../lib/cutText";

/** Mirror of the renderer's ProjectMeta, trimmed to what the menu draws. */
export interface RecentProject {
  id: string;
  name: string;
}

/** Anything the menu asks the renderer to do. Mirrored in types/rescript-desktop.d.ts. */
export type MenuCommand =
  | { type: "open-file" }
  | { type: "open-project"; id: string }
  /** Delete the whole library (every saved project is "recent"); the renderer confirms. */
  | { type: "delete-all-projects" }
  /** Leave the editor for the upload screen (a close request, intercepted). */
  | { type: "close-project" }
  /** File › Show All Projects: save, then go back to the projects home screen. */
  | { type: "show-projects" }
  /** File › Import Project…: pick a .rescript bundle (driven like open-file, see main.ts). */
  | { type: "import-project" }
  /** File › Export Project…: export the window's open project as a .rescript bundle. */
  | { type: "export-project" }
  /** Clip › …: an edit at the playhead or on the selection, as its shortcut makes it. */
  | { type: "clip"; action: ClipMenuAction }
  /** Edit › Undo / Redo: the editor's history. */
  | { type: "edit"; action: "undo" | "redo" };

/** The Clip menu's items, by what they do. Mirrored in types/rescript-desktop.d.ts. */
export const CLIP_MENU_ACTIONS = [
  "split",
  "add-pause",
  "add-marker",
  "trim-start",
  "trim-end",
  "mark-in",
  "mark-out",
  "select-clip",
  "duplicate",
  "move-to-start",
  "copy-to-start",
  "play-range",
  "play-around",
  "speed-0.5",
  "speed-0.75",
  "speed-1",
  "speed-1.25",
  "speed-1.5",
  "speed-2",
  "delete",
] as const;
export type ClipMenuAction = (typeof CLIP_MENU_ACTIONS)[number];

/** Clip › Speed's rates, as its items' actions name them. */
const SPEEDS = ["0.5", "0.75", "1", "1.25", "1.5", "2"] as const;

/**
 * The key each Clip item's action is on in a window's editor, as an Electron
 * accelerator (components/menuShortcuts.ts works them out from the editor's
 * key table). Mirrored in types/rescript-desktop.d.ts.
 */
export type ClipShortcuts = Partial<Record<ClipMenuAction, string>>;

/** A key a Clip item may name: a letter, with Shift or not, a digit, / or ⇧/, ⌫ or Delete. */
const CLIP_SHORTCUT = /^(?:(?:Shift\+)?[A-Z/]|[0-9]|Backspace|Delete)$/;

/**
 * Validate the keys a renderer sent: Clip's actions only, each with a key it
 * may name (anything else is dropped); null when it isn't a map at all.
 */
export function parseClipShortcuts(value: unknown): ClipShortcuts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: ClipShortcuts = {};
  for (const action of CLIP_MENU_ACTIONS) {
    const key = (value as Record<string, unknown>)[action];
    if (typeof key === "string" && CLIP_SHORTCUT.test(key)) out[action] = key;
  }
  return out;
}

/**
 * Where a window's page has its keys: in a text field ("typing"); in the
 * editor's body, where its bare-key shortcuts act ("editor"); anywhere else
 * ("other": a popup, a menu, a modal dialog, no project ready). Mirrored in
 * types/rescript-desktop.d.ts.
 */
export type MenuFocus = "typing" | "editor" | "other";

/**
 * What a window's page tells its menus (menu:state;
 * components/desktopMenuState.ts decides it). Mirrored in
 * types/rescript-desktop.d.ts.
 */
export interface PageMenuState {
  focus: MenuFocus;
  /** The step Edit › Undo would take back, named; null when it would do nothing (nothing to undo, a modal dialog has the editor). */
  undo: string | null;
  /** The step Edit › Redo would take again, named; null when it would do nothing. */
  redo: string | null;
  /** The Clip items that would act now: each one's click would do something. */
  clip: ClipMenuAction[];
  /** The speed what Clip's items act on plays at, for Speed's tick; null when mixed, or when no speed would change. */
  speed: number | null;
  /** The key each Clip item is on in the editor. */
  keys: ClipShortcuts;
}

/** An undo step's name as a renderer sent it: short single-line text; null for none; undefined when it isn't either. */
function stepName(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const clean = cutText(raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim(), 80);
  return clean || null;
}

/**
 * Validate what a renderer says about its menus: null for "nothing" (it
 * asks to be forgotten), undefined when it isn't a menu state at all. Names
 * are cleaned to one short line, Clip's actions and keys to the ones the
 * menu has, the speed to a rate one can play at.
 */
export function parsePageMenuState(value: unknown): PageMenuState | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const focus = v.focus;
  if (focus !== "typing" && focus !== "editor" && focus !== "other") return undefined;
  const undo = stepName(v.undo);
  const redo = stepName(v.redo);
  const keys = parseClipShortcuts(v.keys);
  const clip = v.clip;
  const speed = v.speed;
  if (undo === undefined || redo === undefined || !keys || !Array.isArray(clip)) return undefined;
  if (speed !== null && !(typeof speed === "number" && speed > 0 && speed <= 16)) return undefined;
  return { focus, undo, redo, clip: CLIP_MENU_ACTIONS.filter((a) => clip.includes(a)), speed, keys };
}

/**
 * What the page said, as the keys are now. Its DevTools have them (their
 * console takes letters): typing, so Edit's history is the built-in roles,
 * which act there, and no Clip key is live. On macOS also anything else in
 * its window but the page (a sheet isn't for here: `drawnPage` asks
 * ./panels.ts first). Not on Linux and Windows, where the page loses the
 * keys to its own menu bar (Alt) and the menu's Undo has to stay the
 * editor's.
 */
export function withKeysWhere(
  page: PageMenuState,
  contents: { isFocused(): boolean; isDevToolsFocused(): boolean },
  platform: NodeJS.Platform
): PageMenuState {
  if (page.focus === "typing") return page;
  const elsewhere = contents.isDevToolsFocused() || (platform === "darwin" && !contents.isFocused());
  return elsewhere ? { ...page, focus: "typing" } : page;
}

/**
 * The menus' view on macOS when no page of the app has the keys but it has
 * them somewhere: one of its Save or Open panels (a sheet or free-standing:
 * its name and search fields), its DevTools in their own window. Typing:
 * the built-in roles act there.
 */
export const ELSEWHERE_PAGE: PageMenuState = { focus: "typing", undo: null, redo: null, clip: [], speed: null, keys: {} };

/** The window the menu is drawn for, as far as the menu goes. */
export interface MenuWindowView {
  /** What its page last said, or null when it hasn't said yet. */
  page: PageMenuState | null;
  /** Where in it the keys are. */
  contents: { isFocused(): boolean; isDevToolsFocused(): boolean };
}

/**
 * The page the menus are drawn for. One of the app's panels or alerts has
 * the keys before any page does (`held`, ./panels.ts decides, which
 * ./appMenu.ts asks on macOS, and elsewhere only with no window left):
 * a Save or Open panel, {@link ELSEWHERE_PAGE}; an alert, none, so Undo and
 * Redo are off with nothing to undo and no Clip key is live behind it.
 * Otherwise what the page in `win`, the window the menu is drawn for, last
 * said, as the keys are now (`withKeysWhere`). With no such window,
 * {@link ELSEWHERE_PAGE} while the app's DevTools have the keys in their own
 * window, and none otherwise (no window left, all of them minimized, the
 * About panel in front): Electron draws the built-in roles on there too,
 * with nothing to act on.
 */
export function drawnPage(
  win: MenuWindowView | null,
  held: KeysHolder | null,
  platform: NodeJS.Platform,
  devToolsFocused: () => boolean
): PageMenuState | null {
  if (held) return held === "panel" ? ELSEWHERE_PAGE : null;
  if (!win) return devToolsFocused() ? ELSEWHERE_PAGE : null;
  return win.page ? withKeysWhere(win.page, win.contents, platform) : null;
}

/**
 * How a Clip item shows the key that does it in the editor (`key`).
 * - Linux and Windows draw the menus, and an item whose
 *   `registerAccelerator` is false shows its accelerator but is left out of
 *   the window's shortcuts (shell/browser/ui/accelerator_util.cc,
 *   GenerateAcceleratorTable): the key reaches the page alone, so a letter
 *   typed into a text field stays a letter. Always shown there.
 * - On macOS the flag does nothing: the accelerator becomes the item's key
 *   equivalent (shell/browser/ui/cocoa/electron_menu_controller.mm), and a
 *   key the page leaves unhandled goes on to the menu bar
 *   (shell/browser/api/electron_api_web_contents_mac.mm,
 *   PlatformHandleKeyboardEvent): a letter typed into a field included. So
 *   it's there only while `live`: the focused window's editor body has the
 *   keys (`MenuFocus` "editor"). The page takes every such key it acts on
 *   (hooks/useEditorShortcuts.ts prevents its default), so the menu never
 *   sees it, and one it doesn't act on reaches an item that's off, as the
 *   item's own click wouldn't act either: a key equivalent on a disabled
 *   item takes the key and does nothing. Anywhere else (a field, a popup,
 *   a modal dialog, no window focused) the key isn't there, and Final Cut
 *   style bare-key shortcuts never capture typing.
 */
export function shownShortcut(
  key: string | undefined,
  platform: NodeJS.Platform,
  live: boolean
): Pick<MenuItemConstructorOptions, "accelerator" | "registerAccelerator"> {
  if (!key) return {};
  if (platform !== "darwin") return { accelerator: key, registerAccelerator: false };
  return live ? { accelerator: MAC_KEY_EQUIVALENTS[key] ?? key } : {};
}

/**
 * Keys macOS's menus take only by the character they type: AppKit drops a
 * "/" + ⇧ key equivalent the first time the menu shows it (no key shown,
 * none fired; macOS 27, also in a plain AppKit app), while "?" shows as ?
 * and fires on ⇧/ alone (Electron builds it as "?" with no modifier).
 */
const MAC_KEY_EQUIVALENTS: Readonly<Record<string, string>> = { "Shift+/": "?" };

/** What the menu needs from the main process. */
export interface MenuHandlers {
  /** Make `template` the application menu (Electron's `Menu`). */
  install: (template: MenuItemConstructorOptions[]) => void;
  /** The app's name, for the macOS app menu. */
  appName: string;
  /** The platform it's drawn for: `process.platform` (tests draw others'). */
  platform: NodeJS.Platform;
  /** Route a command to a window, opening one for a command that
   *  {@link opensWindow} if none is left (the menu stays alive on macOS after
   *  the last window closes). */
  dispatch: (command: MenuCommand) => void;
  /** File › New Window. */
  newWindow: () => void;
  /** Whether the focused window has a project saved and open (File › Export Project… needs one). */
  canExportProject: () => boolean;
  /**
   * What the page in the window the menu acts on last said (./appMenu.ts
   * picks the window, `drawnPage` decides), {@link ELSEWHERE_PAGE} when one
   * of the app's Save or Open panels or its DevTools have the keys instead,
   * or null: no page of the app has them (an alert of the app's does, or
   * macOS keeps the menu bar with every window closed or minimized, the
   * About panel or another app in front), or the page hasn't said yet.
   */
  page: () => PageMenuState | null;
}

/**
 * Whether `command` may open a window to run in when none is open: File's
 * commands, which open, import or show projects, do. One that acts on the
 * project a window has open (Edit › Undo / Redo, Clip's edits, Export
 * Project, closing it) has nothing to act on in a new window, so it's dropped.
 */
export function opensWindow(command: MenuCommand): boolean {
  switch (command.type) {
    case "open-file":
    case "open-project":
    case "delete-all-projects":
    case "show-projects":
    case "import-project":
      return true;
    case "close-project":
    case "export-project":
    case "clip":
    case "edit":
      return false;
  }
}

/** The renderer owns the project list (it lives in IndexedDB); this is the last
 *  snapshot it pushed, kept so the menu can be rebuilt without asking again. */
let recents: RecentProject[] = [];

/** How many entries the "Recent Projects" submenu lists; the rest are a click
 *  away under Show All Projects. */
const MAX_RECENT_ITEMS = 20;

/** Set by ./appMenu.ts on the first buildAppMenu call. */
let handlers: MenuHandlers = {
  install: () => {},
  appName: "",
  platform: process.platform,
  dispatch: () => {},
  newWindow: () => {},
  canExportProject: () => false,
  page: () => null,
};

function send(command: MenuCommand): void {
  handlers.dispatch(command);
}

function showAllProjectsItem(withAccelerator: boolean): MenuItemConstructorOptions {
  return {
    label: t("showAllProjects"),
    // One item owns the shortcut; the submenu copy is just a convenience.
    ...(withAccelerator ? { accelerator: "Shift+CmdOrCtrl+P" } : {}),
    click: () => send({ type: "show-projects" }),
  };
}

/**
 * Clip: the timeline's edits at the playhead and on the selection, for
 * finding them and for the mouse. Each item is on exactly when its click
 * would do something in the page the menu acts on (`page.clip`): Delete
 * Selection with something selected, Trim with a clip under the playhead,
 * none with no project ready or behind a modal dialog. Speed ticks the
 * speed of what it would change (none when that's mixed). An item shows
 * the key that does the same in that window's editor (`page.keys`), as
 * `shownShortcut` can.
 */
function clipMenu(page: PageMenuState | null, platform: NodeJS.Platform): MenuItemConstructorOptions {
  const on = new Set(page?.clip ?? []);
  const keys = page?.keys ?? {};
  const live = page?.focus === "editor";
  const item = (label: Parameters<typeof t>[0], action: ClipMenuAction): MenuItemConstructorOptions => ({
    label: t(label),
    enabled: on.has(action),
    ...shownShortcut(keys[action], platform, live),
    click: () => send({ type: "clip", action }),
  });
  const speeds = SPEEDS.map((rate): MenuItemConstructorOptions => {
    const action: ClipMenuAction = `speed-${rate}`;
    return {
      label: `${rate}×`,
      type: "radio",
      checked: page?.speed != null && Math.abs(page.speed - Number(rate)) < 1e-3,
      enabled: on.has(action),
      ...shownShortcut(keys[action], platform, live),
      click: () => {
        send({ type: "clip", action });
        // Clicking a radio item ticks it in place; the tick stays the page's
        // until the page says the speed changed (it might not have).
        buildAppMenu();
      },
    };
  });
  return {
    label: t("clip"),
    submenu: [
      item("splitClip", "split"),
      item("addPause", "add-pause"),
      item("addMarker", "add-marker"),
      { type: "separator" },
      item("markIn", "mark-in"),
      item("markOut", "mark-out"),
      item("selectClip", "select-clip"),
      { type: "separator" },
      item("trimStart", "trim-start"),
      item("trimEnd", "trim-end"),
      { type: "separator" },
      item("duplicate", "duplicate"),
      item("moveToStart", "move-to-start"),
      item("copyToStart", "copy-to-start"),
      { label: t("speed"), enabled: speeds.some((s) => s.enabled), submenu: speeds },
      { type: "separator" },
      item("playRange", "play-range"),
      item("playAround", "play-around"),
      { type: "separator" },
      item("deleteSelection", "delete"),
    ],
  };
}

/**
 * Undo and Redo. In the editor's body they're the editor's history, named
 * after the step they'd take ("Undo Add Pause") and off when there's none
 * (or a modal dialog has the editor): the built-in roles only reach text
 * fields, so they did nothing for the editor. Wherever else the app has
 * the keys they're the built-in roles, which act on what has focus: a text
 * field in the page (typing), a Save or Open panel's field, DevTools. Where
 * it has none (macOS's menu bar outlives the last window, and stays with
 * every window minimized or an alert up) they're off. A ⌘Z that reaches
 * both the page and the menu is one step (lib/editMenu.ts).
 */
function historyItems(page: PageMenuState | null): MenuItemConstructorOptions[] {
  // Nothing of the app has the keys: nothing to undo. Off, as Electron draws
  // the roles on whatever AppKit would say (it turns autoenablesItems off).
  if (!page) {
    return [
      { label: t("undo"), accelerator: "CmdOrCtrl+Z", enabled: false },
      { label: t("redo"), accelerator: "Shift+CmdOrCtrl+Z", enabled: false },
    ];
  }
  if (page.focus === "typing") {
    return [
      { role: "undo", label: t("undo") },
      { role: "redo", label: t("redo") },
    ];
  }
  return [
    {
      label: page.undo ? t("undoAction", { action: page.undo }) : t("undo"),
      accelerator: "CmdOrCtrl+Z",
      enabled: page.undo !== null,
      click: () => send({ type: "edit", action: "undo" }),
    },
    {
      label: page.redo ? t("redoAction", { action: page.redo }) : t("redo"),
      accelerator: "Shift+CmdOrCtrl+Z",
      enabled: page.redo !== null,
      click: () => send({ type: "edit", action: "redo" }),
    },
  ];
}

function fileMenu(isMac: boolean): MenuItemConstructorOptions {
  const [last] = recents;
  return {
    label: t("file"),
    submenu: [
      {
        label: t("newWindow"),
        accelerator: "CmdOrCtrl+N",
        click: () => handlers.newWindow(),
      },
      { type: "separator" },
      {
        label: t("openProject"),
        accelerator: "CmdOrCtrl+O",
        click: () => send({ type: "open-file" }),
      },
      {
        label: t("reopenLast"),
        accelerator: "Shift+CmdOrCtrl+O",
        enabled: last !== undefined,
        click: () => {
          if (last) send({ type: "open-project", id: last.id });
        },
      },
      {
        label: t("recentProjects"),
        submenu:
          recents.length === 0
            ? [
                { label: t("noRecent"), enabled: false },
                { type: "separator" },
                showAllProjectsItem(false),
              ]
            : [
                ...recents.slice(0, MAX_RECENT_ITEMS).map((p) => ({
                  label: p.name,
                  click: () => send({ type: "open-project", id: p.id }),
                })),
                { type: "separator" as const },
                showAllProjectsItem(false),
                {
                  label: t("deleteAllProjects"),
                  click: () => send({ type: "delete-all-projects" }),
                },
              ],
      },
      showAllProjectsItem(true),
      { type: "separator" },
      {
        label: t("importProject"),
        click: () => send({ type: "import-project" }),
      },
      {
        label: t("exportProject"),
        enabled: handlers.canExportProject(),
        click: () => send({ type: "export-project" }),
      },
      { type: "separator" },
      ...(isMac
        ? ([{ role: "close", label: t("close") }] satisfies MenuItemConstructorOptions[])
        : ([
            { role: "close", label: t("close") },
            { type: "separator" },
            { role: "quit", label: t("quit") },
          ] satisfies MenuItemConstructorOptions[])),
    ],
  };
}

/** Full application menu. Everything outside File, Edit's history and Clip is the Electron default —
 *  replacing the menu drops the built-in one wholesale, so it has to be restated. */
function template(): MenuItemConstructorOptions[] {
  const { platform } = handlers;
  const isMac = platform === "darwin";
  const page = handlers.page();
  return [
    ...(isMac
      ? ([
          {
            label: handlers.appName,
            submenu: [
              { role: "about", label: t("about") },
              { type: "separator" },
              { role: "services", label: t("services") },
              { type: "separator" },
              { role: "hide", label: t("hide") },
              { role: "hideOthers", label: t("hideOthers") },
              { role: "unhide", label: t("unhide") },
              { type: "separator" },
              { role: "quit", label: t("quit") },
            ],
          },
        ] satisfies MenuItemConstructorOptions[])
      : []),
    fileMenu(isMac),
    {
      label: t("edit"),
      submenu: [
        ...historyItems(page),
        { type: "separator" },
        { role: "cut", label: t("cut") },
        { role: "copy", label: t("copy") },
        { role: "paste", label: t("paste") },
        ...(isMac
          ? ([
              { role: "pasteAndMatchStyle", label: t("pasteMatch") },
              { role: "delete", label: t("delete") },
              { role: "selectAll", label: t("selectAll") },
            ] satisfies MenuItemConstructorOptions[])
          : ([
              { role: "delete", label: t("delete") },
              { type: "separator" },
              { role: "selectAll", label: t("selectAll") },
            ] satisfies MenuItemConstructorOptions[])),
      ],
    },
    clipMenu(page, platform),
    {
      label: t("view"),
      submenu: [
        { role: "reload", label: t("reload") },
        { role: "forceReload", label: t("forceReload") },
        { role: "toggleDevTools", label: t("devTools") },
        { type: "separator" },
        { role: "resetZoom", label: t("resetZoom") },
        { role: "zoomIn", label: t("zoomIn") },
        { role: "zoomOut", label: t("zoomOut") },
        { type: "separator" },
        { role: "togglefullscreen", label: t("fullscreen") },
      ],
    },
    {
      label: t("window"),
      submenu: [
        { role: "minimize", label: t("minimize") },
        { role: "zoom", label: t("zoom") },
        ...(isMac
          ? ([
              { type: "separator" },
              { role: "front", label: t("front") },
              { type: "separator" },
              { role: "window", label: t("window") },
            ] satisfies MenuItemConstructorOptions[])
          : []),
      ],
    },
  ];
}

export function buildAppMenu(menuHandlers?: MenuHandlers): void {
  if (menuHandlers) handlers = menuHandlers;
  handlers.install(template());
}

/** Replace the recent list and redraw the menu. Called whenever the renderer's
 *  IndexedDB project list changes (open, autosave, delete). */
export function setRecentProjects(next: RecentProject[]): void {
  recents = next;
  buildAppMenu();
}
