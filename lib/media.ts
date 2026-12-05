import type { ChannelStats } from "./audio/channelScan";
import type { FrameRate } from "./exportArgs";

/** Supported media kinds for the editor. */
export type MediaKind = "video" | "audio";

const VIDEO_EXT = /\.(mp4|webm|mov|mkv|m4v)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|flac|opus|wma)$/i;

/** Classify a File as video, audio, or unsupported (null). */
export function detectMediaKind(file: File): MediaKind | null {
  if (file.type.startsWith("video/") || VIDEO_EXT.test(file.name)) return "video";
  if (file.type.startsWith("audio/") || AUDIO_EXT.test(file.name)) return "audio";
  return null;
}

export const MEDIA_ACCEPT =
  "video/*,audio/*,.mp4,.webm,.mov,.mkv,.m4v,.mp3,.wav,.m4a,.aac,.ogg,.flac,.opus";

const frameRates = new WeakMap<File, FrameRate>();

/** Remember the video frame rate ffmpeg reported while extracting `file`'s audio. */
export function setVideoFrameRate(file: File, rate: FrameRate): void {
  frameRates.set(file, rate);
}

/** The source video's frame rate, once its audio has been extracted. */
export function videoFrameRateFor(file: File): FrameRate | null {
  return frameRates.get(file) ?? null;
}

const pictureEnds = new WeakMap<File, number>();

/** Remember where `file`'s picture ends (lib/pictureEnd.ts), measured while extracting its audio. */
export function setPictureEnd(file: File, seconds: number | null): void {
  if (seconds !== null && Number.isFinite(seconds) && seconds > 0) pictureEnds.set(file, seconds);
}

/** Where `file`'s picture ends, in seconds, once its audio has been extracted; null before, for no video, or if it couldn't be read. */
export function pictureEndFor(file: File): number | null {
  return pictureEnds.get(file) ?? null;
}

const channelScans = new WeakMap<File, ChannelStats[]>();

/** Remember the per-channel scan (lib/audio/channelScan.ts) taken while extracting `file`'s audio. */
export function setChannelStats(file: File, stats: ChannelStats[] | null): void {
  if (stats) channelScans.set(file, stats);
}

/** `file`'s per-channel scan, once its audio has been extracted; null before, or if it failed. */
export function channelStatsFor(file: File): ChannelStats[] | null {
  return channelScans.get(file) ?? null;
}
