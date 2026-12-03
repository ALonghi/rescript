/**
 * The desktop app's menu (electron/menu.ts), built against fakes for the
 * main process: Edit › Undo / Redo act on an open window, and with none open
 * (macOS keeps the menu) they're off and never open one; Clip follows the
 * editor having a project ready, saved or not (a failed first save left it
 * off); which commands may open a window to run in; and the undo step names a
 * page sends, checked at the IPC boundary.
 * Run: bun tests/electron-menu-test.ts
 */
import type { MenuItemConstructorOptions } from "electron";
import { buildAppMenu, opensWindow, parseEditLabels, type MenuCommand } from "../electron/menu";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

let installed: MenuItemConstructorOptions[] = [];
const sent: MenuCommand[] = [];
const state = { window: false, saved: false, ready: false };
buildAppMenu({
  install: (template) => (installed = template),
  appName: "Rescript",
  dispatch: (command) => sent.push(command),
  newWindow: () => {},
  hasWindow: () => state.window,
  canExportProject: () => state.saved,
  canEditClips: () => state.ready,
  editLabels: () => ({ undo: null, redo: null }),
});

/** Rebuild the menu for the main process as it now stands, as main.ts does on each change. */
function rebuild(next: Partial<typeof state>): void {
  Object.assign(state, next);
  buildAppMenu();
}

/** The item called `label` in the top-level menu `menu` (the English labels, the default). */
function item(menu: string, label: string): MenuItemConstructorOptions {
  const top = installed.find((m) => m.label === menu);
  const found = (top?.submenu as MenuItemConstructorOptions[] | undefined)?.find((i) => i.label === label);
  assert(found, `no ${menu} › ${label}`);
  return found;
}

const click = (entry: MenuItemConstructorOptions) => (entry.click as unknown as () => void)();

// --- Edit › Undo / Redo: an open window's, never a new one's -----------------------------
{
  rebuild({ window: false });
  assert(item("Edit", "Undo").enabled === false && item("Edit", "Redo").enabled === false, "no window open: off, as the roles were");
  rebuild({ window: true });
  assert(item("Edit", "Undo").enabled !== false && item("Edit", "Redo").enabled !== false, "a window open: on");
  click(item("Edit", "Undo"));
  assert(JSON.stringify(sent.at(-1)) === JSON.stringify({ type: "edit", action: "undo" }), "sent to the window");
  // A stale menu's click (or its accelerator) still has nothing to act on without a window.
  assert(!opensWindow({ type: "edit", action: "undo" }) && !opensWindow({ type: "edit", action: "redo" }), "no window opened for it");
  console.log("edit menu without a window: ok");
}

// --- Clip: on while the editor has a project ready, saved or not ----------------------------
{
  rebuild({ window: true, ready: false, saved: false });
  assert(item("Clip", "Split at Playhead").enabled === false, "nothing to edit: off");
  rebuild({ ready: true });
  assert(item("Clip", "Split at Playhead").enabled === true, "ready, its first save failed: on");
  assert(item("Clip", "Speed").enabled === true && item("Clip", "Delete Selection").enabled === true, "every item, the speeds too");
  assert(item("File", "Export Project…").enabled === false, "Export Project still needs it saved");
  rebuild({ saved: true });
  assert(item("File", "Export Project…").enabled === true && item("Clip", "Mark In").enabled === true, "saved: both");
  click(item("Clip", "Add Pause at Playhead"));
  assert(JSON.stringify(sent.at(-1)) === JSON.stringify({ type: "clip", action: "add-pause" }), "Clip sends its action");
  assert(!opensWindow({ type: "clip", action: "split" }), "and never opens a window for it");
  console.log("clip menu: ok");
}

// --- which commands open a window when none is open -----------------------------------------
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

// --- the undo step names a page sends -------------------------------------------------------------
{
  assert(JSON.stringify(parseEditLabels({ undo: "Add Pause", redo: null })) === JSON.stringify({ undo: "Add Pause", redo: null }), "names");
  assert(parseEditLabels({ undo: "Add\nPause\u0007", redo: "  " })?.undo === "Add Pause", "one line, no control characters");
  assert(parseEditLabels({ undo: "x", redo: "  " })?.redo === null, "blank: nothing to name");
  assert(parseEditLabels({ undo: "x".repeat(500), redo: null })?.undo?.length === 80, "capped");
  assert(parseEditLabels({ undo: 1, redo: null }) === null && parseEditLabels("Undo") === null && parseEditLabels(null) === null, "anything else: ignored");
  console.log("edit labels: ok");
}

console.log("ALL ELECTRON MENU TESTS PASSED");
