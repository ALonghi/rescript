/**
 * Drift correction: refined speech onsets, the (decoded → observed) anchors
 * matched to them, and the correction interpolated between anchors.
 */
import type { Word } from "../types";
import { lowerBound, speechEdgesFromFrames } from "./edges";
import type { SpeechEnvelope } from "./envelope";
import type { AlignOptions } from "./options";

/** How far back an onset may be dragged to find the true start of the sound. */
const MAX_ONSET_REFINE_S = 0.35;

/**
 * Refined onsets closer together than this describe one sound, not two.
 *
 * Silero often splits a fricative-initial word into two runs — on the test clip
 * "shot" gives one run for the /ʃ/ and another for the vowel 0.08 s later. Both
 * refine to real onsets, and anchor matching then picks the *later* one, putting
 * the word on its vowel again. Keeping only the earliest of a cluster fixes that.
 * Well below the ~0.2 s spacing of genuinely distinct syllables.
 */
const MIN_ONSET_SEPARATION_S = 0.15;

/**
 * Pull each VAD onset back to where the sound actually starts.
 *
 * Silero fires on voicing, so a word beginning with an unvoiced fricative gets an
 * onset on the vowel: on the test clip "shot" was flagged at 8.128 s when its /ʃ/
 * begins at 7.92 s. Walking back through the envelope recovers the missing 0.2 s.
 *
 * The walk stops at the first real gap in the sound. If it reaches the look-back
 * limit without finding one there is no evidence of a distinct onset, so the VAD
 * time is kept — without that check two onsets on the test clip ran the full
 * look-back and annexed the previous word.
 *
 * An onset landing within `MIN_ONSET_SEPARATION_S` of the previous one describes
 * the same sound and is dropped. That covers Silero splitting a fricative-initial
 * word into two runs, and doubles as the monotonicity guard. The returned list is
 * therefore usually shorter than `onsets`.
 */
export function refineOnsets(
  onsets: number[],
  env: SpeechEnvelope,
  maxLookBackS = MAX_ONSET_REFINE_S
): number[] {
  const { hopS, level, floor } = env;
  if (level.length === 0) return onsets.slice();
  const maxGapFrames = Math.round(0.03 / hopS);
  const out: number[] = [];
  let prev = -Infinity;

  for (const onset of onsets) {
    const at = Math.round(onset / hopS);
    const lo = Math.max(0, at - Math.round(maxLookBackS / hopS));
    // Loudness just after the onset tells us what "present" means here.
    let loud = 0;
    for (let i = at; i < Math.min(level.length, at + Math.round(0.08 / hopS)); i++) {
      if (level[i] > loud) loud = level[i];
    }
    const threshold = Math.max(floor * 2.5, floor + 0.08 * (loud - floor));

    let k = at;
    let gap = 0;
    let foundGap = false;
    while (k > lo) {
      if (level[k - 1] >= threshold) {
        gap = 0;
      } else if (++gap > maxGapFrames) {
        foundGap = true;
        break;
      }
      k--;
    }
    while (k < at && level[k] < threshold) k++;

    const refined = foundGap ? k * hopS : onset;
    // Landing on the previous anchor means this is the same sound, not a new one.
    if (refined <= prev + MIN_ONSET_SEPARATION_S) continue;
    out.push(refined);
    prev = refined;
  }
  return out;
}

/**
 * One matched landmark: the decoded time of a word start, and the VAD onset it
 * belongs to. `from - to` is the correction to apply there.
 */
export interface SpeechAnchor {
  from: number;
  to: number;
}

/**
 * Slack in the monotonicity guard. Between consecutive anchors the correction may
 * change by at most this fraction of the interval, which keeps the warped time
 * map strictly increasing (its slope stays >= 1 - MAX_DRIFT_RATE > 0).
 */
const MAX_DRIFT_RATE = 0.9;

/** Anchors are only trusted to describe a curve once there are at least two. */
export const MIN_ANCHORS = 2;

/**
 * Match pause-adjacent word starts to VAD speech onsets.
 *
 * `lag` is a rough prior used only to decide which onset a landmark belongs to,
 * so a late transcript still matches the right pause. The result is strictly
 * increasing in both coordinates and rate-limited, so interpolating between the
 * anchors can never reorder time.
 */
export function buildSpeechAnchors(
  words: Word[],
  speechFrames: boolean[],
  lag: number,
  options: AlignOptions = {}
): SpeechAnchor[] {
  const { minGapS = 0.06, landmarkTolS = 0.3 } = options;
  const onsets = options.onsets ?? speechEdgesFromFrames(speechFrames, options).onsets;
  if (onsets.length === 0) return [];

  const anchors: SpeechAnchor[] = [];
  words.forEach((w, i) => {
    if (i > 0 && w.start - words[i - 1].end < minGapS) return;
    // Nearest onset to the de-lagged word start. Ties go to the earlier onset,
    // matching the linear scan this replaces (which kept its first best).
    const target = w.start - lag;
    const at = lowerBound(onsets, target);
    const before = at > 0 ? onsets[at - 1] : null;
    const after = at < onsets.length ? onsets[at] : null;
    const onset =
      before === null
        ? after
        : after === null
          ? before
          : after - target < target - before
            ? after
            : before;
    if (onset === null) return;
    const bestDist = Math.abs(target - onset);
    if (bestDist > landmarkTolS) return;

    const prev = anchors[anchors.length - 1];
    if (!prev) {
      anchors.push({ from: w.start, to: onset });
      return;
    }
    // Strictly increasing in both coordinates, and rate-limited so the warp
    // built from these anchors cannot fold time back on itself.
    if (w.start <= prev.from || onset <= prev.to) return;
    const delta = Math.abs(w.start - onset - (prev.from - prev.to));
    if (delta > MAX_DRIFT_RATE * (w.start - prev.from)) return;
    anchors.push({ from: w.start, to: onset });
  });
  return anchors;
}

/**
 * The correction to subtract at time `t`: linear between anchors, constant
 * outside them. Extrapolating a slope past the last anchor overshot badly on
 * real audio (the tail landed 0.17 s late), so the ends are deliberately flat.
 */
export function correctionAt(anchors: SpeechAnchor[], fallbackLag: number, t: number): number {
  if (anchors.length === 0) return fallbackLag;
  const first = anchors[0];
  if (t <= first.from) return first.from - first.to;
  const last = anchors[anchors.length - 1];
  if (t >= last.from) return last.from - last.to;
  // Anchors are strictly increasing in `from` (buildSpeechAnchors guarantees
  // it), so binary search the bracketing pair — this runs twice per word.
  let lo = 0;
  let hi = anchors.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid].from <= t) lo = mid;
    else hi = mid;
  }
  const a = anchors[lo];
  const b = anchors[hi];
  if (t >= a.from && t <= b.from) {
    const da = a.from - a.to;
    const db = b.from - b.to;
    return da + ((db - da) * (t - a.from)) / (b.from - a.from);
  }
  return fallbackLag;
}
