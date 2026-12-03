import { app, Menu, type MenuItemConstructorOptions } from "electron";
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
  | { type: "clip"; action: ClipMenuAction };

/** The Clip menu's items, by what they do. Mirrored in types/rescript-desktop.d.ts. */
export type ClipMenuAction = "split" | "add-pause" | "trim-start" | "trim-end" | "delete";

/** What the menu needs from main.ts. */
export interface MenuHandlers {
  /** Route a command to a window, opening one if none is left (the menu stays
   *  alive on macOS after the last window closes). */
  dispatch: (command: MenuCommand) => void;
  /** File › New Window. */
  newWindow: () => void;
  /** Whether the focused window has a project open (File › Export Project… needs one). */
  canExportProject: () => boolean;
}

/** The renderer owns the project list (it lives in IndexedDB); this is the last
 *  snapshot it pushed, kept so the menu can be rebuilt without asking again. */
let recents: RecentProject[] = [];

/** How many entries the "Recent Projects" submenu lists; the rest are a click
 *  away under Show All Projects. */
const MAX_RECENT_ITEMS = 20;

/** Set by main.ts on the first buildAppMenu call. */
let handlers: MenuHandlers = {
  dispatch: () => {},
  newWindow: () => {},
  canExportProject: () => false,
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
 * finding them and for the mouse. The renderer owns their keys (S, P, Q, W,
 * ⌫), so the items don't register accelerators: as menu shortcuts, bare
 * letters would be taken from every text field.
 */
function clipMenu(): MenuItemConstructorOptions {
  const enabled = handlers.canExportProject();
  const item = (label: Parameters<typeof t>[0], action: ClipMenuAction): MenuItemConstructorOptions => ({
    label: t(label),
    enabled,
    click: () => send({ type: "clip", action }),
  });
  return {
    label: t("clip"),
    submenu: [
      item("splitClip", "split"),
      item("addPause", "add-pause"),
      { type: "separator" },
      item("trimStart", "trim-start"),
      item("trimEnd", "trim-end"),
      { type: "separator" },
      item("deleteSelection", "delete"),
    ],
  };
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
            label: app.name,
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
        { role: "undo", label: t("undo") },
        { role: "redo", label: t("redo") },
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
  Menu.setApplicationMenu(Menu.buildFromTemplate(template()));
}

/** Replace the recent list and redraw the menu. Called whenever the renderer's
 *  IndexedDB project list changes (open, autosave, delete). */
export function setRecentProjects(next: RecentProject[]): void {
  recents = next;
  buildAppMenu();
}
