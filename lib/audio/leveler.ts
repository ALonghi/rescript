/**
 * Voice leveling: lift quiet phrases (and pull down loud ones) toward the
 * speaker's typical level, as a slow gain curve — never a compressor acting on
 * syllables, and never anything but gain, so it can't change what was said.
 *
 * How it decides, per 10 ms hop of the analysis (lib/audio/analysis.ts):
 * 1. Speech is where the transcript has words — the advantage of being a
 *   transcript editor. Without words, an energy gate stands in. Hops inside a
 *   word's span but far below the typical level (a pause the word timing
 *   swallowed) don't count as speech.
 * 2. Reference: mean power over all speech.
 * 3. Phrase level: mean speech power in a centred 3 s window.
 * 4. Gain = reference − phrase level, clamped to −9…+15 dB, and the boost
 *   capped so the room's noise floor stays 25 dB under the reference speech
 *   level. Scaled by the amount.
 * 5. Held through pauses, then smoothed forwards and backwards (zero phase)
 *   with a 250 ms time constant.
 *
 * Tuned on one clip (tests/fixtures, with passages turned down 6 and 10 dB):
 * the loudest-to-quietest passage gap went from 12.6 LU to about 3 LU, against
 * ~7 LU for ffmpeg's loudnorm, dynaudnorm, speechnorm or a compressor.
 */
import type { LevelingCurve } from "./envelope";

export const LEVELER = {
  windowS: 3,
  minGainDb: -9,
  maxGainDb: 15,
  smoothingS: 0.25,
  /** Boosts stop where the noise floor would come within this of the reference. */
  minSnrDb: 25,
  /** Speech inside a phrase window needed before it gets its own gain. */
  minPhraseSpeechS: 0.3,
  /** Hops this far under the reference are pauses, even inside a word. */
  pauseBelowRefDb: 35,
  /** Energy gate without a transcript: this far under the 95th percentile. */
  gateBelowPeakDb: 30,
} as const;

export interface LevelingInput {
  /** High-passed mean square per hop (`AudioAnalysis.speechPower`). */
  power: Float32Array;
  hopS: number;
  /** Where speech is, in media seconds (the kept words), or null to gate on energy. */
  speech: ReadonlyArray<{ start: number; end: number }> | null;
  /** 0–1. */
  amount: number;
}

function toDb(power: number): number {
  return 10 * Math.log10(power + 1e-12);
}

/** The `p` quantile of `values` (sorted in place: pass a scratch copy). Typed sort is numeric and native. */
function percentile(values: Float32Array, p: number): number {
  if (values.length === 0) return 0;
  values.sort();
  return values[Math.min(values.length - 1, Math.max(0, Math.floor(p * (values.length - 1))))];
}

/** 1 for hops whose centre falls inside a speech range (ranges in any order). */
function speechMask(n: number, hopS: number, speech: ReadonlyArray<{ start: number; end: number }>) {
  const mask = new Uint8Array(n);
  for (const { start, end } of speech) {
    const first = Math.max(0, Math.ceil(start / hopS - 0.5));
    const last = Math.min(n, Math.ceil(end / hopS - 0.5));
    for (let i = first; i < last; i++) mask[i] = 1;
  }
  return mask;
}

function meanPowerDb(power: Float32Array, mask: Uint8Array): number | null {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < power.length; i++) {
    if (mask[i]) {
      sum += power[i];
      count++;
    }
  }
  return count > 0 ? toDb(sum / count) : null;
}

/**
 * The leveling gain per hop, in dB, or null when there's too little speech to
 * level (or the amount is zero).
 */
export function levelingGains({ power, hopS, speech, amount }: LevelingInput): Float32Array | null {
  const n = power.length;
  if (n === 0 || !(amount > 0)) return null;
  // Each hop's level, once: an hour is 360,000 hops, and this runs on edits.
  const db = new Float32Array(n);
  for (let i = 0; i < n; i++) db[i] = toDb(power[i]);
  let mask: Uint8Array;
  if (speech) {
    mask = speechMask(n, hopS, speech);
  } else {
    const gate = percentile(db.slice(), 0.95) - LEVELER.gateBelowPeakDb;
    mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) mask[i] = db[i] > gate ? 1 : 0;
  }
  let ref = meanPowerDb(power, mask);
  if (ref === null) return null;
  for (let i = 0; i < n; i++) {
    if (mask[i] && db[i] < ref - LEVELER.pauseBelowRefDb) mask[i] = 0;
  }
  ref = meanPowerDb(power, mask);
  const minHops = Math.round(LEVELER.minPhraseSpeechS / hopS);
  let speechHops = 0;
  for (let i = 0; i < n; i++) speechHops += mask[i];
  if (ref === null || speechHops < minHops) return null;

  // Noise floor: the quiet end of what isn't speech (or of everything, when
  // there's hardly any non-speech to go on).
  const quiet = new Float32Array(n);
  let quietCount = 0;
  for (let i = 0; i < n; i++) if (!mask[i] && power[i] > 0) quiet[quietCount++] = db[i];
  const noiseDb =
    quietCount >= 50
      ? percentile(quiet.subarray(0, quietCount), 0.1)
      : percentile(db.slice(), 0.02);
  const boostCap = Math.max(0, Math.min(LEVELER.maxGainDb, ref - noiseDb - LEVELER.minSnrDb));

  // Mean speech power in a centred window, from prefix sums.
  const sumP = new Float64Array(n + 1);
  const sumC = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    sumP[i + 1] = sumP[i] + (mask[i] ? power[i] : 0);
    sumC[i + 1] = sumC[i] + mask[i];
  }
  const half = Math.round(LEVELER.windowS / 2 / hopS);
  const gains = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    const lo = Math.max(0, i - half);
    const hi = Math.min(n, i + half + 1);
    const count = sumC[hi] - sumC[lo];
    if (count < minHops) continue;
    const phrase = toDb((sumP[hi] - sumP[lo]) / count);
    const g = Math.max(LEVELER.minGainDb, Math.min(boostCap, ref - phrase));
    gains[i] = g * Math.min(1, amount);
  }

  // Hold through pauses (and back-fill the lead-in).
  let held = NaN;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(gains[i])) gains[i] = held;
    else held = gains[i];
  }
  const first = gains.findIndex((g) => !Number.isNaN(g));
  if (first < 0) return null;
  for (let i = 0; i < first; i++) gains[i] = gains[first];

  // Zero-phase smoothing: one pole forwards, then backwards.
  const a = 1 - Math.exp(-hopS / LEVELER.smoothingS);
  for (let i = 1; i < n; i++) gains[i] = gains[i - 1] + a * (gains[i] - gains[i - 1]);
  for (let i = n - 2; i >= 0; i--) gains[i] = gains[i + 1] + a * (gains[i] - gains[i + 1]);
  return gains;
}

/** A stretch the leveler turned up (positive) or down (negative). */
export interface LevelingPassage {
  start: number;
  end: number;
  /** The strongest gain in the stretch, in dB. */
  gainDb: number;
}

/**
 * Where leveling does something you'd notice: stretches of at least
 * `minDurationS` whose gain stays beyond ±`thresholdDb`, for the editor to
 * show what was lifted and by how much. Same-direction stretches less than
 * `joinGapS` apart are reported as one.
 */
export function levelingPassages(
  curve: LevelingCurve,
  { thresholdDb = 2, minDurationS = 0.3, joinGapS = 0.5 } = {}
): LevelingPassage[] {
  const { gainsDb, hopS } = curve;
  const raw: LevelingPassage[] = [];
  let i = 0;
  while (i < gainsDb.length) {
    const sign = gainsDb[i] >= thresholdDb ? 1 : gainsDb[i] <= -thresholdDb ? -1 : 0;
    if (sign === 0) {
      i++;
      continue;
    }
    let j = i;
    let peak = gainsDb[i];
    while (j + 1 < gainsDb.length && Math.sign(gainsDb[j + 1]) === sign && Math.abs(gainsDb[j + 1]) >= thresholdDb) {
      j++;
      if (Math.abs(gainsDb[j]) > Math.abs(peak)) peak = gainsDb[j];
    }
    raw.push({ start: i * hopS, end: (j + 1) * hopS, gainDb: peak });
    i = j + 1;
  }
  const joined: LevelingPassage[] = [];
  for (const p of raw) {
    const last = joined[joined.length - 1];
    if (last && Math.sign(last.gainDb) === Math.sign(p.gainDb) && p.start - last.end < joinGapS) {
      last.end = p.end;
      if (Math.abs(p.gainDb) > Math.abs(last.gainDb)) last.gainDb = p.gainDb;
    } else {
      joined.push({ ...p });
    }
  }
  return joined.filter((p) => p.end - p.start >= minDurationS);
}

/** Mean leveling gain over [start, end) in dB (0 outside the curve). */
export function levelingGainOver(curve: LevelingCurve, start: number, end: number): number {
  const { gainsDb, hopS } = curve;
  const first = Math.max(0, Math.floor(start / hopS));
  const last = Math.min(gainsDb.length, Math.max(first + 1, Math.ceil(end / hopS)));
  if (first >= gainsDb.length) return 0;
  let sum = 0;
  for (let i = first; i < last; i++) sum += gainsDb[i];
  return sum / (last - first);
}
