/**
 * Where each strip of a Blender (5.2+) Video Sequencer project goes, in
 * Blender's own strip fields: the render's frame grid (lib/frameGrid.ts) as
 * strips. ./writeBlend.ts only copies these into the scaffold's strips;
 * tests/blenderRetiming.ts replays Blender's arithmetic on them.
 *
 * Video, piece by piece, every frame the render's:
 * - At 1×, a clip is the media trimmed to the frames it shows.
 * - A pause holds the frame next to it: a strip whose content ends on that
 *   frame, run on past its end, where Blender holds it.
 * - At another speed, a clip's content is cut to its own frames
 *   (`anim_startofs`) and retimed by a key on each handle, so it advances at
 *   its speed from where the render's does. Blender shows the content frame
 *   its position rounds to (render.cc), so the keys sit half a frame back
 *   from the render's floor. The grid keeps every position at least 1/2q off
 *   a tie (a rate p/q), and Blender's single-precision retiming
 *   (strip_retiming.cc `strip_retiming_evaluate`, then × the content's
 *   length) errs by at most 7·2⁻²⁴ of that length, so a long clip is cut into
 *   pieces of at most {@link RETIME_CONTENT}/q frames of content, too short
 *   for it to reach one. A frame the keys can't reach without leaving the
 *   content — frame 0 before the position reaches half a frame, the
 *   picture's last ones past its end — is held instead. The movie's frames
 *   are its picture's (lib/pictureEnd.ts), which can end before its sound:
 *   Blender shows its magenta missing-media frame for one past them.
 *
 * Sound: a strip a clip, from the first frame boundary at or after where the
 * render's sound starts to the last one before it ends (Blender cuts sound
 * strips on whole frames), its source lined up to the sub-frame by its sound
 * offset. At another speed, two retiming keys at that speed span its whole
 * content, from the source's start: Blender time-stretches a sound strip
 * (its pitch kept, as the render's `atempo` does) from where its content
 * starts, not from its handle (audaspace's AnimateableTimeStretchPitchScale-
 * Reader), so one speed from there plays the render's source time at every
 * moment. Blender plays a segment at its content frames over its timeline
 * frames, rounded (`retiming_key_speed_get`), so the keys are a multiple of
 * q frames apart: exactly the speed.
 *
 * Markers: the scene's timeline markers, each on the frame its time rounds
 * to, as every timeline format puts them.
 */
import type { FrameRate, HeldRange } from "../exportArgs";
import { floorDiv, frameGrid, lastSourceFrame, mediaFrames, sourceFrameAt, TICKS_PER_SECOND, type FrameGrid, type GridSegment } from "../frameGrid";
import type { NleMarker } from "../interchange/nleExtras";
import type { MediaExtent } from "../pictureEnd";

/** Content frames a retimed strip may have, times q: Blender's float error stays under half of 1/2q (see the module comment). */
export const RETIME_CONTENT = 2 ** 19;

/** The last frame a Blender scene can have (DNA `MAXFRAME`): its playhead stops there. */
export const BLENDER_MAX_FRAME = 1_048_574;

/** Frame rates an audio-only project can take, finest first. */
const AUDIO_ONLY_RATES = [100, 50, 25, 10];

/**
 * An audio-only project's frame rate (it has none of its own): 100 fps, or
 * — for an edit longer than Blender's timeline holds at that (2.9 hours) —
 * the finest that holds it. Its sound strips start and stop on whole frames,
 * inside the render's sound (at most 10 ms of it left out at each end at
 * 100 fps). Not finer: audaspace mixes a scene frame by frame, so a 1 ms grid
 * makes a long edit's playback and mixdown crawl (18 minutes of it didn't
 * mix down in 5 minutes), and Blender's timeline ends 17.5 minutes in.
 */
export function audioOnlyRate(keepRanges: readonly HeldRange[], mediaSeconds: number): FrameRate {
  for (const num of AUDIO_ONLY_RATES) {
    const rate = { num, den: 1 };
    if (frameGrid(keepRanges, rate, { duration: mediaSeconds, withVideo: false }).frames <= BLENDER_MAX_FRAME) return rate;
  }
  return { num: AUDIO_ONLY_RATES[AUDIO_ONLY_RATES.length - 1], den: 1 };
}

/** At strip frame `frame` (timeline frames from its content's start), its content at `factor` × its length. */
export interface BlendRetimingKey {
  frame: number;
  factor: number;
}

/** What a strip plays: a clip's moving frames, a frame held ahead of or after them, its sound. */
export type BlendStripRole = "video" | "lead" | "hold" | "audio";

/** One strip, in Blender's fields (DNA `Strip`). Frames are the scene's: it starts at 1. */
export interface BlendStripPlan {
  role: BlendStripRole;
  /** The range it plays (its index in the ranges). */
  clip: number;
  /** Frames of content: the media's from `animStartofs` on, `animEndofs` cut off its end. */
  len: number;
  animStartofs: number;
  animEndofs: number;
  /** The frame its content starts on. */
  start: number;
  /** Its handles: `startofs` into its content, `endofs` before the content's end (negative: held past it). */
  startofs: number;
  endofs: number;
  /** The frames it starts and ends on (Blender's `startdisp` and `enddisp`). */
  left: number;
  right: number;
  /** Sound strips: seconds its source is shifted by, under a frame. */
  soundOffset: number;
  /** Retiming keys, none at 1×. */
  keys: BlendRetimingKey[];
}

export interface BlendTimelinePlan {
  strips: BlendStripPlan[];
  /** Timeline length in frames: the render's. */
  frames: number;
  /**
   * A video strip plays slower than 1×: Blender's source image cache must be
   * off. It keys a frame by its content index cut down to a whole frame, but
   * shows the one it rounds to (source_image_cache.cc, render.cc), so in a
   * slowed strip — two frames within one content frame — the second can get
   * the first's image instead of its own.
   */
  noSourceCache: boolean;
}

/** A run of a clip's video, on grid frames from `at`. */
type Piece =
  /** One source frame, held. */
  | { kind: "still"; at: number; frames: number; source: number }
  /** Source frames from `source`, one a frame. */
  | { kind: "play"; at: number; frames: number; source: number }
  /** Movie frames `[from, from + len)` at the clip's speed: content position `first` on its first frame, `last` one past its last. */
  | { kind: "retimed"; at: number; frames: number; from: number; len: number; first: number; last: number };

/** ⌈a / b⌉ for safe integers (b > 0). */
function ceilDiv(a: number, b: number): number {
  return -floorDiv(-a, b);
}

/** The pieces showing segment `s`'s frames, its pauses' with them, as the render shows them. */
function videoPieces(grid: FrameGrid, s: GridSegment): Piece[] {
  const { p, q } = s.speed;
  // The movie's frames: its picture's, which can end before its sound does.
  const media = grid.pictureFrames;
  const pieces: Piece[] = [];
  const still = (at: number, frames: number, source: number) => {
    if (frames <= 0) return;
    const last = pieces[pieces.length - 1];
    if (last?.kind === "still" && last.source === source && last.at + last.frames === at) last.frames += frames;
    else pieces.push({ kind: "still", at, frames, source });
  };
  const clipAt = s.frame + s.lead;
  still(s.frame, s.lead, sourceFrameAt(grid, s, 0));
  // The render's position at the clip's frame j is num(j)/2q source frames; it shows ⌊num(j)/2q⌋ (lib/frameGrid.ts).
  const num = (j: number) => 2 * s.phase + 1 + 2 * j * p;
  const raw = (j: number) => floorDiv(num(j), 2 * q);
  // Frames showing a frame of the media (num(j) < 2q·media); the rest hold its last.
  const shown = Math.max(0, Math.min(s.frames, ceilDiv(2 * q * media - 2 * s.phase - 1, 2 * p)));
  if (p === q) {
    if (shown > 0) pieces.push({ kind: "play", at: clipAt, frames: shown, source: raw(0) });
  } else {
    // Frames before the position is half a frame in (num(j) < q) show frame 0: a key there would be below the content.
    const head = Math.min(shown, Math.max(0, ceilDiv(q - 2 * s.phase - 1, 2 * p)));
    still(clipAt, head, 0);
    // A key past the picture's end would be past the content's: the last one goes where num ≤ q(2·media + 1).
    const end = Math.max(head, Math.min(shown, floorDiv(q * (2 * media + 1) - 2 * s.phase - 1, 2 * p)));
    const stride = Math.max(1, Math.floor(((Math.max(2, Math.floor(RETIME_CONTENT / q)) - 2) * q) / p));
    for (let j0 = head; j0 < end; ) {
      const j1 = Math.min(end, j0 + stride);
      if (raw(j0) === raw(j1 - 1)) {
        still(clipAt + j0, j1 - j0, raw(j0));
      } else {
        // Content from the frame half a frame behind its position, which Blender rounds to the render's floor.
        const from = floorDiv(num(j0) - q, 2 * q);
        const behind = q * (2 * from + 1);
        const len = Math.max(ceilDiv(num(j1) - behind, 2 * q), raw(j1 - 1) - from + 1);
        pieces.push({ kind: "retimed", at: clipAt + j0, frames: j1 - j0, from, len, first: (num(j0) - behind) / (2 * q), last: (num(j1) - behind) / (2 * q) });
      }
      j0 = j1;
    }
    for (let j = end; j < shown; j++) still(clipAt + j, 1, raw(j));
  }
  still(clipAt + shown, s.frames - shown, media - 1);
  still(clipAt + s.frames, s.hold, lastSourceFrame(grid, s));
  return pieces;
}

function videoStrip(piece: Piece, role: BlendStripRole, clip: number, media: number): BlendStripPlan {
  const left = 1 + piece.at;
  const right = left + piece.frames;
  const strip = { role, clip, animStartofs: 0, left, right, soundOffset: 0, keys: [] as BlendRetimingKey[] };
  switch (piece.kind) {
    case "play":
      return { ...strip, len: media, animEndofs: 0, start: left - piece.source, startofs: piece.source, endofs: media - piece.source - piece.frames };
    case "still":
      // Content ending on the frame, run past its end: Blender holds a strip's last frame there.
      return { ...strip, len: piece.source + 1, animEndofs: media - piece.source - 1, start: left - piece.source, startofs: piece.source, endofs: 1 - piece.frames };
    case "retimed":
      return {
        ...strip,
        len: piece.len,
        animStartofs: piece.from,
        animEndofs: media - piece.from - piece.len,
        start: left,
        startofs: 0,
        endofs: 0,
        keys: [
          { frame: 0, factor: piece.first / piece.len },
          { frame: piece.frames, factor: piece.last / piece.len },
        ],
      };
  }
}

/** Segment `s`'s video strips: stills ahead of its first moving piece lead it, those after its last hold it. */
function videoStrips(grid: FrameGrid, s: GridSegment, clip: number): BlendStripPlan[] {
  const pieces = videoPieces(grid, s);
  const moving = pieces.map((piece, i) => (piece.kind === "still" ? -1 : i)).filter((i) => i >= 0);
  const role = (i: number): BlendStripRole => {
    if (moving.length === 0 || pieces[i].kind !== "still") return "video";
    return i < moving[0] ? "lead" : "hold";
  };
  return pieces.map((piece, i) => videoStrip(piece, role(i), clip, grid.pictureFrames));
}

/** Segment `s`'s sound strip, where the render plays its sound (null where that's under a frame), from a sound `soundFrames` long. */
function soundStrip(grid: FrameGrid, s: GridSegment, clip: number, soundFrames: number): BlendStripPlan | null {
  const { rate } = grid;
  const { p, q } = s.speed;
  const unit = rate.den * TICKS_PER_SECOND;
  // The first whole frame at or after its sound's start, the last at or before its end.
  const from = ceilDiv(s.at * rate.num, unit);
  const to = floorDiv((s.at + s.timing.ticks) * rate.num, unit);
  if (to <= from) return null;
  const left = 1 + from;
  const right = 1 + to;
  // The frame (fractional) its source's start would play on, at its speed, for its source to be the render's from there.
  const zero = 1 + (s.at * rate.num) / unit - (s.timing.startMs * rate.num * q) / (1000 * rate.den * p);
  const start = Math.floor(zero + 1e-6);
  const strip = { role: "audio" as const, clip, animStartofs: 0, animEndofs: 0, start, startofs: left - start, left, right, soundOffset: ((zero - start) * rate.den) / rate.num };
  if (p === q) {
    const len = Math.max(soundFrames, right - start);
    return { ...strip, len, endofs: start + len - right, keys: [] };
  }
  // One speed from its content's start through its end: q·m timeline frames for p·m of content.
  const m = ceilDiv(right - start, q);
  return { ...strip, len: m * p, endofs: start + m * q - right, keys: [{ frame: 0, factor: 0 }, { frame: m * q, factor: 1 }] };
}

/**
 * The strips playing `keepRanges` (in play order, at their speed, with their
 * pauses: lib/sequence.ts `exportRanges`) where the render plays them, from
 * `media` — the movie strips its picture's frames, the sound strips its
 * duration — on the grid of `rate`.
 */
export function planBlend(
  keepRanges: readonly HeldRange[],
  rate: FrameRate,
  media: MediaExtent,
  tracks: { video: boolean; audio: boolean }
): BlendTimelinePlan {
  // Sound alone on its own frames (lib/frameGrid.ts `sourceLength`).
  const grid = frameGrid(keepRanges, rate, { duration: media.duration, pictureEnd: media.pictureEnd, withVideo: tracks.video });
  const soundFrames = mediaFrames(media.duration, rate);
  const strips: BlendStripPlan[] = [];
  grid.segments.forEach((s, clip) => {
    if (tracks.video) strips.push(...videoStrips(grid, s, clip));
    const sound = tracks.audio ? soundStrip(grid, s, clip, soundFrames) : null;
    if (sound) strips.push(sound);
  });
  const noSourceCache = tracks.video && grid.segments.some((s) => s.speed.p < s.speed.q);
  return { strips, frames: grid.frames, noSourceCache };
}

/** Each marker's scene frame: the frame its time rounds to, never past the timeline's last. */
export function blendMarkerFrames(markers: readonly NleMarker[], rate: FrameRate, frames: number): Array<{ frame: number; name: string }> {
  const last = Math.max(0, frames - 1);
  return markers.map((m) => ({ frame: 1 + Math.min(last, Math.max(0, Math.round((m.start * rate.num) / rate.den))), name: m.name }));
}
