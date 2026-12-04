/**
 * The audio half of an export's filtergraph, shared by both engines through
 * lib/exportArgs.ts:
 *
 *   [1:a] envelope WAV ─ aresample ─ pan (to the source's channel count) ─┐
 *   [0:a] source ─────────────────────────────────────────────── amultiply
 *     ─ asetnsamples (second-long chunks), asplit
 *     ─ per kept range: atrim, padded to its exact length, 5 ms fades in and
 *       out ─ concat (on its own: the video is joined apart, lib/videoGraph.ts)
 *     ─ volume (loudness target) ─ alimiter (peak ceiling; 4× oversampled when
 *       it has real work to do, so the peaks *between* samples stay under it)
 *
 * The gain curve multiplies the source *before* the trims, in original media
 * time, the same way caption burn-in does for video — so the curve never has
 * to be mapped onto the edited timeline. The micro-fades sit inside each
 * segment and leave its duration alone; each segment is exactly the length
 * the frame grid (lib/frameGrid.ts) gives its range, so audio and video stay
 * in step.
 *
 * Verified on ffmpeg.wasm (ffmpeg 5.1.4) and the Linux desktop binary (7.0.2):
 * `pan=Nc` matches mono, stereo, 5.1 and unspecified layouts; `alimiter`'s
 * `latency=1` removes its lookahead delay sample-exactly.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import type { HeldRange, Hold } from "../exportArgs";
import { READER_AUDIO_TRIM } from "../exportReaders";
import { msText, renderTiming, ticksText, TICKS_PER_SECOND, toMs } from "../frameGrid";
import { atempoChain } from "../speed";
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
  /**
   * Peak-limit the result: whenever the export works on the recording's
   * sound — gain, clean-up, fills — but not for room tone in its pauses
   * alone, which applies no gain (lib/audio/exportJob.ts).
   */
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

/**
 * `-i` arguments for the graph's extra inputs, after a reader's source.
 * `align` goes ahead of each one that runs on media time (the envelopes):
 * a reader opened at a seek reads them from the same point. `toneHolds`: how
 * many holds the reader plays room tone in ({@link readerToneHolds}).
 */
export function audioInputArgs(graph: AudioGraph, align: readonly string[] = [], toneHolds = 0): string[] {
  return [
    ...(graph.envelope ? [...align, "-i", graph.envelope.path] : []),
    ...(graph.cleanup ? cleanupStageInputs(graph.cleanup, align, toneHolds) : []),
  ];
}

/**
 * Where one reader's audio comes from (lib/exportReaders.ts): its source and
 * first extra input, the original time its clock starts at, and the suffix
 * that keeps its filters' labels and names apart ("" for the first).
 */
export interface ReaderAudio {
  source: number;
  extras: number;
  seek: number;
  tag: string;
}

/** Every range read by the source as input 0, its extras from input 1. */
function singleReader(n: number): { of: number[]; inputs: ReaderAudio[] } {
  return { of: Array.from({ length: n }, () => 0), inputs: [{ source: 0, extras: 1, seek: 0, tag: "" }] };
}

/** Fade in and out inside a segment of `duration` seconds (never longer than a quarter of it). */
export function segmentFades(duration: number): string {
  const fade = Math.min(CUT_FADE_S, duration / 4);
  if (!(fade > 0.0005)) return "";
  const f = fade.toFixed(4);
  return `,afade=t=in:d=${f},afade=t=out:st=${(duration - fade).toFixed(4)}:d=${f}`;
}

/**
 * Filtergraph parts producing one audio segment per range, labelled `[a0]`,
 * `[a1]`, …: each reader's source cleaned up, multiplied by the gain
 * envelope, with room tone and bleeps mixed in, each when there is one, then
 * trimmed on the reader's clock and played at the range's speed (pitch kept:
 * `atempo`). A range's holds (pauses) add room tone around it when the
 * clean-up stage has some to loop, silence otherwise.
 */
export function audioSegmentParts(
  keepRanges: ReadonlyArray<HeldRange>,
  graph: AudioGraph,
  readers: { of: readonly number[]; inputs: readonly ReaderAudio[] } = singleReader(keepRanges.length)
): string[] {
  const parts: string[] = [];
  const toned = tonedHolds(keepRanges, graph);
  const stream = graph.envelope?.stream ?? graph.cleanup?.stream;
  /** The room-tone loop of each toned hold, by its index in `toned`. */
  const tones: Array<string | undefined> = [];
  /** Where each range's audio is read from. */
  const sourceOf: string[] = [];
  readers.inputs.forEach((reader, r) => {
    const mine = keepRanges.map((_, i) => i).filter((i) => readers.of[i] === r);
    if (mine.length === 0) return;
    const { tag } = reader;
    let input = `[${reader.source}:a]`;
    // A seeked reader's sound from its seek point on, as an accurate seek gives it (lib/exportReaders.ts).
    if (r > 0) {
      parts.push(`${input}${READER_AUDIO_TRIM}[rd${tag}]`);
      input = `[rd${tag}]`;
    }
    let from = input;
    if (stream?.convert) {
      parts.push(`${input}aresample=${stream.sampleRate},aformat=channel_layouts=stereo[src${tag}]`);
      from = `[src${tag}]`;
    }
    // The stage's inputs come after the gain envelope's.
    const stageInput = reader.extras + (graph.envelope ? 1 : 0);
    // This reader's toned holds: what its stage reads the sample for and loops (as its inputs were laid out).
    const mineToned = readerTonedHolds(keepRanges, graph, readers.of, r);
    const stageReader = { tag, toneHolds: mineToned.length };
    if (graph.cleanup) {
      const cleaned = cleanupStageParts(graph.cleanup, stageInput, from, stageReader);
      parts.push(...cleaned.parts);
      from = cleaned.out;
    }
    if (graph.envelope) {
      // Centring makes a one-sided source stereo before the multiply.
      const channels = graph.cleanup?.request.centreFrom !== undefined ? 2 : graph.envelope.stream.channels;
      const { sampleRate } = graph.envelope.stream;
      const copies = Array.from({ length: channels }, (_, c) => `c${c}=c0`).join("|");
      parts.push(`[${reader.extras}:a]aresample=${sampleRate},pan=${channels}c|${copies}[env${tag}]`);
      parts.push(`${from}[env${tag}]amultiply[lev${tag}]`);
      from = `[lev${tag}]`;
    }
    if (graph.cleanup) {
      const filled = fillStageParts(graph.cleanup, stageInput, from, stageReader);
      parts.push(...filled.parts);
      from = filled.out;
      mineToned.forEach(({ k }, j) => (tones[k] = filled.holdTones[j]));
    }
    // Every range's trim sees every frame of its reader: in chunks of a second rather than the decoder's
    // ~47 a second, as ffmpeg looks over the whole graph each time a filter runs (lib/videoGraph.ts).
    const split = mine.length > 1;
    if (split) parts.push(`${from}asetnsamples=n=${SHARED_CHUNK_SAMPLES}:p=0,asplit=${mine.length}${mine.map((i) => `[seg${i}]`).join("")}`);
    for (const i of mine) sourceOf[i] = split ? `[seg${i}]` : from;
  });
  /** The room-tone stretch for a hold, as `[label]`, or null to hold in silence. */
  const toneFor = (i: number, side: "before" | "after"): string | null => {
    const k = toned.findIndex((h) => h.range === i && h.side === side);
    if (k < 0 || !tones[k]) return null;
    const { seconds, tone } = toned[k].hold;
    const d = msText(toMs(seconds));
    const fade = Math.min(HOLD_FADE_S, seconds / 4).toFixed(4);
    const out = `[ht${i}${side[0]}]`;
    parts.push(
      `${tones[k]}atrim=duration=${d},asetpts=PTS-STARTPTS,volume=${(tone ?? 0).toFixed(4)},` +
        `afade=t=in:d=${fade},afade=t=out:st=${(seconds - Number(fade)).toFixed(4)}:d=${fade}${out}`
    );
    return out;
  };
  keepRanges.forEach((r, i) => {
    // Its times as the frame grid has them (lib/frameGrid.ts), on its reader's clock.
    const timing = renderTiming(r);
    const seekMs = toMs(readers.inputs[readers.of[i]].seek);
    const s = msText(timing.startMs - seekMs);
    const e = msText(timing.endMs - seekMs);
    const tempo = atempoChain(r.rate ?? 1);
    // Played length: the trim's, at the range's speed. Every segment is held to it exactly — a source whose
    // sound runs out early padded, what atempo gives padded and cut — since the video is joined on its own.
    const played = ticksText(timing.ticks);
    const exact =
      tempo.length > 0
        ? `,asetpts=PTS-STARTPTS,${tempo.join(",")},apad=whole_dur=${played},${RESTAMP},atrim=duration=${played}`
        : `,apad=whole_dur=${played},${RESTAMP}`;
    const fades = segmentFades(timing.ticks / TICKS_PER_SECOND);
    const before = r.holdBefore ? toneFor(i, "before") : null;
    const after = r.holdAfter ? toneFor(i, "after") : null;
    // Holds without room tone are silence, added to the segment itself.
    const silence =
      (r.holdBefore && !before ? `,adelay=delays=${timing.beforeMs}:all=1` : "") +
      (r.holdAfter && !after ? `,apad=pad_dur=${msText(timing.afterMs)}` : "");
    const body = `${sourceOf[i]}atrim=start=${s}:end=${e}${exact}${fades}${silence}${silence ? `,${RESTAMP}` : ""}`;
    if (!before && !after) {
      parts.push(`${body}[a${i}]`);
      return;
    }
    parts.push(`${body}[ab${i}]`);
    const pieces = [before, `[ab${i}]`, after].filter(Boolean);
    parts.push(`${pieces.join("")}concat=n=${pieces.length}:v=0:a=1[a${i}]`);
  });
  return parts;
}

/** Samples per frame a reader's sound is shared among its ranges' trims in (see audioSegmentParts). */
const SHARED_CHUNK_SAMPLES = 48_000;

/** Fade at each end of a hold's room tone: the 5 ms of a cut, doubled for a softer landing. */
const HOLD_FADE_S = 0.01;

/**
 * Timestamps counted from the samples, after the silence a segment makes for
 * itself (`apad`, `adelay`). Those stamp it from the samples they were given,
 * and given none it has no timestamps: a sped range of 20 ms or so, which
 * `atempo` gives no sound for, or a range with no audio (past the audio's
 * end, or under a millisecond). `concat` then pads that segment out with
 * silence that never ends, until memory runs out (both engines). Where there
 * are samples, the timestamps are the same.
 */
const RESTAMP = "asetpts=N/SR/TB";

/**
 * Shortest hold an export plays: a pause at its shortest (`MIN_PAUSE_S`,
 * lib/insertions.ts), which every hold is at least. A literal, not an import:
 * this file is compiled into the Electron main process without the editor's
 * model (tests/pause-export-test.ts keeps the two in step). Room tone is cut
 * from an endless loop by the hold's length, and a length that rounds to
 * nothing would cut nothing off it; so a shorter hold, which only a forged
 * request could carry, is silence.
 */
export const MIN_HOLD_S = 0.1;

/** Whether a hold of `seconds` is at least {@link MIN_HOLD_S} (to within rounding). */
export function holdLongEnough(seconds: number): boolean {
  return seconds >= MIN_HOLD_S - 1e-9;
}

/** Whether `hold` plays room tone: it has a level, and is long enough to cut from the loop. */
function playsTone(hold: Hold | undefined): hold is Hold {
  return !!hold?.tone && holdLongEnough(hold.seconds);
}

/** The holds that want room tone, in graph order. */
function holdsWithTone(ranges: ReadonlyArray<HeldRange>) {
  const out: Array<{ range: number; side: "before" | "after"; hold: Hold }> = [];
  ranges.forEach((r, range) => {
    if (playsTone(r.holdBefore)) out.push({ range, side: "before", hold: r.holdBefore });
    if (playsTone(r.holdAfter)) out.push({ range, side: "after", hold: r.holdAfter });
  });
  return out;
}

/** The holds that play room tone in `graph`, in graph order: none when its clean-up stage has none to loop. */
function tonedHolds(ranges: ReadonlyArray<HeldRange>, graph: AudioGraph) {
  return graph.cleanup?.holdTone ? holdsWithTone(ranges) : [];
}

/** Reader `r`'s holds that play room tone in `graph`, each with its index `k` among them all. */
function readerTonedHolds(ranges: ReadonlyArray<HeldRange>, graph: AudioGraph, of: readonly number[], r: number) {
  return tonedHolds(ranges, graph)
    .map((h, k) => ({ h, k }))
    .filter(({ h }) => of[h.range] === r);
}

/**
 * How many holds reader `r` (of the readers `of` assigns) plays room tone in:
 * what its clean-up stage reads the noise sample for and loops — its inputs
 * ({@link audioInputArgs}) and its graph ({@link audioSegmentParts}) alike.
 */
export function readerToneHolds(ranges: ReadonlyArray<HeldRange>, graph: AudioGraph, of: readonly number[], r: number): number {
  return readerTonedHolds(ranges, graph, of, r).length;
}

/** Whether any of `ranges` holds a pause over room tone. */
export function holdsWantTone(ranges: ReadonlyArray<HeldRange>): boolean {
  return holdsWithTone(ranges).length > 0;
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
