/**
 * How the transcript shows the audio tools on its words:
 * - volume set on a selection, always (it's an edit): louder words get a
 *   solid underline, quieter ones a dashed one, muted words fade with a
 *   dotted one (rose when bleeped);
 * - while the audio panel is open, how much leveling lifts or lowers each
 *   word, as a wash that deepens with the change.
 * Marks are plain numbers per word id, so a memoised word only re-renders
 * when its own mark changes (a strength slider drag touches few words).
 */
import type { LevelingCurve } from "@/lib/audio/envelope";
import { levelingGainOver } from "@/lib/audio/leveler";
import type { VolumeRegion } from "@/lib/audio/regions";
import type { Translate } from "@/lib/i18n";
import type { Word } from "@/lib/types";
import { formatGain } from "./audioModel";

/** Volume set on a word: its gain in dB, muted, or muted with a bleep. */
export type WordVolume = number | "muted" | "bleeped";

/** Leveling's change to a word in steps: 0 under 2 dB, then 1 (to 5), 2 (to 9), 3; negative when lowered. */
export type LevelStep = -3 | -2 | -1 | 0 | 1 | 2 | 3;

export function levelStep(db: number): LevelStep {
  const size = Math.abs(db);
  const step = size < 2 ? 0 : size < 5 ? 1 : size < 9 ? 2 : 3;
  // Never −0: memo compares with Object.is.
  if (step === 0) return 0;
  return (db < 0 ? -step : step) as LevelStep;
}

/** The region covering `t`, from regions sorted by start (they never overlap). */
function regionAt(sorted: readonly VolumeRegion[], t: number): VolumeRegion | null {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < sorted[mid].start) hi = mid - 1;
    else if (t >= sorted[mid].end) lo = mid + 1;
    else return sorted[mid];
  }
  return null;
}

export interface VolumeMarks {
  /** Volume per word id, for words inside a region (by their midpoint). */
  volume: Map<number, WordVolume>;
  /** Words that end a run of marked words: they underline their text, not the space after it. */
  runEnds: Set<number>;
}

/** Which words the volume regions cover. `words` in transcript order. */
export function volumeMarks(words: readonly Word[], regions: readonly VolumeRegion[]): VolumeMarks {
  const volume = new Map<number, WordVolume>();
  const runEnds = new Set<number>();
  if (regions.length === 0) return { volume, runEnds };
  const sorted = [...regions].sort((a, b) => a.start - b.start);
  let prev: { id: number; region: VolumeRegion } | null = null;
  for (const w of words) {
    const region = regionAt(sorted, (w.start + w.end) / 2);
    if (prev && prev.region !== region) runEnds.add(prev.id);
    if (region) volume.set(w.id, region.muted ? (region.bleep ? "bleeped" : "muted") : region.gainDb);
    prev = region ? { id: w.id, region } : null;
  }
  if (prev) runEnds.add(prev.id);
  return { volume, runEnds };
}

/** Leveling's change per kept word (muted and bleeped words left out: they're silent). */
export function levelMarks(
  words: readonly Word[],
  curve: LevelingCurve | null,
  volume: ReadonlyMap<number, WordVolume>
): Map<number, LevelStep> {
  const marks = new Map<number, LevelStep>();
  if (!curve) return marks;
  for (const w of words) {
    const v = volume.get(w.id);
    if (w.deleted || v === "muted" || v === "bleeped") continue;
    const step = levelStep(levelingGainOver(curve, w.start, w.end));
    if (step !== 0) marks.set(w.id, step);
  }
  return marks;
}

const UNDERLINE = "underline decoration-2 underline-offset-[5px]";
const VOLUME_LINE = {
  louder: `${UNDERLINE} decoration-indigo-500/75 dark:decoration-indigo-400/80`,
  quieter: `${UNDERLINE} decoration-dashed decoration-zinc-400 dark:decoration-zinc-500`,
  muted: `${UNDERLINE} decoration-dotted decoration-zinc-400 dark:decoration-zinc-500`,
  bleeped: `${UNDERLINE} decoration-dotted decoration-rose-500/80 dark:decoration-rose-400/80`,
} as const;

const LEVEL_WASH: Record<Exclude<LevelStep, 0>, string> = {
  1: "bg-sky-50 dark:bg-sky-400/10",
  2: "bg-sky-100/80 dark:bg-sky-400/[0.16]",
  3: "bg-sky-200/60 dark:bg-sky-400/25",
  [-1]: "bg-amber-50 dark:bg-amber-400/10",
  [-2]: "bg-amber-100/70 dark:bg-amber-400/[0.16]",
  [-3]: "bg-amber-200/50 dark:bg-amber-400/25",
};

/**
 * Classes for a marked word: `span` goes on the word's span, `text` (when
 * set) on its text alone — the end of a run underlines the word, not the
 * space after it. The playhead word keeps its own background.
 */
export function audioWordClasses(
  volume: WordVolume | undefined,
  level: LevelStep | undefined,
  runEnd: boolean,
  active: boolean
): { span: string; text: string } {
  const line =
    volume === undefined
      ? ""
      : volume === "muted" || volume === "bleeped"
        ? VOLUME_LINE[volume]
        : volume > 0
          ? VOLUME_LINE.louder
          : VOLUME_LINE.quieter;
  const span = [
    volume === "muted" || volume === "bleeped" ? "opacity-50" : "",
    level && !active ? LEVEL_WASH[level] : "",
    runEnd ? "" : line,
  ]
    .filter(Boolean)
    .join(" ");
  return { span, text: runEnd ? line : "" };
}

/** Tooltip for a marked word, or undefined when it has no audio mark. */
export function audioWordTitle(
  t: Translate,
  volume: WordVolume | undefined,
  level: LevelStep | undefined
): string | undefined {
  const parts: string[] = [];
  if (volume === "muted") parts.push(t("audio.word.muted"));
  else if (volume === "bleeped") parts.push(t("audio.bleeped"));
  else if (volume !== undefined) parts.push(t("audio.word.volume", { db: formatGain(volume) }));
  if (level) parts.push(t(level > 0 ? "audio.word.lifted" : "audio.word.lowered"));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}
