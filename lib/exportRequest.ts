/**
 * A media export the desktop main process is asked to render, and its
 * validation: the renderer sends the edit (ranges in play order, with their
 * speed and the pauses held on them), the options and the audio and caption
 * requests; the main process builds its own argv only from what passes
 * `parseExportRequest`.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { parseCaptionBurnIn, type CaptionBurnIn } from "./captionAss";
import { parseChapters, type Chapter } from "./chapters";
import { MAX_RATE, MIN_RATE } from "./speed";
import { holdLongEnough, MAX_AUDIO_DURATION_S, MAX_CURVE_GAIN, parseAudioRequest, type AudioRequest } from "./audio/exportGraph";
import {
  AUDIO_FORMATS,
  MAX_HOLD_S,
  VIDEO_FORMATS,
  VIDEO_RESOLUTIONS,
  type AudioExportFormat,
  type AudioExportOptions,
  type FrameRate,
  type HeldRange,
  type Hold,
  type VideoExportFormat,
  type VideoExportOptions,
  type VideoExportResolution,
} from "./exportArgs";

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
      /** Chapters to write (lib/chapters.ts), in order; absent for none. */
      chapters?: Chapter[];
    }
  | {
      kind: "audio";
      keepRanges: HeldRange[];
      editedDuration: number;
      options: Required<AudioExportOptions>;
      audio?: AudioRequest;
      chapters?: Chapter[];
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

/**
 * A hold from across a process boundary: undefined for none, null when
 * malformed. At least a pause at its shortest (`MIN_HOLD_S`), as every hold
 * the edit makes is.
 */
function parseHold(value: unknown): Hold | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") return null;
  const { seconds, tone } = value as Record<string, unknown>;
  if (!isFiniteNonNegative(seconds) || !holdLongEnough(seconds) || seconds > MAX_HOLD_S) return null;
  if (tone === undefined) return { seconds };
  if (!isFiniteNonNegative(tone) || tone > MAX_CURVE_GAIN) return null;
  return { seconds, tone };
}

/** Where the source's picture ends (lib/pictureEnd.ts), from across a process boundary: null (unknown) or seconds; undefined when malformed. */
function parsePictureEnd(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return isFiniteNonNegative(value) && value > 0 && value <= MAX_AUDIO_DURATION_S ? value : undefined;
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
  for (const range of keepRanges) {
    if (!range || typeof range !== "object") return null;
    const { start, end, rate, holdBefore: rawBefore, holdAfter: rawAfter } = range as Record<string, unknown>;
    if (!isFiniteNonNegative(start) || !isFiniteNonNegative(end)) return null;
    // In play order, which may go back in the source (a duplicated or moved section).
    if (end <= start) return null;
    if (rate !== undefined && !(isFiniteNonNegative(rate) && rate >= MIN_RATE && rate <= MAX_RATE)) return null;
    // Only the first range can open the edit with a pause.
    const holdBefore = parseHold(rawBefore);
    const holdAfter = parseHold(rawAfter);
    if (holdBefore === null || holdAfter === null || (holdBefore && ranges.length > 0)) return null;
    ranges.push({
      start,
      end,
      ...(rate !== undefined && rate !== 1 ? { rate } : {}),
      ...(holdBefore ? { holdBefore } : {}),
      ...(holdAfter ? { holdAfter } : {}),
    });
  }
  if (!options || typeof options !== "object") return null;
  const opts = options as Record<string, unknown>;
  const rawAudio = (value as Record<string, unknown>).audio;
  const audio = rawAudio === undefined ? undefined : parseAudioRequest(rawAudio);
  if (audio === null) return null;
  const rawChapters = (value as Record<string, unknown>).chapters;
  const chapters = rawChapters === undefined ? undefined : parseChapters(rawChapters, editedDuration);
  if (chapters === null) return null;
  const audioField = { ...(audio ? { audio } : {}), ...(chapters && chapters.length > 0 ? { chapters } : {}) };
  if (kind === "video") {
    const { withAudio, format, resolution, duration, pictureEnd } = opts;
    if (typeof withAudio !== "boolean") return null;
    // The source's duration, and where its picture ends: the frame grid holds the picture's last frame (lib/frameGrid.ts).
    if (!isFiniteNonNegative(duration) || duration <= 0 || duration > MAX_AUDIO_DURATION_S) return null;
    const picture = parsePictureEnd(pictureEnd);
    if (picture === undefined) return null;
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
        duration,
        pictureEnd: picture,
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
