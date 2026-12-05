/**
 * A test source whose every frame and sample says where in it they came
 * from, and the decoders that read a render of it back:
 *
 * - video: 320×48 at a chosen rate; the top 24 rows hold the frame number in
 *   binary, bit b in the 32 px block b (white = 1), H.264 as phones record;
 * - audio: 48 kHz stereo PCM; left is a sawtooth of the source time mod 1 s
 *   (0.9·(2·frac(t) − 1)), right a step per whole second (−0.9 + 0.075·⌊t⌋):
 *   together, the source time of any sample.
 *
 * {@link shownFrames} reads a render as a player shows it: every stored
 * frame at its timestamp's frame, the one before held through any frame
 * without its own — decoding to raw video instead re-times to a constant
 * rate and fills a gap with the next frame, which hides exactly the
 * placement errors these tests look for.
 */
import { spawnSync } from "node:child_process";
import { assert, run } from "./renderHarness";

const WIDTH = 320;
const STRIPE_ROWS = 24;

/**
 * Write a `seconds`-long stripe clip at `fps` (integer or "30000/1001") to
 * `path` (.mov) — or, with `frames`, that many frames of picture under
 * `seconds` of sound, which can run on past them (lib/pictureEnd.ts).
 */
export function makeStripeClip(bin: string, path: string, seconds: number, fps: string, frames?: number): void {
  const video =
    `color=c=black:s=${WIDTH}x48:r=${fps}:d=${frames === undefined ? seconds : seconds + 2},format=gray,` +
    `geq=lum='if(lt(Y,${STRIPE_ROWS}),16+219*mod(floor(N/pow(2,floor(X/32))),2),70)',format=yuv420p` +
    (frames === undefined ? "" : `,trim=end_frame=${frames}`);
  const audio = `aevalsrc=exprs='0.9*(2*(t-floor(t))-1)|-0.9+0.075*floor(t)':s=48000:c=stereo:d=${seconds}`;
  const made = run(bin, [
    "-v", "error", "-y", "-f", "lavfi", "-i", video, "-f", "lavfi", "-i", audio,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "30", "-pix_fmt", "yuv420p",
    "-c:a", "pcm_s24le", ...(frames === undefined ? ["-shortest"] : []), path,
  ]);
  assert(made.status === 0, `stripe clip: ${made.stderr}`);
}

/** The frame number in each stored frame of `file`'s video, in order. */
function storedNumbers(bin: string, file: string): number[] {
  const rows = 8;
  const raw = spawnSync(
    bin,
    ["-v", "error", "-i", file, "-map", "0:v", "-fps_mode", "passthrough", "-vf", `crop=${WIDTH}:${rows}:0:8,format=gray`, "-f", "rawvideo", "-"],
    { maxBuffer: 1 << 30 }
  ).stdout as Buffer;
  const size = WIDTH * rows;
  const out: number[] = [];
  for (let k = 0; k < raw.length / size; k++) {
    let v = 0;
    for (let b = 0; b < 10; b++) {
      let sum = 0;
      for (let y = 0; y < rows; y++) for (let x = 32 * b + 8; x < 32 * b + 24; x++) sum += raw[k * size + y * WIDTH + x];
      if (sum / (rows * 16) >= 128) v |= 1 << b;
    }
    out.push(v);
  }
  return out;
}

/** Each stored frame's presentation time in seconds, in display order (from `framemd5`). */
export function storedTimes(bin: string, file: string): number[] {
  const text = spawnSync(bin, ["-v", "error", "-i", file, "-map", "0:v", "-fps_mode", "passthrough", "-f", "framemd5", "-"], {
    encoding: "utf8",
    maxBuffer: 1 << 30,
  }).stdout;
  const tb = /#tb 0: (\d+)\/(\d+)/.exec(text);
  assert(tb, `framemd5 time base:\n${text.slice(0, 300)}`);
  const unit = Number(tb[1]) / Number(tb[2]);
  return text
    .split("\n")
    .filter((l) => /^\d+,/.test(l))
    .map((l) => Number(l.split(",")[2]) * unit);
}

/** What a render of a stripe clip shows: the source frame on screen at each of its frames, and how it got there. */
export interface Shown {
  /** Source frame number at each output frame. */
  frames: number[];
  /** Frames stored in the file. */
  stored: number;
  /** Output frames with no stored frame of their own (a player holds the one before). */
  gaps: number[];
  /** Stored frames whose time isn't on the frame grid (more than a twentieth of a frame off: Matroska keeps milliseconds). */
  offGrid: number;
}

/** {@link Shown} for `file`, on its frame grid of `fps` frames per second. */
export function shownFrames(bin: string, file: string, fps: number): Shown {
  const numbers = storedNumbers(bin, file);
  const times = storedTimes(bin, file);
  assert(numbers.length === times.length, `${file}: ${numbers.length} frames, ${times.length} timestamps`);
  const at = times.map((t) => Math.round(t * fps));
  const frames: number[] = [];
  const gaps: number[] = [];
  let k = 0;
  for (let slot = 0; slot <= at[at.length - 1]; slot++) {
    while (k + 1 < numbers.length && at[k + 1] <= slot) k++;
    if (at[k] !== slot) gaps.push(slot);
    frames.push(numbers[k]);
  }
  const offGrid = times.filter((t, i) => Math.abs(t * fps - at[i]) > 0.05).length;
  return { frames, stored: numbers.length, gaps, offGrid };
}

/** The source time a stripe clip's stereo sample codes, or null for one off the code's steps. */
function sourceTimeOf(left: number, right: number): number | null {
  const step = (right + 0.9) / 0.075;
  if (Math.abs(right) < 0.01 || Math.abs(left) > 0.91 || Math.abs(step - Math.round(step)) > 0.05) return null;
  return Math.round(step) + (left / 0.9 + 1) / 2;
}

/** The source time nearest `near` a sample codes either way up, its whole second's level within a third of a step. */
function sourceTimeNear(left: number, right: number, near: number): number | null {
  let best: number | null = null;
  for (const sign of [1, -1]) {
    const l = sign * left;
    const r = sign * right;
    const step = Math.round((r + 0.9) / 0.075);
    if (Math.abs(r) < 0.01 || Math.abs(l) > 0.95 || Math.abs(r + 0.9 - 0.075 * step) > 0.025) continue;
    const t = step + (l / 0.9 + 1) / 2;
    if (best === null || Math.abs(t - near) < Math.abs(best - near)) best = t;
  }
  return best;
}

/**
 * The source time (seconds) a render of a stripe clip plays at each of
 * `times` (output seconds), or null where it plays none: silence (a pause),
 * a fade at a cut, or a sample off the code's steps.
 *
 * With `near` (another render's times), a sample is read either way up, and
 * its whole second's level within a third of a step, whichever time is nearer
 * the other's: a phase vocoder's time stretch (Blender's) can flip a clip's
 * polarity and ripples a level by a percent or so.
 */
export function heardSourceTimes(
  bin: string,
  file: string,
  times: readonly number[],
  near?: ReadonlyArray<number | null>
): Array<number | null> {
  const raw = spawnSync(bin, ["-v", "error", "-i", file, "-map", "0:a", "-ac", "2", "-ar", "48000", "-f", "f32le", "-"], {
    maxBuffer: 1 << 30,
  }).stdout as Buffer;
  const pcm = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  return times.map((t, k) => {
    const i = Math.round(t * 48000);
    if (2 * i + 1 >= pcm.length) return null;
    const target = near?.[k];
    if (target === undefined || target === null) return sourceTimeOf(pcm[2 * i], pcm[2 * i + 1]);
    return sourceTimeNear(pcm[2 * i], pcm[2 * i + 1], target);
  });
}
