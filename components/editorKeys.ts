/**
 * The editor's keyboard shortcuts, as a decision: which action a key press
 * is, given where it was pressed. hooks/useEditorShortcuts.ts listens and
 * carries the action out; the timeline's context menu shows the same keys.
 *
 * - Space plays and pauses; < and > step the preview's speed; ⌘Z / ⇧⌘Z undo
 *   and redo. These work from a popup panel too (the speed control).
 * - At the playhead: S splits, P adds a pause, Q and W trim the clip's start
 *   or end to it, M adds a marker.
 * - Selection: I and O set a range's in and out at the playhead, X takes
 *   the clip under it, Esc lets go.
 * - On the selection: ⌫ deletes, D duplicates, ⇧M mutes and ⇧B bleeps it
 *   (again: back on), Return names the selected marker.
 * - / plays the selection round and round; ? (⇧/) plays around it.
 * - While the retake review is open, D and P are its: D skips, P / ⇧P play
 *   the passage (components/retakes/reviewModel.ts), wherever focus is.
 * - A key held down repeats only the speed steps and undo / redo; every
 *   other key does its thing once a press.
 */
import type { ClipAction } from "./timeline/clipActions";

/** What a shortcut does. */
export type EditorKey =
  | { kind: "play" }
  | { kind: "rate"; direction: -1 | 1 }
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "rename-marker" }
  | { kind: "clip"; action: ClipAction }
  /** A key that doesn't repeat, held down: its press already acted, the repeats are only taken. */
  | { kind: "held" };

/** The parts of a key press the decision reads (a `KeyboardEvent` has them). */
export interface KeyPress {
  key: string;
  code: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  /** An auto-repeat of a key held down. */
  repeat?: boolean;
}

/** Where it was pressed. */
export interface KeyPlace {
  /** In a popup panel (the speed control): transport keys only, nothing that edits behind it. */
  inPopup: boolean;
  /** In a panel that keeps Space for its own controls (the caption panel). */
  ownSpace: boolean;
  /** On a control that Return activates itself (a button, a link). */
  onControl: boolean;
  /** The retake review is open: its own keys are its, wherever they're pressed. */
  review: boolean;
}

const LETTERS: Record<string, ClipAction> = {
  s: "split",
  p: "add-pause",
  q: "trim-start",
  w: "trim-end",
  i: "mark-in",
  o: "mark-out",
  x: "select-clip",
  d: "duplicate",
  m: "add-marker",
};

/**
 * The retake review's own keys among the editor's: D (skip) and P / ⇧P
 * (listen). Its others (J, K, A, the arrows) aren't the editor's; ⌫, Esc
 * and Return act on a selection first, as they always do, and reach the
 * review when there's none.
 */
function reviewOwns(e: KeyPress): boolean {
  const letter = e.key.toLowerCase();
  return letter === "p" || (letter === "d" && !e.shiftKey);
}

/** Whether holding the key down repeats `action` (stepping the speed, undoing step by step) rather than doing it once. */
export function repeatsWhenHeld(action: EditorKey): boolean {
  return action.kind === "rate" || action.kind === "undo" || action.kind === "redo";
}

/** The shortcut a key press is, or null when it isn't one of the editor's. */
export function editorKeyAction(e: KeyPress, place: KeyPlace): EditorKey | null {
  const action = pressAction(e, place);
  // Holding D shouldn't stack copies, nor ⇧M toggle mute (an undo step each) on every repeat.
  return action && e.repeat && !repeatsWhenHeld(action) ? { kind: "held" } : action;
}

function pressAction(e: KeyPress, place: KeyPlace): EditorKey | null {
  if (e.code === "Space" && !place.ownSpace && !e.metaKey && !e.ctrlKey && !e.altKey) return { kind: "play" };
  // Some layouts (Windows AltGr = Ctrl+Alt) need modifiers to type < or >;
  // only a bare Ctrl / ⌘ chord belongs to something else.
  if ((e.key === "<" || e.key === ">") && !e.metaKey && !(e.ctrlKey && !e.altKey)) {
    return { kind: "rate", direction: e.key === ">" ? 1 : -1 };
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z") return { kind: e.shiftKey ? "redo" : "undo" };
  if (place.inPopup || e.metaKey || e.ctrlKey || e.altKey) return null;
  if (place.review && reviewOwns(e)) return null;
  if (e.key === "Delete" || e.key === "Backspace") return { kind: "clip", action: "delete" };
  if (e.key === "Escape") return { kind: "clip", action: "clear-selection" };
  if (e.key === "Enter" && !place.onControl) return { kind: "rename-marker" };
  // By the character typed, so a layout that types "/" with Shift still plays the range.
  if (e.key === "/") return { kind: "clip", action: "play-range" };
  if (e.key === "?") return { kind: "clip", action: "play-around" };
  if (e.shiftKey && (e.key === "M" || e.key === "m")) return { kind: "clip", action: "mute" };
  if (e.shiftKey && (e.key === "B" || e.key === "b")) return { kind: "clip", action: "bleep" };
  const letter = LETTERS[e.key.toLowerCase()];
  return letter ? { kind: "clip", action: letter } : null;
}
