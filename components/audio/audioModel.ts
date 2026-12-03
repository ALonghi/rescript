/**
 * The audio tools' UI decisions, as plain functions: how levels and loudness
 * read, what each suggestion says and offers, what the audio panel leads
 * with, where the loudness meter puts its marks, which transcript words a
 * passage or a volume change covers, and when a "Listen" is over. No React
 * and no store, so tests import it directly.
 */
import type { LoudnessReadout } from "@/lib/audio/derived";
import type { LevelingPassage } from "@/lib/audio/leveler";
import type { VolumeChange, VolumeRegion } from "@/lib/audio/regions";
import { LOUDNESS_TARGETS, type AudioSettings, type LoudnessTargetId } from "@/lib/audio/settings";
import type { AudioSuggestion } from "@/lib/audio/suggestions";
import { isDisfluencyPlaceholder } from "@/lib/disfluencies";
import type { MessageKey } from "@/lib/i18n";
import type { TimeRange, Word } from "@/lib/types";

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** The typographic minus (U+2212) audio tools print: "−16 LUFS". */
const MINUS = "−";
/** Keeps a value and its unit on one line. */
const NBSP = " ";

/** A whole number with a real minus sign, never "−0"; `plus` signs positive ones. */
export function signedWhole(value: number, plus = false): string {
  const n = Math.round(value);
  if (n === 0 || !Number.isFinite(n)) return "0";
  if (n < 0) return `${MINUS}${-n}`;
  return plus ? `+${n}` : String(n);
}

/** A gain: "+6 dB", "−4 dB", "0 dB". */
export function formatGain(db: number): string {
  return `${signedWhole(db, true)}${NBSP}dB`;
}

/** A size of change whose direction the sentence gives: "15 dB" (quieter). */
export function formatDbAmount(db: number): string {
  return `${Math.abs(Math.round(db))}${NBSP}dB`;
}

/** Integrated loudness: "−31 LUFS". */
export function formatLufs(lufs: number): string {
  return `${signedWhole(lufs)}${NBSP}LUFS`;
}

/** A true-peak level: "−1 dBTP". */
export function formatDbtp(db: number): string {
  return `${signedWhole(db)}${NBSP}dBTP`;
}

/** A place in the recording, to the second: "0:06", "12:40", "1:02:03". */
export function clockTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// ---------------------------------------------------------------------------
// Suggestions and what the panel leads with
// ---------------------------------------------------------------------------

/** Lead-in before a passage (and run-out after it), so it's heard against what surrounds it. */
export const LISTEN_LEAD_S = 0.4;

type Target = Exclude<LoudnessTargetId, "off">;

/** What a suggestion card says and offers: message keys and their values. */
export interface SuggestionCopy {
  /** Stable per kind of suggestion (React key, "Listen" key). */
  id: string;
  icon: "level" | "loudness" | "centre" | "noise";
  title: MessageKey;
  body: MessageKey;
  bodyParams: Record<string, string | number>;
  action: MessageKey;
  actionParams: Record<string, string>;
  /** A stretch worth hearing before deciding (the quietest passage), or null. */
  listen: { start: number; end: number } | null;
}

const LOUDNESS_COPY: Record<Target, { title: MessageKey; quieter: MessageKey; louder: MessageKey }> = {
  podcast: {
    title: "audio.suggest.podcastTitle",
    quieter: "audio.suggest.podcastQuieter",
    louder: "audio.suggest.podcastLouder",
  },
  streaming: {
    title: "audio.suggest.streamingTitle",
    quieter: "audio.suggest.streamingQuieter",
    louder: "audio.suggest.streamingLouder",
  },
  broadcast: {
    title: "audio.suggest.broadcastTitle",
    quieter: "audio.suggest.broadcastQuieter",
    louder: "audio.suggest.broadcastLouder",
  },
};

/**
 * `liveLufs` is the loudness readout's unrounded estimate: when known, the
 * card quotes it (and the change from it) so it agrees with the meter beside
 * it, which a suggestion's own value, rounded to 0.1 LU, may not.
 */
export function suggestionCopy(s: AudioSuggestion, liveLufs: number | null = null): SuggestionCopy {
  if (s.kind === "level-voice") {
    return {
      id: "level-voice",
      icon: "level",
      title: "audio.suggest.levelTitle",
      body: s.quietPassages === 1 ? "audio.suggest.levelOne" : "audio.suggest.levelMany",
      bodyParams: { count: s.quietPassages, db: formatDbAmount(s.quietestDb) },
      action: "audio.suggest.levelAction",
      actionParams: {},
      listen: {
        start: Math.max(0, s.quietestAt - LISTEN_LEAD_S),
        end: s.quietestEnd + LISTEN_LEAD_S,
      },
    };
  }
  const copy = LOUDNESS_COPY[s.target];
  const target = LOUDNESS_TARGETS[s.target];
  const current = liveLufs ?? s.currentLufs;
  const change = liveLufs === null ? s.changeDb : target - liveLufs;
  return {
    id: `loudness-${s.target}`,
    icon: "loudness",
    title: copy.title,
    body: change > 0 ? copy.quieter : copy.louder,
    bodyParams: { lufs: formatLufs(current), db: formatDbAmount(change) },
    action: "audio.suggest.useTarget",
    actionParams: { lufs: formatLufs(target) },
    listen: null,
  };
}

/** Whether the media's audio has been analysed: ready, still coming, or there is none. */
/**
 * `failed`: extracting the audio failed (the editor is in its error state),
 * which says nothing about whether the file has audio, so it isn't `none`.
 */
export type AnalysisState = "ready" | "pending" | "none" | "failed";

export function analysisState(s: {
  audioAnalysis: unknown;
  status: string;
}): AnalysisState {
  if (s.audioAnalysis) return "ready";
  if (s.status === "error") return "failed";
  // The audio is extracted (and analysed) while the editor prepares the media.
  return s.status === "idle" || s.status === "preparing" ? "pending" : "none";
}

/** What the audio panel leads with; `T` is what it suggests (suggestions, and the audio check's fixes). */
export type AudioLead<T = AudioSuggestion> =
  | { kind: "pending" }
  | { kind: "none" }
  | { kind: "failed" }
  | { kind: "suggest"; suggestions: readonly T[] }
  | { kind: "enhanced" }
  | { kind: "balanced" };

/** Whether the settings change the sound: leveling, a loudness target, or a clean-up tool. */
export function processingOn(settings: AudioSettings): boolean {
  const { denoise, clarity, centre } = settings.cleanup;
  return settings.leveling.enabled || settings.loudnessTarget !== "off" || denoise.enabled || clarity.enabled || centre;
}

/** Suggestions first; otherwise what's on, or that there is nothing to fix. */
export function audioLead<T>(
  analysis: AnalysisState,
  suggestions: readonly T[],
  settings: AudioSettings
): AudioLead<T> {
  if (analysis !== "ready") return { kind: analysis };
  if (suggestions.length > 0) return { kind: "suggest", suggestions };
  return { kind: processingOn(settings) ? "enhanced" : "balanced" };
}

/** One line of text: a message key and its values. */
export interface CopyLine {
  key: MessageKey;
  params?: Record<string, string | number>;
}

/** Below this, leveling's biggest lift isn't worth quoting. */
const NOTABLE_LIFT_DB = 1;

/** What the tools that are on do to this recording, one line each. */
export function enhancedLines(
  settings: AudioSettings,
  passages: readonly LevelingPassage[],
  readout: LoudnessReadout
): CopyLine[] {
  const lines: CopyLine[] = [];
  if (settings.leveling.enabled) {
    const lift = passages.reduce((m, p) => Math.max(m, p.gainDb), 0);
    lines.push(
      lift >= NOTABLE_LIFT_DB
        ? { key: "audio.enhanced.lifted", params: { db: formatGain(lift) } }
        : { key: "audio.enhanced.even" }
    );
  }
  if (readout.targetLufs !== null) {
    lines.push({ key: "audio.enhanced.target", params: { lufs: formatLufs(readout.targetLufs) } });
  }
  return lines;
}

/** Leveling strength in words, from the amount (0–1). */
export function strengthLabel(amount: number): MessageKey {
  if (amount < 0.5) return "audio.strength.gentle";
  return amount < 0.9 ? "audio.strength.balanced" : "audio.strength.strong";
}

// ---------------------------------------------------------------------------
// Loudness meter
// ---------------------------------------------------------------------------

/** The meter's scale, in LUFS: a very quiet home recording to a loud master. */
export const METER_MIN_LUFS = -48;
export const METER_MAX_LUFS = -8;

/** Where `lufs` sits on the meter, 0–100 (clamped). */
export function meterPercent(lufs: number): number {
  const at = ((lufs - METER_MIN_LUFS) / (METER_MAX_LUFS - METER_MIN_LUFS)) * 100;
  return Math.min(100, Math.max(0, at));
}

export interface MeterModel {
  /** The edit as it sounds now, 0–100 (null: not measurable). */
  now: number | null;
  /** The export's target, 0–100 (null: off). */
  target: number | null;
  /** The stretch the export moves it across, in percent. */
  span: { left: number; width: number } | null;
  /** Every target on offer, as a tick. */
  ticks: Array<{ id: Target; at: number }>;
}

const TARGET_IDS = Object.keys(LOUDNESS_TARGETS) as Target[];

export function meterModel(readout: LoudnessReadout): MeterModel {
  const now = readout.currentLufs === null ? null : meterPercent(readout.currentLufs);
  const target = readout.targetLufs === null ? null : meterPercent(readout.targetLufs);
  return {
    now,
    target,
    span:
      now !== null && target !== null
        ? { left: Math.min(now, target), width: Math.abs(target - now) }
        : null,
    ticks: TARGET_IDS.map((id) => ({ id, at: meterPercent(LOUDNESS_TARGETS[id]) })),
  };
}

// ---------------------------------------------------------------------------
// Passage and volume rows (with the words they cover)
// ---------------------------------------------------------------------------

/** Words a row quotes before it ends in an ellipsis. */
export const QUOTE_WORDS = 10;

/** Is `t` inside one of `ranges` (sorted, non-overlapping)? */
function inRanges(ranges: readonly TimeRange[], t: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < ranges[mid].start) hi = mid - 1;
    else if (t >= ranges[mid].end) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Index of the first word (in time order) ending after `t`. */
function firstWordEndingAfter(words: readonly Word[], t: number): number {
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].end <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The words that play in [start, end), as the transcript reads: kept (not
 * deleted, not under a cut), centred in the stretch, hesitation placeholders
 * left out. Null when there are none. `keep` is `selectKeepRanges`.
 */
export function quoteRange(
  words: readonly Word[],
  keep: readonly TimeRange[],
  start: number,
  end: number
): string | null {
  const quoted: string[] = [];
  for (let i = firstWordEndingAfter(words, start); i < words.length && words[i].start < end; i++) {
    const w = words[i];
    const mid = (w.start + w.end) / 2;
    if (mid < start || mid >= end || w.deleted || isDisfluencyPlaceholder(w.text)) continue;
    if (!inRanges(keep, mid)) continue;
    if (quoted.length === QUOTE_WORDS) return `${quoted.join(" ")} …`;
    quoted.push(w.text);
  }
  return quoted.length > 0 ? quoted.join(" ") : null;
}

function overlapsRanges(ranges: readonly TimeRange[], start: number, end: number): boolean {
  return ranges.some((r) => r.start < end && r.end > start);
}

/** A stretch of the recording as a list shows it. */
export interface RangeRow {
  start: number;
  end: number;
  /** The words it covers (null: none, show the time instead). */
  text: string | null;
}

export interface PassageRow extends RangeRow {
  gainDb: number;
}

/** Leveling passages the edit still plays (ones cut away entirely are dropped), in time order. */
export function passageRows(
  passages: readonly LevelingPassage[],
  words: readonly Word[],
  keep: readonly TimeRange[]
): PassageRow[] {
  return passages
    .filter((p) => overlapsRanges(keep, p.start, p.end))
    .map((p) => ({ start: p.start, end: p.end, gainDb: p.gainDb, text: quoteRange(words, keep, p.start, p.end) }));
}

export interface VolumeRow extends RangeRow {
  id: number;
  gainDb: number;
  muted: boolean;
  /** Muted with a bleep over it. */
  bleep: boolean;
}

/** The volume changes, in time order, with the words they cover. */
export function volumeRows(
  regions: readonly VolumeRegion[],
  words: readonly Word[],
  keep: readonly TimeRange[]
): VolumeRow[] {
  return [...regions]
    .sort((a, b) => a.start - b.start)
    .map((r) => ({
      id: r.id,
      start: r.start,
      end: r.end,
      gainDb: r.gainDb,
      muted: r.muted,
      bleep: r.muted && r.bleep === true,
      text: quoteRange(words, keep, r.start, r.end),
    }));
}

/** How a selection's volume reads. */
export type VolumeReading =
  | { kind: "original" }
  | { kind: "muted" }
  | { kind: "bleeped" }
  | { kind: "mixed" }
  | { kind: "gain"; text: string };

export function volumeReading(v: VolumeChange & { mixed: boolean }): VolumeReading {
  if (v.mixed) return { kind: "mixed" };
  if (v.muted) return { kind: v.bleep ? "bleeped" : "muted" };
  return Math.round(v.gainDb) === 0 ? { kind: "original" } : { kind: "gain", text: formatGain(v.gainDb) };
}

// ---------------------------------------------------------------------------
// "Listen": when an audition is over
// ---------------------------------------------------------------------------
//
// An audition reads the media clock once a frame, and a frame can take a
// third of a second or more. Right after a seek (the audition's own, or the
// preview skipping a cut) the browser can hold the clock at the seek target
// for several frames while playback runs, then jump it to where it would be
// had it run all along. So each frame the clock may be anywhere from where it
// was to that point, give or take JUMP_TOLERANCE_S: falling behind is a
// stall, and jumping ahead within what it fell behind is a catch-up. Only
// running back, or ahead of where it could be, means something else moved it
// (or the preview skipped a cut).

/** How far the clock may run back, or past where playback could have taken it, before it was moved. */
export const JUMP_TOLERANCE_S = 0.3;
/** After skipping a cut, the preview resumes this close to the next kept range's start. */
const CUT_LANDING_S = 0.75;

export interface AuditionFrame {
  /**
   * Media time on the previous frame; null on the first, which measures from
   * the audition's own seek to the range's start.
   */
  prev: number | null;
  /** Media time now. */
  t: number;
  /** Wall-clock seconds since the previous frame (on the first, since the clock could start). */
  elapsedS: number;
  rate: number;
  paused: boolean;
  /**
   * Media seconds the clock was behind where it would be had it run all
   * along: the previous frame's `auditionLag`, 0 on the first.
   */
  lagS: number;
  /** The edit's kept ranges: playback skipping the cut between two is not a seek. */
  keep: readonly TimeRange[];
}

/**
 * `playing` while the audition runs, `ended` once it reaches its end (the
 * caller pauses), `interrupted` when playback was paused or moved elsewhere
 * (the caller lets go without touching it).
 */
export type AuditionVerdict = "playing" | "ended" | "interrupted";

/**
 * Where the clock was on the previous frame, and how far playback could have
 * taken it since: where it would be had it run all along.
 */
function clockWindow(range: { start: number }, f: AuditionFrame): { from: number; reach: number } {
  const from = f.prev ?? range.start;
  return { from, reach: from + f.elapsedS * f.rate + f.lagS };
}

/**
 * A forward jump to `t` that is the preview skipping a cut: it landed at the
 * start of a kept range after `from`, and playback could have reached the end
 * of the one before it (or it's the first).
 */
function skippedCut(from: number, reach: number, t: number, keep: readonly TimeRange[]): boolean {
  const k = keep.findIndex((r) => t >= r.start - JUMP_TOLERANCE_S && t < r.end);
  if (k < 0 || keep[k].start <= from || t > keep[k].start + CUT_LANDING_S) return false;
  return k === 0 || keep[k - 1].end <= reach + JUMP_TOLERANCE_S;
}

export function auditionVerdict(range: { start: number; end: number }, f: AuditionFrame): AuditionVerdict {
  if (f.paused) return "interrupted";
  const { from, reach } = clockWindow(range, f);
  const back = f.t < from - JUMP_TOLERANCE_S;
  const ahead = f.t > reach + JUMP_TOLERANCE_S && !skippedCut(from, reach, f.t, f.keep);
  if (back || ahead) return "interrupted";
  if (f.t >= range.end) return "ended";
  return f.t < range.start - JUMP_TOLERANCE_S ? "interrupted" : "playing";
}

/**
 * The `lagS` to pass with the next frame, after a `playing` one: how far the
 * clock is now behind where it would be had it run all along. A stall adds
 * to it; a catch-up, or a cut skip, spends it.
 */
export function auditionLag(range: { start: number }, f: AuditionFrame): number {
  return Math.max(0, clockWindow(range, f).reach - f.t);
}
