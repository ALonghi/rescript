/**
 * Speed: stretches of the recording that play faster or slower, as regions
 * of original time (`SpeedRegion`), and the time map they make.
 *
 * A region says how its media plays wherever the edit plays it in place; a
 * duplicated or moved section carries its own rate (lib/insertions.ts), set
 * from the regions it was copied from. Every clock that turns original time
 * into played time (the timeline's track, the edited timeline the export
 * runs on) goes through `rateMap`, so speed shortens or lengthens the edit
 * the same way everywhere: export, preview, captions and markers.
 *
 * Audio keeps its pitch (the export's `atempo`, the preview's
 * `preservesPitch`); video plays its frames faster or slower (`setpts`).
 *
 * Dependency-free (compiled into the Electron main process).
 */

/**
 * A stretch of the original media that plays faster (rate > 1) or slower.
 * Regions never overlap; outside them, media plays at 1×. (Declared here,
 * not in ./types, so the Electron main process can compile this module.)
 */
export interface SpeedRegion {
  id: number;
  start: number;
  end: number;
  rate: number;
}

/** [start, end) in original media seconds (as ./types `TimeRange`). */
interface TimeRange {
  start: number;
  end: number;
}

/** The speeds the menus offer. */
export const SPEED_PRESETS = [0.5, 0.75, 1.25, 1.5, 2] as const;
/** Slowest and fastest a section may play. */
export const MIN_RATE = 0.25;
export const MAX_RATE = 4;
/** Shortest stretch a speed can be set on, seconds. */
export const MIN_SPEED_SPAN_S = 0.02;
/** More regions than any edit has; caps what a saved project may carry. */
export const MAX_SPEED_REGIONS = 10_000;

const EPS = 1e-6;

/** A speed on the menus' grid (hundredths), within limits; 1 for anything unusable. */
export function clampRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 1;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, Math.round(rate * 100) / 100));
}

/** Whether a rate plays at normal speed. */
export function isNormalRate(rate: number): boolean {
  return Math.abs(rate - 1) < 1e-3;
}

/** "1.5×", "0.75×", "2×": a speed as the badge and the menus show it. */
export function formatRate(rate: number): string {
  return `${Number(rate.toFixed(2))}×`;
}

/**
 * Parse a speed typed by hand: "1.5", "1,5", "150%", "1.5x" or "×1.5".
 * Null when it isn't a speed the edit can play.
 */
export function parseRate(text: string): number | null {
  const t = text.trim().replace(",", ".").replace(/^[x×]\s*/i, "").replace(/\s*[x×]$/i, "");
  const percent = t.endsWith("%");
  const n = Number(percent ? t.slice(0, -1) : t);
  if (!Number.isFinite(n) || n <= 0) return null;
  const rate = percent ? n / 100 : n;
  return rate >= MIN_RATE - EPS && rate <= MAX_RATE + EPS ? clampRate(rate) : null;
}

/** Saved regions read leniently: malformed ones dropped, overlaps resolved first come first served. */
export function normalizeSpeedRegions(raw: unknown): SpeedRegion[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const valid: SpeedRegion[] = [];
  for (const item of raw.slice(0, MAX_SPEED_REGIONS)) {
    if (!item || typeof item !== "object") continue;
    const { id, start, end, rate } = item as Record<string, unknown>;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start < 0 || end - start < MIN_SPEED_SPAN_S || typeof rate !== "number") continue;
    const r = clampRate(rate);
    if (isNormalRate(r)) continue;
    seen.add(id);
    valid.push({ id, start, end, rate: r });
  }
  valid.sort((a, b) => a.start - b.start);
  const out: SpeedRegion[] = [];
  for (const r of valid) {
    const last = out[out.length - 1];
    if (last && r.start < last.end - EPS) continue;
    out.push(r);
  }
  return out;
}

/** Whether two region lists say the same thing. */
export function sameSpeedRegions(a: readonly SpeedRegion[], b: readonly SpeedRegion[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => x.id === b[i].id && x.start === b[i].start && x.end === b[i].end && x.rate === b[i].rate)
  );
}

/**
 * Play `range` at `rate` (1 takes speed off it): regions outside it are kept,
 * those overlapping it trimmed or split around it, and the result merged with
 * neighbours at the same rate that touch it. `nextId` gives fresh ids.
 */
export function setSpeed(
  regions: readonly SpeedRegion[],
  range: TimeRange,
  rate: number,
  nextId: number
): { regions: SpeedRegion[]; nextId: number } {
  const r = clampRate(rate);
  if (!(range.end - range.start >= MIN_SPEED_SPAN_S)) return { regions: [...regions], nextId };
  let id = nextId;
  const out: SpeedRegion[] = [];
  for (const g of regions) {
    if (g.end <= range.start + EPS || g.start >= range.end - EPS) {
      out.push(g);
      continue;
    }
    if (g.start < range.start - EPS) out.push({ ...g, end: range.start });
    if (g.end > range.end + EPS) out.push({ id: g.start < range.start - EPS ? id++ : g.id, start: range.end, end: g.end, rate: g.rate });
  }
  if (!isNormalRate(r)) out.push({ id: id++, start: range.start, end: range.end, rate: r });
  out.sort((a, b) => a.start - b.start);
  // Touching neighbours at the same speed are one region.
  const merged: SpeedRegion[] = [];
  for (const g of out) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.end - g.start) < EPS && last.rate === g.rate) last.end = g.end;
    else merged.push({ ...g });
  }
  return { regions: merged.filter((g) => g.end - g.start >= MIN_SPEED_SPAN_S), nextId: id };
}

/** The regions overlapping `range`, clipped to it (for copying a section with its speed). */
export function speedWithin(regions: readonly SpeedRegion[], range: TimeRange): SpeedRegion[] {
  return regions
    .filter((g) => g.end > range.start + EPS && g.start < range.end - EPS)
    .map((g) => ({ ...g, start: Math.max(g.start, range.start), end: Math.min(g.end, range.end) }));
}

/** A stretch of original time at one rate. */
export interface RatePiece {
  start: number;
  end: number;
  rate: number;
}

/** Original time to played time, with the edit's speed regions. */
export interface RateMap {
  /** Whether any region changes the speed (false: the identity). */
  readonly any: boolean;
  /** The rate at original time `t` (1 outside every region). */
  rateAt(t: number): number;
  /** Seconds it takes to play from 0 to `t`. */
  stretch(t: number): number;
  /** The original time `u` seconds of playing reaches (the inverse of `stretch`). */
  unstretch(u: number): number;
  /** [start, end) cut where the rate changes, each piece with its rate. */
  split(start: number, end: number): RatePiece[];
}

/** Index of the last region starting at or before `t` (regions sorted), or -1. */
function lastStartingBy(starts: readonly number[], t: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** The time map of `regions` (sorted, non-overlapping: `normalizeSpeedRegions`). */
export function rateMap(regions: readonly SpeedRegion[]): RateMap {
  const list = regions.filter((g) => !isNormalRate(g.rate) && g.end > g.start);
  if (list.length === 0) return NORMAL_SPEED;
  const starts = list.map((g) => g.start);
  // Played time the regions before each one add (negative when they're fast).
  const extra = [0];
  for (const g of list) extra.push(extra[extra.length - 1] + (g.end - g.start) * (1 / g.rate - 1));
  const stretchedStarts = list.map((g, i) => g.start + extra[i]);
  const rateAt = (t: number) => {
    const i = lastStartingBy(starts, t);
    return i >= 0 && t < list[i].end ? list[i].rate : 1;
  };
  return {
    any: true,
    rateAt,
    stretch: (t) => {
      const i = lastStartingBy(starts, t);
      if (i < 0) return t;
      const g = list[i];
      return t + extra[i] + (Math.min(t, g.end) - g.start) * (1 / g.rate - 1);
    },
    unstretch: (u) => {
      const i = lastStartingBy(stretchedStarts, u);
      if (i < 0) return u;
      const g = list[i];
      const played = (g.end - g.start) / g.rate;
      if (u < stretchedStarts[i] + played) return g.start + (u - stretchedStarts[i]) * g.rate;
      return u - extra[i + 1];
    },
    split: (start, end) => {
      const out: RatePiece[] = [];
      let cursor = start;
      let i = Math.max(0, lastStartingBy(starts, start));
      while (cursor < end - EPS) {
        const g = list[i];
        if (!g || g.start >= end - EPS) {
          out.push({ start: cursor, end, rate: 1 });
          break;
        }
        if (g.end <= cursor + EPS) {
          i++;
          continue;
        }
        if (g.start > cursor + EPS) {
          out.push({ start: cursor, end: Math.min(g.start, end), rate: 1 });
          cursor = Math.min(g.start, end);
          continue;
        }
        const pieceEnd = Math.min(g.end, end);
        out.push({ start: cursor, end: pieceEnd, rate: g.rate });
        cursor = pieceEnd;
        i++;
      }
      return out;
    },
  };
}

/** The time map without any speed change. */
export const NORMAL_SPEED: RateMap = {
  any: false,
  rateAt: () => 1,
  stretch: (t) => t,
  unstretch: (u) => u,
  split: (start, end) => (end > start + EPS ? [{ start, end, rate: 1 }] : []),
};

/**
 * `atempo` filters that change the tempo by `rate` keeping the pitch: one
 * stage per factor of 2 (atempo's own range is 0.5 to 2 in every ffmpeg this
 * runs on, and a chain sounds cleaner than one big step). Empty at 1×.
 */
export function atempoChain(rate: number): string[] {
  if (isNormalRate(rate)) return [];
  const out: string[] = [];
  let left = rate;
  while (left > 2 + EPS) {
    out.push("atempo=2");
    left /= 2;
  }
  while (left < 0.5 - EPS) {
    out.push("atempo=0.5");
    left /= 0.5;
  }
  if (!isNormalRate(left)) out.push(`atempo=${Number(left.toFixed(6))}`);
  return out;
}
