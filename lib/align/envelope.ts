/**
 * Loudness envelope of the audio, the signal every timing correction in
 * ./index.ts is measured against.
 */
import { VAD_SAMPLE_RATE } from "../vad";

/** Hop between envelope frames, in seconds. 5 ms is well under the error we chase. */
export const ENVELOPE_HOP_S = 0.005;

/** High-pass corner and order used to isolate fricative energy. */
const HIGH_BAND_HZ = 2000;

const HIGH_BAND_STAGES = 3;

/**
 * Loudness of the audio, sampled every `ENVELOPE_HOP_S`.
 *
 * `level` is the max of a broadband and a high-band envelope, each normalised
 * against its own 95th percentile. The high band matters: an unvoiced fricative
 * (/ʃ/, /s/, /f/) carries almost all its energy above 3 kHz and is far quieter
 * than a vowel, so a broadband envelope puts the onset of "shot" on the vowel
 * rather than on the /ʃ/ — about 0.2 s late. Taking the max of two separately
 * normalised bands lets either one mark an onset.
 */
export interface SpeechEnvelope {
  hopS: number;
  /** Normalised loudness, roughly 0..1. */
  level: Float32Array;
  /** Half-wave-rectified rise of `level`; word onsets land on peaks here. */
  rise: Float32Array;
  /** Noise floor, taken as the 10th percentile of `level`. */
  floor: number;
}

/** Value at percentile `p` (0..1) of a copy of `values`. */
function percentile(values: Float32Array, p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice();
  sorted.sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/**
 * Build a speech envelope from mono PCM in a single pass. The high-band filter
 * runs sample-by-sample against a small state array rather than materialising a
 * filtered copy, which would double peak memory on long files.
 */
export function speechEnvelope(
  audio: Float32Array,
  sampleRate = VAD_SAMPLE_RATE,
  hopS = ENVELOPE_HOP_S
): SpeechEnvelope {
  const hop = Math.max(1, Math.round(hopS * sampleRate));
  const n = Math.floor(audio.length / hop);
  const broad = new Float32Array(n);
  const high = new Float32Array(n);

  const dt = 1 / sampleRate;
  const rc = 1 / (2 * Math.PI * HIGH_BAND_HZ);
  const a = rc / (rc + dt);
  const prevIn = new Float64Array(HIGH_BAND_STAGES);
  const prevOut = new Float64Array(HIGH_BAND_STAGES);

  for (let f = 0; f < n; f++) {
    const start = f * hop;
    const end = Math.min(audio.length, start + hop);
    let sumBroad = 0;
    let sumHigh = 0;
    for (let i = start; i < end; i++) {
      const x = audio[i];
      sumBroad += x * x;
      let v: number = x;
      for (let s = 0; s < HIGH_BAND_STAGES; s++) {
        const y = a * (prevOut[s] + v - prevIn[s]);
        prevIn[s] = v;
        prevOut[s] = y;
        v = y;
      }
      sumHigh += v * v;
    }
    const count = Math.max(1, end - start);
    broad[f] = Math.sqrt(sumBroad / count);
    high[f] = Math.sqrt(sumHigh / count);
  }

  // Normalise each band against its own loud level, so a quiet fricative can
  // still register as strongly as a vowel.
  const normBroad = percentile(broad, 0.95) || 1;
  const normHigh = percentile(high, 0.95) || 1;
  const combined = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    combined[f] = Math.max(broad[f] / normBroad, high[f] / normHigh);
  }

  // ~25 ms smoothing, so single-frame noise does not read as an onset.
  const level = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, f - 2); k <= Math.min(n - 1, f + 2); k++) {
      sum += combined[k];
      count++;
    }
    level[f] = sum / count;
  }

  const rise = new Float32Array(n);
  let peak = 0;
  for (let f = 1; f < n; f++) {
    const d = level[f] - level[f - 1];
    rise[f] = d > 0 ? d : 0;
    if (rise[f] > peak) peak = rise[f];
  }
  if (peak > 0) for (let f = 0; f < n; f++) rise[f] /= peak;

  return { hopS, level, rise, floor: percentile(level, 0.1) };
}
