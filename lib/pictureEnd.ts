/**
 * Where a video's picture ends: the end of its last shown frame, in seconds
 * on the media's clock — the export's, on which the container's start is 0.
 *
 * The media element's `duration` is the container's, its longest stream's,
 * and that is often the sound: a phone's audio runs a few milliseconds past
 * the last frame, an NTSC clip's 239 frames end under 8 s of sound. Counted
 * from that, the frame grid (lib/frameGrid.ts) had a frame too many, and
 * every clip reaching the media's end pointed at a frame the video doesn't
 * have: Blender shows its magenta missing-media frame there. So the grid's
 * picture is this, and the duration stays the sound's.
 *
 * Both engines measure it the same way, with ffmpeg, reading packets rather
 * than decoding them (a few milliseconds): the video stream's packets from a
 * few seconds before the end (`-sseof`, which lands on the video's last
 * keyframe at or before there, so even a video that stops long before its
 * sound is read from its last GOP), copied to `framecrc`, which lists each
 * one's timestamp, duration and flags. The picture ends where the last shown
 * one ends; packets an edit list leaves out (flagged discard) aren't shown.
 * The timestamps are the demuxer's, edit lists applied, and so the times a
 * player and the export see: a variable frame rate's gaps, a late start.
 * A container that doesn't know its duration (a browser's MediaRecorder
 * WebM) can't seek from its end: ffmpeg reads it whole, as it would if the
 * last few seconds held no frame.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import type { FrameRate } from "./exportArgs";

/**
 * How long the media an edit plays is: its duration, the container's — its
 * sound's — and, where it's been measured, where its picture ends.
 */
export interface MediaExtent {
  duration: number;
  /** Seconds on the same clock; absent or null when unknown (and for sound alone): its duration then. */
  pictureEnd?: number | null;
  /** False for sound alone (an audio project): it has no picture, and a frame grid counts its sound's frames (lib/frameGrid.ts). */
  withVideo?: boolean;
}

/** Where `media`'s picture ends: as measured, else at its duration. */
export function pictureSeconds(media: MediaExtent): number {
  return media.pictureEnd ?? media.duration;
}

/** Seconds before the media's end the scan starts reading (from the video's last keyframe at or before there). */
export const PICTURE_TAIL_S = 3;

/** A frame flagged by the demuxer as not shown (an edit list's). */
const DISCARD = 0x4;
/** framecrc leaves out a packet's flags when they're just "key". */
const KEY_ONLY = 0x1;

/**
 * ffmpeg arguments listing `input`'s video packets (not cover art) from
 * `tailSeconds` before its end, or all of them, as `framecrc` into `out`:
 * timestamps kept (`-copyts`) on the media's clock (`-start_at_zero`).
 */
export function pictureEndArgs(input: string, out: string, tailSeconds: number | null = PICTURE_TAIL_S): string[] {
  return [
    ...(tailSeconds === null ? [] : ["-sseof", `-${tailSeconds}`]),
    "-copyts", "-start_at_zero",
    "-i", input,
    "-map", "0:V:0", "-c", "copy", "-f", "framecrc", "-y", out,
  ];
}

/** A packet as framecrc lists it: its timestamp and duration in the stream's time base, and whether it's shown. */
interface Packet {
  pts: number;
  duration: number;
}

/** The middle value of `values` (sorted in place), or 0 for none. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

/**
 * Where the picture ends, in seconds, from a `framecrc` listing of its
 * packets (as {@link pictureEndArgs} writes it): the latest end of a shown
 * frame. A frame with no duration (Matroska without block durations) lasts
 * as long as the others do — their durations, or the steps between them —
 * or, alone, one frame of `frameRate`. Null when no frame is shown.
 */
export function parsePictureEnd(listing: string, frameRate: FrameRate | null = null): number | null {
  const tb = /^#tb 0: (\d+)\/(\d+)\s*$/m.exec(listing);
  if (!tb) return null;
  const unit = Number(tb[1]) / Number(tb[2]);
  if (!(unit > 0)) return null;
  const shown: Packet[] = [];
  for (const line of listing.split("\n")) {
    if (!/^0,/.test(line)) continue;
    const fields = line.split(",").map((f) => f.trim());
    const pts = Number(fields[2]);
    const duration = Number(fields[3]);
    // No timestamp: AV_NOPTS_VALUE, printed as the smallest 64-bit integer.
    if (!Number.isSafeInteger(pts) || !Number.isSafeInteger(duration)) continue;
    const flags = fields.find((f) => f.startsWith("F=0x"));
    if ((flags ? parseInt(flags.slice(4), 16) : KEY_ONLY) & DISCARD) continue;
    shown.push({ pts, duration: Math.max(0, duration) });
  }
  if (shown.length === 0) return null;
  // How long a frame with no duration lasts.
  let typical = median(shown.map((p) => p.duration).filter((d) => d > 0));
  if (typical === 0) {
    const times = [...new Set(shown.map((p) => p.pts))].sort((a, b) => a - b);
    typical = median(times.slice(1).map((t, i) => t - times[i]));
  }
  if (typical === 0 && frameRate) typical = frameRate.den / frameRate.num / unit;
  // A loop, not Math.max(...): a whole file's listing has more packets than a call takes arguments.
  let end = -Infinity;
  for (const p of shown) end = Math.max(end, p.pts + (p.duration || typical));
  return end > 0 ? end * unit : null;
}

/**
 * Runs ffmpeg with some arguments and gives back what it wrote to the
 * output path they name — null when it failed (no video stream, say).
 */
export type ScanRunner = (args: string[]) => Promise<string | null>;

/**
 * Where `input`'s picture ends, in seconds, or null for none (no video,
 * nothing shown, or ffmpeg failing): its last few seconds' packets, or —
 * should those hold no shown frame — all of them. `scan` runs ffmpeg on the
 * engine's side, writing to `out`; `frameRate` (the stream's, when known)
 * times a last frame with no duration.
 */
export async function measurePictureEnd(scan: ScanRunner, input: string, out: string, frameRate: FrameRate | null = null): Promise<number | null> {
  for (const tail of [PICTURE_TAIL_S, null]) {
    const listing = await scan(pictureEndArgs(input, out, tail));
    // A failure (no video stream) fails the same reading more of the file.
    if (listing === null) return null;
    const end = parsePictureEnd(listing, frameRate);
    if (end !== null) return end;
  }
  return null;
}
