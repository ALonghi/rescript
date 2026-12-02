/**
 * One pass over the decoded PCM (mono, 16 kHz in the app) that keeps what the
 * audio tools need after the samples are gone: two power curves at 100 Hz.
 *
 * - `speechPower`: mean square after a ~100 Hz high-pass, so rumble and
 *   handling noise don't drive the leveler.
 * - `loudnessPower`: mean square after the BS.1770 K-weighting filter, for
 *   loudness estimates (lib/audio/loudness.ts).
 *
 * An hour is 360,000 hops, about 2.9 MB for both curves, against ~230 MB of
 * PCM. The store keeps this and lets the samples go.
 */

/** Rate of the PCM the app extracts (`extractAudioArgs` in lib/exportArgs.ts). */
export const EXTRACTED_SAMPLE_RATE = 16000;

/** Hop length of both curves, in seconds. */
export const ANALYSIS_HOP_S = 0.01;

/** Corner of the high-pass in front of `speechPower`. */
const SPEECH_HIGHPASS_HZ = 100;

export interface AudioAnalysis {
  hopS: number;
  /** High-passed mean square per hop. */
  speechPower: Float32Array;
  /** K-weighted mean square per hop. */
  loudnessPower: Float32Array;
}

interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/**
 * The two K-weighting stages (high shelf, then RLB high-pass) designed for
 * `sampleRate`. The analogue prototypes are the ones libebur128 (and so
 * ffmpeg's ebur128 filter) uses, so the filter matches at any rate, not only
 * the 48 kHz coefficients printed in BS.1770.
 */
export function kWeightingFilters(sampleRate: number): [Biquad, Biquad] {
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / sampleRate);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf: Biquad = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / sampleRate);
  a0 = 1 + K / Q + K * K;
  const highpass: Biquad = {
    b0: 1,
    b1: -2,
    b2: 1,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  return [shelf, highpass];
}

/** Power curves of `samples` (mono) at {@link ANALYSIS_HOP_S}. */
export function analyzeAudio(samples: Float32Array, sampleRate: number): AudioAnalysis {
  const hop = Math.max(1, Math.round(sampleRate * ANALYSIS_HOP_S));
  const hops = Math.ceil(samples.length / hop);
  const speechPower = new Float32Array(hops);
  const loudnessPower = new Float32Array(hops);

  // One-pole high-pass for the speech curve.
  const rc = 1 / (2 * Math.PI * SPEECH_HIGHPASS_HZ);
  const alpha = rc / (rc + 1 / sampleRate);
  let hpPrevIn = 0;
  let hpPrevOut = 0;

  const [s, h] = kWeightingFilters(sampleRate);
  // Direct form I: input and output history of each stage. The high-pass
  // stage's input history is the shelf's output history.
  let x1 = 0, x2 = 0; // shelf input
  let y1 = 0, y2 = 0; // shelf output = high-pass input
  let z1 = 0, z2 = 0; // high-pass output

  for (let i = 0; i < hops; i++) {
    const from = i * hop;
    const to = Math.min(samples.length, from + hop);
    let speechSum = 0;
    let loudSum = 0;
    for (let n = from; n < to; n++) {
      const x = samples[n];
      const hp = alpha * (hpPrevOut + x - hpPrevIn);
      hpPrevIn = x;
      hpPrevOut = hp;
      speechSum += hp * hp;

      const y = s.b0 * x + s.b1 * x1 + s.b2 * x2 - s.a1 * y1 - s.a2 * y2;
      const z = h.b0 * y + h.b1 * y1 + h.b2 * y2 - h.a1 * z1 - h.a2 * z2;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      z2 = z1;
      z1 = z;
      loudSum += z * z;
    }
    const count = Math.max(1, to - from);
    speechPower[i] = speechSum / count;
    loudnessPower[i] = loudSum / count;
  }
  return { hopS: ANALYSIS_HOP_S, speechPower, loudnessPower };
}
