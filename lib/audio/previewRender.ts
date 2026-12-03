/**
 * Renders what the preview plays for clean-up, with ffmpeg.wasm: the whole
 * recording through the clean-up chain, and one cycle of room tone. Both are
 * built by the same functions as the export's graph (`cleanupStageParts`,
 * `roomToneCycleParts`), so what the editor plays is what the export writes;
 * the desktop app renders these in the wasm engine too, whose output matches
 * its native export to within 1e-3 (tests/cleanup-graph-test.ts).
 *
 * Why render instead of a live Web Audio graph: noise reduction has no Web
 * Audio equivalent, and Web Audio's compressor isn't ffmpeg's.
 *
 * The track is 16-bit WAV, not a compressed format, because playback seeks
 * it at every cut skip and every click on the transcript: Chrome finds any
 * point in a WAV by arithmetic (6–100 ms per seek on 10 minutes), while
 * ffmpeg's FLAC carries no seek table, and Chrome took up to 15 s to jump
 * ahead into it. It also skips encoding: on 10 minutes of 48 kHz stereo,
 * decoding takes ~0.9 s in this core and noise reduction ~5.5 s more. The
 * cost is size, ~115 MB per 10 minutes of stereo, held as a blob.
 */
import {
  ensureInput,
  execCollecting,
  exportCoreKind,
  getFFmpeg,
} from "../ffmpeg";
import { roomToneCycleParts } from "./muteFill";
import { cleanupStageInputs, cleanupStageParts, sourceFormat, type CleanupStage } from "./cleanupStage";
import { centreFilter, sampleInputArgs, type CleanupRequest } from "./cleanupGraph";
import { FALLBACK_AUDIO_STREAM, parseAudioStream, type AudioStreamInfo } from "./exportGraph";
import { readEbur128 } from "./loudness";

const TRACK_PATH = "/cleanup_preview.wav";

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
  const data = (await ffmpeg.readFile(path)) as Uint8Array<ArrayBuffer>;
  await ffmpeg.deleteFile(path);
  // Straight into the blob: a whole-recording render is ~115 MB per 10 minutes.
  return new Blob([data], { type: mime });
}

/** Instance names of the two loudness readings a short render takes (see {@link readEbur128}). */
const RAW_LOUDNESS = "rsprvraw";
const CLEANED_LOUDNESS = "rsprvcln";

/**
 * Renders longer than this measure loudness on a sample: 6 s of every
 * minute, spread over the whole recording. Both sides read the same
 * seconds, so the difference is the clean-up's; it costs nothing measurable,
 * where reading every second added ~30% to a 10-minute render in wasm.
 */
const MEASURE_ALL_S = 120;
const MEASURE_SAMPLE = "aselect='lt(mod(t\\,60)\\,6)',";

export interface CleanedTrack {
  audio: Blob;
  /**
   * How much the clean-up changes the loudness, LU, beyond what centring
   * does (the editor's estimate already accounts for that): mostly clarity's
   * EQ and compression. Measured with `ebur128` alongside the render; null
   * when there was nothing to read (silence).
   */
  loudnessShiftDb: number | null;
}

/**
 * `file`'s audio (`duration` seconds) through `request`'s clean-up, as WAV
 * in original media time: the whole recording, or just `window` of it (its
 * first sample at `window.start`). `onProgress` gets 0–1.
 */
export function renderCleanedTrack(
  file: File,
  request: CleanupRequest,
  duration: number,
  window: { start: number; end: number } | null,
  onProgress: (ratio: number) => void
): Promise<CleanedTrack> {
  return track(renderTrack(file, request, duration, window, onProgress));
}

async function renderTrack(
  file: File,
  request: CleanupRequest,
  duration: number,
  window: { start: number; end: number } | null,
  onProgress: (ratio: number) => void
): Promise<CleanedTrack> {
  const { input, stream } = await probe(file);
  const ffmpeg = await getFFmpeg(exportCoreKind());
  const stage: CleanupStage = { request, sourcePath: input, stream, roomToneEnvelope: null, bleepEnvelope: null };
  const plan = cleanedTrackArgs(stage, duration, window);
  const { code, log } = await execCollecting(
    ffmpeg,
    [...plan.args, "-c:a", "pcm_s16le", "-y", TRACK_PATH],
    (seconds) => onProgress(Math.max(0, Math.min(1, seconds / plan.length)))
  );
  if (code !== 0) throw new Error("Clean-up preview render failed");
  return {
    audio: await readOut(TRACK_PATH, "audio/wav"),
    loudnessShiftDb: loudnessShiftFrom(log),
  };
}

/**
 * The ffmpeg arguments (up to the output's codec) rendering `stage`'s
 * clean-up of the whole source, or of `window` of it, and how many seconds
 * that is. The run also measures loudness ({@link loudnessShiftFrom} reads
 * it from the log).
 */
export function cleanedTrackArgs(
  stage: CleanupStage,
  duration: number,
  window: { start: number; end: number } | null
): { args: string[]; length: number } {
  const length = Math.max(0.001, window ? window.end - window.start : duration);
  const parts: string[] = [];
  let from = "[0:a]";
  if (stage.stream.convert) {
    parts.push(`[0:a]${sourceFormat(stage.stream)}[src]`);
    from = "[src]";
  }
  // The raw side is centred like the cleaned one, so the difference is the rest of the clean-up.
  const centre = centreFilter(stage.request);
  const sample = length > MEASURE_ALL_S ? MEASURE_SAMPLE : "";
  parts.push(
    `${from}asplit[cin][mraw]`,
    `[mraw]${centre ? `${centre},` : ""}${sample}ebur128@${RAW_LOUDNESS}=framelog=verbose,anullsink`
  );
  from = "[cin]";
  const cleaned = cleanupStageParts(stage, 1, from);
  if (cleaned.out === from) throw new Error("Nothing to render");
  parts.push(...cleaned.parts);
  parts.push(
    `${cleaned.out}asplit[tout][mcln]`,
    `[mcln]${sample}ebur128@${CLEANED_LOUDNESS}=framelog=verbose,anullsink`
  );
  const seek = window ? ["-ss", window.start.toFixed(3), "-t", length.toFixed(3)] : [];
  return {
    args: [
      ...seek, "-i", stage.sourcePath, ...cleanupStageInputs(stage),
      "-filter_complex", parts.join(";"), "-map", "[tout]",
    ],
    length,
  };
}

/** What a measuring render's log says the clean-up did to loudness, LU; null if unreadable. */
export function loudnessShiftFrom(log: string): number | null {
  const raw = readEbur128(log, RAW_LOUDNESS).lufs;
  const clean = readEbur128(log, CLEANED_LOUDNESS).lufs;
  return raw !== null && clean !== null ? clean - raw : null;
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
