/**
 * ffmpeg argument building shared by both media engines: ffmpeg.wasm in the
 * renderer (`lib/ffmpeg.ts`) and the bundled native binary the desktop app runs
 * from its main process (`electron/media.ts`).
 *
 * Imports only other dependency-free modules (not even ./types, which pulls in
 * browser-only modules) so the Electron bundle can compile it unchanged — the
 * main process builds its own argv from a validated request rather than
 * running whatever the renderer sends.
 */
import { CHANNEL_SCAN_FILTER } from "./audio/channelScan";
import { parseCaptionBurnIn, type CaptionBurnIn } from "./captionAss";
import {
  audioInputArgs,
  audioMasterChain,
  audioSegmentParts,
  MAX_CURVE_GAIN,
  parseAudioRequest,
  UNPROCESSED_AUDIO,
  type AudioGraph,
  type AudioRequest,
} from "./audio/exportGraph";
import { MEASURE_INSTANCE, trialInstance } from "./audio/loudness";

/** Same shape as `TimeRange` in ./types: [start, end) in original media seconds. */
export interface TimeRange {
  start: number;
  end: number;
}

/**
 * A pause the export holds on a kept range's edge frame (lib/insertions.ts):
 * how long, and the level of room tone under it (linear gain; absent for
 * silence, or when there's no room tone to play).
 */
export interface Hold {
  seconds: number;
  tone?: number;
}

/**
 * A kept range, with the pauses held around it: after it on its last frame,
 * or (only when a pause opens the edit) before it on its first.
 */
export interface HeldRange extends TimeRange {
  holdBefore?: Hold;
  holdAfter?: Hold;
}

/** Longest one hold may be: several pauses at one point add up. */
export const MAX_HOLD_S = 600;

/**
 * The video filters after a range's trim: the holds, then timestamps from
 * zero. `tpad` goes ahead of `setpts`, which clears the frame rate in ffmpeg
 * 6.1+ (see {@link frameRateArgs}) that `tpad` counts its frames by. Its
 * leading frames start at zero while the range keeps its source time after
 * them, so a range held before takes the source offset off the rest.
 */
function videoHoldChain(r: HeldRange, s: string): string {
  const pads = [
    r.holdBefore ? `start_mode=clone:start_duration=${r.holdBefore.seconds.toFixed(3)}` : null,
    r.holdAfter ? `stop_mode=clone:stop_duration=${r.holdAfter.seconds.toFixed(3)}` : null,
  ].filter(Boolean);
  const tpad = pads.length > 0 ? `,tpad=${pads.join(":")}` : "";
  if (!r.holdBefore) return `${tpad},setpts=PTS-STARTPTS`;
  const lead = r.holdBefore.seconds.toFixed(3);
  return `${tpad},setpts='if(gte(T,${lead}),PTS-${s}/TB,PTS)'`;
}

/** Container / codec presets for video export. */
export type VideoExportFormat = "mp4" | "webm";

/**
 * Target size, as the length of the frame's short side — so "1080" is
 * 1920×1080 for landscape and 1080×1920 for a vertical phone video.
 * `"original"` keeps the source resolution. Never upscales.
 */
export type VideoExportResolution = "original" | "720" | "1080" | "2160";

/** Container / codec presets for audio-only export. */
export type AudioExportFormat = "m4a" | "mp3" | "wav";

export interface VideoExportOptions {
  /** When false, render a silent video (source has no audio track). */
  withAudio?: boolean;
  format?: VideoExportFormat;
  resolution?: VideoExportResolution;
  /**
   * The source video's frame rate ({@link parseVideoFrameRate}), kept in the
   * output. Null when unknown: ffmpeg then picks the rate itself.
   */
  frameRate?: FrameRate | null;
}

export interface AudioExportOptions {
  format?: AudioExportFormat;
}

/** H.264 encoders an MP4 export can use. */
export type H264Encoder = "libx264" | "h264_videotoolbox";

/** Video encoders a WebM export can use: VP9 (`libvpx-vp9`) or VP8 (`libvpx`). */
export type WebMEncoder = "libvpx-vp9" | "libvpx";

/** Engine-specific encoder tuning. */
export interface EncoderTuning {
  /**
   * libx264 preset. The wasm core is single-threaded and memory-bound, so it
   * keeps `ultrafast`; a native encoder can afford a smaller file.
   */
  x264Preset?: "ultrafast" | "superfast" | "veryfast" | "faster" | "fast" | "medium";
  /**
   * MP4 video encoder. `h264_videotoolbox` is the Mac's hardware encoder: as
   * fast as libx264 on an 8-core M1 Pro, 1.5–2.2× faster on 4-core machines,
   * and it leaves the CPU free. Only the desktop app's native engine uses it.
   */
  h264Encoder?: H264Encoder;
  /**
   * WebM video encoder. Native ffmpeg uses VP9. The wasm engine has to use
   * VP8: libvpx-vp9 crashes the pinned @ffmpeg/core 0.12.10, both the
   * single- and multi-threaded builds, with "RuntimeError: Out of bounds
   * memory access" whatever the settings.
   */
  webmEncoder?: WebMEncoder;
}

/**
 * VideoToolbox constant-quality level matched to libx264 `-crf 22`: on a
 * 16 Mb/s 1080p source both land at ~32 MB / 30 s with SSIM 0.982. Constant
 * quality needs Apple Silicon; Intel Macs fail the probe and use libx264.
 */
export const VIDEOTOOLBOX_QUALITY = 65;

/**
 * VP8 rate control for the wasm engine's WebM, matched to native VP9 at
 * `-crf 35 -b:v 0`. Measured on 8 s cuts at 30 fps of Big Buck Bunny and
 * Jellyfish, with the wasm core under Bun. Each cell is video size / SSIM,
 * and the last column is wasm encode time against the wasm MP4 export
 * (libx264 ultrafast):
 *
 *   clip         VP9 native      VP8 here        VP8 vs x264 time
 *   BBB 360p     0.43 MB 0.951   0.99 MB 0.942    12 s vs  3 s
 *   BBB 720p     1.62 MB 0.956   3.49 MB 0.954    53 s vs 19 s
 *   BBB 1080p    3.28 MB 0.961   6.52 MB 0.962   106 s vs 44 s
 *   Jelly 360p   0.98 MB 0.971   1.43 MB 0.973    15 s vs  6 s
 *   Jelly 720p   2.08 MB 0.983   3.13 MB 0.982    38 s vs 18 s
 *   Jelly 1080p  3.23 MB 0.987   5.16 MB 0.985    73 s vs 34 s
 *
 * That's about twice VP9's bytes at the same quality. It's also 2–5× smaller
 * than the MP4 export, but 2–3× slower to encode. Each setting earns its place:
 * - VP8 has no pure constant-quality mode: `-b:v 0` falls back to 256 kb/s
 *   (SSIM 0.88). So `-crf` is a quality floor under a bitrate ceiling, and
 *   12M is set high enough that 1080p never reaches it. A 2M cap starved
 *   1080p down to SSIM 0.74.
 * - `-qmin 20` keeps keyframes and golden frames from being boosted far
 *   below the CRF level. Without it, files came out twice as large.
 * - The `good` deadline: `realtime` needed about twice the bytes for the same
 *   SSIM, and even at a 12M cap only reached 0.88 at 1080p. `-cpu-used 5` is
 *   the fastest `good` setting (libvpx clamps higher values).
 */
const VP8_RATE_CONTROL = [
  "-crf", "30",
  "-qmin", "20",
  "-b:v", "12M",
  "-deadline", "good",
  "-cpu-used", "5",
];

/** Everything about an export except where its source and output live. */
export interface ExportPlan {
  /** Inputs after the source (`-i <envelope>`), which the graph reads as `[1:a]`. */
  inputArgs: string[];
  /** `-filter_complex` graph. */
  filter: string;
  /** `-map` / `-an` arguments selecting the graph's outputs. */
  streamArgs: string[];
  codecArgs: string[];
  /** Output file extension, without the dot. */
  ext: string;
  mime: string;
}

export const VIDEO_FORMATS: readonly VideoExportFormat[] = ["mp4", "webm"];
export const VIDEO_RESOLUTIONS: readonly VideoExportResolution[] = [
  "original",
  "720",
  "1080",
  "2160",
];
export const AUDIO_FORMATS: readonly AudioExportFormat[] = ["m4a", "mp3", "wav"];

const SHORT_SIDE: Record<Exclude<VideoExportResolution, "original">, number> = {
  "720": 720,
  "1080": 1080,
  "2160": 2160,
};

/** Matches the stream line ffmpeg logs for an input audio track. */
export const AUDIO_STREAM_RE = /Stream #\d+:\d+.*: Audio:/;

export interface FrameRate {
  num: number;
  den: number;
}

/** Matches the stream line ffmpeg logs for an input video track (not cover art). */
const VIDEO_STREAM_RE = /Stream #\d+:\d+.*: Video:/;

/** NTSC rates ffmpeg prints rounded to two decimals. */
const NTSC_BASES = [24, 30, 48, 60, 120, 240];

function rateFromPrinted(value: string): FrameRate | null {
  const kilo = value.endsWith("k");
  const n = Number(kilo ? value.slice(0, -1) : value) * (kilo ? 1000 : 1);
  if (!Number.isFinite(n) || n <= 0) return null;
  for (const base of NTSC_BASES) {
    if (Math.abs(n - (base * 1000) / 1001) < 0.006) return { num: base * 1000, den: 1001 };
  }
  if (Number.isInteger(n)) return { num: n, den: 1 };
  // Under 0.005 fps (a still held for minutes, printed "0.0033 tbr") rounds to
  // 0/100: unknown, not a rate the export request would then refuse.
  const num = Math.round(n * 100);
  return num > 0 ? { num, den: 100 } : null;
}

/**
 * Frame rate from an ffmpeg input stream line. Prefers `tbr` (the stream's
 * nominal rate, which Blender also uses) over the average `fps`, which drifts
 * for variable-frame-rate phone video.
 */
export function parseVideoFrameRate(line: string): FrameRate | null {
  if (!VIDEO_STREAM_RE.test(line) || line.includes("attached pic")) return null;
  const tbr = line.match(/, ([\d.]+k?) tbr\b/);
  const fps = line.match(/, ([\d.]+k?) fps\b/);
  return rateFromPrinted((tbr ?? fps)?.[1] ?? "");
}

/**
 * Scale filter that brings the frame's short side down to the target, keeping
 * the aspect ratio and even dimensions (required by libx264 / libvpx). Sources
 * already at or below the target pass through unscaled.
 *
 * Capping the short side rather than the height is what keeps "1080p" of a
 * vertical 2160×3840 phone video at 1080×1920 instead of 608×1080. Plain
 * arithmetic (no `-2` sentinels inside expressions), so the wasm core's
 * ffmpeg 5.1 evaluates it exactly like the native 6.x–7.x builds.
 */
export function scaleFilter(resolution: VideoExportResolution): string | null {
  if (resolution === "original") return null;
  const k = `min(1,${SHORT_SIDE[resolution]}/min(iw,ih))`;
  return `scale=w='trunc(iw*${k}/2)*2':h='trunc(ih*${k}/2)*2'`;
}

/**
 * Resolution an export starts at: 1080p for anything larger, the source size
 * otherwise. Most exports end up on screens and social feeds where 4K buys
 * nothing, and rendering 4K is 4× the pixels — about 3.7× slower in practice.
 * Unknown dimensions (0×0) default to 1080p, which never upscales anyway.
 */
export function defaultExportResolution(
  width: number,
  height: number
): VideoExportResolution {
  const shortSide = Math.min(width, height);
  return shortSide > 0 && shortSide <= SHORT_SIDE["1080"] ? "original" : "1080";
}

/**
 * Fastest frame rate an export keeps. Phones film slow motion at 240; anything
 * faster is a container's timestamp resolution rather than a real rate (a
 * browser's MediaRecorder WebM reads as "1k tbr"), and an MP4 held at that
 * would repeat every frame dozens of times.
 */
export const MAX_EXPORT_FRAME_RATE = 240;

/**
 * Output option that keeps the source's frame rate, or nothing when the rate
 * is unknown or implausible (see {@link MAX_EXPORT_FRAME_RATE}).
 *
 * `setpts` clears the frame rate on its output in ffmpeg 6.1 and later, so the
 * concat that joins the trims has none either and the encoder falls back to
 * 25 fps: a 30 fps source lost every sixth frame. That's the desktop app's
 * Windows, Intel Mac (both 6.1.1) and Linux (7.0.2) builds. The Apple Silicon
 * build (6.0) and the wasm core (5.1) keep the rate, and there this changes
 * nothing. An output `-r` rather than an `fps` filter: the encoder
 * absorbs the sub-frame offset each cut between frames leaves, where the
 * filter repeats a frame to fill it. Variable-frame-rate phone video is held
 * at its nominal rate (the `tbr` parseVideoFrameRate prefers) instead of 25.
 */
export function frameRateArgs(rate: FrameRate | null | undefined): string[] {
  if (!rate) return [];
  const { num, den } = rate;
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) {
    return [];
  }
  if (num / den > MAX_EXPORT_FRAME_RATE) return [];
  return ["-r", `${num}/${den}`];
}

/** Where an engine put the caption files, as paths its ffmpeg can open. */
export interface CaptionFiles {
  /** The ASS script (`buildCaptionAss`). */
  assPath: string;
  /** Directory holding the caption font files. */
  fontsDir: string;
  /**
   * The frame size the script was laid out for: the video's display size
   * (`track.frame`). On non-square-pixel video that differs from the stored
   * frame, and libass then squeezes glyphs by the pixel aspect so they come
   * out round once the player stretches the picture back.
   */
  displaySize: { width: number; height: number };
}

/**
 * Quote a value for use as a filter option inside a filtergraph. Two levels:
 * the option parser treats `\`, `'` and `:` specially, and the graph parser
 * `\`, `'`, `[`, `]`, `,` and `;`.
 */
export function escapeFilterValue(value: string): string {
  const option = value.replace(/[\\':]/g, (c) => `\\${c}`);
  return option.replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

/**
 * The libass filter that burns `captions` in. It runs on the source frames,
 * ahead of the trims: caption times are original-media times, and each
 * caption then stays on exactly the frames it was spoken over. Burning in after
 * the concat instead would need the edited timeline the concat actually
 * produces — which runs long of the sum of the kept ranges, since every video
 * segment rounds up to whole frames (≈0.45 s over 80 cuts at 30 fps), and on
 * variable-frame-rate video can't be known up front.
 */
export function captionFilter({ assPath, fontsDir, displaySize }: CaptionFiles): string {
  const size = `${Math.round(displaySize.width)}x${Math.round(displaySize.height)}`;
  return (
    `ass=filename=${escapeFilterValue(assPath)}:fontsdir=${escapeFilterValue(fontsDir)}` +
    `:original_size=${size}`
  );
}

/**
 * Keep only `keepRanges` of the original media and concatenate them.
 * Re-encodes so cuts land exactly on word boundaries rather than keyframes.
 * `withAudio: false` renders a silent source, whose missing [0:a] would
 * otherwise fail the whole filtergraph. `captions` burns in a subtitle script
 * (see {@link captionFilter}). `audio` adds the gain envelope, loudness gain and
 * limiter (lib/audio/exportGraph.ts); every cut gets a 5 ms fade either way.
 */
export function buildVideoExport(
  keepRanges: HeldRange[],
  {
    withAudio = true,
    format = "mp4",
    resolution = "original",
    frameRate = null,
  }: VideoExportOptions = {},
  {
    x264Preset = "ultrafast",
    h264Encoder = "libx264",
    webmEncoder = "libvpx-vp9",
  }: EncoderTuning = {},
  captions: CaptionFiles | null = null,
  audio: AudioGraph = UNPROCESSED_AUDIO
): ExportPlan {
  const scale = scaleFilter(resolution);
  const parts: string[] = [];
  const labels: string[] = [];
  // Every trim reads the captioned source; more than one needs an explicit split.
  const videoIn = (i: number) =>
    !captions ? "[0:v]" : keepRanges.length === 1 ? "[cap]" : `[cap${i}]`;
  if (captions) {
    const n = keepRanges.length;
    const outs = n === 1 ? "[cap]" : keepRanges.map((_, i) => `[cap${i}]`).join("");
    parts.push(`[0:v]${captionFilter(captions)}${n === 1 ? "" : `,split=${n}`}${outs}`);
  }
  keepRanges.forEach((r, i) => {
    const s = r.start.toFixed(3);
    const e = r.end.toFixed(3);
    parts.push(`${videoIn(i)}trim=start=${s}:end=${e}${videoHoldChain(r, s)}[v${i}]`);
    labels.push(withAudio ? `[v${i}][a${i}]` : `[v${i}]`);
  });
  if (withAudio) parts.push(...audioSegmentParts(keepRanges, audio));
  const master = withAudio ? audioMasterChain(audio, "[cat]", "[outa]") : null;
  let filter =
    parts.join(";") +
    `;${labels.join("")}concat=n=${keepRanges.length}:v=1:a=${
      withAudio ? 1 : 0
    }[outv]${withAudio ? (master ? "[cat]" : "[outa]") : ""}`;
  if (master) filter += `;${master}`;
  const videoMap = scale ? "[vout]" : "[outv]";
  if (scale) {
    filter += `;[outv]${scale}[vout]`;
  }

  // yuv420p: a 10-bit or 4:2:2 source (HEVC from a phone, ProRes) otherwise
  // carries its pixel format through, and High10 / 4:2:2 H.264 or VP9 profile 2
  // doesn't play in QuickTime or most browsers.
  const rate = frameRateArgs(frameRate);
  const codecArgs =
    format === "webm"
      ? [
          ...rate,
          ...(webmEncoder === "libvpx"
            ? ["-c:v", "libvpx", ...VP8_RATE_CONTROL]
            : ["-c:v", "libvpx-vp9", "-crf", "35", "-b:v", "0", "-row-mt", "1", "-cpu-used", "8"]),
          "-pix_fmt", "yuv420p",
          ...(withAudio ? ["-c:a", "libopus", "-b:a", "128k"] : []),
        ]
      : [
          ...rate,
          ...(h264Encoder === "h264_videotoolbox"
            ? ["-c:v", "h264_videotoolbox", "-q:v", String(VIDEOTOOLBOX_QUALITY)]
            : ["-c:v", "libx264", "-preset", x264Preset, "-crf", "22"]),
          "-pix_fmt", "yuv420p",
          ...(withAudio ? ["-c:a", "aac", "-b:a", "192k"] : []),
          "-movflags", "+faststart",
        ];

  return {
    inputArgs: withAudio ? audioInputArgs(audio) : [],
    filter,
    streamArgs: ["-map", videoMap, ...(withAudio ? ["-map", "[outa]"] : ["-an"])],
    codecArgs,
    ext: format === "webm" ? "webm" : "mp4",
    mime: format === "webm" ? "video/webm" : "video/mp4",
  };
}

/** The audio of `keepRanges`, processed as `audio` says, concatenated into `[out]`. */
function audioOnlyGraph(keepRanges: HeldRange[], audio: AudioGraph, out: string): string {
  const parts = audioSegmentParts(keepRanges, audio);
  const labels = keepRanges.map((_, i) => `[a${i}]`).join("");
  const master = audioMasterChain(audio, "[cat]", out);
  return (
    parts.join(";") +
    `;${labels}concat=n=${keepRanges.length}:v=0:a=1${master ? "[cat]" : out}` +
    (master ? `;${master}` : "")
  );
}

/**
 * Keep only `keepRanges` of the audio track and concatenate them. Works for
 * both audio projects and the audio track of a video file. `audio` as for
 * {@link buildVideoExport}.
 */
export function buildAudioExport(
  keepRanges: HeldRange[],
  { format = "m4a" }: AudioExportOptions = {},
  audio: AudioGraph = UNPROCESSED_AUDIO
): ExportPlan {
  const filter = audioOnlyGraph(keepRanges, audio, "[outa]");

  const codecArgs =
    format === "mp3"
      ? ["-c:a", "libmp3lame", "-b:a", "192k"]
      : format === "wav"
        ? ["-c:a", "pcm_s16le"]
        : ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"];

  return {
    inputArgs: audioInputArgs(audio),
    filter,
    streamArgs: ["-map", "[outa]"],
    codecArgs,
    ext: format,
    mime:
      format === "mp3" ? "audio/mpeg" : format === "wav" ? "audio/wav" : "audio/mp4",
  };
}

/**
 * A loudness measuring pass, written nowhere: the engine runs it with output
 * `-` and reads the summaries from the log (`readEbur128`).
 *
 * Without `trialGainsDb`: the edit's audio exactly as the render produces it
 * before the static gain and limiter, into `ebur128@rsmeasure` with its sample peak.
 * With them: one copy per gain, each through `audio`'s limiter into
 * `ebur128@rstrial0`, `@rstrial1`, … — the loudness the limiter actually leaves.
 */
export function buildLoudnessMeasure(
  keepRanges: HeldRange[],
  audio: AudioGraph,
  trialGainsDb: number[] = []
): ExportPlan {
  const unscaled: AudioGraph = { ...audio, gainDb: 0, limit: false };
  // framelog=verbose keeps the per-frame lines out of the log at the default level.
  const head = audioOnlyGraph(keepRanges, unscaled, "[cat]");
  if (trialGainsDb.length === 0) {
    return {
      inputArgs: audioInputArgs(unscaled),
      filter: `${head};[cat]ebur128@${MEASURE_INSTANCE}=framelog=verbose:peak=sample[outa0]`,
      streamArgs: ["-map", "[outa0]"],
      codecArgs: ["-f", "null"],
      ext: "",
      mime: "",
    };
  }
  const n = trialGainsDb.length;
  const parts = [`${head};[cat]asplit=${n}${trialGainsDb.map((_, i) => `[m${i}]`).join("")}`];
  trialGainsDb.forEach((gainDb, i) => {
    const chain = audioMasterChain({ ...audio, gainDb, limit: true }, `[m${i}]`, `[l${i}]`) ?? `[m${i}]anull[l${i}]`;
    parts.push(`${chain};[l${i}]ebur128@${trialInstance(i)}=framelog=verbose[outa${i}]`);
  });
  return {
    inputArgs: audioInputArgs(unscaled),
    filter: parts.join(";"),
    streamArgs: trialGainsDb.flatMap((_, i) => ["-map", `[outa${i}]`]),
    codecArgs: ["-f", "null"],
    ext: "",
    mime: "",
  };
}

/**
 * Mono 16 kHz float PCM — what Whisper expects and the waveform is drawn from.
 * The per-channel scan (`CHANNEL_SCAN_FILTER`) runs ahead of the downmix and
 * logs what it saw for `createChannelScanParser`; it costs nothing next to the
 * decode, and the downmix would hide both clipping and a one-sided recording.
 */
export function extractAudioArgs(input: string, out: string): string[] {
  return [
    "-i", input, "-vn", "-af", CHANNEL_SCAN_FILTER,
    "-ac", "1", "-ar", "16000", "-f", "f32le", "-y", out,
  ];
}

/** A media export the desktop main process is asked to render. */
export type ExportRequest =
  | {
      kind: "video";
      keepRanges: HeldRange[];
      editedDuration: number;
      options: Required<VideoExportOptions>;
      /** Captions to burn in; absent for none. */
      captions?: CaptionBurnIn;
      /** Leveling, selection volume and loudness target; absent for plain cuts. */
      audio?: AudioRequest;
    }
  | {
      kind: "audio";
      keepRanges: HeldRange[];
      editedDuration: number;
      options: Required<AudioExportOptions>;
      audio?: AudioRequest;
    };

/**
 * More ranges than anyone produces by hand, and still far below what the
 * filtergraph (one trim branch per range) can be asked to parse.
 */
export const MAX_EXPORT_RANGES = 20_000;

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A hold from across a process boundary: undefined for none, null when malformed. */
function parseHold(value: unknown): Hold | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") return null;
  const { seconds, tone } = value as Record<string, unknown>;
  if (!isFiniteNonNegative(seconds) || seconds <= 0 || seconds > MAX_HOLD_S) return null;
  if (tone === undefined) return { seconds };
  if (!isFiniteNonNegative(tone) || tone > MAX_CURVE_GAIN) return null;
  return { seconds, tone };
}

/** A frame rate from across a process boundary: null (unknown) or a positive ratio. */
function parseFrameRate(value: unknown): FrameRate | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return undefined;
  const { num, den } = value as Record<string, unknown>;
  return isPositiveInteger(num) && isPositiveInteger(den) ? { num, den } : undefined;
}

/**
 * Validate an export request that crossed a process boundary. Returns null for
 * anything malformed, so the main process never builds a filtergraph out of
 * values it hasn't checked.
 */
export function parseExportRequest(value: unknown): ExportRequest | null {
  if (!value || typeof value !== "object") return null;
  const { kind, keepRanges, editedDuration, options } = value as Record<
    string,
    unknown
  >;
  if (kind !== "video" && kind !== "audio") return null;
  if (!isFiniteNonNegative(editedDuration)) return null;
  if (!Array.isArray(keepRanges)) return null;
  if (keepRanges.length === 0 || keepRanges.length > MAX_EXPORT_RANGES) return null;
  const ranges: HeldRange[] = [];
  let previousEnd = 0;
  for (const range of keepRanges) {
    if (!range || typeof range !== "object") return null;
    const { start, end, holdBefore: rawBefore, holdAfter: rawAfter } = range as Record<string, unknown>;
    if (!isFiniteNonNegative(start) || !isFiniteNonNegative(end)) return null;
    if (end <= start || start < previousEnd) return null;
    // Only the first range can open the edit with a pause.
    const holdBefore = parseHold(rawBefore);
    const holdAfter = parseHold(rawAfter);
    if (holdBefore === null || holdAfter === null || (holdBefore && ranges.length > 0)) return null;
    previousEnd = end;
    ranges.push({ start, end, ...(holdBefore ? { holdBefore } : {}), ...(holdAfter ? { holdAfter } : {}) });
  }
  if (!options || typeof options !== "object") return null;
  const opts = options as Record<string, unknown>;
  const rawAudio = (value as Record<string, unknown>).audio;
  const audio = rawAudio === undefined ? undefined : parseAudioRequest(rawAudio);
  if (audio === null) return null;
  const audioField = audio ? { audio } : {};
  if (kind === "video") {
    const { withAudio, format, resolution } = opts;
    if (typeof withAudio !== "boolean") return null;
    const frameRate = parseFrameRate(opts.frameRate);
    if (frameRate === undefined) return null;
    if (!VIDEO_FORMATS.includes(format as VideoExportFormat)) return null;
    if (!VIDEO_RESOLUTIONS.includes(resolution as VideoExportResolution)) return null;
    const rawCaptions = (value as Record<string, unknown>).captions;
    const captions = rawCaptions === undefined ? undefined : parseCaptionBurnIn(rawCaptions);
    if (captions === null) return null;
    return {
      kind,
      keepRanges: ranges,
      editedDuration,
      options: {
        withAudio,
        format: format as VideoExportFormat,
        resolution: resolution as VideoExportResolution,
        frameRate,
      },
      ...(captions ? { captions } : {}),
      ...audioField,
    };
  }
  if (!AUDIO_FORMATS.includes(opts.format as AudioExportFormat)) return null;
  return {
    kind,
    keepRanges: ranges,
    editedDuration,
    options: { format: opts.format as AudioExportFormat },
    ...audioField,
  };
}

/**
 * Incremental parser for `-progress pipe:1` output: `key=value` lines, one
 * block per update, each closed by `progress=continue` (or `progress=end` once
 * the encode is done). Calls `onTime` with the output timestamp in seconds.
 *
 * `out_time_us` reads `N/A` before the first frame and can be negative while
 * the muxer settles its start time; both are ignored rather than reported as 0
 * (see {@link progressSeconds}).
 */
export function createProgressParser(
  onTime: (seconds: number) => void,
  onEnd?: () => void
): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (key === "out_time_us" || key === "out_time_ms") {
        // Despite the name, out_time_ms is also microseconds (an old ffmpeg
        // bug kept for compatibility); prefer _us but accept either.
        const seconds = progressSeconds(Number(value));
        if (seconds !== null) onTime(seconds);
      } else if (key === "progress" && value === "end") {
        onEnd?.();
      }
    }
  };
}

/**
 * An ffmpeg progress timestamp (microseconds) in seconds, or null when it
 * isn't one: `N/A` (NaN), negative while the muxer settles, or ffmpeg's "no
 * timestamp yet" (INT64_MAX, 9.2e18), which ffmpeg.wasm reports on the first
 * progress event of a run and which would otherwise read as finished. No real
 * output runs past Number.MAX_SAFE_INTEGER microseconds (285 years).
 */
export function progressSeconds(us: number): number | null {
  return Number.isFinite(us) && us >= 0 && us <= Number.MAX_SAFE_INTEGER ? us / 1e6 : null;
}

/** Progress ratio for an output timestamp, clamped to [0, 1]. */
export function progressRatio(seconds: number, editedDuration: number): number {
  return Math.max(0, Math.min(1, seconds / Math.max(0.001, editedDuration)));
}
