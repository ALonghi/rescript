/**
 * The gain curve: one piecewise-linear function of original media time that
 * holds everything the audio tools do to the level — voice leveling, volume
 * on a selection, mutes. Preview drives a Web Audio gain node from it and
 * export multiplies the source by it before the trims, so both apply exactly
 * the same gain.
 *
 * Breakpoints are linear gain (1 = unchanged, 0 = silent), interpolated
 * linearly between and held flat outside. Composition samples everything on
 * the union of the inputs' breakpoints, then drops the points a straight line
 * already predicts (to within ~0.05 dB), so an hour of leveling becomes a few
 * tens of thousands of points rather than 360,000.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import type { VolumeRegion } from "./regions";

export interface GainCurve {
  /** Seconds, original media time, strictly increasing. */
  times: number[];
  /** Linear gain at each time, ≥ 0. */
  gains: number[];
}

/**
 * Length of the ramp at a selection's edge, centred on it. Long enough that
 * the 1 kHz envelope resamples without ringing (<1 % overshoot, measured),
 * short enough to land between words.
 */
export const REGION_RAMP_S = 0.01;

/** Rate the export writes the curve at, as a mono float WAV. */
export const ENVELOPE_RATE = 1000;

export interface LevelingCurve {
  /** Gain in dB per hop, hop `i` centred on `(i + 0.5) * hopS`. */
  gainsDb: Float32Array;
  hopS: number;
}

/** A leveling curve reduced to breakpoints (dB, linear between) — what composition takes. */
export interface LevelingPoints {
  times: number[];
  gainsDb: number[];
}

/**
 * Leveling kept to ~0.02 dB, in dB. Consecutive breakpoints also stay within
 * {@link LEVELING_MAX_STEP_DB} of each other, because the composed curve is
 * interpolated in *linear* gain: over a 1.5 dB step that differs from the dB
 * line by under 0.03 dB, where a 6 dB step would be off by 0.5 dB.
 */
const LEVELING_TOLERANCE_DB = 0.02;
export const LEVELING_MAX_STEP_DB = 1.5;

const DB_TO_NEPER = Math.LN10 / 20;

export function dbToGain(db: number): number {
  // exp rather than pow(10, …): the same value, a third of the cost, and
  // this runs per hop when leveling changes.
  return Math.exp(db * DB_TO_NEPER);
}

export function gainToDb(gain: number): number {
  return gain > 0 ? 20 * Math.log10(gain) : -Infinity;
}

/** The selection-volume part of the curve as breakpoints (1 outside every region). */
export function regionPoints(regions: readonly VolumeRegion[]): GainCurve {
  const times: number[] = [];
  const gains: number[] = [];
  const half = REGION_RAMP_S / 2;
  const push = (t: number, g: number) => {
    const at = Math.max(0, t);
    const last = times.length - 1;
    if (last >= 0 && at <= times[last] + 1e-9) {
      // Ramps of regions closer than a ramp apart meet: keep the later value.
      gains[last] = g;
      return;
    }
    times.push(at);
    gains.push(g);
  };
  const sorted = [...regions].sort((a, b) => a.start - b.start);
  sorted.forEach((region, i) => {
    const g = region.muted ? 0 : dbToGain(region.gainDb);
    const prev = sorted[i - 1];
    const next = sorted[i + 1];
    let inner0 = region.start + half;
    let inner1 = region.end - half;
    if (inner0 > inner1) inner0 = inner1 = (region.start + region.end) / 2;
    // Unity between regions, unless they (nearly) touch: then one ramp
    // straight from the previous region's level to this one's.
    if (!prev || region.start - prev.end > REGION_RAMP_S) push(region.start - half, 1);
    push(inner0, g);
    push(inner1, g);
    if (!next || next.start - region.end > REGION_RAMP_S) push(region.end + half, 1);
  });
  return { times, gains };
}

/**
 * Evaluator for `curve` that is O(1) per call while `t` only moves forward
 * (a cursor), and falls back to a binary search when it jumps back.
 */
export function gainSampler(curve: GainCurve): (t: number) => number {
  const { times, gains } = curve;
  let k = 0;
  return (t) => {
    const n = times.length;
    if (n === 0) return 1;
    if (t <= times[0]) return gains[0];
    if (t >= times[n - 1]) return gains[n - 1];
    if (times[k] > t) {
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= t) lo = mid;
        else hi = mid;
      }
      k = lo;
    }
    while (k < n - 2 && times[k + 1] <= t) k++;
    const t0 = times[k];
    const t1 = times[k + 1];
    const u = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    return gains[k] + (gains[k + 1] - gains[k]) * u;
  };
}

/** Linear gain of `curve` at `t` (1 when there is no curve). */
export function gainAt(curve: GainCurve | null, t: number): number {
  return curve ? gainSampler(curve)(t) : 1;
}

/** Breakpoints of `curve` strictly inside (from, to), in order. */
export function pointsBetween(curve: GainCurve, from: number, to: number): number[] {
  const { times } = curve;
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= from) lo = mid + 1;
    else hi = mid;
  }
  const out: number[] = [];
  for (let i = lo; i < times.length && times[i] < to; i++) out.push(i);
  return out;
}

/** How far a linear-gain point may stray from the simplified line: ~0.05 dB, or 1e-4 near silence. */
function gainTolerance(g: number): number {
  return Math.max(1e-4, g * 0.006);
}

/**
 * Drop breakpoints that linear interpolation between their neighbours already
 * predicts within {@link tolerance}. One pass: from each kept point (the
 * anchor), the points after it narrow a cone of slopes; a later point can end
 * the segment only if the line to it stays inside the cone, i.e. within
 * tolerance of every point it replaces. Linear in the number of points.
 */
export function simplifyCurve(
  curve: { times: ArrayLike<number>; gains: ArrayLike<number> },
  {
    tolerance = gainTolerance,
    maxStep = Infinity,
  }: {
    /** How far the point with value `g` may stray from the line. */
    tolerance?: (g: number) => number;
    /** Largest difference allowed between consecutive kept values. */
    maxStep?: number;
  } = {}
): GainCurve {
  const { times, gains } = curve;
  const n = times.length;
  if (n <= 2) return { times: Array.from(times), gains: Array.from(gains) };
  const outT = [times[0]];
  const outG = [gains[0]];
  let anchor = 0;
  let lo = -Infinity;
  let hi = Infinity;
  for (let j = 1; j < n; j++) {
    let dt = times[j] - times[anchor];
    const slope = (gains[j] - gains[anchor]) / dt;
    const tooFar = Math.abs(gains[j] - gains[anchor]) > maxStep;
    if ((slope < lo || slope > hi || tooFar) && j - 1 > anchor) {
      // The line to j would miss a point in between (or step too far): keep j - 1.
      anchor = j - 1;
      outT.push(times[anchor]);
      outG.push(gains[anchor]);
      lo = -Infinity;
      hi = Infinity;
      dt = times[j] - times[anchor];
    }
    const tol = tolerance(gains[j]);
    lo = Math.max(lo, (gains[j] - tol - gains[anchor]) / dt);
    hi = Math.min(hi, (gains[j] + tol - gains[anchor]) / dt);
  }
  outT.push(times[n - 1]);
  outG.push(gains[n - 1]);
  return { times: outT, gains: outG };
}

/** `curve` as breakpoints for {@link composeGainCurve}; scale `gainsDb` for a weaker amount. */
export function levelingPoints(curve: LevelingCurve): LevelingPoints {
  const { gainsDb, hopS } = curve;
  const times = new Float64Array(gainsDb.length);
  for (let i = 0; i < times.length; i++) times[i] = (i + 0.5) * hopS;
  const simple = simplifyCurve(
    { times, gains: gainsDb },
    { tolerance: () => LEVELING_TOLERANCE_DB, maxStep: LEVELING_MAX_STEP_DB }
  );
  return { times: simple.times, gainsDb: simple.gains };
}

/**
 * The project's gain curve, or null when it changes nothing (no leveling, no
 * selection volume) — then neither preview nor export touches the audio.
 * `leveling` is breakpoints ({@link levelingPoints}), so recomposing after a
 * volume or amount change costs thousands of points, not 360,000 an hour.
 */
export function composeGainCurve({
  leveling,
  regions,
}: {
  leveling: LevelingPoints | null;
  regions: readonly VolumeRegion[];
}): GainCurve | null {
  const region = regions.length > 0 ? regionPoints(regions) : null;
  const lev =
    leveling && leveling.times.length > 0
      ? { times: leveling.times, gains: leveling.gainsDb.map(dbToGain) }
      : null;
  if (!lev && !region) return null;

  // Merge the two time grids (both increasing) and sample the product there.
  const a = lev?.times ?? [];
  const b = region?.times ?? [];
  const levAt = lev ? gainSampler(lev) : () => 1;
  const regAt = region ? gainSampler(region) : () => 1;
  const times: number[] = [];
  const gains: number[] = [];
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    const t = j >= b.length || (i < a.length && a[i] <= b[j]) ? a[i++] : b[j++];
    if (times.length > 0 && t <= times[times.length - 1] + 1e-9) continue;
    times.push(t);
    gains.push(levAt(t) * regAt(t));
  }
  if (gains.every((g) => Math.abs(g - 1) < 1e-4)) return null;
  // Start at 0 so the curve is defined from the first sample.
  if (times[0] > 0) {
    times.unshift(0);
    gains.unshift(gains[0]);
  }
  return simplifyCurve({ times, gains });
}

/**
 * `curve` sampled at `rate` for `length` samples — what the export writes as
 * its envelope WAV. Linear interpolation, walked with a cursor.
 */
export function renderGainSamples(curve: GainCurve, rate: number, length: number): Float32Array {
  const out = new Float32Array(length);
  const at = gainSampler(curve);
  for (let n = 0; n < length; n++) out[n] = at(n / rate);
  return out;
}
