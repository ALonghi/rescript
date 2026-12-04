"use client";

/**
 * Undo and redo from the desktop Edit menu (electron/menu.ts), alongside the
 * keyboard's ⌘Z / ⇧⌘Z, and what the desktop menus may edit. Hides:
 * - what a menu Undo means: the editor's history. (While a text field has
 *   the keys the menu is the built-in role, which undoes the field itself;
 *   one that took focus after the menu was drawn still gets its own undo.)
 * - one key press arriving twice — as a key event in the page and as the
 *   menu item its accelerator fires, in either order depending on the
 *   platform — being one step, not two;
 * - a modal dialog (the Export dialog, a project bundle flow) owning the
 *   menus as it owns the keys: no edit reaches the project behind it.
 */
import { isTranscriptText, isTypingTarget, modalOpen } from "./keyboard";
import { useEditorStore } from "./store";

export type EditAction = "undo" | "redo";
type Source = "menu" | "key";

/** A menu click and a key event this close together are the same press. */
export const SAME_PRESS_MS = 250;

interface Press {
  source: Source;
  action: EditAction;
  at: number;
}

/**
 * Whether `action` from `source` at `now` is the other half of `last` (the
 * same press reaching the page and the menu), and so is dropped.
 */
export function samePress(last: Press | null, source: Source, action: EditAction, now: number): boolean {
  return last !== null && last.source !== source && last.action === action && now - last.at >= 0 && now - last.at < SAME_PRESS_MS;
}

/**
 * Whether the editor is behind the Export dialog or another modal dialog
 * (`aria-modal`, components/ModalDialog.tsx) in `doc`, wherever focus is.
 * The editor's keys stand down there (hooks/useEditorShortcuts.ts); so do
 * the menus' edits, which come with no key event to tell where they were
 * aimed, and the menus show them off (components/desktopMenuState.ts).
 */
export function behindModal(exportOpen: boolean, doc: Pick<Document, "querySelector"> | undefined = globalThis.document): boolean {
  return exportOpen || modalOpen(doc);
}

let last: Press | null = null;

/** Run Edit › Undo / Redo, unless the key press behind it already did. */
export function runMenuEdit(action: EditAction, now = performance.now()): void {
  if (samePress(last, "menu", action, now)) return;
  last = { source: "menu", action, at: now };
  const focused = document.activeElement;
  if (isTypingTarget(focused) && !isTranscriptText(focused)) {
    // The field's own history, as the built-in menu role would.
    document.execCommand(action);
    return;
  }
  const s = useEditorStore.getState();
  // ⌘Z in a modal dialog reaches the menu too: not the project behind it.
  if (behindModal(s.exportOpen)) return;
  if (action === "undo") s.undo();
  else s.redo();
}

/**
 * Watch ⌘Z / ⇧⌘Z (Ctrl on Windows and Linux) ahead of every other handler:
 * a press the menu already acted on is swallowed, any other is noted so the
 * menu's copy of it is. Returns the unsubscribe.
 */
export function watchEditKeys(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "z") return;
    const action: EditAction = e.shiftKey ? "redo" : "undo";
    const now = performance.now();
    if (samePress(last, "key", action, now)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    last = { source: "key", action, at: now };
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
