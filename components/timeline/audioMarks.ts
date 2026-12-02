/**
 * Where the timeline marks the audio tools, as plain numbers in the track's
 * pixels (x = time × pps): the volume set on selections (louder, quieter,
 * muted) and the passages voice leveling lifts or lowers.
 *
 * Marks only cover what the edit still plays. A cut already shows as removed,
 * so a mark stops at its edges, and leveling isn't shown where a mute
 * silences it anyway (as in the transcript).
 *
 * Zoomed out, a volume mark never gets thinner than MIN_MARK_PX. Touching
 * marks at the same level read as one, and changes too narrow to tell apart
 * gather into one mark that says how many there are. A label only shows when
 * it fits inside the part of its mark that plays, and stays in view while
 * that part is.
 *
 * No React and no store, so tests import it directly.
 */
import type { LevelingPassage } from "@/lib/audio/leveler";
import type { VolumeRegion } from "@/lib/audio/regions";
import type { MessageKey } from "@/lib/i18n";
import type { TimeRange } from "@/lib/types";

/** Narrowest a volume mark is drawn, so a short change stays visible and clickable. */
export const MIN_MARK_PX = 6;
/** Marks closer than this join (same level) or gather (too narrow to tell apart). */
export const JOIN_GAP_PX = 2;
/** A change narrower than this can't be told from a neighbour that touches it. */
export const SOLO_MIN_PX = 14;
/** Room a label keeps from the start and end of what it labels. */
export const LABEL_INSET_PX = 3;
/** Same-direction leveling tints closer than this are drawn as one. */
const TINT_JOIN_PX = 1.5;
/** Parts of one mark closer than this (a cut too short to see) are drawn as one. */
const PIECE_JOIN_PX = 1;

// ---------------------------------------------------------------------------
// Ranges
// ---------------------------------------------------------------------------

/** The parts of [start, end) inside `ranges` (sorted, non-overlapping), in order. */
export function clipToRanges(start: number, end: number, ranges: readonly TimeRange[]): TimeRange[] {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  const out: TimeRange[] = [];
  for (let i = lo; i < ranges.length && ranges[i].start < end; i++) {
    const s = Math.max(start, ranges[i].start);
    const e = Math.min(end, ranges[i].end);
    if (e > s) out.push({ start: s, end: e });
  }
  return out;
}

/** `ranges` with `holes` taken out (both sorted and non-overlapping). */
export function subtractRanges(ranges: readonly TimeRange[], holes: readonly TimeRange[]): TimeRange[] {
  const out: TimeRange[] = [];
  let h = 0;
  for (const range of ranges) {
    let start = range.start;
    while (h < holes.length && holes[h].end <= start) h++;
    for (let k = h; k < holes.length && holes[k].start < range.end; k++) {
      if (holes[k].start > start) out.push({ start, end: holes[k].start });
      start = Math.max(start, holes[k].end);
    }
    if (range.end > start) out.push({ start, end: range.end });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Volume on selections
// ---------------------------------------------------------------------------

export type VolumeKind = "louder" | "quieter" | "muted";

/** What a region sets the volume to. */
export interface VolumeLevel {
  muted: boolean;
  /** Gain in dB while not muted. */
  gainDb: number;
}

/** Null for 0 dB unmuted, which changes nothing (only a hand-edited project has one). */
export function volumeKind(level: VolumeLevel): VolumeKind | null {
  if (level.muted) return "muted";
  if (level.gainDb > 0) return "louder";
  return level.gainDb < 0 ? "quieter" : null;
}

function sameLevel(a: VolumeLevel, b: VolumeLevel): boolean {
  return a.muted === b.muted && (a.muted || Math.abs(a.gainDb - b.gainDb) < 1e-6);
}

/** A stretch of a mark that plays, drawn in its own region's style. */
export interface VolumePiece {
  x: number;
  width: number;
  kind: VolumeKind;
}

export interface VolumeMark {
  /** Stable while the layout holds: the first region's id. */
  key: string;
  /** Extent in track pixels, at least MIN_MARK_PX wide. */
  x: number;
  width: number;
  /** Where the first change starts to play, in seconds: what clicking the mark seeks to. */
  start: number;
  /** What to draw, left to right, each piece at least 1 px wide. */
  pieces: VolumePiece[];
  /** The level all its regions set, or null when they differ. */
  level: VolumeLevel | null;
  /** How many regions it stands for. */
  count: number;
}

const rightOf = (p: { x: number; width: number }) => p.x + p.width;

/** A mark's extent as drawn: widened about its centre to MIN_MARK_PX. */
function drawnSpan(x: number, width: number): { left: number; right: number } {
  if (width >= MIN_MARK_PX) return { left: x, right: x + width };
  const centre = x + width / 2;
  return { left: centre - MIN_MARK_PX / 2, right: centre + MIN_MARK_PX / 2 };
}

/** Join pieces of a kind that (nearly) touch; nothing thinner than 1 px. */
function tidyPieces(pieces: readonly VolumePiece[]): VolumePiece[] {
  const out: VolumePiece[] = [];
  for (const piece of pieces) {
    const last = out[out.length - 1];
    if (last && last.kind === piece.kind && piece.x - rightOf(last) < PIECE_JOIN_PX) {
      last.width = Math.max(rightOf(last), rightOf(piece)) - last.x;
    } else {
      out.push({ ...piece });
    }
  }
  for (const piece of out) piece.width = Math.max(1, piece.width);
  return out;
}

/** The kind covering the most of `pieces`: how a mark too narrow for its parts is drawn. */
function mainKind(pieces: readonly VolumePiece[]): VolumeKind {
  const total = new Map<VolumeKind, number>();
  for (const p of pieces) total.set(p.kind, (total.get(p.kind) ?? 0) + p.width);
  let best = pieces[0].kind;
  for (const [kind, width] of total) if (width > (total.get(best) ?? 0)) best = kind;
  return best;
}

/**
 * The volume regions as marks at `pps`, left to right, over the parts of
 * them `keep` still plays (`keep` is the edit's kept ranges).
 */
export function layoutVolumeMarks(
  regions: readonly VolumeRegion[],
  keep: readonly TimeRange[],
  pps: number
): VolumeMark[] {
  if (!(pps > 0)) return [];
  const marks: VolumeMark[] = [];
  // The widest region in the last mark: only a mark of narrow ones gathers more.
  let widest = 0;
  for (const region of [...regions].sort((a, b) => a.start - b.start)) {
    const level: VolumeLevel = { muted: region.muted, gainDb: region.gainDb };
    const kind = volumeKind(level);
    if (!kind) continue;
    const parts = clipToRanges(region.start, region.end, keep);
    if (parts.length === 0) continue;
    const pieces = parts.map((p) => ({ x: p.start * pps, width: (p.end - p.start) * pps, kind }));
    const x = pieces[0].x;
    const width = rightOf(pieces[pieces.length - 1]) - x;

    const prev = marks[marks.length - 1];
    if (prev && drawnSpan(x, width).left - drawnSpan(prev.x, prev.width).right < JOIN_GAP_PX) {
      const same = prev.level !== null && sameLevel(prev.level, level);
      const crowded = widest < SOLO_MIN_PX && width < SOLO_MIN_PX;
      if (same || crowded) {
        prev.width = Math.max(rightOf(prev), x + width) - prev.x;
        prev.pieces.push(...pieces);
        if (!same) prev.level = null;
        prev.count++;
        widest = Math.max(widest, width);
        continue;
      }
    }
    marks.push({ key: `volume-${region.id}`, x, width, start: parts[0].start, pieces, level, count: 1 });
    widest = width;
  }

  for (const mark of marks) {
    mark.pieces = tidyPieces(mark.pieces);
    if (mark.width < MIN_MARK_PX) {
      const { left } = drawnSpan(mark.x, mark.width);
      mark.pieces = [{ x: left, width: MIN_MARK_PX, kind: mainKind(mark.pieces) }];
      mark.x = left;
      mark.width = MIN_MARK_PX;
    }
  }
  return marks;
}

// ---------------------------------------------------------------------------
// Labels and tooltips
// ---------------------------------------------------------------------------

/** The typographic minus and the space that keeps a value with its unit, as the audio panel prints them. */
const MINUS = "−";
const NBSP = " ";

/** A gain as the audio panel prints it: "+6 dB", "−4 dB", "0 dB"; without the unit, "+6". */
export function gainText(db: number, unit = true): string {
  const n = Math.round(db);
  const value = n === 0 || !Number.isFinite(n) ? "0" : n < 0 ? `${MINUS}${-n}` : `+${n}`;
  return unit ? `${value}${NBSP}dB` : value;
}

/** Label type size, px. */
const LABEL_FONT_PX = 10;
/** Horizontal padding inside a label, both sides together. */
const LABEL_PAD_PX = 8;
/** The muted icon and the gap after it. */
const LABEL_ICON_PX = 10;
const LABEL_ICON_GAP_PX = 2;

/**
 * Roughly how wide `text` sets in the label type: generous, so a label that
 * "fits" never clips. CJK characters are a full em, Latin ones about 0.62.
 */
export function estimateTextPx(text: string): number {
  let em = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    em += code >= 0x2e80 ? 1 : ch === " " || ch === NBSP ? 0.3 : 0.62;
  }
  return Math.ceil(em * LABEL_FONT_PX);
}

/** What a volume mark's label shows, and where it sits (track px, left edge). */
export interface VolumeLabel {
  x: number;
  /** The muted icon. */
  icon: boolean;
  text: string | null;
}

export function labelWidth(label: Pick<VolumeLabel, "icon" | "text">): number {
  const icon = label.icon ? LABEL_ICON_PX + (label.text ? LABEL_ICON_GAP_PX : 0) : 0;
  return LABEL_PAD_PX + icon + (label.text ? estimateTextPx(label.text) : 0);
}

/**
 * The label for `mark`: the fullest that fits in the first piece with room
 * for one ("+6 dB", then "+6"; the muted icon with `mutedText`, then alone).
 * Null for a mark that gathers different levels, or with no room.
 *
 * A label stays in view while its change is: scrolled past `viewLeft` (track
 * px), it sticks to that edge until the end of its piece pushes it out, then
 * moves on to the next piece with room.
 */
export function volumeLabel(mark: VolumeMark, mutedText: string, viewLeft = -Infinity): VolumeLabel | null {
  const { level } = mark;
  if (!level) return null;
  const options = level.muted
    ? [
        { icon: true, text: mutedText },
        { icon: true, text: null },
      ]
    : [
        { icon: false, text: gainText(level.gainDb) },
        { icon: false, text: gainText(level.gainDb, false) },
      ];
  let passed: VolumeLabel | null = null;
  for (const piece of mark.pieces) {
    const fit = options.find((o) => labelWidth(o) <= piece.width - 2 * LABEL_INSET_PX);
    if (!fit) continue;
    const furthest = rightOf(piece) - LABEL_INSET_PX - labelWidth(fit);
    const label = { x: Math.min(Math.max(piece.x, viewLeft) + LABEL_INSET_PX, furthest), ...fit };
    if (label.x >= viewLeft) return label;
    passed = label;
  }
  return passed;
}

/** A mark's tooltip and accessible name, as a message key and its values. */
export function volumeTitle(mark: VolumeMark): { key: MessageKey; params?: Record<string, string | number> } {
  if (!mark.level) return { key: "audio.timeline.changes", params: { count: mark.count } };
  if (mark.level.muted) return { key: "audio.timeline.muted" };
  return { key: "audio.timeline.volume", params: { db: gainText(mark.level.gainDb) } };
}

// ---------------------------------------------------------------------------
// Voice leveling
// ---------------------------------------------------------------------------

/** How strongly a passage is tinted, by its biggest change: as the transcript steps words (5 and 9 dB). */
export type TintStep = 1 | 2 | 3;

export function tintStep(db: number): TintStep {
  const size = Math.abs(db);
  return size < 5 ? 1 : size < 9 ? 2 : 3;
}

export interface LevelingTint {
  x: number;
  width: number;
  /** Lifted (true) or lowered. */
  lift: boolean;
  step: TintStep;
}

/**
 * Leveling passages as tints at `pps`, over what plays and isn't muted.
 * `passages` in time order (as `selectLevelingPassages` gives them).
 */
export function layoutLevelingTints(
  passages: readonly LevelingPassage[],
  keep: readonly TimeRange[],
  regions: readonly VolumeRegion[],
  pps: number
): LevelingTint[] {
  if (!(pps > 0) || passages.length === 0) return [];
  const muted = regions
    .filter((r) => r.muted)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start);
  const heard = muted.length > 0 ? subtractRanges(keep, muted) : keep;
  const out: LevelingTint[] = [];
  for (const passage of passages) {
    const lift = passage.gainDb > 0;
    const step = tintStep(passage.gainDb);
    for (const part of clipToRanges(passage.start, passage.end, heard)) {
      const x = part.start * pps;
      const right = part.end * pps;
      const last = out[out.length - 1];
      if (last && last.lift === lift && x - rightOf(last) < TINT_JOIN_PX) {
        last.width = Math.max(rightOf(last), right) - last.x;
        last.step = Math.max(last.step, step) as TintStep;
      } else {
        out.push({ x, width: right - x, lift, step });
      }
    }
  }
  for (const tint of out) tint.width = Math.max(1, tint.width);
  return out;
}
