/**
 * Integrated loudness (ITU-R BS.1770-4 / EBU R128) and the export's loudness
 * target arithmetic.
 *
 * Two sources of truth, on purpose:
 * - The editor shows an *estimate*, computed here from the 16 kHz mono
 *   analysis (`estimateEditLoudness`). It follows every edit instantly. On
 *   speech it reads about 0.3 LU under ffmpeg's measurement of the full-band
 *   source; ffmpeg's `-ac 1` downmix keeps a correlated stereo (or 5.1)
 *   track's BS.1770 loudness, so mono, stereo and dual-mono sources agree.
 * - The export *measures* the processed edit with ffmpeg's `ebur128` filter
 *   (`parseEbur128Summary`) and sets its static gain from that, so the file
 *   lands on the target rather than near it.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { gainSampler, type GainCurve } from "./envelope";

/** Peak ceiling of the export, in dBTP. */
export const TRUE_PEAK_CEILING_DB = -1;

/**
 * Where the sample-peak limiter sits. Half a dB under the true-peak ceiling
 * leaves room for the overshoot between samples and from the AAC/MP3 encoder.
 */
export const LIMITER_CEILING_DB = -1.5;

/** Largest static gain the loudness target may apply, either way. */
export const MAX_LOUDNESS_GAIN_DB = 30;

/** Anything this quiet counts as silence, as in BS.1770's absolute gate. */
const ABSOLUTE_GATE_LUFS = -70;

const BLOCK_S = 0.4;
const STEP_S = 0.1;

function blockLoudness(meanSquare: number): number {
  return -0.691 + 10 * Math.log10(meanSquare);
}

/**
 * BS.1770 gated integrated loudness of a K-weighted power sequence (mean
 * square per hop of `hopS`). 400 ms blocks every 100 ms, an absolute gate at
 * -70 LUFS and a relative gate 10 LU under the absolute-gated level. Null when
 * nothing passes the gates (silence, or under 400 ms of audio).
 */
export function integratedLoudness(power: ArrayLike<number>, hopS: number): number | null {
  const blockHops = Math.max(1, Math.round(BLOCK_S / hopS));
  const stepHops = Math.max(1, Math.round(STEP_S / hopS));
  if (power.length < blockHops) return null;
  // Prefix sums so each block is O(1).
  const prefix = new Float64Array(power.length + 1);
  for (let i = 0; i < power.length; i++) prefix[i + 1] = prefix[i] + power[i];
  const blocks: number[] = [];
  for (let start = 0; start + blockHops <= power.length; start += stepHops) {
    blocks.push((prefix[start + blockHops] - prefix[start]) / blockHops);
  }
  const gated = blocks.filter((z) => z > 0 && blockLoudness(z) > ABSOLUTE_GATE_LUFS);
  if (gated.length === 0) return null;
  const relativeGate = blockLoudness(gated.reduce((a, b) => a + b, 0) / gated.length) - 10;
  const kept = gated.filter((z) => blockLoudness(z) > relativeGate);
  if (kept.length === 0) return null;
  return blockLoudness(kept.reduce((a, b) => a + b, 0) / kept.length);
}

/**
 * Estimated loudness of the edit as it would export, before the loudness
 * target: the kept ranges joined in order, each hop scaled by the gain curve
 * (leveling, selection volume, mutes). `loudnessPower` is the analysis's
 * K-weighted curve, in original media time.
 */
export function estimateEditLoudness(
  loudnessPower: Float32Array,
  hopS: number,
  keepRanges: ReadonlyArray<{ start: number; end: number }>,
  curve: GainCurve | null
): number | null {
  const edited: number[] = [];
  const gainAt = curve ? gainSampler(curve) : null;
  for (const range of keepRanges) {
    const first = Math.max(0, Math.ceil(range.start / hopS - 0.5));
    const last = Math.min(loudnessPower.length, Math.ceil(range.end / hopS - 0.5));
    for (let i = first; i < last; i++) {
      const g = gainAt ? gainAt((i + 0.5) * hopS) : 1;
      edited.push(loudnessPower[i] * g * g);
    }
  }
  return integratedLoudness(edited, hopS);
}

/**
 * Integrated loudness from an `ebur128` run's log: the "I:" line of the last
 * summary it printed (the wasm core prints an empty one first). Null when
 * there is none, or the edit is silent (-inf, or under the absolute gate).
 */
export function parseEbur128Summary(log: string): number | null {
  const at = log.lastIndexOf("Summary:");
  if (at < 0) return null;
  const match = /\bI:\s+(-?[\d.]+|-?inf)\s+LUFS/.exec(log.slice(at));
  if (!match) return null;
  const value = Number(match[1].replace("inf", "Infinity"));
  return Number.isFinite(value) && value > ABSOLUTE_GATE_LUFS ? value : null;
}

/**
 * Static gain that takes `measured` to `target`, capped at
 * {@link MAX_LOUDNESS_GAIN_DB} so a near-silent edit isn't turned into
 * amplified noise. 0 when there's nothing measurable.
 */
export function loudnessGainDb(measured: number | null, target: number): number {
  if (measured === null) return 0;
  const gain = target - measured;
  return Math.max(-MAX_LOUDNESS_GAIN_DB, Math.min(MAX_LOUDNESS_GAIN_DB, gain));
}
