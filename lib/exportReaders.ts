/**
 * Which input of an export reads which range, when the edit plays the
 * source out of order (a section duplicated, or moved earlier).
 *
 * ffmpeg's `concat` takes its segments in order, and every trim fed by one
 * input sees every frame that input decodes. A segment playing source from
 * before the one ahead of it would then have its frames decoded early and
 * held in memory, raw, until its turn — a 10 s copy at 1080p is close to a
 * gigabyte, and a section moved to the start of an hour-long recording holds
 * everything in between. So the ranges are spread over *readers*: input 0 is
 * the source as before, read once from the start; any range a reader has
 * already passed gets another reader, the same file opened again with an
 * input seek (`-ss`) to where that range starts. Each reader then only ever
 * moves forward, and only the reader whose segment is playing is read.
 *
 * Each reader's frames and samples are on its own clock: 0 is where it was
 * opened (`seek`). Its sound's trims and envelopes, and its caption scripts,
 * are shifted to match; its frames go back onto the source's clock before
 * they're put on the frame grid (lib/videoGraph.ts). A reader opens a little
 * ahead of its first range ({@link READER_PREROLL_S}): audio decoded straight
 * from a seek point isn't the audio decoded through it — AAC's first frame
 * after a seek is missing the overlap of the one before (measured: up to
 * -24 dB of difference over the first 25 ms, a click at every copy) — and a
 * decoder run in for half a second matches the source's own decode to
 * -56 dBFS.
 *
 * Dependency-free (compiled into the Electron main process).
 */

const EPS = 1e-6;

/** Most readers one export opens: each is a demuxer and decoders of its own. */
export const MAX_READERS = 24;
/** How far ahead of its first range a seeked reader opens (see the module comment). */
export const READER_PREROLL_S = 0.5;

/** One input reading the source forward. */
export interface Reader {
  /**
   * Original seconds it's opened at (0 for the first, which isn't seeked), to
   * the millisecond: what `-ss` is given, so trims on its clock are exact.
   */
  seek: number;
  /** Original seconds it reads up to: its last range's end. */
  until: number;
}

export interface ReaderPlan {
  readers: Reader[];
  /** The reader of each range, by range index. */
  of: number[];
}

/**
 * Assign `ranges` (in play order) to readers: each to the reader already
 * furthest along that hasn't passed its start, or a new one opened there.
 * In-order edits use reader 0 alone. Past {@link MAX_READERS}, a range goes
 * to the first reader again: still correct (its frames wait in memory, as
 * with a single input), just no longer cheap. That reader can then play a
 * stretch of the source more than once; burned-in captions give each of
 * its ranges that overlap a script of its own (lib/captionReaders.ts).
 */
export function assignReaders(ranges: ReadonlyArray<{ start: number; end: number }>): ReaderPlan {
  const readers: Reader[] = [];
  const of: number[] = [];
  for (const r of ranges) {
    let best = -1;
    for (let i = 0; i < readers.length; i++) {
      if (readers[i].until <= r.start + EPS && (best < 0 || readers[i].until > readers[best].until)) best = i;
    }
    if (best < 0 && readers.length < MAX_READERS) {
      const seek = readers.length === 0 ? 0 : Number(Math.max(0, r.start - READER_PREROLL_S).toFixed(3));
      readers.push({ seek, until: r.end });
      best = readers.length - 1;
    } else {
      if (best < 0) best = 0;
      readers[best].until = Math.max(readers[best].until, r.end);
    }
    of.push(best);
  }
  return { readers, of };
}

/**
 * `-noaccurate_seek -ss -i` opening the source again as reader `reader`
 * (never reader 0, the main input).
 *
 * Not ffmpeg's accurate seek, which drops every frame before the seek point,
 * and with them the one on screen there: a source that only stores a frame
 * when the picture changes (a screen recording) can have shown it for
 * seconds. The reader's frames start at the keyframe before the seek instead,
 * on the same clock (earlier ones at negative times), and lib/videoGraph.ts
 * puts the one on screen on every grid frame from the seek on. Its sound gets
 * the trim accurate seek would have made ({@link READER_AUDIO_TRIM}).
 *
 * Nor `-t`: without accurate seek it counts from the first frame read, the
 * keyframe, which can be long before the seek, and would stop the reader
 * short. The graph closes every stream a reader feeds after its last range,
 * and ffmpeg reads no further.
 */
export function readerInputArgs(reader: Reader, sourcePath: string): string[] {
  return ["-noaccurate_seek", "-ss", reader.seek.toFixed(3), "-i", sourcePath];
}

/**
 * The trim a seeked reader's sound starts with: what ffmpeg's accurate seek
 * does (its samples from the seek point on), so the sound and every input
 * lined up with it (envelopes, by sample) are as before.
 */
export const READER_AUDIO_TRIM = "atrim=start=0";

/** `-ss` that lines a time-aligned input (an envelope WAV) up with reader `reader`. */
export function seekArgs(reader: Reader): string[] {
  return reader.seek > EPS ? ["-ss", reader.seek.toFixed(3)] : [];
}

/** Whether every range is read by the first reader (the edit plays in order). */
export function inOrder(plan: ReaderPlan): boolean {
  return plan.readers.length <= 1;
}
