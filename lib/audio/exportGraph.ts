/**
 * The audio half of an export's filtergraph, shared by both engines through
 * lib/exportArgs.ts:
 *
 *   [1:a] envelope WAV ─ aresample ─ pan (to the source's channel count) ─┐
 *   [0:a] source ─────────────────────────────────────────────── amultiply ─ asplit
 *     ─ per kept range: atrim, asetpts, 5 ms fades in and out ─ concat
 *     ─ volume (loudness target) ─ alimiter (peak ceiling)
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
import type { GainCurve } from "./envelope";
import { LIMITER_CEILING_DB } from "./loudness";

/** Fade length at every cut. Too short to hear as a fade; long enough to stop a click. */
export const CUT_FADE_S = 0.005;

/** Sample rate and channel count of the source's audio stream. */
export interface AudioStreamInfo {
  sampleRate: number;
  channels: number;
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
    return { sampleRate, channels };
  }
  return null;
}

/** How the export processes audio, once the engine has probed and measured. */
export interface AudioGraph {
  /** The envelope WAV (ffmpeg's input #1) and the source format it's matched to. */
  envelope: { path: string; stream: AudioStreamInfo } | null;
  /** Static gain after the concat, from the loudness target. */
  gainDb: number;
  /** Peak-limit the result (whenever any gain is applied). */
  limit: boolean;
}

/** Plain trims and micro-fades: what an export does when no audio tool is on. */
export const UNPROCESSED_AUDIO: AudioGraph = { envelope: null, gainDb: 0, limit: false };

/** `-i` arguments for the graph's extra inputs, after the source. */
export function audioInputArgs(graph: AudioGraph): string[] {
  return graph.envelope ? ["-i", graph.envelope.path] : [];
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
 * `[a0]`, `[a1]`, …, with the gain envelope applied first when there is one.
 */
export function audioSegmentParts(
  keepRanges: ReadonlyArray<{ start: number; end: number }>,
  graph: AudioGraph
): string[] {
  const parts: string[] = [];
  const n = keepRanges.length;
  let source: (i: number) => string = () => "[0:a]";
  if (graph.envelope) {
    const { stream } = graph.envelope;
    const copies = Array.from({ length: stream.channels }, (_, c) => `c${c}=c0`).join("|");
    parts.push(`[1:a]aresample=${stream.sampleRate},pan=${stream.channels}c|${copies}[env]`);
    const input = stream.convert
      ? `[0:a]aresample=${stream.sampleRate},aformat=channel_layouts=stereo[src];[src]`
      : "[0:a]";
    const outs = n === 1 ? "[lev]" : keepRanges.map((_, i) => `[lev${i}]`).join("");
    parts.push(`${input}[env]amultiply${n === 1 ? "" : `,asplit=${n}`}${outs}`);
    source = (i) => (n === 1 ? "[lev]" : `[lev${i}]`);
  }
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
  const filters: string[] = [];
  if (Math.abs(graph.gainDb) >= 0.005) filters.push(`volume=${graph.gainDb.toFixed(2)}dB`);
  if (graph.limit) {
    const limit = Math.pow(10, LIMITER_CEILING_DB / 20).toFixed(4);
    // level=0: no auto-gain to the ceiling; latency=1: no lookahead delay.
    filters.push(`alimiter=limit=${limit}:level=0:latency=1`);
  }
  return filters.length > 0 ? `${from}${filters.join(",")}${to}` : null;
}

/** What the renderer asks the export to do to the audio. Crosses the desktop IPC boundary. */
export interface AudioRequest {
  /** The media's duration; the envelope is written to cover it. */
  duration: number;
  /** The gain curve (lib/audio/envelope.ts); absent when it changes nothing. */
  curve?: GainCurve;
  /** Integrated loudness target in LUFS; absent for none. */
  loudnessTarget?: number;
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
  const { duration, curve, loudnessTarget } = value as Record<string, unknown>;
  if (!finite(duration) || duration <= 0 || duration > MAX_AUDIO_DURATION_S) return null;
  const out: AudioRequest = { duration };
  if (loudnessTarget !== undefined) {
    if (!finite(loudnessTarget)) return null;
    if (loudnessTarget < MIN_LOUDNESS_TARGET || loudnessTarget > MAX_LOUDNESS_TARGET) return null;
    out.loudnessTarget = loudnessTarget;
  }
  if (curve !== undefined) {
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
    out.curve = { times: times as number[], gains: gains as number[] };
  }
  return out;
}
