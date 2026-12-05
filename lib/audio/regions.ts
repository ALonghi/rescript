/**
 * Volume on a selection: stretches of original media time turned up, down or
 * muted. A mute removes the sound only — the time, and the video over it,
 * stay. Regions never overlap: setting a selection's volume replaces whatever
 * the regions under it said, splitting the ones it only partly covers.
 *
 * Dependency-free (the Electron main process compiles lib/audio).
 */

export interface VolumeRegion {
  id: number;
  /** Original media seconds, start < end. */
  start: number;
  end: number;
  /** Gain in dB while not muted. */
  gainDb: number;
  muted: boolean;
  /** Muted with a bleep over it (lib/audio/muteFill.ts). Only set on muted regions. */
  bleep?: true;
}

/** What a selection's volume is set to. `gainDb: 0, muted: false` clears it. */
export interface VolumeChange {
  gainDb: number;
  muted: boolean;
  /** Lay a bleep over the mute. Ignored unless `muted`. */
  bleep?: boolean;
}

/** Range the selection volume control offers, in dB. */
export const VOLUME_MIN_DB = -24;
export const VOLUME_MAX_DB = 12;

/**
 * How far a selection's region reaches past its first and last word into the
 * pauses around them (never past halfway to the neighbouring word), so a word's
 * breath and decay go with it.
 */
export const REGION_EDGE_PAD_S = 0.08;

/** The parts of a word a region needs; structurally a lib/types `Word`. */
export interface TimedWord {
  id: number;
  start: number;
  end: number;
}

const EPS = 1e-6;

export function clampVolumeDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.min(VOLUME_MAX_DB, Math.max(VOLUME_MIN_DB, Math.round(db * 10) / 10));
}

/**
 * The time ranges a word selection covers: one per run of consecutive
 * selected words, each padded into the pauses around it (see
 * {@link REGION_EDGE_PAD_S}). `words` is the transcript in order.
 */
export function selectionSpans(
  words: readonly TimedWord[],
  ids: readonly number[],
  duration: number
): Array<{ start: number; end: number }> {
  const selected = new Set(ids);
  const spans: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < words.length) {
    if (!selected.has(words[i].id)) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < words.length && selected.has(words[j + 1].id)) j++;
    const first = words[i];
    const last = words[j];
    const prev = words[i - 1];
    const next = words[j + 1];
    const before = prev ? Math.max(prev.end, (prev.end + first.start) / 2) : 0;
    const after = next ? Math.min(next.start, (last.end + next.start) / 2) : duration;
    const start = Math.max(0, Math.min(first.start, Math.max(before, first.start - REGION_EDGE_PAD_S)));
    let end = Math.max(last.end, Math.min(after, last.end + REGION_EDGE_PAD_S));
    if (duration > 0) end = Math.min(end, Math.max(duration, last.end));
    if (end - start > EPS) spans.push({ start, end });
    i = j + 1;
  }
  return spans;
}

/** `regions` with [start, end) cut out of them; partly covered regions keep their outside parts. */
function carve(
  regions: readonly VolumeRegion[],
  start: number,
  end: number,
  nextId: number
): { regions: VolumeRegion[]; nextId: number } {
  const out: VolumeRegion[] = [];
  let id = nextId;
  for (const r of regions) {
    if (r.end <= start + EPS || r.start >= end - EPS) {
      out.push(r);
      continue;
    }
    if (r.start < start - EPS) out.push({ ...r, end: start });
    if (r.end > end + EPS) out.push({ ...r, id: id++, start: end });
  }
  return { regions: out, nextId: id };
}

function sameLevel(a: VolumeRegion, b: VolumeRegion): boolean {
  if (a.muted !== b.muted) return false;
  return a.muted ? !!a.bleep === !!b.bleep : Math.abs(a.gainDb - b.gainDb) < 1e-6;
}

/** Join touching regions that set the same level, so one selection stays one region. */
function mergeTouching(regions: VolumeRegion[]): VolumeRegion[] {
  const sorted = [...regions].sort((a, b) => a.start - b.start);
  const out: VolumeRegion[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start - last.end < EPS && sameLevel(last, r)) {
      out[out.length - 1] = { ...last, end: Math.max(last.end, r.end) };
    } else {
      out.push(r);
    }
  }
  return out;
}

/**
 * Set the volume of `spans` (from {@link selectionSpans}). Returns the same
 * array when nothing changes, so callers can skip an undo step.
 */
export function applyVolumeChange(
  regions: readonly VolumeRegion[],
  spans: ReadonlyArray<{ start: number; end: number }>,
  change: VolumeChange,
  nextId: number
): { regions: VolumeRegion[]; nextId: number } {
  const gainDb = clampVolumeDb(change.gainDb);
  const clears = !change.muted && gainDb === 0;
  let current = [...regions];
  let id = nextId;
  for (const span of spans) {
    const carved = carve(current, span.start, span.end, id);
    current = carved.regions;
    id = carved.nextId;
    if (!clears) {
      const bleep = change.muted && change.bleep ? { bleep: true as const } : {};
      current.push({ id: id++, start: span.start, end: span.end, gainDb, muted: change.muted, ...bleep });
    }
  }
  const merged = mergeTouching(current);
  if (sameRegions(merged, regions)) return { regions: regions as VolumeRegion[], nextId };
  return { regions: merged, nextId: id };
}

/** Same spans at the same levels (ids aside), in any order. */
export function sameRegions(a: readonly VolumeRegion[], b: readonly VolumeRegion[]): boolean {
  if (a.length !== b.length) return false;
  const sb = [...b].sort((x, y) => x.start - y.start);
  return a.every(
    (r, i) =>
      Math.abs(r.start - sb[i].start) < EPS && Math.abs(r.end - sb[i].end) < EPS && sameLevel(r, sb[i])
  );
}

/**
 * The volume a selection currently has: the level of the region(s) covering
 * it, `mixed` when its parts differ (or only part of it is covered), and
 * 0 dB unmuted when nothing covers it.
 */
export function volumeOfSpans(
  regions: readonly VolumeRegion[],
  spans: ReadonlyArray<{ start: number; end: number }>
): VolumeChange & { mixed: boolean } {
  let level: VolumeChange | null = null;
  let mixed = false;
  const note = (next: VolumeChange) => {
    if (!level) level = next;
    else if (
      level.muted !== next.muted ||
      (next.muted ? !!level.bleep !== !!next.bleep : level.gainDb !== next.gainDb)
    ) {
      mixed = true;
    }
  };
  for (const span of spans) {
    let covered = 0;
    for (const r of regions) {
      const overlap = Math.min(r.end, span.end) - Math.max(r.start, span.start);
      if (overlap <= EPS) continue;
      covered += overlap;
      note({ gainDb: r.gainDb, muted: r.muted, ...(r.bleep ? { bleep: true } : {}) });
    }
    if (covered < span.end - span.start - 0.02) note({ gainDb: 0, muted: false });
  }
  const result: VolumeChange = level ?? { gainDb: 0, muted: false };
  return { ...result, mixed };
}

/**
 * More volume regions than any edit has (selections whose volume was set,
 * touching ones at one level joined): caps what a saved project or bundle may
 * carry, as the other normalizers cap theirs.
 */
export const MAX_VOLUME_REGIONS = 10_000;

/**
 * Largest saved id kept. New regions number on from the largest id, so one
 * near the end of the safe integers would soon give two regions one id.
 */
const MAX_KEPT_ID = 2 ** 52;

/**
 * Regions from a saved project or bundle, as the editor keeps them: malformed
 * entries dropped, gains clamped, overlaps (only a hand-edited file has them)
 * resolved with the later entry winning, as setting them in order would
 * leave them, touching regions at one level joined (as
 * {@link applyVolumeChange} keeps them), in time order, with unique ids (the
 * saved ones where they can stay). The first {@link MAX_VOLUME_REGIONS}
 * entries are read and the first {@link MAX_VOLUME_REGIONS} regions in time
 * kept, in O(n log n), so a file with any number of them opens at once.
 */
export function normalizeVolumeRegions(raw: unknown): VolumeRegion[] {
  if (!Array.isArray(raw)) return [];
  const entries: VolumeRegion[] = [];
  for (const item of raw.slice(0, MAX_VOLUME_REGIONS)) {
    if (!item || typeof item !== "object") continue;
    const { id, start, end, gainDb, muted, bleep } = item as Record<string, unknown>;
    if (typeof start !== "number" || typeof end !== "number") continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    entries.push({
      id: typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= MAX_KEPT_ID ? id : 0,
      start,
      end,
      gainDb: typeof gainDb === "number" ? clampVolumeDb(gainDb) : 0,
      muted: muted === true,
      ...(muted === true && bleep === true ? { bleep: true as const } : {}),
    });
  }
  // Ids in time order: a saved one stays with the first region that has it.
  let nextId = entries.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  const taken = new Set<number>();
  const out = mergeTouching(paintInOrder(entries)).map((r) => {
    if (r.id > 0 && !taken.has(r.id)) {
      taken.add(r.id);
      return r;
    }
    return { ...r, id: nextId++ };
  });
  return out.slice(0, MAX_VOLUME_REGIONS);
}

/**
 * What's left of each of `entries` once they're laid one over the other in
 * order, each later one on top: the stretches still showing, in time order.
 * The entries' ends cut time into cells; going from the last entry back to
 * the first, each one takes the cells under it that no later one has taken.
 * A union-find over the cells skips the taken ones, so each cell is taken
 * once: O(n log n) for n entries, where carving each one out of the rest
 * (as {@link applyVolumeChange} does for a few spans) would be O(n²).
 */
function paintInOrder(entries: readonly VolumeRegion[]): VolumeRegion[] {
  // Every entry's start and end, sorted, each once.
  const all = new Float64Array(entries.length * 2);
  entries.forEach((r, k) => {
    all[2 * k] = r.start;
    all[2 * k + 1] = r.end;
  });
  all.sort();
  let count = 0;
  for (let i = 0; i < all.length; i++) if (i === 0 || all[i] !== all[count - 1]) all[count++] = all[i];
  const times = all.subarray(0, count);
  const cellAt = (t: number): number => {
    let lo = 0;
    let hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const cells = Math.max(0, count - 1);
  const owner = new Int32Array(cells).fill(-1);
  // The first cell from i on that nothing has taken yet (`cells`: none left).
  const free = new Int32Array(cells + 1);
  for (let i = 0; i <= cells; i++) free[i] = i;
  const firstFree = (from: number): number => {
    let i = from;
    while (free[i] !== i) {
      free[i] = free[free[i]];
      i = free[i];
    }
    return i;
  };
  for (let k = entries.length - 1; k >= 0; k--) {
    const last = cellAt(entries[k].end);
    for (let i = firstFree(cellAt(entries[k].start)); i < last; i = firstFree(i + 1)) {
      owner[i] = k;
      free[i] = i + 1;
    }
  }
  const out: VolumeRegion[] = [];
  for (let i = 0; i < cells; ) {
    const k = owner[i];
    let j = i + 1;
    while (j < cells && owner[j] === k) j++;
    const r = k >= 0 ? entries[k] : null;
    // A sliver left where two entries' ends nearly meet goes; a tiny entry left whole stays.
    if (r && (times[j] - times[i] > EPS || (times[i] === r.start && times[j] === r.end))) {
      out.push({ ...r, start: times[i], end: times[j] });
    }
    i = j;
  }
  return out;
}
