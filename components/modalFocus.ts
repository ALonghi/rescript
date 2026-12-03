/**
 * What a modal dialog owes the keyboard, as plain rules: which controls Tab
 * stops at, and where Tab goes from either end, so focus never leaves the
 * dialog. ModalDialog.tsx applies them to the DOM; there's no DOM here, so
 * tests call them directly.
 */

/** A control Tab might stop at, as the rules need to see it. */
export interface TabCandidate {
  tabIndex: number;
  disabled: boolean;
  /** Laid out at all: a hidden control isn't a stop. */
  rendered: boolean;
  /** Set for a radio button. */
  radio?: { name: string; checked: boolean };
}

/**
 * The controls Tab stops at, in document order: rendered, enabled, not taken
 * out of the order with a negative tabindex, and one per named radio group
 * (its checked radio, or its first while none is), as browsers do.
 */
export function tabStops<T extends TabCandidate>(candidates: readonly T[]): T[] {
  const reachable = candidates.filter((c) => c.tabIndex >= 0 && !c.disabled && c.rendered);
  const checked = new Set(reachable.filter((c) => c.radio?.name && c.radio.checked).map((c) => c.radio!.name));
  const seen = new Set<string>();
  return reachable.filter((c) => {
    const name = c.radio?.name;
    if (!name) return true;
    if (checked.has(name)) return c.radio!.checked;
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/**
 * Where Tab (or Shift+Tab, `back`) takes focus from stop `at` of `count`
 * (−1 when the dialog itself has focus): to the returned stop when it has to
 * wrap round, "stay" when there's nowhere to go, or null where the browser's
 * own move stays inside.
 */
export function tabTarget(count: number, at: number, back: boolean): number | "stay" | null {
  if (count === 0) return "stay";
  if (back) return at <= 0 ? count - 1 : null;
  return at === count - 1 ? 0 : null;
}
