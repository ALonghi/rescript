/**
 * True when a keystroke belongs to a text field rather than the global
 * shortcuts. File inputs are excluded on purpose: the desktop File › Open
 * Project… menu and the transcript Import label both click a hidden
 * `<input type="file">`, which keeps focus after the picker closes — treating
 * that as "typing" silently killed the spacebar play/pause hotkey.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA") return true;
  return el.tagName === "INPUT" && (el as HTMLInputElement).type !== "file";
}

/**
 * Whether `target` is the transcript's text layer (components/TranscriptTextLayer.tsx):
 * a textarea for selection and the caret, which takes no edits of its own
 * (they're the editor's: ⌫ cuts words, ⌘Z undoes the project's history),
 * so it's a text field to the editor's bare keys but not for undo.
 */
export function isTranscriptText(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && typeof el.hasAttribute === "function" && el.hasAttribute("data-transcript-text");
}

/**
 * Whether a modal dialog (`aria-modal="true"`: the Export dialog, a project
 * bundle flow) is open in `doc`. It owns the keyboard wherever focus is: a
 * native Save panel or a control that went away can leave focus on the page
 * behind it, and a key pressed there still mustn't edit the project.
 */
export function modalOpen(doc: Pick<Document, "querySelector"> | undefined = globalThis.document): boolean {
  return !!doc?.querySelector('[aria-modal="true"]');
}

/** Where a key landed, as the editor's shortcuts read it (`KeyPlace` in components/editorKeys.ts, less the review). */
export interface EditorKeyPlace {
  /** In a popup panel (a non-modal `role="dialog"`): only the transport keys work there. */
  inPopup: boolean;
  /** In a panel marked `data-own-space`, which keeps Space for its focused control. */
  ownSpace: boolean;
  /** On a control that Return activates itself (a button, a link). */
  onControl: boolean;
}

/** `target` when it's an element (looked for by shape, so tests can pass plain objects). */
function elementOf(target: EventTarget | null): Element | null {
  return target && typeof (target as Element).closest === "function" ? (target as Element) : null;
}

/**
 * Where a key pressed at `target` lands for the editor's document-wide
 * shortcuts (hooks/useEditorShortcuts.ts), or null where they stand down:
 * typing in a text field, in an open menu (Space picks its item, S mustn't
 * edit what's behind it), and anywhere while a modal dialog is open
 * (`modal`). The desktop menus read the same answer: a bare key works as a
 * menu shortcut only where it would here.
 */
export function editorKeyPlace(target: EventTarget | null, modal: boolean): EditorKeyPlace | null {
  if (modal || isTypingTarget(target)) return null;
  const el = elementOf(target);
  const popup = el?.closest('[role="menu"], [role="dialog"]') ?? null;
  if (popup?.getAttribute("role") === "menu") return null;
  return {
    inPopup: popup !== null,
    ownSpace: popup?.hasAttribute("data-own-space") ?? false,
    onControl: !!el?.closest("button, a[href], select, [role='button']"),
  };
}
