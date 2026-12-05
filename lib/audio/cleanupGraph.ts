/**
 * The clean-up stage of the audio filtergraph: centre a one-sided recording,
 * reduce noise, then voice clarity. It runs on the source in original media
 * time, ahead of the gain curve and the trims, and the same chain renders the
 * preview track, so what the editor plays is what the export writes.
 *
 *   [noise sample input] ─ (format) ─ centre ─ exact length ─┐ primer
 *   [source] ─ centre ─────────────────────────────── concat ─ pad 25 ms
 *     ─ afftdn (learns from the primer) ─ trim primer + 25 ms ─ clarity
 *
 * Noise reduction learns its profile from a pause the transcript found
 * (lib/audio/pauseNoise.ts). ffmpeg's afftdn only applies a sampled profile
 * from the moment sampling stops, so that pause is read a second time as its
 * own input and played *in front of* the source, then cut away: the whole
 * recording is processed with the profile, and the graph never buffers audio
 * between the start and a pause late in the file.
 *
 * afftdn delays its output by 25 ms at every sample rate (measured from 8 to
 * 96 kHz on ffmpeg.wasm 5.1.4 and native 7.0.2), and keeps the length, which
 * drops the last 25 ms. The chain pads 25 ms on before it and trims 25 ms
 * more off the front, so the result lines up with the video to within a
 * sample and is exactly as long as the source.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import type { CleanupSettings } from "./cleanupSettings";
import type { PauseNoise } from "./pauseNoise";

/** afftdn's output delay, seconds (see the module comment). */
export const AFFTDN_DELAY_S = 0.025;

/**
 * An afftdn instance named `name` (`afftdn@name` in the graph), and the
 * `asendcmd` filter telling it to learn the noise from 0 to `until` seconds.
 *
 * ffmpeg 5.1 and 7.x name that instance `afftdn@name`; ffmpeg 6.0 (the Apple
 * Silicon desktop build) names it just `name`. A command to the other form
 * fails silently — "Function not implemented", and afftdn falls back to its
 * defaults, measured on 6.0 at 15 dB less reduction in a pause — so every
 * command is addressed both ways. Names start with `rs` so the bare form
 * can't reach an unrelated filter.
 */
export function afftdnLearning(
  name: string,
  until: string,
  { reductionDb, floorDb }: { reductionDb: number; floorDb: number }
): { learn: string; filter: string } {
  const both = (cmd: string) => `afftdn@${name} sn ${cmd},${name} sn ${cmd}`;
  return {
    learn: `asendcmd=c='0 ${both("start")};${until} ${both("stop")}'`,
    filter: `afftdn@${name}=nr=${reductionDb}:nf=${floorDb}`,
  };
}

/** What the renderer asks the clean-up stage to do. Crosses the desktop IPC boundary. */
export interface CleanupRequest {
  /** Copy this channel of a stereo source to both sides. */
  centreFrom?: 0 | 1;
  denoise?: {
    /** afftdn `nr`: the most a band is turned down, dB. */
    reductionDb: number;
    /** afftdn `nf`: the noise floor, dBFS. */
    floorDb: number;
  };
  /** Where the denoiser learns the noise, original media seconds. */
  sample?: { start: number; end: number };
  clarity?: {
    /** 0–1 strength. */
    amount: number;
    /** Typical speech level, dBFS, which the compressor's threshold follows. */
    speechLevelDb: number;
  };
}

/** What the editor measured about the recording, for turning settings into a request. */
export interface CleanupMeasurements {
  /** The live channel of a one-sided stereo recording; null when it isn't one. */
  oneSidedLive: 0 | 1 | null;
  pauseNoise: PauseNoise | null;
}

/** afftdn `nr` at amount 0 and 1. */
const REDUCTION_DB = [8, 36] as const;
/**
 * How far above the measured pause level afftdn's `nf` sits, at amount 0
 * and 1. Below +8 the sampled profile hardly bites; above +15 it starts
 * eating into speech (error against the clean recording rises past the noise
 * it removes). Measured on speech with pink noise at -45 and -58 dBFS.
 */
const FLOOR_OFFSET_DB = [8, 15] as const;
/** afftdn's own default noise floor, used when no pause could be measured. */
const DEFAULT_FLOOR_DB = -50;
/** Speech level assumed when the transcript gives nothing to measure. */
const DEFAULT_SPEECH_LEVEL_DB = -26;

const lerp = ([a, b]: readonly [number, number], t: number) => a + (b - a) * t;

function round(value: number, places: number): number {
  const k = Math.pow(10, places);
  return Math.round(value * k) / k;
}

/** The request for `settings`, or undefined when clean-up changes nothing. */
export function cleanupRequest(
  settings: CleanupSettings,
  measured: CleanupMeasurements
): CleanupRequest | undefined {
  const out: CleanupRequest = {};
  if (settings.centre && measured.oneSidedLive !== null) out.centreFrom = measured.oneSidedLive;
  const noise = measured.pauseNoise;
  if (settings.denoise.enabled && !noise?.digitalSilence) {
    const t = settings.denoise.amount;
    const floor =
      noise?.noiseFloorDb != null
        ? noise.noiseFloorDb + lerp(FLOOR_OFFSET_DB, t)
        : DEFAULT_FLOOR_DB;
    out.denoise = {
      reductionDb: round(lerp(REDUCTION_DB, t), 1),
      floorDb: round(Math.min(-20, Math.max(-80, floor)), 1),
    };
    if (noise?.sample) out.sample = { start: noise.sample.start, end: noise.sample.end };
  }
  if (settings.clarity.enabled && settings.clarity.amount > 0) {
    out.clarity = {
      amount: round(settings.clarity.amount, 3),
      speechLevelDb: round(noise?.speechLevelDb ?? DEFAULT_SPEECH_LEVEL_DB, 1),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The clarity filters at `amount` for a voice whose typical level is
 * `speechLevelDb`.
 *
 * Aimed at a low voice heard on a laptop or phone, whose speaker plays
 * little below ~250 Hz, where most of such a voice's energy sits. Judged by
 * loudness through a 250 Hz high-pass (a small speaker's stand-in) against
 * full-band loudness: at amount 1, on speech pitched five semitones down,
 * that gap narrowed from -4.6 to -2.2 LU (from -3.6 to -2.0 unshifted) while
 * integrated loudness moved 0.5 LU. A narrow cut at 300 Hz with a peak at
 * 3.2 kHz, tried first, narrowed it by only 0.4 LU and lost 2 LU overall.
 * Nobody has listened to it yet: these are measured, not tuned by ear.
 */
export function clarityFilters({ amount, speechLevelDb }: NonNullable<CleanupRequest["clarity"]>): string[] {
  const a = Math.min(1, Math.max(0, amount));
  const ratio = 1 + 1.5 * a;
  // Just over the typical level: the louder syllables are evened out, the
  // quiet ones left to the leveler.
  const thresholdDb = Math.min(-6, Math.max(-50, speechLevelDb + 4));
  // Gives back about what the compression takes, so clarity doesn't read as "quieter".
  const makeupDb = (1 - 1 / ratio) * 5;
  const lin = (db: number) => Math.pow(10, db / 20).toFixed(5);
  return [
    // Rumble only: 60 Hz stays below even a deep voice's fundamental.
    "highpass=f=60:poles=2",
    // Less of the weight a small speaker can't play anyway, so the loudness
    // target spends its level where it can be heard.
    `lowshelf=f=200:g=${(-5 * a).toFixed(2)}`,
    // Presence, broad: where intelligibility lives and small speakers play.
    `equalizer=f=2500:t=q:w=0.6:g=${(6 * a).toFixed(2)}`,
    `highshelf=f=6000:g=${(1 * a).toFixed(2)}`,
    // Mild: keeps the presence lift from sharpening "s" sounds.
    `deesser=i=${(0.3 * a).toFixed(3)}:m=0.5:f=0.5`,
    `acompressor=threshold=${lin(thresholdDb)}:ratio=${ratio.toFixed(2)}:attack=10:release=150` +
      `:knee=4:makeup=${lin(makeupDb)}`,
  ];
}

export interface CleanupGraphInput {
  /** Label of the source audio, e.g. `[0:a]`. */
  source: string;
  /** Label of the noise-sample input (see {@link cleanupInputArgs}), when the request has one. */
  sampleInput: string | null;
  /** Filters that bring the sample input to the source label's format (empty when none). */
  sampleFormat: string;
  /** Suffix keeping one export reader's labels and filter names apart (lib/exportReaders.ts); "" for the first. */
  tag?: string;
}

/** Whether the request reads the noise sample as a second input. */
export function usesNoiseSample(request: CleanupRequest): boolean {
  return request.denoise !== undefined && request.sample !== undefined;
}

/**
 * `-ss`/`-t`/`-i` for the noise-sample input (the source again, read from the
 * pause only), or nothing when the request doesn't use one.
 */
export function cleanupInputArgs(request: CleanupRequest, sourcePath: string): string[] {
  return usesNoiseSample(request) ? sampleInputArgs(request.sample!, sourcePath) : [];
}

/** `-ss`/`-t`/`-i` reading only `sample` of the source. */
export function sampleInputArgs(sample: { start: number; end: number }, sourcePath: string): string[] {
  const { start, end } = sample;
  return ["-ss", start.toFixed(3), "-t", (end - start).toFixed(3), "-i", sourcePath];
}

/** The filter putting the live channel on both sides, or null when the request doesn't centre. */
export function centreFilter(request: CleanupRequest): string | null {
  return request.centreFrom !== undefined ? `pan=stereo|c0=c${request.centreFrom}|c1=c${request.centreFrom}` : null;
}

/**
 * Filtergraph parts taking `input.source` through the clean-up to `[to]`.
 * Empty when the request changes nothing (then the caller reads the source).
 */
export function cleanupParts(request: CleanupRequest, input: CleanupGraphInput, to: string): string[] {
  const centre = centreFilter(request);
  const chain: string[] = [];
  const parts: string[] = [];
  let from = input.source;
  const tag = input.tag ?? "";
  if (request.denoise) {
    const primed = usesNoiseSample(request) && input.sampleInput !== null;
    const length = primed ? (request.sample!.end - request.sample!.start).toFixed(3) : "0";
    const { learn, filter: afftdn } = afftdnLearning(`rsdn${tag}`, length, request.denoise);
    if (primed) {
      const prep = [input.sampleFormat, centre].filter(Boolean).join(",");
      parts.push(
        `${input.sampleInput}${prep ? `${prep},` : ""}apad=whole_dur=${length},atrim=duration=${length},` +
          `asetpts=PTS-STARTPTS[dnprime${tag}]`
      );
      parts.push(`${from}${centre ? `${centre},` : ""}asetpts=PTS-STARTPTS[dnsrc${tag}]`);
      chain.push(
        "concat=n=2:v=0:a=1",
        `apad=pad_dur=${AFFTDN_DELAY_S}`,
        learn,
        afftdn,
        `atrim=start=${(Number(length) + AFFTDN_DELAY_S).toFixed(3)}`,
        "asetpts=PTS-STARTPTS"
      );
      from = `[dnprime${tag}][dnsrc${tag}]`;
    } else {
      if (centre) chain.push(centre);
      chain.push(
        `apad=pad_dur=${AFFTDN_DELAY_S}`,
        afftdn,
        `atrim=start=${AFFTDN_DELAY_S}`,
        "asetpts=PTS-STARTPTS"
      );
    }
  } else if (centre) {
    chain.push(centre);
  }
  if (request.clarity) chain.push(...clarityFilters(request.clarity));
  if (chain.length === 0) return [];
  parts.push(`${from}${chain.join(",")}${to}`);
  return parts;
}

/** Longest media a request may refer to (matches lib/audio/exportGraph.ts). */
const MAX_TIME_S = 24 * 3600;

function finiteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Validate a clean-up request that crossed a process boundary: null for
 * anything malformed, so the main process builds graphs only from checked
 * values.
 */
export function parseCleanupRequest(value: unknown): CleanupRequest | null {
  if (!value || typeof value !== "object") return null;
  const { centreFrom, denoise, sample, clarity } = value as Record<string, unknown>;
  const out: CleanupRequest = {};
  if (centreFrom !== undefined) {
    if (centreFrom !== 0 && centreFrom !== 1) return null;
    out.centreFrom = centreFrom;
  }
  if (denoise !== undefined) {
    if (!denoise || typeof denoise !== "object") return null;
    const { reductionDb, floorDb } = denoise as Record<string, unknown>;
    if (!finiteIn(reductionDb, 0.01, 97) || !finiteIn(floorDb, -80, -20)) return null;
    out.denoise = { reductionDb, floorDb };
  }
  if (sample !== undefined) {
    if (!sample || typeof sample !== "object") return null;
    const { start, end } = sample as Record<string, unknown>;
    if (!finiteIn(start, 0, MAX_TIME_S) || !finiteIn(end, 0, MAX_TIME_S)) return null;
    if (end - start < 0.1 || end - start > 30) return null;
    out.sample = { start, end };
  }
  if (clarity !== undefined) {
    if (!clarity || typeof clarity !== "object") return null;
    const { amount, speechLevelDb } = clarity as Record<string, unknown>;
    if (!finiteIn(amount, 0, 1) || !finiteIn(speechLevelDb, -120, 0)) return null;
    out.clarity = { amount, speechLevelDb };
  }
  return out;
}

