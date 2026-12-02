import { getCutRanges, isWordCutOut } from "./edits";
import type { ManualCut, TimeRange, Word } from "./types";

/**
 * Minimum gap length (seconds) that counts as a removable silence.
 * Shorter gaps are normal inter-word spacing from ASR and should stay.
 */
export const MIN_SILENCE_DURATION = 0.3;

/**
 * Leave this much audio (seconds) beside kept speech so word onsets/offsets
 * aren't clipped when Whisper timestamps are slightly tight.
 */
export const SILENCE_PAD = 0.05;

/**
 * Manual cuts that hold no words at all — what "Remove silences" leaves behind
 * (and any trim that happened to land on a pause). Restoring these brings the
 * quiet audio back without un-deleting speech, so a cut that merged with a
 * word-bearing cut is deliberately left out.
 */
export function findSilenceCuts(
  words: Word[],
  manualCuts: ManualCut[]
): TimeRange[] {
  return manualCuts
    .filter(
      (c) =>
        c.end - c.start > 1e-4 &&
        !words.some((w) => w.end > c.start + 1e-4 && w.start < c.end - 1e-4)
    )
    .map((c) => ({ start: c.start, end: c.end }));
}

/** Split `range` into the pieces not covered by any of `cuts`. */
function subtractCuts(range: TimeRange, cuts: TimeRange[]): TimeRange[] {
  let parts: TimeRange[] = [range];
  for (const cut of cuts) {
    parts = parts.flatMap((p) => {
      if (cut.end <= p.start + 1e-4 || cut.start >= p.end - 1e-4) return [p];
      const out: TimeRange[] = [];
      if (cut.start > p.start + 1e-4) out.push({ start: p.start, end: cut.start });
      if (cut.end < p.end - 1e-4) out.push({ start: cut.end, end: p.end });
      return out;
    });
  }
  return parts;
}

/**
 * Find silence ranges in the media that are not already cut: gaps before the
 * first kept word, between kept words, and after the last kept word, each at
 * least `minDuration` long. A small pad is left beside speech so it isn't
 * clipped; media edges are cut flush.
 */
export function findSilenceRanges(
  words: Word[],
  duration: number,
  manualCuts: ManualCut[] = [],
  minDuration = MIN_SILENCE_DURATION,
  pad = SILENCE_PAD
): TimeRange[] {
  if (duration <= 0) return [];

  const cuts = getCutRanges(words, duration, manualCuts);
  const kept = words
    .filter((w) => !isWordCutOut(w, cuts))
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end);

  // Raw gaps (no pad yet), tagged with whether each edge abuts speech.
  type Gap = { start: number; end: number; padStart: boolean; padEnd: boolean };
  const gaps: Gap[] = [];
  let cursor = 0;
  let prevWasSpeech = false;
  for (const w of kept) {
    if (w.start > cursor + 1e-4) {
      gaps.push({
        start: cursor,
        end: w.start,
        padStart: prevWasSpeech,
        padEnd: true,
      });
    }
    cursor = Math.max(cursor, w.end);
    prevWasSpeech = true;
  }
  if (duration > cursor + 1e-4) {
    gaps.push({
      start: cursor,
      end: duration,
      padStart: prevWasSpeech,
      padEnd: false,
    });
  }

  const out: TimeRange[] = [];
  for (const gap of gaps) {
    if (gap.end - gap.start < minDuration - 1e-4) continue;
    for (const part of subtractCuts(
      { start: gap.start, end: gap.end },
      cuts
    )) {
      if (part.end - part.start < minDuration - 1e-4) continue;
      // Only pad edges that still sit against speech (not against a prior cut).
      const padStart = gap.padStart && Math.abs(part.start - gap.start) < 1e-4;
      const padEnd = gap.padEnd && Math.abs(part.end - gap.end) < 1e-4;
      const start = part.start + (padStart ? pad : 0);
      const end = part.end - (padEnd ? pad : 0);
      if (end - start > 1e-4) out.push({ start, end });
    }
  }
  return out;
}

/** "Shorten pauses" starts by shortening pauses longer than this… */
export const DEFAULT_PAUSE_LONGER_THAN = 1.0;
/** …down to this, which reads as a deliberate beat rather than a gap. */
export const DEFAULT_PAUSE_TARGET = 0.5;
/** Shortest target offered: shorter than this and sentences run together. */
export const MIN_PAUSE_TARGET = 0.15;

/** One pause "Shorten pauses" would shorten, and the cuts that do it. */
export interface PauseShortening {
  /** The pause between two kept words (or a media edge), original seconds. */
  start: number;
  end: number;
  /** How long it plays in the edit now, seconds. */
  before: number;
  /** How long it plays after shortening. */
  after: number;
  /** Manual cuts to add. Each holds no words, so "Restore silences" undoes it. */
  cuts: TimeRange[];
}

/**
 * Remove the middle `remove` seconds of `parts` (the kept pieces of one pause,
 * in order), leaving `head` seconds of kept audio after the word before and
 * the rest before the word after. Cutting the middle keeps the real pause's
 * edges — the decay of one word, the breath before the next — and its own
 * room tone, so nothing has to be synthesised.
 */
function cutMiddle(parts: TimeRange[], head: number, remove: number): TimeRange[] {
  const cuts: TimeRange[] = [];
  let skip = head;
  let left = remove;
  for (const p of parts) {
    if (left <= 1e-6) break;
    const length = p.end - p.start;
    if (skip >= length) {
      skip -= length;
      continue;
    }
    const start = p.start + skip;
    const end = Math.min(p.end, start + left);
    skip = 0;
    if (end - start > 1e-6) cuts.push({ start, end });
    left -= end - start;
  }
  return cuts;
}

/**
 * Pauses that play longer than `longerThan` seconds in the edit, each with
 * the cuts that shorten it to `target`. A pause is everything between two
 * kept words that the edit still plays, so a pause already partly cut, or
 * two pauses joined by deleting the word between them, count as what's
 * heard. Interior pauses keep half the target on each side; a pause at the
 * start or end of the media keeps half the target next to the speech and
 * loses the rest, as "Remove silences" cuts media edges flush.
 *
 * Shortened pauses come out at `target`, under `longerThan`, so running it
 * again finds nothing. `target` must be below `longerThan`.
 */
export function findLongPauses(
  words: Word[],
  duration: number,
  manualCuts: ManualCut[] = [],
  longerThan = DEFAULT_PAUSE_LONGER_THAN,
  target = DEFAULT_PAUSE_TARGET
): PauseShortening[] {
  if (duration <= 0 || !(target >= 0) || !(longerThan > target)) return [];
  const cuts = getCutRanges(words, duration, manualCuts);
  const kept = words
    .filter((w) => !isWordCutOut(w, cuts))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (kept.length === 0) return [];

  const gaps: Array<TimeRange & { edge: "start" | "end" | null }> = [];
  let cursor = 0;
  for (const [i, w] of kept.entries()) {
    if (w.start > cursor + 1e-4) gaps.push({ start: cursor, end: w.start, edge: i === 0 ? "start" : null });
    cursor = Math.max(cursor, w.end);
  }
  if (duration > cursor + 1e-4) gaps.push({ start: cursor, end: duration, edge: "end" });

  const out: PauseShortening[] = [];
  for (const gap of gaps) {
    const parts = subtractCuts({ start: gap.start, end: gap.end }, cuts);
    const before = parts.reduce((sum, p) => sum + (p.end - p.start), 0);
    if (before <= longerThan + 1e-4) continue;
    const keep = gap.edge ? target / 2 : target;
    // At the start of the media the speech is at the end of the gap.
    const head = gap.edge === "start" ? 0 : gap.edge === "end" ? keep : keep / 2;
    const shortening = cutMiddle(parts, head, before - keep);
    if (shortening.length === 0) continue;
    out.push({ start: gap.start, end: gap.end, before, after: keep, cuts: shortening });
  }
  return out;
}

/** What shortening every pause in `pauses` saves, in seconds. */
export function pauseTimeSaved(pauses: readonly PauseShortening[]): number {
  return pauses.reduce((sum, p) => sum + (p.before - p.after), 0);
}

/**
 * Settings that suit this speaker: the target is their own typical
 * sentence-break pause (the median of the pauses longer than ordinary word
 * spacing), so shortened pauses sound like the rest of the recording; only
 * pauses well over that are touched. Falls back to the defaults when there
 * are too few pauses to tell.
 */
export function suggestPauseSettings(
  words: Word[],
  duration: number,
  manualCuts: ManualCut[] = []
): { longerThan: number; target: number } {
  const all = findLongPauses(words, duration, manualCuts, MIN_SILENCE_DURATION, 0);
  const lengths = all
    .filter((p) => p.start > 0 && p.end < duration)
    .map((p) => p.before)
    .sort((a, b) => a - b);
  if (lengths.length < 5) {
    return { longerThan: DEFAULT_PAUSE_LONGER_THAN, target: DEFAULT_PAUSE_TARGET };
  }
  const median = lengths[Math.floor(lengths.length / 2)]!;
  const target = Math.round(Math.min(0.8, Math.max(0.3, median)) * 20) / 20;
  const longerThan = Math.round(Math.max(target + 0.4, DEFAULT_PAUSE_LONGER_THAN) * 10) / 10;
  return { longerThan, target };
}
