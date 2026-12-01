/** Word-level fixes after the timing correction: onset snapping and sliver repair. */
import type { Word } from "../types";
import { lowerBound, speechEdgesFromFrames } from "./edges";
import type { SpeechEnvelope } from "./envelope";
import type { AlignOptions } from "./options";

/** Nearest value in `sorted` to `target`, within `maxDist` and inside [lo, hi]. */
function nearestEdge(
  sorted: number[],
  target: number,
  maxDist: number,
  lo: number,
  hi: number
): number | null {
  let best: number | null = null;
  let bestDist = Infinity;
  // Seek to the window rather than scanning from the start: only the handful of
  // edges within `maxDist` can win, and `maxDist` is a snap tolerance of a few
  // tens of milliseconds.
  const consider = (v: number) => {
    if (v < lo || v > hi) return;
    const d = Math.abs(v - target);
    if (d < bestDist) {
      bestDist = d;
      best = v;
    }
  };
  const at = lowerBound(sorted, target - maxDist);
  for (let i = at; i < sorted.length && sorted[i] <= target + maxDist; i++) {
    consider(sorted[i]);
  }
  return best;
}

/**
 * Move word starts onto nearby VAD onsets without reordering the transcript.
 *
 * A start may only move to an onset that sits after the previous word's end and
 * before this word's own end, so a boundary can never jump across a neighbour and
 * claim its audio. Words the VAD has nothing to say about are left exactly where
 * they were. Ends are deliberately not snapped — see the file header.
 */
export function snapWordsToSpeech(
  words: Word[],
  speechFrames: boolean[],
  options: AlignOptions = {}
): Word[] {
  const { maxSnapS = 0.08, minWordS = 0.02, duration = 0 } = options;
  const out = words.map((w) => ({ ...w }));
  if (out.length === 0) return out;

  const onsets = options.onsets ?? speechEdgesFromFrames(speechFrames, options).onsets;
  for (let i = 0; i < out.length; i++) {
    const w = out[i];
    const prevEnd = i > 0 ? out[i - 1].end : 0;
    const onset = nearestEdge(onsets, w.start, maxSnapS, prevEnd, w.end);
    if (onset !== null) w.start = onset;
  }
  return normalizeWords(out, minWordS, duration);
}

/**
 * Keep starts non-decreasing and every word at least `minWordS` long, inside
 * [0, duration]. The minimum length is applied after the duration clamp, matching
 * the worker's own guarantee that end is always strictly greater than start.
 * Mutates and returns `words`.
 */
export function normalizeWords(words: Word[], minWordS: number, duration: number): Word[] {
  const maxT = duration > 0 ? duration : Infinity;
  let prevStart = 0;
  for (const w of words) {
    w.start = Math.min(Math.max(w.start, prevStart, 0), maxT);
    w.end = Math.max(Math.min(w.end, maxT), w.start + minWordS);
    prevStart = w.start;
  }
  return words;
}

/**
 * A multi-syllable word cannot really last this long or less; if Whisper says so,
 * its DTW collapsed the word and gave the time to a neighbour.
 */
const SLIVER_MAX_S = 0.1;

/** Rough syllable count: vowel groups, at least one. */
function syllableCount(text: string): number {
  const groups = text.toLowerCase().replace(/[^a-z]/g, "").match(/[aeiouy]+/g);
  return Math.max(1, groups ? groups.length : 1);
}

/**
 * Re-split words that Whisper's DTW collapsed to a sliver.
 *
 * Distinct from everything else here: this is not a timing offset, it is time
 * mis-distributed *between* adjacent words. On the test clip "evening" came back
 * spanning 0.06 s while the "and" before it took 0.40 s and 0.34 s went to no word
 * at all, even though both ends of that region were correctly placed. Shifting
 * cannot fix that; only re-splitting can.
 *
 * The region runs from the over-long neighbour's start to the next word's start,
 * trimmed back to where the audio actually goes quiet, and is divided by syllable
 * count. That is a guess at relative duration — a real forced aligner would know —
 * so it only fires on spans too short to be anything but broken.
 */
export function repairCollapsedWords(
  words: Word[],
  env: SpeechEnvelope | null,
  options: AlignOptions = {}
): Word[] {
  const { minWordS = 0.02, duration = 0 } = options;
  const out = words.map((w) => ({ ...w }));

  for (let i = 0; i < out.length; i++) {
    const word = out[i];
    if (word.end - word.start > SLIVER_MAX_S) continue;
    if (syllableCount(word.text) < 2) continue; // "a", "I", "the" really are brief

    const next = out[i + 1];
    let regionEnd = next ? next.start : word.end;
    // Do not reclaim time the audio says is silent.
    if (env && env.level.length > 0) {
      const threshold = env.floor * 2.5;
      let k = Math.min(env.level.length - 1, Math.round(regionEnd / env.hopS));
      const floorFrame = Math.round(word.end / env.hopS);
      while (k > floorFrame && env.level[k] < threshold) k--;
      regionEnd = Math.max(word.end, k * env.hopS);
    }

    // Pull in the previous word only when it is touching and looks over-long.
    const prev = i > 0 ? out[i - 1] : undefined;
    const joined = prev && word.start - prev.end < 1e-6;
    const group = joined ? [prev, word] : [word];
    const regionStart = group[0].start;
    const room = regionEnd - regionStart;
    const held = group.reduce((s, w) => s + (w.end - w.start), 0);
    if (room <= held + minWordS) continue; // nothing unassigned to reclaim

    const weights = group.map((w) => syllableCount(w.text));
    const total = weights.reduce((s, w) => s + w, 0);
    let cursor = regionStart;
    group.forEach((w, k) => {
      w.start = cursor;
      cursor = k === group.length - 1 ? regionEnd : cursor + (room * weights[k]) / total;
      w.end = cursor;
    });
  }
  return normalizeWords(out, minWordS, duration);
}
