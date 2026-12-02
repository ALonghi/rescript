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
 * Where the limiter sits. Oversampled 4× it tracks true peak closely; the
 * 0.7 dB under the ceiling is for the AAC/MP3 encoder's own overshoot
 * (5.1 AAC landed at -1.0 dBTP from a -1.5 limit, measured).
 */
export const LIMITER_CEILING_DB = -1.7;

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
  const spans = keepRanges.map((range) => [
    Math.max(0, Math.ceil(range.start / hopS - 0.5)),
    Math.min(loudnessPower.length, Math.ceil(range.end / hopS - 0.5)),
  ]);
  const edited = new Float64Array(spans.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0));
  const gainAt = curve ? gainSampler(curve) : null;
  let n = 0;
  for (const [first, last] of spans) {
    for (let i = first; i < last; i++) {
      const g = gainAt ? gainAt((i + 0.5) * hopS) : 1;
      edited[n++] = loudnessPower[i] * g * g;
    }
  }
  return integratedLoudness(edited, hopS);
}

export interface Ebur128Reading {
  /** Integrated loudness, LUFS; null when silent (-inf, or under the absolute gate). */
  lufs: number | null;
  /** Sample or true peak, dBFS, when the filter was asked for one. */
  peakDb: number | null;
}

function readNumber(text: string, re: RegExp): number | null {
  const match = re.exec(text);
  if (!match) return null;
  const value = Number(match[1].replace("inf", "Infinity"));
  return Number.isFinite(value) ? value : null;
}

/** Names of the measuring passes' `ebur128` instances (distinctive: see {@link readEbur128}). */
export const MEASURE_INSTANCE = "rsmeasure";
export function trialInstance(i: number): string {
  return `rstrial${i}`;
}

/**
 * What an `ebur128` instance printed in its last summary. `instance` picks a
 * named one (`ebur128@name` in the graph) when a graph has several. ffmpeg
 * 7 logs it as `[ebur128@name @ 0x…]`, ffmpeg 6.0 (the Apple Silicon desktop
 * build) as `[name @ 0x…]`, so both are matched — hence names no other filter
 * would have. The last summary wins: the wasm core and 6.0 both print an
 * empty one (-70 LUFS) first.
 */
export function readEbur128(log: string, instance?: string): Ebur128Reading {
  let at = -1;
  if (instance) {
    for (const marker of [`[ebur128@${instance} @`, `[${instance} @`]) {
      for (let i = log.indexOf(marker); i >= 0; i = log.indexOf(marker, i + 1)) {
        const summary = log.indexOf("Summary:", i);
        if (summary >= 0 && summary - i < 80) at = Math.max(at, summary);
      }
    }
  } else {
    at = log.lastIndexOf("Summary:");
  }
  if (at < 0) return { lufs: null, peakDb: null };
  // The summary block runs until the next filter's log line.
  const rest = log.slice(at + 8);
  const end = rest.search(/\n\[/);
  const block = end >= 0 ? rest.slice(0, end) : rest;
  const lufs = readNumber(block, /\bI:\s+(-?[\d.]+|-?inf)\s+LUFS/);
  return {
    lufs: lufs !== null && lufs > ABSOLUTE_GATE_LUFS ? lufs : null,
    peakDb: readNumber(block, /\bPeak:\s+(-?[\d.]+|-?inf)\s+dBFS/),
  };
}

/** Integrated loudness from an `ebur128` run's log (see {@link readEbur128}). */
export function parseEbur128Summary(log: string): number | null {
  return readEbur128(log).lufs;
}

/** Second-pass trial: this much more gain than the first estimate, to read the limiter's slope. */
export const TRIAL_STEP_DB = 2;

/**
 * The gain that lands on `target` when the limiter eats part of every extra
 * dB: from two trial renders (gain → measured loudness), the secant through
 * them, bounded so a strange measurement can't run away.
 */
export function limitedGainDb(
  target: number,
  a: { gainDb: number; lufs: number | null },
  b: { gainDb: number; lufs: number | null }
): number {
  if (a.lufs === null) return a.gainDb;
  const slope =
    b.lufs === null ? 1 : Math.max(0.2, Math.min(1, (b.lufs - a.lufs) / (b.gainDb - a.gainDb)));
  const step = Math.max(-6, Math.min(8, (target - a.lufs) / slope));
  return Math.max(-MAX_LOUDNESS_GAIN_DB, Math.min(MAX_LOUDNESS_GAIN_DB, a.gainDb + step));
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
