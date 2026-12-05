/**
 * The keys the menus show for clip actions, read off the editor's own key
 * table (./editorKeys.ts) so they can't disagree with it: for each action,
 * the key that does it in the editor as it is now (the retake review open
 * or not), named as an Electron accelerator for the desktop Clip menu
 * (electron/menu.ts, `shownShortcut`) or drawn as a glyph for the
 * timeline's context menu (./timeline/timelineMenu.ts). The editor's
 * handler (hooks/useEditorShortcuts.ts) stays the one acting on the key,
 * and a letter typed into a text field stays a letter.
 */
import { editorKeyAction, type KeyPlace, type KeyPress } from "./editorKeys";
import type { ClipAction } from "./timeline/clipActions";

/** Each clip action's key as an Electron accelerator ("S", "Shift+/", "Backspace"); none when no key does it. */
export type ClipShortcuts = Partial<Record<ClipAction, string>>;

const BARE = { shiftKey: false, metaKey: false, ctrlKey: false, altKey: false };
const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

/**
 * The keys a menu item can name, with the press each one is (a US layout: the
 * editor reads `key`, the character typed). An action gets the first that
 * does it: a bare key before its shifted one, ⌫ before Delete (as the
 * timeline's context menu shows it).
 */
export const MENU_KEYS: ReadonlyArray<readonly [accelerator: string, press: KeyPress]> = [
  ...LETTERS.map((c) => [c, { ...BARE, key: c.toLowerCase(), code: `Key${c}` }] as const),
  ...LETTERS.map((c) => [`Shift+${c}`, { ...BARE, key: c, code: `Key${c}`, shiftKey: true }] as const),
  ...[..."0123456789"].map((d) => [d, { ...BARE, key: d, code: `Digit${d}` }] as const),
  ["/", { ...BARE, key: "/", code: "Slash" }],
  ["Shift+/", { ...BARE, key: "?", code: "Slash", shiftKey: true }],
  ["Backspace", { ...BARE, key: "Backspace", code: "Backspace" }],
  ["Delete", { ...BARE, key: "Delete", code: "Delete" }],
];

/** Worked out once for each state of the review (the key table doesn't change). */
const shortcutsByReview = new Map<boolean, Readonly<ClipShortcuts>>();
const glyphsByReview = new Map<boolean, Readonly<Partial<Record<ClipAction, string>>>>();

/**
 * The key that does each clip action in the editor's body (not a text field,
 * a popup or a control), with the retake review open or not: while it's open,
 * D and P are its own, so a menu doesn't claim them.
 */
export function clipShortcuts(review: boolean): Readonly<ClipShortcuts> {
  const known = shortcutsByReview.get(review);
  if (known) return known;
  const place: KeyPlace = { inPopup: false, ownSpace: false, onControl: false, review };
  const out: ClipShortcuts = {};
  for (const [accelerator, press] of MENU_KEYS) {
    const action = editorKeyAction(press, place);
    if (action?.kind === "clip" && out[action.action] === undefined) out[action.action] = accelerator;
  }
  shortcutsByReview.set(review, Object.freeze(out));
  return out;
}

/** Glyphs for the keys an accelerator names by word. */
const GLYPHS: Record<string, string> = { Backspace: "⌫", Delete: "⌦", Shift: "⇧" };

/** How a menu draws a key an accelerator names (one of `MENU_KEYS`): "S", "⇧/", "⇧D", "⌫". */
export function shortcutGlyph(accelerator: string): string {
  return accelerator
    .split("+")
    .map((part) => GLYPHS[part] ?? part)
    .join("");
}

/**
 * What `aria-keyshortcuts` names a key a menu draws as `glyph`
 * (`shortcutGlyph`'s, or ↵ for Return): its modifiers, then the key's own
 * name, as `KeyboardEvent.key` has it. "⇧/" is "Shift+?", the character
 * Shift+/ types.
 */
export function glyphKeyName(glyph: string): string {
  const shifted = glyph.startsWith("⇧");
  const key = shifted ? glyph.slice(1) : glyph;
  const name = { "⌫": "Backspace", "⌦": "Delete", "↵": "Enter" }[key] ?? (shifted && key === "/" ? "?" : key);
  return shifted ? `Shift+${name}` : name;
}

/** The glyph for the key that does each clip action in the editor's body, the retake review open or not (`clipShortcuts`). */
export function clipShortcutGlyphs(review: boolean): Readonly<Partial<Record<ClipAction, string>>> {
  const known = glyphsByReview.get(review);
  if (known) return known;
  const glyphs: Partial<Record<ClipAction, string>> = {};
  for (const [action, accelerator] of Object.entries(clipShortcuts(review)) as Array<[ClipAction, string]>) {
    glyphs[action] = shortcutGlyph(accelerator);
  }
  glyphsByReview.set(review, Object.freeze(glyphs));
  return glyphs;
}
