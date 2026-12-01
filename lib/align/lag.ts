/**
 * The single global shift between transcript and audio: the fallback used when
 * there are too few pauses to anchor a drift curve (see ./index.ts).
 */
import type { Word } from "../types";
import { VAD_FRAME_SIZE, VAD_SAMPLE_RATE } from "../vad";
import { nearestDistance, speechEdgesFromFrames, type SpeechEdges } from "./edges";
import type { SpeechEnvelope } from "./envelope";
import type { AlignOptions } from "./options";

/**
 * The global shift (seconds) that best lands word starts on loudness rises.
 *
 * Unlike the VAD-mask score this needs no pauses at all: it votes with every word
 * in the transcript, so continuous speech — where Whisper emits words back to back
 * and the mask score goes flat — still yields a sharp estimate. Positive means the
 * transcript is late. Ties resolve toward the smallest correction.
 */
export function estimateLagFromEnvelope(
  words: Word[],
  env: SpeechEnvelope,
  { maxLagS = 0.6, lagStepS = 0.01 }: AlignOptions = {}
): number {
  const { hopS, rise } = env;
  if (words.length === 0 || rise.length === 0) return 0;
  // Tolerate a frame or two of jitter between a word boundary and its onset.
  const slack = Math.max(1, Math.round(0.01 / hopS));
  const scoreAt = (t: number) => {
    const c = Math.round(t / hopS);
    let best = 0;
    for (let i = c - slack; i <= c + slack; i++) {
      if (i >= 0 && i < rise.length && rise[i] > best) best = rise[i];
    }
    return best;
  };
  let bestLag = 0;
  let bestScore = -1;
  for (const lag of lagCandidates(maxLagS, lagStepS)) {
    let score = 0;
    for (const w of words) score += scoreAt(w.start - lag);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  return bestScore > 0 ? bestLag : 0;
}

/**
 * How many frames the transcript and the VAD agree about, for one candidate
 * shift. `lag` is how late the transcript is believed to be, so the words are
 * tested at `start - lag`. Only frames inside the transcript's own span (plus
 * the search margin) are scored: audio the model never transcribed would
 * otherwise contribute a constant mismatch that just dilutes the signal.
 */
function agreementAtLag(
  words: Word[],
  speechFrames: boolean[],
  lag: number,
  frameS: number,
  loFrame: number,
  hiFrame: number
): number {
  const spoken = new Uint8Array(hiFrame - loFrame);
  for (const w of words) {
    const a = Math.max(loFrame, Math.round((w.start - lag) / frameS));
    const b = Math.min(hiFrame, Math.round((w.end - lag) / frameS));
    for (let i = a; i < b; i++) spoken[i - loFrame] = 1;
  }
  let agree = 0;
  for (let i = loFrame; i < hiFrame; i++) {
    if (!!spoken[i - loFrame] === !!speechFrames[i]) agree++;
  }
  return agree;
}

/**
 * Word boundaries that sit next to a pause. Whisper emits words back to back
 * inside a phrase, so these are the only boundaries a VAD edge can confirm —
 * and the only ones a viewer notices, since they are where a word chip visibly
 * hangs over silence.
 */
function pauseLandmarks(words: Word[], minGapS: number): { starts: number[]; ends: number[] } {
  const starts: number[] = [];
  const ends: number[] = [];
  words.forEach((w, i) => {
    if (i === 0 || w.start - words[i - 1].end >= minGapS) starts.push(w.start);
    if (i === words.length - 1 || words[i + 1].start - w.end >= minGapS) ends.push(w.end);
  });
  return { starts, ends };
}

/**
 * How well the transcript's pause landmarks line up with the VAD's edges at one
 * candidate shift. Each landmark within `tol` of an edge contributes a linearly
 * decaying vote, so the objective peaks sharply instead of plateauing the way a
 * mask-overlap score does.
 */
function landmarkScoreAtLag(
  landmarks: { starts: number[]; ends: number[] },
  edges: SpeechEdges,
  lag: number,
  tol: number
): number {
  let score = 0;
  const vote = (times: number[], candidates: number[]) => {
    for (const t of times) {
      const bestDist = nearestDistance(candidates, t - lag);
      if (bestDist < tol) score += 1 - bestDist / tol;
    }
  };
  vote(landmarks.starts, edges.onsets);
  vote(landmarks.ends, edges.offsets);
  return score;
}

/** Candidate shifts, ordered outward from 0 so the smallest wins any tie. */
function lagCandidates(maxLagS: number, lagStepS: number): number[] {
  const steps = Math.floor(maxLagS / lagStepS);
  const out = [0];
  for (let k = 1; k <= steps; k++) out.push(k * lagStepS, -k * lagStepS);
  return out;
}

/** Below this many pause landmarks, the vote is noise — use mask overlap instead. */
const MIN_LANDMARKS = 4;

/**
 * The global shift (seconds) by which the transcript trails the audio.
 *
 * Positive means late — subtract it from every timestamp. Returns 0 when there
 * is nothing to measure against (no words, or VAD that found no speech at all),
 * which makes the correction a no-op on the full-audio fallback path. Ties
 * resolve toward the smallest correction.
 *
 * Prefers pause landmarks. Falls back to whole-mask overlap for clips with too
 * few pauses to vote on — that score is a biased estimator of shift whenever the
 * two masks disagree about how much of the clip is speech (Silero bridges short
 * inter-word pauses that the transcript splits), and on real audio its optimum
 * sat on a flat plateau, so it is the fallback rather than the default.
 */
export function estimateSpeechLag(
  words: Word[],
  speechFrames: boolean[],
  options: AlignOptions = {}
): number {
  const {
    frameSize = VAD_FRAME_SIZE,
    sampleRate = VAD_SAMPLE_RATE,
    maxLagS = 0.6,
    lagStepS = 0.01,
    minGapS = 0.06,
    landmarkTolS = 0.3,
  } = options;
  if (words.length === 0 || speechFrames.length === 0) return 0;
  if (!speechFrames.includes(true) || !speechFrames.includes(false)) return 0;

  const candidates = lagCandidates(maxLagS, lagStepS);
  const pickBest = (score: (lag: number) => number) => {
    let bestLag = 0;
    let bestScore = -Infinity;
    for (const lag of candidates) {
      const s = score(lag);
      if (s > bestScore) {
        bestScore = s;
        bestLag = lag;
      }
    }
    return { bestLag, bestScore };
  };

  const edges = speechEdgesFromFrames(speechFrames, options);
  const landmarks = pauseLandmarks(words, minGapS);
  if (landmarks.starts.length + landmarks.ends.length >= MIN_LANDMARKS) {
    const { bestLag, bestScore } = pickBest((lag) =>
      landmarkScoreAtLag(landmarks, edges, lag, landmarkTolS)
    );
    if (bestScore > 0) return bestLag;
  }

  const frameS = frameSize / sampleRate;
  const first = Math.min(...words.map((w) => w.start));
  const last = Math.max(...words.map((w) => w.end));
  const loFrame = Math.max(0, Math.floor((first - maxLagS) / frameS));
  const hiFrame = Math.min(speechFrames.length, Math.ceil((last + maxLagS) / frameS));
  if (hiFrame - loFrame < 2) return 0;
  return pickBest((lag) =>
    agreementAtLag(words, speechFrames, lag, frameS, loFrame, hiFrame)
  ).bestLag;
}
