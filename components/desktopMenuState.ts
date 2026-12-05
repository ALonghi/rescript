/**
 * What the desktop app's menus (electron/menu.ts) need to know about this
 * window's page, decided from the editor and from where focus is:
 * - where its keys go (`menuFocus`): into a text field; into the editor's
 *   body, where its bare-key shortcuts act, so a Clip item's key can be a
 *   real menu shortcut there; or elsewhere (a popup, a menu, a modal
 *   dialog, a page with no project ready);
 * - the step Edit › Undo and Redo would take, named, or none: an empty
 *   history, or a modal dialog that has the editor (lib/editMenu.ts doesn't
 *   reach past one);
 * - which Clip items would act and the speed Clip › Speed ticks
 *   (./clipMenuState.ts), none behind a modal, where the menu's clip edits
 *   are dropped (hooks/useDesktopMenu.ts);
 * - the key each Clip item is on in the editor.
 * hooks/useDesktopMenuState.ts sends it to the shell whenever it changes.
 */
import { editorKeyPlace, isTranscriptText, isTypingTarget } from "@/lib/keyboard";
import type { EditorState } from "@/lib/store";
import { historyLabels, type EditLabel } from "@/lib/store/history";
import type { MenuFocus, PageMenuState } from "@/types/rescript-desktop";
import { clipMenuKeys, clipMenuState } from "./clipMenuState";

/**
 * Where a key pressed now would go, with `active` focused: a text field
 * ("typing"; not the transcript's text layer, whose undo is the project's:
 * "other"); the editor's body ("editor": the editor has a project ready
 * and its shortcuts take the key, as hooks/useEditorShortcuts.ts decides,
 * not a popup panel's transport-only keys); anywhere else ("other").
 */
export function menuFocus(active: EventTarget | null, ready: boolean, modal: boolean): MenuFocus {
  // The transcript's text layer undoes the project, not text: Edit's named steps, no Clip keys.
  if (isTranscriptText(active)) return "other";
  if (isTypingTarget(active)) return "typing";
  const place = ready ? editorKeyPlace(active, modal) : null;
  return place && !place.inPopup ? "editor" : "other";
}

/** What the page shows the menus now. */
export interface PageScene {
  /** The focused element (`document.activeElement`). */
  active: EventTarget | null;
  /** A modal dialog has the editor (`behindModal`, lib/editMenu.ts). */
  modal: boolean;
  /** An undo step's name, in the page's language. */
  name: (label: EditLabel) => string;
}

/** The menus' view of the page: the editor `s` as `scene` shows it. */
export function pageMenuState(s: EditorState, scene: PageScene): PageMenuState {
  const ready = s.status === "ready";
  const steps = scene.modal ? { undo: null, redo: null } : historyLabels(s);
  const clip = ready && !scene.modal ? clipMenuState(s) : { enabled: [], speed: null };
  return {
    focus: menuFocus(scene.active, ready, scene.modal),
    undo: steps.undo ? scene.name(steps.undo) : null,
    redo: steps.redo ? scene.name(steps.redo) : null,
    clip: clip.enabled,
    speed: clip.speed,
    keys: clipMenuKeys(s.retakeReview.open),
  };
}
