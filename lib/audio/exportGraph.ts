/**
 * The audio half of an export's filtergraph, shared by both engines through
 * lib/exportArgs.ts:
 *
 *   [1:a] envelope WAV ─ aresample ─ pan (to the source's channel count) ─┐
 *   [0:a] source ─────────────────────────────────────────────── amultiply ─ asplit
 *     ─ per kept range: atrim, asetpts, 5 ms fades in and out ─ concat
 *     ─ volume (loudness target) ─ alimiter (peak ceiling; 4× oversampled when
 *       it has real work to do, so the peaks *between* samples stay under it)
 *
 * The gain curve multiplies the source *before* the trims, in original media
 * time, the same way caption burn-in does for video — so the curve never has
 * to be mapped onto the edited timeline. The micro-fades sit inside each
 * segment and leave its duration alone, so audio and video stay in step.
 *
 * Verified on ffmpeg.wasm (ffmpeg 5.1.4) and the Linux desktop binary (7.0.2):
 * `pan=Nc` matches mono, stereo, 5.1 and unspecified layouts; `alimiter`'s
 * `latency=1` removes its lookahead delay sample-exactly.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { parseCleanupRequest, type CleanupRequest } from "./cleanupGraph";
import { cleanupStageInputs, cleanupStageParts, fillStageParts, type CleanupStage } from "./cleanupStage";
import type { GainCurve } from "./envelope";
import { LIMITER_CEILING_DB } from "./loudness";

/** Fade length at every cut. Too short to hear as a fade; long enough to stop a click. */
export const CUT_FADE_S = 0.005;

/** Sample rate and channel count of the source's audio stream. */
export interface AudioStreamInfo {
  sampleRate: number;
  channels: number;
  /** ffmpeg's name for the layout ("stereo", "5.1(side)"), when it has one. */
  layout?: string;
  /**
   * The layout couldn't be read: convert the source to 48 kHz stereo rather
   * than guess at a channel count the multiply would reject.
   */
  convert?: boolean;
}

/** What the export does when it can't read the source's audio format. */
export const FALLBACK_AUDIO_STREAM: AudioStreamInfo = { sampleRate: 48000, channels: 2, convert: true };

const LAYOUT_CHANNELS: Record<string, number> = {
  mono: 1, stereo: 2, downmix: 2, "2.1": 3, "3.0": 3, "3.0(back)": 3, "4.0": 4, quad: 4,
  "quad(side)": 4, "3.1": 4, "5.0": 5, "5.0(side)": 5, "4.1": 5, "5.1": 6, "5.1(side)": 6,
  "6.0": 6, "6.0(front)": 6, hexagonal: 6, "6.1": 7, "6.1(back)": 7, "6.1(front)": 7, "7.0": 7,
  "7.0(front)": 7, "7.1": 8, "7.1(wide)": 8, "7.1(wide-side)": 8, "7.1(top)": 8, "5.1.2": 8,
  octagonal: 8, cube: 8, "5.1.4": 10, "7.1.2": 10, "7.1.4": 12, "7.2.3": 12, "9.1.4": 14,
  hexadecagonal: 16, "22.2": 24,
};

/**
 * The first audio stream of input #0 — the one `[0:a]` picks — from ffmpeg's
 * input dump, e.g. `Stream #0:1(und): Audio: aac (LC), 48000 Hz, stereo, fltp`.
 */
export function parseAudioStream(log: string): AudioStreamInfo | null {
  for (const line of log.split(/\r?\n/)) {
    const m = /Stream #0:\d+.*?: Audio: .*?, (\d+) Hz, ([^,]+)/.exec(line);
    if (!m) continue;
    const sampleRate = Number(m[1]);
    const layout = m[2].trim();
    const counted = /^(\d+) channels?\b/.exec(layout);
    const channels = counted ? Number(counted[1]) : LAYOUT_CHANNELS[layout];
    if (!channels || channels > 64 || !(sampleRate >= 1000 && sampleRate <= 768000)) return null;
    return counted ? { sampleRate, channels } : { sampleRate, channels, layout };
  }
  return null;
}

/** How the export processes audio, once the engine has probed and measured. */
export interface AudioGraph {
  /** The source's sample rate: the limiter oversamples relative to it. */
  sampleRate: number;
  /** The source's channel count (limiting surround works per channel). */
  channels: number;
  /** Its layout name, so per-channel limiting puts it back as it was. */
  layout?: string;
  /** The envelope WAV (ffmpeg's input #1) and the source format it's matched to. */
  envelope: { path: string; stream: AudioStreamInfo } | null;
  /** Static gain after the concat, from the loudness target. */
  gainDb: number;
  /** Peak-limit the result (whenever any gain is applied). */
  limit: boolean;
  /**
   * Limit at 4× the sample rate. A sample-peak limiter doing several dB of
   * gain reduction let inter-sample peaks 1.4 dB past its ceiling (-0.1 dBTP
   * from a -1.5 dB limit, measured); oversampled, they stay under it. Costly in
   * the wasm core (~2 s per minute of stereo), so only when peaks come near.
   */
  oversample: boolean;
  /** Clean-up before the gain curve, room tone and bleep after it (lib/audio/cleanupStage.ts). */
  cleanup?: CleanupStage | null;
}

/** Plain trims and micro-fades: what an export does when no audio tool is on. */
export const UNPROCESSED_AUDIO: AudioGraph = {
  sampleRate: 48000,
  channels: 2,
  envelope: null,
  gainDb: 0,
  limit: false,
  oversample: false,
};

/** `-i` arguments for the graph's extra inputs, after the source. */
export function audioInputArgs(graph: AudioGraph): string[] {
  return [
    ...(graph.envelope ? ["-i", graph.envelope.path] : []),
    ...(graph.cleanup ? cleanupStageInputs(graph.cleanup) : []),
  ];
}

/** Fade in and out inside a segment of `duration` seconds (never longer than a quarter of it). */
export function segmentFades(duration: number): string {
  const fade = Math.min(CUT_FADE_S, duration / 4);
  if (!(fade > 0.0005)) return "";
  const f = fade.toFixed(4);
  return `,afade=t=in:d=${f},afade=t=out:st=${(duration - fade).toFixed(4)}:d=${f}`;
}

/**
 * Filtergraph parts producing one audio segment per kept range, labelled
 * `[a0]`, `[a1]`, …: the source cleaned up, multiplied by the gain envelope,
 * with room tone and bleeps mixed in, each when there is one.
 */
export function audioSegmentParts(
  keepRanges: ReadonlyArray<{ start: number; end: number }>,
  graph: AudioGraph
): string[] {
  const parts: string[] = [];
  const n = keepRanges.length;
  const stream = graph.envelope?.stream ?? graph.cleanup?.stream;
  let from = "[0:a]";
  if (stream?.convert) {
    parts.push(`[0:a]aresample=${stream.sampleRate},aformat=channel_layouts=stereo[src]`);
    from = "[src]";
  }
  // The stage's inputs come after the gain envelope's.
  const stageInput = graph.envelope ? 2 : 1;
  if (graph.cleanup) {
    const cleaned = cleanupStageParts(graph.cleanup, stageInput, from);
    parts.push(...cleaned.parts);
    from = cleaned.out;
  }
  if (graph.envelope) {
    // Centring makes a one-sided source stereo before the multiply.
    const channels = graph.cleanup?.request.centreFrom !== undefined ? 2 : graph.envelope.stream.channels;
    const { sampleRate } = graph.envelope.stream;
    const copies = Array.from({ length: channels }, (_, c) => `c${c}=c0`).join("|");
    parts.push(`[1:a]aresample=${sampleRate},pan=${channels}c|${copies}[env]`);
    parts.push(`${from}[env]amultiply[lev]`);
    from = "[lev]";
  }
  if (graph.cleanup) {
    const filled = fillStageParts(graph.cleanup, stageInput, from);
    parts.push(...filled.parts);
    from = filled.out;
  }
  // An input stream can feed every trim; a filter's output has to be split.
  const split = from !== "[0:a]" && n > 1;
  if (split) parts.push(`${from}asplit=${n}${keepRanges.map((_, i) => `[seg${i}]`).join("")}`);
  const source = (i: number) => (split ? `[seg${i}]` : from);
  keepRanges.forEach((r, i) => {
    const s = r.start.toFixed(3);
    const e = r.end.toFixed(3);
    const fades = segmentFades(Number(e) - Number(s));
    parts.push(`${source(i)}atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS${fades}[a${i}]`);
  });
  return parts;
}

/**
 * The chain after the concat: static gain and peak limiter, from `[from]` to
 * `[to]`; null when there's nothing to do (then the concat writes `[to]`).
 */
export function audioMasterChain(graph: AudioGraph, from: string, to: string): string | null {
  const gain = Math.abs(graph.gainDb) >= 0.005 ? `volume=${graph.gainDb.toFixed(2)}dB` : null;
  if (!graph.limit) return gain ? `${from}${gain}${to}` : null;
  const channels = graph.envelope?.stream.channels ?? graph.channels;
  // Surround gets a dB more margin: AAC put 5.1 up to 0.9 dB over the
  // limiter (at any bitrate), stereo and mono under 0.3.
  const ceiling = LIMITER_CEILING_DB - (channels > 2 ? 1 : 0);
  const limit = Math.pow(10, ceiling / 20).toFixed(4);
  // level=0: no auto-gain to the ceiling; latency=1: no lookahead delay.
  const limiter = `alimiter=limit=${limit}:level=0:latency=1`;
  // filter_size=8: a quarter of the default resampler's cost, and at 4× the
  // images sit far above the audio band.
  const rate = graph.sampleRate;
  const up = graph.oversample ? [`aresample=${rate * 4}:filter_size=8`] : [];
  const down = graph.oversample ? [`aresample=${rate}:filter_size=8`] : [];
  const head = [gain, ...up].filter(Boolean).join(",");
  if (channels <= 2) {
    return `${from}${[head, limiter, ...down].filter(Boolean).join(",")}${to}`;
  }
  // ffmpeg 5.1's alimiter (the wasm core) mangles 4+ channels — 5.1 came out
  // 1.8 dB louder than its input and 2.5 dB over the ceiling — so surround
  // sources are limited one channel at a time and joined back in order.
  // `join` with the layout spelled out: 5.1's amerge can't negotiate a format
  // for overlapping mono inputs feeding an encoder.
  const id = to.replace(/\W/g, "");
  const parts = Array.from({ length: channels }, (_, c) => `[${id}s${c}]pan=mono|c0=c${c},${limiter}[${id}d${c}]`);
  const splits = Array.from({ length: channels }, (_, c) => `[${id}s${c}]`).join("");
  const merged = Array.from({ length: channels }, (_, c) => `[${id}d${c}]`).join("");
  return [
    `${from}${head ? `${head},` : ""}asplit=${channels}${splits}`,
    ...parts,
    `${merged}join=inputs=${channels}:channel_layout=${graph.layout ?? `${channels}c`}${down.length ? `,${down[0]}` : ""}${to}`,
  ].join(";");
}

/** What the renderer asks the export to do to the audio. Crosses the desktop IPC boundary. */
export interface AudioRequest {
  /** The media's duration; the envelope is written to cover it. */
  duration: number;
  /** The gain curve (lib/audio/envelope.ts); absent when it changes nothing. */
  curve?: GainCurve;
  /** Integrated loudness target in LUFS; absent for none. */
  loudnessTarget?: number;
  /** Centring, noise reduction and clarity (lib/audio/cleanupGraph.ts); absent for none. */
  cleanup?: CleanupRequest;
  /** Room tone and bleep levels over muted spans (lib/audio/muteFill.ts); absent for none. */
  fill?: { roomTone?: GainCurve; bleep?: GainCurve };
}

/** Longest media the envelope is written for. */
export const MAX_AUDIO_DURATION_S = 24 * 3600;
/** More breakpoints than a simplified curve of the longest media reaches. */
export const MAX_CURVE_POINTS = 4_000_000;
/** +30 dB: leveling's +15 plus a selection's +12, with room. */
export const MAX_CURVE_GAIN = 32;
export const MIN_LOUDNESS_TARGET = -40;
export const MAX_LOUDNESS_TARGET = -5;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Validate an audio request that crossed a process boundary: null for
 * anything malformed, so the main process only builds graphs from checked
 * values. The curve must be sorted, within the media, and within gain limits.
 */
export function parseAudioRequest(value: unknown): AudioRequest | null {
  if (!value || typeof value !== "object") return null;
  const { duration, curve, loudnessTarget, cleanup, fill } = value as Record<string, unknown>;
  if (!finite(duration) || duration <= 0 || duration > MAX_AUDIO_DURATION_S) return null;
  const out: AudioRequest = { duration };
  if (loudnessTarget !== undefined) {
    if (!finite(loudnessTarget)) return null;
    if (loudnessTarget < MIN_LOUDNESS_TARGET || loudnessTarget > MAX_LOUDNESS_TARGET) return null;
    out.loudnessTarget = loudnessTarget;
  }
  if (curve !== undefined) {
    const parsed = parseCurve(curve, duration);
    if (!parsed) return null;
    out.curve = parsed;
  }
  if (cleanup !== undefined) {
    const parsed = parseCleanupRequest(cleanup);
    if (!parsed) return null;
    out.cleanup = parsed;
  }
  if (fill !== undefined) {
    if (!fill || typeof fill !== "object") return null;
    const { roomTone, bleep } = fill as Record<string, unknown>;
    const parsed: NonNullable<AudioRequest["fill"]> = {};
    for (const [key, raw] of [["roomTone", roomTone], ["bleep", bleep]] as const) {
      if (raw === undefined) continue;
      const c = parseCurve(raw, duration);
      if (!c) return null;
      parsed[key] = c;
    }
    // Room tone loops the noise sample, so it needs one.
    if (parsed.roomTone && !out.cleanup?.sample) return null;
    out.fill = parsed;
  }
  return out;
}

/** A gain curve: sorted, within the media, and within gain limits; null otherwise. */
function parseCurve(curve: unknown, duration: number): GainCurve | null {
  if (!curve || typeof curve !== "object") return null;
  const { times, gains } = curve as Record<string, unknown>;
  if (!Array.isArray(times) || !Array.isArray(gains)) return null;
  if (times.length === 0 || times.length !== gains.length || times.length > MAX_CURVE_POINTS) {
    return null;
  }
  let previous = -Infinity;
  for (let i = 0; i < times.length; i++) {
    const t: unknown = times[i];
    const g: unknown = gains[i];
    if (!finite(t) || t < 0 || t <= previous || t > duration + 60) return null;
    if (!finite(g) || g < 0 || g > MAX_CURVE_GAIN) return null;
    previous = t;
  }
  return { times: times as number[], gains: gains as number[] };
}
