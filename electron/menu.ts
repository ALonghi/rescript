/**
 * The application menu. No runtime import of "electron" here (main.ts hands
 * in how to install it), so tests/electron-menu-test.ts can build it under
 * plain Bun.
 */
import type { MenuItemConstructorOptions } from "electron";
import { desktopText as t } from "./locale";

const isMac = process.platform === "darwin";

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
  /** Edit › Undo / Redo: the editor's history, or the text field that has focus. */
  | { type: "edit"; action: "undo" | "redo" };

/** The Clip menu's items, by what they do. Mirrored in types/rescript-desktop.d.ts. */
export type ClipMenuAction =
  | "split"
  | "add-pause"
  | "add-marker"
  | "trim-start"
  | "trim-end"
  | "mark-in"
  | "mark-out"
  | "select-clip"
  | "duplicate"
  | "move-to-start"
  | "copy-to-start"
  | "play-range"
  | "play-around"
  | "speed-0.5"
  | "speed-0.75"
  | "speed-1"
  | "speed-1.25"
  | "speed-1.5"
  | "speed-2"
  | "delete";

/** What the menu needs from main.ts. */
export interface MenuHandlers {
  /** Make `template` the application menu (Electron's `Menu`). */
  install: (template: MenuItemConstructorOptions[]) => void;
  /** The app's name, for the macOS app menu. */
  appName: string;
  /** Route a command to a window, opening one for a command that
   *  {@link opensWindow} if none is left (the menu stays alive on macOS after
   *  the last window closes). */
  dispatch: (command: MenuCommand) => void;
  /** File › New Window. */
  newWindow: () => void;
  /** Whether a window is open for Edit › Undo and Redo to act on. */
  hasWindow: () => boolean;
  /** Whether the focused window has a project saved and open (File › Export Project… needs one). */
  canExportProject: () => boolean;
  /** Whether the focused window's editor has a project ready to edit, saved or not (Clip's items act on it). */
  canEditClips: () => boolean;
  /** What the focused window's undo and redo would do, named in its UI language (null: nothing to name). */
  editLabels: () => EditLabels;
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

/** The names of the steps Edit › Undo and Redo would take. Mirrored in types/rescript-desktop.d.ts. */
export interface EditLabels {
  undo: string | null;
  redo: string | null;
}

/** Validate step names a renderer sent: short single-line text, or null. */
export function parseEditLabels(value: unknown): EditLabels | null {
  if (!value || typeof value !== "object") return null;
  const name = (raw: unknown): string | null | undefined => {
    if (raw === null) return null;
    if (typeof raw !== "string") return undefined;
    const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80);
    return clean || null;
  };
  const { undo, redo } = value as { undo?: unknown; redo?: unknown };
  const u = name(undo);
  const r = name(redo);
  return u === undefined || r === undefined ? null : { undo: u, redo: r };
}

/** The renderer owns the project list (it lives in IndexedDB); this is the last
 *  snapshot it pushed, kept so the menu can be rebuilt without asking again. */
let recents: RecentProject[] = [];

/** How many entries the "Recent Projects" submenu lists; the rest are a click
 *  away under Show All Projects. */
const MAX_RECENT_ITEMS = 20;

/** Set by main.ts on the first buildAppMenu call. */
let handlers: MenuHandlers = {
  install: () => {},
  appName: "",
  dispatch: () => {},
  newWindow: () => {},
  hasWindow: () => false,
  canExportProject: () => false,
  canEditClips: () => false,
  editLabels: () => ({ undo: null, redo: null }),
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
 * finding them and for the mouse. The renderer owns their keys (S, P, M, I,
 * O, X, Q, W, D, /, ⇧/, ⌫), so the items don't register accelerators: as
 * menu shortcuts, bare letters would be taken from every text field. On
 * while the editor has a project ready, saved or not: one whose first save
 * failed (a full disk) is still edited.
 */
function clipMenu(): MenuItemConstructorOptions {
  const enabled = handlers.canEditClips();
  const item = (label: Parameters<typeof t>[0], action: ClipMenuAction): MenuItemConstructorOptions => ({
    label: t(label),
    enabled,
    click: () => send({ type: "clip", action }),
  });
  const speed = (rate: string): MenuItemConstructorOptions => ({
    label: `${rate}×`,
    enabled,
    click: () => send({ type: "clip", action: `speed-${rate}` as ClipMenuAction }),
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
      { label: t("speed"), enabled, submenu: ["0.5", "0.75", "1", "1.25", "1.5", "2"].map(speed) },
      { type: "separator" },
      item("playRange", "play-range"),
      item("playAround", "play-around"),
      { type: "separator" },
      item("deleteSelection", "delete"),
    ],
  };
}

/**
 * Undo and Redo, named after the step they'd take ("Undo Add Pause"). Not
 * the built-in roles: those undo text fields only, so the editor's own
 * history did nothing from the menu. The renderer decides — a focused text
 * field's own undo, else the editor's — and makes sure a key press that
 * reaches both it and the menu is still one step (lib/editMenu.ts). Off with
 * no window open (macOS keeps the menu), as the roles were.
 */
function historyItems(): MenuItemConstructorOptions[] {
  const labels = handlers.editLabels();
  const enabled = handlers.hasWindow();
  return [
    {
      label: labels.undo ? t("undoAction", { action: labels.undo }) : t("undo"),
      accelerator: "CmdOrCtrl+Z",
      enabled,
      click: () => send({ type: "edit", action: "undo" }),
    },
    {
      label: labels.redo ? t("redoAction", { action: labels.redo }) : t("redo"),
      accelerator: "Shift+CmdOrCtrl+Z",
      enabled,
      click: () => send({ type: "edit", action: "redo" }),
    },
  ];
}

function fileMenu(): MenuItemConstructorOptions {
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

/** Full application menu. Everything outside File is the Electron default —
 *  replacing the menu drops the built-in one wholesale, so it has to be restated. */
function template(): MenuItemConstructorOptions[] {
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
    fileMenu(),
    {
      label: t("edit"),
      submenu: [
        ...historyItems(),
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
    clipMenu(),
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
