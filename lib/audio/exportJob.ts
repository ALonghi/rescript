/**
 * The steps an export runs before rendering audio, the same on both engines:
 * read the source's audio format, write the gain envelope, measure the
 * processed edit, and decide the static gain and how to limit. Each engine
 * supplies the I/O as {@link AudioJobPorts} — ffmpeg.wasm's in-memory FS in
 * the browser (lib/ffmpeg.ts), files and the native binary in the desktop
 * main process (electron/audioJob.ts).
 *
 * Measure, then gain, then limit. Pass 1 reads the edit's loudness and sample
 * peak (an `ebur128` pass is cheap: ~70× real time in wasm). If the gained
 * peaks stay clear of the ceiling, that's all: the gain is exact and a plain
 * limiter is just a safety net. If they don't, the limiter will do real work,
 * which (a) lets inter-sample peaks past a sample-peak limiter, so it runs 4×
 * oversampled, and (b) eats part of the gain, so pass 2 renders two trial
 * gains through that limiter and interpolates to the one that lands on the
 * target. Measured on quiet speech taken to -16 and -14 LUFS: within ~0.2 LU,
 * true peak ≤ -1.2 dBTP after AAC.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { buildLoudnessMeasure, type ExportPlan, type HeldRange } from "../exportArgs";
import type { CleanupStage } from "./cleanupStage";
import { renderGainSamples, ENVELOPE_RATE, type GainCurve } from "./envelope";
import {
  FALLBACK_AUDIO_STREAM,
  holdsWantTone,
  parseAudioStream,
  UNPROCESSED_AUDIO,
  type AudioGraph,
  type AudioRequest,
} from "./exportGraph";
import {
  LIMITER_CEILING_DB,
  limitedGainDb,
  MEASURE_INSTANCE,
  trialInstance,
  loudnessGainDb,
  readEbur128,
  TRIAL_STEP_DB,
} from "./loudness";
import { FFMPEG_SINE_AMPLITUDE } from "./muteFill";

/** Envelope written past the media's end, in case the audio runs a little longer. */
export const ENVELOPE_PAD_S = 5;

/**
 * Gained sample peaks within this of the limiter's ceiling count as "the
 * limiter will work": inter-sample peaks run up to ~1 dB above sample peaks.
 */
const PEAK_HEADROOM_DB = 1;

/** Share of the measuring progress the first pass gets when a second one follows. */
const FIRST_PASS_SHARE = 0.25;

export interface AudioJobPorts {
  /** The source as this engine's ffmpeg opens it (clean-up reads its pause a second time). */
  sourcePath: string;
  /** The log of `ffmpeg -i <source>` (its stream dump). */
  probeSource(): Promise<string>;
  /** Make the envelope readable by ffmpeg as a mono float WAV; resolve its path. */
  writeEnvelope(samples: Float32Array, sampleRate: number): Promise<string>;
  /**
   * Run a measuring plan (`buildLoudnessMeasure`) with the source as input 0
   * and output `-`, to the end; resolve its log. `onProgress` takes 0–1 of
   * the pass. Throw when ffmpeg fails.
   */
  measure(plan: ExportPlan, onProgress: (ratio: number) => void): Promise<string>;
}

export interface PreparedAudio {
  graph: AudioGraph;
  /** Share of the progress bar the measuring used; rendering fills the rest. */
  progressStart: number;
}

/**
 * Whether `request` works on the recording's sound: gain (the curve, the
 * loudness target), clean-up that reworks it (centring, noise reduction,
 * clarity) or a fill over its mutes. Only then is the edit measured and
 * peak-limited (`AudioGraph.limit`). Room tone looped into the pauses alone
 * isn't: it's the recording's own background, at the level of the media
 * around each pause, far under its speech, and leaves every other sample as
 * a plain cut has it.
 */
function worksOnSound(request: AudioRequest): boolean {
  const { curve, loudnessTarget, cleanup, fill } = request;
  const reworks = !!cleanup && (cleanup.centreFrom !== undefined || !!cleanup.denoise || !!cleanup.clarity);
  return !!curve || loudnessTarget !== undefined || reworks || !!fill?.roomTone || !!fill?.bleep;
}

/**
 * Work out the export's {@link AudioGraph}. `measureShare` is how much of the
 * progress bar measuring gets (cheap next to a video encode, less so next to
 * an audio one). Throws when a measuring pass fails.
 */
export async function prepareAudioGraph(
  request: AudioRequest | undefined,
  keepRanges: ReadonlyArray<HeldRange>,
  ports: AudioJobPorts,
  { measureShare, onProgress }: { measureShare: number; onProgress: (ratio: number) => void }
): Promise<PreparedAudio> {
  const fill = request?.fill ?? {};
  const works = !!request && worksOnSound(request);
  // Pauses play room tone looped from the noise sample, when there's one.
  const holdTone = holdsWantTone(keepRanges) && !!request?.cleanup?.sample;
  if (!request || (!works && !holdTone)) {
    return { graph: UNPROCESSED_AUDIO, progressStart: 0 };
  }
  const ranges = [...keepRanges];
  const stream = parseAudioStream(await ports.probeSource()) ?? FALLBACK_AUDIO_STREAM;
  const write = async (curve: GainCurve | undefined, scale = 1) => {
    if (!curve) return null;
    const length = Math.ceil((request.duration + ENVELOPE_PAD_S) * ENVELOPE_RATE);
    const samples = renderGainSamples(curve, ENVELOPE_RATE, length);
    if (scale !== 1) for (let i = 0; i < samples.length; i++) samples[i] *= scale;
    return ports.writeEnvelope(samples, ENVELOPE_RATE);
  };
  let envelope: AudioGraph["envelope"] = null;
  if (request.curve) envelope = { path: (await write(request.curve))!, stream };
  // Clean-up sits on the base graph, so both measuring passes and the render include it.
  const cleanup: CleanupStage | null =
    request.cleanup || fill.roomTone || fill.bleep
      ? {
          request: request.cleanup ?? {},
          sourcePath: ports.sourcePath,
          stream,
          roomToneEnvelope: await write(fill.roomTone),
          // The tone is ffmpeg's `sine`, whose own peak is 1/8.
          bleepEnvelope: await write(fill.bleep, 1 / FFMPEG_SINE_AMPLITUDE),
          holdTone,
        }
      : null;
  const base: AudioGraph = {
    sampleRate: stream.convert ? 48000 : stream.sampleRate,
    channels: stream.convert ? 2 : stream.channels,
    ...(stream.layout && !stream.convert ? { layout: stream.layout } : {}),
    envelope,
    cleanup,
    gainDb: 0,
    limit: works,
    oversample: false,
  };
  // Room tone in the pauses and nothing else: no gain to find, nothing to limit.
  if (!works) return { graph: base, progressStart: 0 };

  // Pass 1: loudness and sample peak of the processed edit, before gain.
  // With a target a second pass may follow, so this one takes less of the bar.
  const target = request.loudnessTarget;
  const firstShare = target === undefined ? measureShare : measureShare * FIRST_PASS_SHARE;
  // An edit that plays the source out of order reads it again (lib/exportReaders.ts).
  const sources = { sourcePath: ports.sourcePath };
  const first = readEbur128(
    await ports.measure(buildLoudnessMeasure(ranges, base, [], sources), (r) => onProgress(r * firstShare)),
    MEASURE_INSTANCE
  );
  let gainDb = target === undefined ? 0 : loudnessGainDb(first.lufs, target);
  const peaksNear =
    first.peakDb === null || first.peakDb + gainDb > LIMITER_CEILING_DB - PEAK_HEADROOM_DB;
  if (!peaksNear) {
    onProgress(measureShare);
    return { graph: { ...base, gainDb }, progressStart: measureShare };
  }

  // The limiter will work: oversample it, and (for a target) find the gain
  // that lands there through it.
  const graph: AudioGraph = { ...base, oversample: true };
  if (target !== undefined && first.lufs !== null) {
    const trials = [gainDb, gainDb + TRIAL_STEP_DB];
    const log = await ports.measure(buildLoudnessMeasure(ranges, graph, trials, sources), (r) =>
      onProgress(firstShare + r * (measureShare - firstShare))
    );
    gainDb = limitedGainDb(
      target,
      { gainDb: trials[0], lufs: readEbur128(log, trialInstance(0)).lufs },
      { gainDb: trials[1], lufs: readEbur128(log, trialInstance(1)).lufs }
    );
  }
  onProgress(measureShare);
  return { graph: { ...graph, gainDb }, progressStart: measureShare };
}

/** Map a render's own 0–1 progress onto what's left of the bar after measuring. */
export function renderProgress(progressStart: number, ratio: number): number {
  return progressStart + (1 - progressStart) * Math.max(0, Math.min(1, ratio));
}
