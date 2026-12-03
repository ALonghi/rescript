/**
 * The recording's background, measured where the transcript says nobody is
 * speaking: the steadiest stretch of pause to teach the denoiser (and to loop
 * as room tone), and the noise floor the audio check reports.
 *
 * Works from a power curve at a fixed hop (the editor keeps the high-passed
 * `speechPower` of lib/audio/analysis.ts, mean square of the 16 kHz mono
 * extraction per 10 ms), so it runs long after the samples are gone and
 * reruns cheaply whenever the transcript changes.
 *
 * Dependency-free (compiled into the Electron main process).
 */

/** Mean square per hop of mono audio, hop `i` covering `[i, i + 1) * hopS`. */
export interface PowerCurve {
  power: Float32Array;
  hopS: number;
}

/** Anything with a start and an end in media seconds (a `Word`, deleted or not). */
export interface Span {
  start: number;
  end: number;
}

/** A stretch of pause the denoiser learns from and room tone is looped from. */
export interface NoiseSample {
  /** Original media seconds. */
  start: number;
  end: number;
  /** Its median level, dBFS (of the curve's audio). */
  levelDb: number;
}

export interface PauseNoise {
  /** The steadiest usable pause, or null when there is none. */
  sample: NoiseSample | null;
  /** Typical background level across the usable pauses, dBFS; null when none were measured. */
  noiseFloorDb: number | null;
  /** Typical level of speech, dBFS; null without speech. */
  speechLevelDb: number | null;
  /**
   * The pauses hold digital silence (an edited or gated recording): there's
   * no background to remove, and muting a word leaves a hole of the same
   * silence, so nothing needs filling either.
   */
  digitalSilence: boolean;
}

/** Shortest stretch worth learning from. afftdn needs a few of its frames. */
export const MIN_SAMPLE_S = 0.4;
/** Longest sample taken: plenty for a noise profile, short enough to loop unobtrusively. */
export const MAX_SAMPLE_S = 2.5;
/** Kept clear of each word: ASR timings run tight, and breaths sit next to words. */
export const WORD_MARGIN_S = 0.12;
/** Kept clear of the media's ends, where handling noise and clicks live. */
export const MEDIA_EDGE_MARGIN_S = 0.25;
/** Below this the "background" is digital silence. */
export const DIGITAL_SILENCE_DB = -90;
/** A window whose levels spread wider than this (10th to 90th percentile) holds a breath or a click. */
export const MAX_SPREAD_DB = 6;
/** How far the sample window slides between candidates in a long pause. */
const SLIDE_S = 0.25;

function toDb(meanSquare: number): number {
  return 10 * Math.log10(Math.max(meanSquare, 1e-14));
}

function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[i];
}

function levelsDb(curve: PowerCurve, start: number, end: number): Float64Array {
  const from = Math.max(0, Math.floor(start / curve.hopS + 1e-9));
  const to = Math.min(curve.power.length, Math.floor(end / curve.hopS + 1e-9));
  const out = new Float64Array(Math.max(0, to - from));
  for (let i = from; i < to; i++) out[i - from] = toDb(curve.power[i]);
  return out.sort();
}

/** The gaps between `spans` (sorted, overlaps merged), inset from words and media edges. */
export function pauseWindows(spans: readonly Span[], duration: number): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  let cursor = 0;
  let atMediaStart = true;
  const push = (from: number, to: number, fromEdge: boolean, toEdge: boolean) => {
    const start = from + (fromEdge ? MEDIA_EDGE_MARGIN_S : WORD_MARGIN_S);
    const end = to - (toEdge ? MEDIA_EDGE_MARGIN_S : WORD_MARGIN_S);
    if (end - start >= MIN_SAMPLE_S - 1e-9) out.push({ start, end });
  };
  for (const s of sorted) {
    if (s.start > cursor) push(cursor, s.start, atMediaStart, false);
    cursor = Math.max(cursor, s.end);
    atMediaStart = false;
  }
  if (sorted.length > 0 && duration > cursor) push(cursor, duration, false, true);
  return out;
}

interface Candidate {
  start: number;
  end: number;
  median: number;
  spread: number;
}

/** The steadiest window of each pause (null for a pause with none usable). */
function bestWindow(curve: PowerCurve, pause: Span): Candidate | null {
  const length = Math.min(MAX_SAMPLE_S, pause.end - pause.start);
  let best: Candidate | null = null;
  for (let start = pause.start; start + length <= pause.end + 1e-9; start += SLIDE_S) {
    const levels = levelsDb(curve, start, start + length);
    if (levels.length < 4) continue;
    const median = percentile(levels, 0.5);
    const spread = percentile(levels, 0.9) - percentile(levels, 0.1);
    const candidate = { start, end: start + length, median, spread };
    if (!best || spread < best.spread) best = candidate;
  }
  return best;
}

/**
 * Measure the background from the pauses between `words` (every word,
 * deleted ones included: their audio is still speech).
 *
 * The sample is the window that is steady (no breath or click: a narrow
 * level spread), not digital silence, and quiet; among those, a longer one
 * wins over a marginally quieter one. The noise floor is the median of every
 * usable pause's level, so one unusually quiet gap doesn't set it.
 */
export function measurePauseNoise(
  words: readonly Span[],
  duration: number,
  curve: PowerCurve
): PauseNoise {
  const speechLevelDb = medianSpeechLevel(words, curve);
  const pauses = pauseWindows(words, duration);
  const usable: Candidate[] = [];
  let silentPauses = 0;
  for (const pause of pauses) {
    const w = bestWindow(curve, pause);
    if (!w) continue;
    if (w.median < DIGITAL_SILENCE_DB) silentPauses++;
    else if (w.spread <= MAX_SPREAD_DB) usable.push(w);
  }
  if (usable.length === 0) {
    return { sample: null, noiseFloorDb: null, speechLevelDb, digitalSilence: silentPauses > 0 };
  }
  // Lower is better: quiet and steady, with up to 1 dB of credit for length.
  const score = (c: Candidate) =>
    c.median + 0.5 * c.spread - (c.end - c.start) / MAX_SAMPLE_S;
  const best = usable.reduce((a, b) => (score(b) < score(a) ? b : a));
  const medians = Float64Array.from(usable.map((c) => c.median)).sort();
  return {
    sample: { start: round3(best.start), end: round3(best.end), levelDb: best.median },
    noiseFloorDb: percentile(medians, 0.5),
    speechLevelDb,
    // Mostly silent pauses with a stray noisy one is still an edited recording.
    digitalSilence: silentPauses > usable.length,
  };
}

/** Median level of the hops inside words, dBFS. */
function medianSpeechLevel(words: readonly Span[], curve: PowerCurve): number | null {
  const levels: number[] = [];
  for (const w of words) {
    const from = Math.max(0, Math.floor(w.start / curve.hopS));
    const to = Math.min(curve.power.length, Math.ceil(w.end / curve.hopS));
    for (let i = from; i < to; i++) levels.push(toDb(curve.power[i]));
  }
  if (levels.length === 0) return null;
  return percentile(Float64Array.from(levels).sort(), 0.5);
}

function round3(t: number): number {
  return Math.round(t * 1000) / 1000;
}
