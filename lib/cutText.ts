/**
 * Cutting user text (names, titles, labels) to a length without splitting a
 * character. Dependency-free (compiled into the Electron main process).
 */

/**
 * `text` cut to at most `max` UTF-16 units, never inside a character: a
 * surrogate pair (an emoji, say) cut in half would leave half of it, which
 * AAF writes as is and other formats as U+FFFD.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
