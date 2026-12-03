/**
 * Synthetic recordings for the audio clean-up tests: a harmonic "voice" in
 * known stretches, deterministic background hiss, and float WAV packaging, so
 * the tests need no fixture files and know exactly where speech is.
 */

export const SYNTH_RATE = 44100;
const RATE = SYNTH_RATE;
export const SYNTH_SECONDS = 12;
/** Where the synthetic voice speaks; the rest is background. */
export const SYNTH_SPEECH = [
  { start: 1.5, end: 5.0 },
  { start: 7.0, end: 11.0 },
];

/** A harmonic "voice" with a syllable-rate envelope in SPEECH, and nothing elsewhere. */
export function voice(): Float32Array {
  const out = new Float32Array(RATE * SYNTH_SECONDS);
  for (const s of SYNTH_SPEECH) {
    for (let i = Math.round(s.start * RATE); i < Math.round(s.end * RATE); i++) {
      const t = i / RATE;
      const f0 = 110 + 15 * Math.sin(2 * Math.PI * 0.7 * t);
      const syllable = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
      let v = 0;
      for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * f0 * h * t + h) / h;
      out[i] = 0.12 * syllable * v;
    }
  }
  return out;
}

/** Deterministic white-ish noise at about `db` dBFS RMS. */
export function hiss(length: number, db: number, seed: number): Float32Array {
  const out = new Float32Array(length);
  const amp = Math.pow(10, db / 20) * Math.sqrt(3);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    out[i] = amp * (x / 2 ** 31 - 1);
  }
  return out;
}

/** A float WAV of interleaved `channels`. */
export function wav(channels: Float32Array[]): Uint8Array {
  const n = channels[0].length;
  const c = channels.length;
  const buf = new ArrayBuffer(44 + n * c * 4);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * c * 4, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 3, true); v.setUint16(22, c, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * c * 4, true); v.setUint16(32, c * 4, true);
  v.setUint16(34, 32, true); str(36, "data"); v.setUint32(40, n * c * 4, true);
  for (let i = 0; i < n; i++) for (let k = 0; k < c; k++) v.setFloat32(44 + (i * c + k) * 4, channels[k][i], true);
  return new Uint8Array(buf);
}

