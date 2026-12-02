/**
 * Renders what the preview plays for clean-up, with ffmpeg.wasm: the whole
 * recording through the clean-up chain, and one cycle of room tone. Both are
 * built by the same functions as the export's graph (`cleanupStageParts`,
 * `roomToneCycleParts`), so what the editor plays is what the export writes;
 * the desktop app renders these in the wasm engine too, whose output matches
 * its native export to within 1e-3 (tests/cleanup-graph-test.ts).
 *
 * Why render instead of a live Web Audio graph: noise reduction has no Web
 * Audio equivalent, and Web Audio's compressor isn't ffmpeg's. Rendering to
 * FLAC skips the slow AAC encoder: on 10 minutes of 48 kHz stereo, decoding
 * alone takes ~0.9 s in this core and noise reduction ~5.5 s more (about
 * 100× real time, so an hour is ~40 s), and FLAC halves the size of the
 * PCM it holds (~57 MB for those 10 minutes).
 */
import {
  ensureInput,
  execCollecting,
  exportCoreKind,
  getFFmpeg,
} from "../ffmpeg";
import { roomToneCycleParts } from "./muteFill";
import { cleanupStageInputs, cleanupStageParts, sourceFormat, type CleanupStage } from "./cleanupStage";
import type { CleanupRequest } from "./cleanupGraph";
import { FALLBACK_AUDIO_STREAM, parseAudioStream, type AudioStreamInfo } from "./exportGraph";
import { sampleInputArgs } from "./cleanupGraph";

const TRACK_PATH = "/cleanup_preview.flac";

/** The render under way, if any (see {@link previewRenderSettled}). */
let inFlight: Promise<unknown> | null = null;

function track<T>(render: Promise<T>): Promise<T> {
  const settled = render.catch(() => {});
  inFlight = settled;
  void settled.then(() => {
    if (inFlight === settled) inFlight = null;
  });
  return render;
}

/**
 * Resolves once no preview render is running. An export on the same wasm
 * engine waits for it: the engine runs one job at a time anyway, and its
 * progress and log events carry no job, so overlapping runs would each read
 * the other's progress.
 */
export function previewRenderSettled(): Promise<void> {
  return inFlight ? inFlight.then(() => {}) : Promise.resolve();
}
const ROOM_TONE_PATH = "/room_tone.wav";

/** The source's audio format, from its input dump (as the export reads it). */
async function probe(file: File): Promise<{ input: string; stream: AudioStreamInfo }> {
  const ffmpeg = await getFFmpeg(exportCoreKind());
  const input = await ensureInput(ffmpeg, file);
  const { log } = await execCollecting(ffmpeg, ["-i", input]);
  return { input, stream: parseAudioStream(log) ?? FALLBACK_AUDIO_STREAM };
}

async function readOut(path: string, mime: string): Promise<Blob> {
  const ffmpeg = await getFFmpeg(exportCoreKind());
  const data = (await ffmpeg.readFile(path)) as Uint8Array;
  await ffmpeg.deleteFile(path);
  const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  return new Blob([buf as ArrayBuffer], { type: mime });
}

/**
 * The whole of `file`'s audio through `request`'s clean-up, as FLAC in
 * original media time (same length as the source). `onProgress` gets 0–1.
 */
export function renderCleanedTrack(
  file: File,
  request: CleanupRequest,
  duration: number,
  onProgress: (ratio: number) => void
): Promise<Blob> {
  return track(renderTrack(file, request, duration, onProgress));
}

async function renderTrack(
  file: File,
  request: CleanupRequest,
  duration: number,
  onProgress: (ratio: number) => void
): Promise<Blob> {
  const { input, stream } = await probe(file);
  const ffmpeg = await getFFmpeg(exportCoreKind());
  const stage: CleanupStage = { request, sourcePath: input, stream, roomToneEnvelope: null, bleepEnvelope: null };
  const parts: string[] = [];
  let from = "[0:a]";
  if (stream.convert) {
    parts.push(`[0:a]${sourceFormat(stream)}[src]`);
    from = "[src]";
  }
  const cleaned = cleanupStageParts(stage, 1, from);
  parts.push(...cleaned.parts);
  if (cleaned.out === from) throw new Error("Nothing to render");
  const { code } = await execCollecting(
    ffmpeg,
    [
      "-i", input, ...cleanupStageInputs(stage),
      "-filter_complex", parts.join(";"), "-map", cleaned.out,
      "-c:a", "flac", "-compression_level", "0", "-y", TRACK_PATH,
    ],
    (seconds) => onProgress(Math.max(0, Math.min(1, seconds / Math.max(0.001, duration))))
  );
  if (code !== 0) throw new Error("Clean-up preview render failed");
  return readOut(TRACK_PATH, "audio/flac");
}

/** One cycle of room tone from `sample`, processed as `request` processes the recording, as a WAV. */
export function renderRoomToneCycle(
  file: File,
  request: CleanupRequest,
  sample: { start: number; end: number }
): Promise<Blob> {
  return track(renderRoomTone(file, request, sample));
}

async function renderRoomTone(
  file: File,
  request: CleanupRequest,
  sample: { start: number; end: number }
): Promise<Blob> {
  const { input, stream } = await probe(file);
  const ffmpeg = await getFFmpeg(exportCoreKind());
  const parts = roomToneCycleParts(request, sample, { label: "[0:a]", format: sourceFormat(stream) }, "[rt]");
  const { code } = await execCollecting(ffmpeg, [
    ...sampleInputArgs(sample, input),
    "-filter_complex", parts.join(";"), "-map", "[rt]",
    "-c:a", "pcm_f32le", "-y", ROOM_TONE_PATH,
  ]);
  if (code !== 0) throw new Error("Room tone render failed");
  return readOut(ROOM_TONE_PATH, "audio/wav");
}
