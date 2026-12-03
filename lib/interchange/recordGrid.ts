/**
 * Where items played back to back land on a whole-unit grid (frames, or
 * samples): the timeline positions interchange files write.
 *
 * Each boundary is the exact edited time rounded onto the grid, and each
 * item gets the difference between its two boundaries. Rounding each item's
 * length on its own instead lets the error pile up: at 25 fps a 0.5 s pause
 * is 12.5 frames, rounded to 13, so ten of them put everything after them
 * 0.2 s later than the rendered export, its subtitles and its markers.
 * Here no boundary is ever more than half a unit from where it plays (or,
 * where `min` makes an item longer than it is, until the next boundary that
 * has room catches up).
 */

/** An item's length in seconds, and the fewest units it may take. */
export interface GridItem {
  seconds: number;
  min?: number;
}

/** Each item's length in whole units at `unitsPerSecond`, in order. */
export function gridLengths(items: readonly GridItem[], unitsPerSecond: number): number[] {
  const out: number[] = [];
  let exact = 0;
  let cursor = 0;
  for (const item of items) {
    exact += Math.max(0, item.seconds);
    const end = Math.max(cursor + (item.min ?? 0), Math.round(exact * unitsPerSecond));
    out.push(end - cursor);
    cursor = end;
  }
  return out;
}
