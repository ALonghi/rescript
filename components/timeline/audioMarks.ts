/**
 * Where the timeline marks the volume changes, as plain numbers in the
 * track's pixels (x = time × pps): a bracket over each change along the top
 * of the track, and a label at its start ("+6 dB", "Muted") that opens its
 * actions. The waveform under them shows what each change does
 * (../heardWaveform.ts).
 *
 * Marks only cover what the edit still plays. A cut already shows as
 * removed, so a mark stops at its edges.
 *
 * Zoomed out, a mark never gets thinner than MIN_MARK_PX. Touching marks at
 * the same level read as one, changes too narrow to tell apart gather into
 * one mark that says how many there are, and so do marks that start too
 * close together for each to have a label. A label may run past a short
 * change into the free track before the next mark, and stays in view while
 * its change is.
 *
 * No React and no store, so tests import it directly.
 */
import type { VolumeRegion } from "@/lib/audio/regions";
import type { MessageKey } from "@/lib/i18n";
import type { TimeRange } from "@/lib/types";

/** Narrowest a volume mark is drawn, so a short change stays visible and clickable. */
export const MIN_MARK_PX = 6;
/** Marks closer than this join (same level) or gather (too narrow to tell apart). */
export const JOIN_GAP_PX = 2;
/** A change narrower than this can't be told from a neighbour that touches it. */
export const SOLO_MIN_PX = 14;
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

// ---------------------------------------------------------------------------
// Volume on selections
// ---------------------------------------------------------------------------

export type VolumeKind = "louder" | "quieter" | "muted";

/** What a region sets the volume to. */
export interface VolumeLevel {
  muted: boolean;
  /** Gain in dB while not muted. */
  gainDb: number;
  /** Muted with a tone over it (lib/audio/regions.ts): kind "muted", told apart by its text. */
  bleep?: boolean;
}

/** Null for 0 dB unmuted, which changes nothing (only a hand-edited project has one). */
export function volumeKind(level: VolumeLevel): VolumeKind | null {
  if (level.muted) return "muted";
  if (level.gainDb > 0) return "louder";
  return level.gainDb < 0 ? "quieter" : null;
}

function sameLevel(a: VolumeLevel, b: VolumeLevel): boolean {
  return a.muted === b.muted && !!a.bleep === !!b.bleep && (a.muted || Math.abs(a.gainDb - b.gainDb) < 1e-6);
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
  /** Their ids, in time order. */
  ids: number[];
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

/** Track x of a time: plain `t × pps`, or the timeline's own scale when pauses take room on it. */
export type TrackX = (t: number, side: "before" | "after") => number;

/**
 * The volume regions as marks at `pps`, left to right, over the parts of
 * them `keep` still plays (`keep` is the edit's kept ranges).
 */
export function layoutVolumeMarks(
  regions: readonly VolumeRegion[],
  keep: readonly TimeRange[],
  pps: number,
  trackX: TrackX = (t) => t * pps
): VolumeMark[] {
  if (!(pps > 0)) return [];
  const marks: VolumeMark[] = [];
  // The widest region in the last mark: only a mark of narrow ones gathers more.
  let widest = 0;
  for (const region of [...regions].sort((a, b) => a.start - b.start)) {
    const level: VolumeLevel = { muted: region.muted, gainDb: region.gainDb, ...(region.bleep ? { bleep: true } : {}) };
    const kind = volumeKind(level);
    if (!kind) continue;
    const parts = clipToRanges(region.start, region.end, keep);
    if (parts.length === 0) continue;
    const pieces = parts.map((p) => {
      const left = trackX(p.start, "after");
      return { x: left, width: Math.max(0, trackX(p.end, "before") - left), kind };
    });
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
        prev.ids.push(region.id);
        widest = Math.max(widest, width);
        continue;
      }
    }
    marks.push({
      key: `volume-${region.id}`,
      x,
      width,
      start: parts[0].start,
      pieces,
      level,
      count: 1,
      ids: [region.id],
    });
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

/**
 * `marks` with any that start closer than `minPx` after the one before
 * gathered into it, so every mark has room for at least its smallest label
 * (labels float over the track; see {@link flowLabel}). A gathered mark
 * keeps a level only when all its regions share it.
 */
export function gatherClose(marks: readonly VolumeMark[], minPx: number): VolumeMark[] {
  const out: VolumeMark[] = [];
  for (const mark of marks) {
    const last = out[out.length - 1];
    if (!last || mark.x - last.x >= minPx) {
      out.push(mark);
      continue;
    }
    out[out.length - 1] = {
      ...last,
      width: Math.max(rightOf(last), rightOf(mark)) - last.x,
      pieces: [...last.pieces, ...mark.pieces],
      level: last.level && mark.level && sameLevel(last.level, mark.level) ? last.level : null,
      count: last.count + mark.count,
      ids: [...last.ids, ...mark.ids],
    };
  }
  return out;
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

/** How a label is set: type size, padding, icon and the room kept around it (px). */
export interface LabelMetrics {
  fontPx: number;
  /** Horizontal padding, both sides together. */
  padPx: number;
  iconPx: number;
  /** Between the icon and the text. */
  iconGapPx: number;
  /** Room kept from the start of what it labels. */
  insetPx: number;
}

/** The marks' labels: pills with the change's icon, in 11 px type. */
export const MARK_LABEL: LabelMetrics = { fontPx: 11, padPx: 12, iconPx: 11, iconGapPx: 3, insetPx: 0 };

/**
 * Roughly how wide `text` sets at `fontPx`: generous, so a label that
 * "fits" never clips. CJK characters are a full em, Latin ones about 0.62.
 */
export function estimateTextPx(text: string, fontPx: number): number {
  let em = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    em += code >= 0x2e80 ? 1 : ch === " " || ch === NBSP ? 0.3 : 0.62;
  }
  return Math.ceil(em * fontPx);
}

/** What a label shows: an icon, text, or both. */
export interface LabelContent {
  icon: boolean;
  text: string | null;
}

export function labelWidth(label: LabelContent, metrics: LabelMetrics): number {
  const icon = label.icon ? metrics.iconPx + (label.text ? metrics.iconGapPx : 0) : 0;
  return metrics.padPx + icon + (label.text ? estimateTextPx(label.text, metrics.fontPx) : 0);
}

/** Room a flowing label keeps before the next mark. */
const FLOW_GAP_PX = 4;
/** A flowing label stuck to the view's edge keeps at least this much of its mark under it. */
const FLOW_HOLD_PX = 12;

/**
 * Where the fullest of `options` (fullest first) goes, for a label that may
 * run past its own mark into the free track before the next one (which
 * starts at `nextX`): what lets a label say "Muted" over a change too short
 * for the word. It starts at its mark and sticks to `viewLeft` (track px)
 * while the mark is in view, never past the mark's last FLOW_HOLD_PX. Null
 * once the mark is scrolled past, or with no room even for the last option.
 */
export function flowLabel<T extends LabelContent>(
  mark: { x: number; width: number },
  nextX: number,
  options: readonly T[],
  viewLeft: number,
  metrics: LabelMetrics
): (T & { x: number }) | null {
  const end = mark.x + mark.width;
  if (end <= viewLeft) return null;
  const x = Math.max(mark.x, Math.min(Math.max(mark.x, viewLeft), end - FLOW_HOLD_PX)) + metrics.insetPx;
  const room = nextX - FLOW_GAP_PX - x;
  const fit = options.find((o) => labelWidth(o, metrics) <= room);
  return fit ? { ...fit, x } : null;
}

/** Marks starting closer than this gather, so each keeps room for at least its icon. */
export const MARK_ROOM_PX = labelWidth({ icon: true, text: null }, MARK_LABEL) + 4;

/** The volume regions as the timeline marks them at `pps`: laid out, then gathered so every mark has room for a label. */
export function layoutChangeMarks(
  regions: readonly VolumeRegion[],
  keep: readonly TimeRange[],
  pps: number,
  trackX?: TrackX
): VolumeMark[] {
  return gatherClose(layoutVolumeMarks(regions, keep, pps, trackX), MARK_ROOM_PX);
}

/**
 * A mark's label: the fullest that fits before the next mark (at `nextX`),
 * placed as {@link flowLabel} does. Always the change's icon, with the gain
 * and its unit, then the gain alone ("+6 dB", "+6"); `mutedText` (for a
 * bleep, pass its own text: "Bleeped"); or how
 * many changes a gathered mark stands for. At the least the icon alone;
 * null with no room even for that.
 */
export function markLabel(
  mark: VolumeMark,
  nextX: number,
  mutedText: string,
  viewLeft = -Infinity
): (LabelContent & { x: number }) | null {
  const { level } = mark;
  const texts = !level ? [String(mark.count)] : level.muted ? [mutedText] : [gainText(level.gainDb), gainText(level.gainDb, false)];
  const options: LabelContent[] = [...texts.map((text) => ({ icon: true, text })), { icon: true, text: null }];
  return flowLabel(mark, nextX, options, viewLeft, MARK_LABEL);
}

/** A mark's tooltip and accessible name, as a message key and its values. */
export function volumeTitle(mark: VolumeMark): { key: MessageKey; params?: Record<string, string | number> } {
  if (!mark.level) return { key: "audio.timeline.changes", params: { count: mark.count } };
  if (mark.level.muted) return { key: mark.level.bleep ? "audio.volume.bleepTitle" : "audio.timeline.muted" };
  return { key: "audio.timeline.volume", params: { db: gainText(mark.level.gainDb) } };
}
