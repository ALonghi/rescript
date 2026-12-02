/**
 * Mono 32-bit float WAV, the container the export hands its gain envelope to
 * ffmpeg in. Dependency-free (compiled into the Electron main process).
 */

const HEADER_BYTES = 44;

/** The 44-byte RIFF header for `sampleCount` mono float samples at `sampleRate`. */
export function floatWavHeader(sampleCount: number, sampleRate: number): Uint8Array {
  const dataBytes = sampleCount * 4;
  const header = new Uint8Array(HEADER_BYTES);
  const view = new DataView(header.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) header[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); // WAVE_FORMAT_IEEE_FLOAT
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 32, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  return header;
}

/** A complete WAV file of `samples`. Samples are little-endian, as on every platform we ship. */
export function encodeFloatWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + samples.byteLength);
  out.set(floatWavHeader(samples.length, sampleRate), 0);
  out.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), HEADER_BYTES);
  return out;
}
