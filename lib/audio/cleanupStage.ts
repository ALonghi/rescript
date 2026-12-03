/**
 * Clean-up and mute fill inside the export's audio graph
 * (lib/audio/exportGraph.ts), which places them around the gain curve:
 *
 *   [0:a] ─ clean-up (lib/audio/cleanupGraph.ts) ─ × gain curve ─ + room tone ─ + bleep ─ trims
 *
 * Clean-up runs before the gain curve, so the leveler's gains and the mutes
 * apply to the cleaned sound, and the loudness measuring pass (the same
 * graph) measures it. Room tone and the bleep are mixed in after the gain
 * curve, because a mute is a zero in that curve: whatever came before it is
 * silenced, which is the point.
 *
 * Extra inputs follow the gain envelope, in this order: the noise sample
 * (the source again, read from the pause), the room-tone envelope, the bleep
 * envelope — each present only when used.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { cleanupParts, sampleInputArgs, usesNoiseSample, type CleanupRequest } from "./cleanupGraph";
import type { AudioStreamInfo } from "./exportGraph";
import { BLEEP_HZ, roomToneCycleParts } from "./muteFill";

/** The clean-up part of an export's graph, once the engine has written its envelopes. */
export interface CleanupStage {
  request: CleanupRequest;
  /** The source, as the engine's ffmpeg opens it (read again for the noise sample). */
  sourcePath: string;
  stream: AudioStreamInfo;
  /** Room-tone level envelope (mono float WAV), when muted spans are filled. Needs `request.sample`. */
  roomToneEnvelope: string | null;
  /** Bleep amplitude envelope, scaled for ffmpeg's `sine` (see `FFMPEG_SINE_AMPLITUDE`). */
  bleepEnvelope: string | null;
  /** Pauses the export holds play room tone (lib/audio/exportGraph.ts). Needs `request.sample`. */
  holdTone?: boolean;
}

/**
 * One reader's share of the stage (lib/exportReaders.ts): the suffix that
 * keeps its labels and filter names apart ("" for the first), and how many
 * of the holds it plays have room tone (lib/audio/exportGraph.ts).
 */
export interface StageReader {
  tag: string;
  toneHolds: number;
}

const ONLY_READER: StageReader = { tag: "", toneHolds: 0 };

/**
 * Whether a reader loops room tone: under mutes (every reader mixes the
 * room-tone envelope in), or in the pauses it plays itself. The one test for
 * reading the noise sample for it, splitting it from the denoiser's copy,
 * and looping it.
 */
function loopsRoomTone(stage: CleanupStage, toneHolds: number): boolean {
  return !!stage.request.sample && (stage.roomToneEnvelope !== null || (!!stage.holdTone && toneHolds > 0));
}

function readsSample(stage: CleanupStage, toneHolds: number): boolean {
  return usesNoiseSample(stage.request) || loopsRoomTone(stage, toneHolds);
}

/**
 * `-i` arguments for the stage's inputs, after the gain envelope's. `align`
 * goes ahead of the envelopes (on media time), for a reader opened at a seek;
 * the noise sample is its own stretch of the source either way. `toneHolds`
 * as in {@link StageReader}.
 */
export function cleanupStageInputs(stage: CleanupStage, align: readonly string[] = [], toneHolds = 0): string[] {
  const args: string[] = [];
  // Read for room tone even when noise reduction is off.
  if (readsSample(stage, toneHolds)) args.push(...sampleInputArgs(stage.request.sample!, stage.sourcePath));
  if (stage.roomToneEnvelope && stage.request.sample) args.push(...align, "-i", stage.roomToneEnvelope);
  if (stage.bleepEnvelope) args.push(...align, "-i", stage.bleepEnvelope);
  return args;
}

interface Layout {
  sample: string | null;
  roomTone: string | null;
  bleep: string | null;
}

function layout(stage: CleanupStage, firstInput: number, toneHolds: number): Layout {
  let next = firstInput;
  const sample = readsSample(stage, toneHolds) ? `[${next++}:a]` : null;
  const roomTone = stage.roomToneEnvelope && stage.request.sample ? `[${next++}:a]` : null;
  const bleep = stage.bleepEnvelope ? `[${next++}:a]` : null;
  return { sample, roomTone, bleep };
}

/** Filters that bring a second read of the source to the format `[0:a]` is processed in. */
export function sourceFormat(stream: AudioStreamInfo): string {
  return stream.convert ? `aresample=${stream.sampleRate},aformat=channel_layouts=stereo` : "";
}

/** Channels of the cleaned audio: centring and an unreadable layout both make it stereo. */
function channelsOut(stage: CleanupStage): number {
  return stage.request.centreFrom !== undefined || stage.stream.convert ? 2 : stage.stream.channels;
}

/** A mono envelope input resampled and copied to `channels` channels, as `[to]`. */
function envelopeInput(label: string, stream: AudioStreamInfo, channels: number, to: string): string {
  const copies = Array.from({ length: channels }, (_, c) => `c${c}=c0`).join("|");
  return `${label}aresample=${stream.sampleRate},pan=${channels}c|${copies}${to}`;
}

/**
 * The clean-up, from `from` (the source, already formatted) to the label it
 * returns. `firstInput` is the index of the stage's first input; `reader` is
 * the reader it's for (one reader alone when absent).
 */
export function cleanupStageParts(
  stage: CleanupStage,
  firstInput: number,
  from: string,
  reader: StageReader = ONLY_READER
): { parts: string[]; out: string } {
  const { tag, toneHolds } = reader;
  const { sample } = layout(stage, firstInput, toneHolds);
  const parts: string[] = [];
  let sampleForDenoise: string | null = null;
  if (sample && usesNoiseSample(stage.request)) {
    // Room tone loops the sample too (fillStageParts reads `[smpr]`).
    if (loopsRoomTone(stage, toneHolds)) {
      parts.push(`${sample}asplit[smpd${tag}][smpr${tag}]`);
      sampleForDenoise = `[smpd${tag}]`;
    } else {
      sampleForDenoise = sample;
    }
  }
  const cleaned = cleanupParts(
    stage.request,
    { source: from, sampleInput: sampleForDenoise, sampleFormat: sourceFormat(stage.stream), tag },
    `[cln${tag}]`
  );
  if (cleaned.length === 0) return { parts, out: from };
  return { parts: [...parts, ...cleaned], out: `[cln${tag}]` };
}

/**
 * Room tone and bleep mixed into `from` (the audio after the gain curve);
 * returns the parts and the label to read on from. Also an endless loop of
 * room tone for each of the reader's `toneHolds` (`holdTones`, empty when
 * there's no room tone to loop).
 */
export function fillStageParts(
  stage: CleanupStage,
  firstInput: number,
  from: string,
  reader: StageReader = ONLY_READER
): { parts: string[]; out: string; holdTones: string[] } {
  const { tag, toneHolds } = reader;
  const { sample, roomTone, bleep } = layout(stage, firstInput, toneHolds);
  const channels = channelsOut(stage);
  const rate = stage.stream.sampleRate;
  const parts: string[] = [];
  const mix = [from];
  const mutes = !!(roomTone && sample && stage.request.sample);
  const holdTones: string[] = [];
  const loops = loopsRoomTone(stage, toneHolds) ? (mutes ? 1 : 0) + (stage.holdTone ? toneHolds : 0) : 0;
  if (loops > 0 && sample && stage.request.sample) {
    const sampleLabel = usesNoiseSample(stage.request) ? `[smpr${tag}]` : sample;
    parts.push(
      ...roomToneCycleParts(
        stage.request,
        stage.request.sample,
        { label: sampleLabel, format: sourceFormat(stage.stream) },
        `[rtcycle${tag}]`,
        tag
      )
    );
    // Loop the whole cycle: `size` only caps it, so a little over is exact.
    const size = Math.ceil(2 * (stage.request.sample.end - stage.request.sample.start) * rate) + 64;
    const copies = Array.from({ length: loops }, (_, i) => `[rtc${tag}${i}]`);
    parts.push(loops === 1 ? `[rtcycle${tag}]anull${copies[0]}` : `[rtcycle${tag}]asplit=${loops}${copies.join("")}`);
    copies.forEach((copy, i) => {
      const loop = mutes && i === 0 ? `[rtloop${tag}]` : `[rth${tag}${holdTones.length}]`;
      if (loop !== `[rtloop${tag}]`) holdTones.push(loop);
      parts.push(`${copy}aloop=loop=-1:size=${size}${loop}`);
    });
  }
  if (mutes) {
    parts.push(envelopeInput(roomTone!, stage.stream, channels, `[rtenv${tag}]`));
    parts.push(`[rtloop${tag}][rtenv${tag}]amultiply[rtmix${tag}]`);
    mix.push(`[rtmix${tag}]`);
  }
  if (bleep) {
    const copies = Array.from({ length: channels }, (_, c) => `c${c}=c0`).join("|");
    parts.push(`sine=frequency=${BLEEP_HZ}:sample_rate=${rate},pan=${channels}c|${copies}[tone${tag}]`);
    parts.push(envelopeInput(bleep, stage.stream, channels, `[blenv${tag}]`));
    parts.push(`[tone${tag}][blenv${tag}]amultiply[blmix${tag}]`);
    mix.push(`[blmix${tag}]`);
  }
  if (mix.length === 1) return { parts, out: from, holdTones };
  parts.push(`${mix.join("")}amix=inputs=${mix.length}:duration=first:normalize=0[filled${tag}]`);
  return { parts, out: `[filled${tag}]`, holdTones };
}
