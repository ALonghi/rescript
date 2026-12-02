/**
 * The steps an export runs before rendering audio, the same on both engines:
 * read the source's audio format, write the gain envelope, measure the
 * processed edit's loudness, and turn that into a static gain. Each engine
 * supplies the I/O as {@link AudioJobPorts} — ffmpeg.wasm's in-memory FS in
 * the browser (lib/ffmpeg.ts), files and the native binary in the desktop
 * main process (electron/audioJob.ts).
 *
 * Measure, then gain, then limit: on the prototype clip that landed 0.3 LU
 * from the target where one-pass `loudnorm` missed by ~3 LU, and an `ebur128`
 * pass runs about 4× faster than a `loudnorm` one.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { renderGainSamples, ENVELOPE_RATE } from "./envelope";
import {
  FALLBACK_AUDIO_STREAM,
  parseAudioStream,
  UNPROCESSED_AUDIO,
  type AudioGraph,
  type AudioRequest,
} from "./exportGraph";
import { loudnessGainDb, parseEbur128Summary } from "./loudness";

/** Envelope written past the media's end, in case the audio runs a little longer. */
export const ENVELOPE_PAD_S = 5;

export interface AudioJobPorts {
  /** The log of `ffmpeg -i <source>` (its stream dump). */
  probeSource(): Promise<string>;
  /** Make the envelope readable by ffmpeg as a mono float WAV; resolve its path. */
  writeEnvelope(samples: Float32Array, sampleRate: number): Promise<string>;
  /**
   * Run the measuring graph `buildLoudnessMeasure(graph)` to the end and
   * resolve its log. `onProgress` takes 0–1 of the measuring pass.
   */
  measure(graph: AudioGraph, onProgress: (ratio: number) => void): Promise<string>;
}

export interface PreparedAudio {
  graph: AudioGraph;
  /** Share of the progress bar the measuring pass used; rendering fills the rest. */
  progressStart: number;
}

/**
 * Work out the export's {@link AudioGraph}. `measureShare` is how much of the
 * progress bar a measuring pass gets (it's cheap next to a video encode, less
 * so next to an audio one). Throws when the measuring pass fails.
 */
export async function prepareAudioGraph(
  request: AudioRequest | undefined,
  ports: AudioJobPorts,
  { measureShare, onProgress }: { measureShare: number; onProgress: (ratio: number) => void }
): Promise<PreparedAudio> {
  if (!request || (!request.curve && request.loudnessTarget === undefined)) {
    return { graph: UNPROCESSED_AUDIO, progressStart: 0 };
  }
  let envelope: AudioGraph["envelope"] = null;
  if (request.curve) {
    const stream = parseAudioStream(await ports.probeSource()) ?? FALLBACK_AUDIO_STREAM;
    const length = Math.ceil((request.duration + ENVELOPE_PAD_S) * ENVELOPE_RATE);
    const samples = renderGainSamples(request.curve, ENVELOPE_RATE, length);
    envelope = { path: await ports.writeEnvelope(samples, ENVELOPE_RATE), stream };
  }
  if (request.loudnessTarget === undefined) {
    return { graph: { envelope, gainDb: 0, limit: true }, progressStart: 0 };
  }
  const measuring: AudioGraph = { envelope, gainDb: 0, limit: false };
  const log = await ports.measure(measuring, (ratio) => onProgress(ratio * measureShare));
  const gainDb = loudnessGainDb(parseEbur128Summary(log), request.loudnessTarget);
  onProgress(measureShare);
  return { graph: { envelope, gainDb, limit: true }, progressStart: measureShare };
}

/** Map a render's own 0–1 progress onto what's left of the bar after measuring. */
export function renderProgress(progressStart: number, ratio: number): number {
  return progressStart + (1 - progressStart) * Math.max(0, Math.min(1, ratio));
}
