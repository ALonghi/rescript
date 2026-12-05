/**
 * The edit on one frame grid: where every range, pause and copy plays, in
 * whole frames, and which source frame each of those frames shows. Both
 * export engines render exactly this (lib/videoGraph.ts), and the interchange
 * writers put their clips on it (lib/interchange/nleExtras.ts,
 * lib/aaf/aafPlan.ts, lib/blend/blendPlan.ts), so an edit opened in another
 * editor lines up with the render frame for frame.
 *
 * Times are the render's: cut times and pauses to the millisecond, as the
 * filtergraph writes them, and a sped range's played length to a tenth of a
 * millisecond, which its `atempo` output is cut to. Edited time is counted
 * exactly, in those tenths ({@link TICKS_PER_SECOND}), so a boundary on an
 * exact half frame always rounds the same way (up).
 *
 * - Each item starts on the frame its exact edited start rounds to: no
 *   boundary is more than half a frame from where its sound starts, and none
 *   drifts. A clip shorter than half a frame can round to none: its sound
 *   plays, and no frame of it flashes.
 * - A clip's frame `j` shows the source frame on screen at the moment its
 *   sound reaches in the middle of that frame: video stays within half a
 *   frame of the audio, at every speed, wherever the boundary rounded to.
 *   That is `floor(phase + j·rate)` in source frames; where that moment is
 *   exactly where one frame ends and the next starts (a cut on a half frame,
 *   a 2× range from a whole frame), the earlier frame. The phase is then
 *   moved to the middle of its step of 1/q (for a rate p/q), which changes
 *   no frame — every `phase + j·rate` stays in the same step — but keeps the
 *   floors off their ties by half a step: ffmpeg's double arithmetic, the
 *   integer arithmetic here and Blender's single-precision retiming
 *   (lib/blend/blendPlan.ts) all pick the same frames.
 * - A pause holds the frame next to it: a clip's last frame after it, its
 *   first before it (only a pause opening the edit).
 * - A clip never shows a frame that starts at or after its cut-out (all of
 *   it cut), nor one past the picture's last — where the video ends
 *   (lib/pictureEnd.ts), which can be before the sound does: where rounding
 *   would reach one (a frame, at most), it starts a frame earlier. No
 *   interchange file points past the picture, and no deleted frame flashes
 *   at a cut. A clip that can't start a frame earlier (it starts in the
 *   source's first frame) holds the picture's last frame where it would show
 *   the one after it, and so does a range that runs on past the picture's
 *   end. Sound alone has no picture: its grid counts every frame of the
 *   sound ({@link sourceLength}).
 *
 * Dependency-free (compiled into the Electron main process).
 */
import type { FrameRate, HeldRange } from "./exportArgs";
import { pictureSeconds, type MediaExtent } from "./pictureEnd";

/** Edited time counts in these: every length the render writes is a whole number of them (0.1 ms). */
export const TICKS_PER_SECOND = 10_000;

/** A speed as the render writes it (6 decimals), as a fraction p/q in lowest terms. */
export interface Speed {
  p: number;
  q: number;
}

const ONE: Speed = { p: 1, q: 1 };

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** Whether a rate plays at normal speed (as lib/speed.ts `isNormalRate`, which this can't import). */
function normalRate(rate: number): boolean {
  return Math.abs(rate - 1) < 1e-3;
}

/** `rate` as the render plays it: 1 for a normal rate, else its six-decimal value as p/q. */
export function speedOf(rate: number | undefined): Speed {
  if (rate === undefined || normalRate(rate)) return ONE;
  const p = Math.round(Number(rate.toFixed(6)) * 1e6);
  const g = gcd(p, 1e6);
  return { p: p / g, q: 1e6 / g };
}

/** ⌊a / b⌋ for safe integers (b > 0), exactly: a float quotient corrected by a step. */
export function floorDiv(a: number, b: number): number {
  let n = Math.floor(a / b);
  if (n * b > a) n--;
  else if ((n + 1) * b <= a) n++;
  return n;
}

/** a / b rounded to the nearest integer, an exact half up (a ≥ 0, b > 0). */
function roundDiv(a: number, b: number): number {
  return floorDiv(2 * a + b, 2 * b);
}

/** Seconds to whole milliseconds, as the filtergraph writes a time (`toFixed(3)`). */
export function toMs(seconds: number): number {
  return Math.round(Number(seconds.toFixed(3)) * 1000);
}

/** Milliseconds as the filtergraph writes them: "1.250". */
export function msText(ms: number): string {
  const sign = ms < 0 ? "-" : "";
  const abs = Math.abs(ms);
  return `${sign}${Math.floor(abs / 1000)}.${String(abs % 1000).padStart(3, "0")}`;
}

/** Ticks as the filtergraph writes them: "1.2500". */
export function ticksText(ticks: number): string {
  return `${Math.floor(ticks / TICKS_PER_SECOND)}.${String(ticks % TICKS_PER_SECOND).padStart(4, "0")}`;
}

/** A range's times as the render writes them. */
export interface RenderTiming {
  /** Its cut-in and cut-out, in source milliseconds. */
  startMs: number;
  endMs: number;
  speed: Speed;
  /** Edited ticks its sound plays for: its source length at 1×; at another speed, what `atempo` gives cut to length. */
  ticks: number;
  /** Its pauses, in milliseconds (0 for none). */
  beforeMs: number;
  afterMs: number;
}

export function renderTiming(r: HeldRange): RenderTiming {
  const startMs = toMs(r.start);
  const endMs = Math.max(startMs, toMs(r.end));
  const speed = speedOf(r.rate);
  const sourceTicks = (endMs - startMs) * (TICKS_PER_SECOND / 1000);
  return {
    startMs,
    endMs,
    speed,
    ticks: speed.p === speed.q ? sourceTicks : roundDiv(sourceTicks * speed.q, speed.p),
    beforeMs: r.holdBefore ? toMs(r.holdBefore.seconds) : 0,
    afterMs: r.holdAfter ? toMs(r.holdAfter.seconds) : 0,
  };
}

/**
 * Frames of media `seconds` long, as its length is declared (an interchange
 * file's asset or source): the last one counts, however little of it there
 * is — beyond a thousandth of a frame, which is a duration's own rounding
 * (46.866667 s is 1406 frames at 30 fps, not 1407). Its sound is that long;
 * which of those frames have a picture is {@link pictureFrames}'s to say.
 */
export function mediaFrames(seconds: number, rate: FrameRate): number {
  return Math.max(1, Math.ceil(seconds * (rate.num / rate.den) - 1e-3));
}

/**
 * Frames of a picture ending at `seconds` (lib/pictureEnd.ts): those whose
 * middle it reaches, as the grid samples a frame there. One whose middle is
 * past its end has none of the picture to show — Blender, which counts a
 * movie's frames by rounding its length, has no frame there — and a
 * timestamp's rounding (a millisecond, in Matroska) moves no count: n frames
 * at the grid's own rate are n.
 */
export function pictureFrames(seconds: number, rate: FrameRate): number {
  return Math.max(1, Math.ceil(seconds * (rate.num / rate.den) - 0.5));
}

/**
 * Frames `media` has for a grid at `rate` to show, which bound every clip's
 * source frames: a video's, its picture's ({@link pictureFrames}, to where it
 * ends, or to its duration where that isn't known); sound alone's, every
 * frame of its sound ({@link mediaFrames}). Counted the picture's way, sound
 * alone would lose a last part-frame under half a frame long, and a range
 * running to its end would start a frame early: an interchange file would
 * play sound the edit cut.
 */
export function sourceLength(media: MediaExtent, rate: FrameRate): number {
  return media.withVideo === false ? mediaFrames(media.duration, rate) : pictureFrames(pictureSeconds(media), rate);
}

/** One range on the grid: its pauses and its own frames, and the source frames those show. */
export interface GridSegment {
  /** Its index in the ranges. */
  range: number;
  timing: RenderTiming;
  /** Grid frame its first frame is on (its lead's, when it has one). */
  frame: number;
  /** Frames of the pause opening the edit ahead of it, its own, and its pause after. */
  lead: number;
  frames: number;
  hold: number;
  /** Edited ticks its own sound starts at (after its lead). */
  at: number;
  /**
   * Where its source frames are: its frame `j` shows ⌊(2·phase + 1 + 2·j·p) / 2q⌋
   * ({@link sourceFrameAt}) — `phase + ½` over q is the source frame (fractional)
   * on screen in the middle of its first frame, rounded down to a q-th and kept
   * off ties.
   */
  phase: number;
  speed: Speed;
}

export interface FrameGrid {
  rate: FrameRate;
  segments: GridSegment[];
  /** Frames the edit plays for. */
  frames: number;
  /** Frames the media's picture has ({@link sourceLength}; for sound alone, its sound's): the last is held past its end. */
  pictureFrames: number;
}

/** Ticks × frames per second, rounded to a frame (half up): the grid frame a boundary at edited tick `ticks` falls on. */
export function frameAt(ticks: number, rate: FrameRate): number {
  return roundDiv(ticks * rate.num, rate.den * TICKS_PER_SECOND);
}

/**
 * The source frame a segment's frame `j` reaches (unclamped: past the
 * picture's end, the source its sound plays there; {@link sourceFrameAt}
 * holds the picture's last).
 */
export function rawSourceFrame(s: Pick<GridSegment, "phase" | "speed">, j: number): number {
  return floorDiv(2 * s.phase + 1 + 2 * j * s.speed.p, 2 * s.speed.q);
}

/** The source frame segment `s` shows at its own frame `j` (0 ≤ j < frames), the picture's last held past its end. */
export function sourceFrameAt(grid: Pick<FrameGrid, "pictureFrames">, s: GridSegment, j: number): number {
  return Math.min(grid.pictureFrames - 1, Math.max(0, rawSourceFrame(s, j)));
}

/**
 * Frames of segment `s` whose source frame ({@link rawSourceFrame}) is before
 * `end`: its first ones, as its source frames never go back. With `end` the
 * picture's frames, those that show the picture; the rest hold its last.
 */
export function framesBefore(s: Pick<GridSegment, "phase" | "speed" | "frames">, end: number): number {
  const { p, q } = s.speed;
  // ⌊(2·phase + 1 + 2jp) / 2q⌋ < end ⟺ j < (2q·end − 2·phase − 1) / 2p.
  return Math.max(0, Math.min(s.frames, -floorDiv(-(2 * q * end - 2 * s.phase - 1), 2 * p)));
}

/** The frame a segment's pause before it holds: its first. */
export function firstSourceFrame(grid: Pick<FrameGrid, "pictureFrames">, s: GridSegment): number {
  return sourceFrameAt(grid, s, 0);
}

/** The frame a segment's pause after it holds: its last. */
export function lastSourceFrame(grid: Pick<FrameGrid, "pictureFrames">, s: GridSegment): number {
  return sourceFrameAt(grid, s, Math.max(0, s.frames - 1));
}

/** The source frame on screen at each of the edit's frames, in order: what a render of the grid shows. */
export function gridSourceFrames(grid: FrameGrid): number[] {
  const out: number[] = [];
  for (const s of grid.segments) {
    for (let j = 0; j < s.lead; j++) out.push(firstSourceFrame(grid, s));
    for (let j = 0; j < s.frames; j++) out.push(sourceFrameAt(grid, s, j));
    for (let j = 0; j < s.hold; j++) out.push(lastSourceFrame(grid, s));
  }
  return out;
}

/**
 * The phase (q-scaled) of a clip starting at grid frame `frame` and edited
 * tick `at`: ⌊q × the source frame its sound reaches in the middle of that
 * frame⌋, exactly — 2e4·den·q·phase = 20·startMs·num·q + (2·frame + 1)·p·1e4·den − 2·at·num·p.
 */
function phaseOf(timing: RenderTiming, frame: number, at: number, rate: FrameRate): number {
  const { p, q } = timing.speed;
  const B = BigInt;
  const scaled =
    B(20) * B(timing.startMs) * B(rate.num) * B(q) +
    B(2 * frame + 1) * B(p) * B(TICKS_PER_SECOND) * B(rate.den) -
    B(2) * B(at) * B(rate.num) * B(p);
  // ⌈scaled / unit⌉ − 1: q × the source position, rounded down, a tie the frame before. Never negative (a
  // clip's first frame is no earlier than half a frame before its sound): the position is above zero.
  const unit = B(2 * TICKS_PER_SECOND) * B(rate.den);
  return Number((scaled + unit - B(1)) / unit) - 1;
}

/**
 * `ranges` (in play order, at their speed, with their pauses: lib/sequence.ts
 * `exportRanges`) on the grid of `rate`, from `source`: its picture's frames
 * (where it ends, lib/pictureEnd.ts, or its duration where that's unknown),
 * or for sound alone its sound's ({@link sourceLength}).
 */
export function frameGrid(ranges: readonly HeldRange[], rate: FrameRate, source: MediaExtent): FrameGrid {
  const media = sourceLength(source, rate);
  const segments: GridSegment[] = [];
  let ticks = 0;
  let cursor = 0;
  /** The frame an item ending at `end` ticks ends on, given it takes at least `min`. */
  const advance = (end: number, min: number) => {
    const next = Math.max(cursor + min, frameAt(end, rate));
    const frames = next - cursor;
    cursor = next;
    return frames;
  };
  ranges.forEach((r, range) => {
    const timing = renderTiming(r);
    const frame = cursor;
    const leadTicks = timing.beforeMs * (TICKS_PER_SECOND / 1000);
    const lead = advance(ticks + leadTicks, 0);
    ticks += leadTicks;
    const at = ticks;
    const clipFrame = cursor;
    const frames = advance(ticks + timing.ticks, 0);
    ticks += timing.ticks;
    const afterTicks = timing.afterMs * (TICKS_PER_SECOND / 1000);
    const hold = advance(ticks + afterTicks, 0);
    ticks += afterTicks;
    const segment: GridSegment = { range, timing, frame, lead, frames, hold, at, phase: phaseOf(timing, clipFrame, at, rate), speed: timing.speed };
    // Its last frame: the one its cut-out falls in (⌈endMs·fps⌉ − 1), never past the picture's.
    const lastFrame = Math.min(media - 1, floorDiv(timing.endMs * rate.num + 1000 * rate.den - 1, 1000 * rate.den) - 1);
    // Rounding reaching a frame past it: start a frame earlier (a whole frame, so the phase keeps clear of ties).
    // Any further, the range runs on past the media's end, and holds its last frame.
    const over = frames > 0 ? rawSourceFrame(segment, frames - 1) - lastFrame : 0;
    if (over === 1) segment.phase = Math.max(0, segment.phase - timing.speed.q);
    segments.push(segment);
  });
  return { rate, segments, frames: cursor, pictureFrames: media };
}
