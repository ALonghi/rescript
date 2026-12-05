/**
 * The video half of an export's filtergraph: every range's frames, its
 * pauses' held frames and its speed put exactly where the frame grid
 * (lib/frameGrid.ts) has them, the same on every ffmpeg the app runs — 5.1
 * in the browser, 6.0 (Apple Silicon) to 7.0 on the desktop.
 *
 * Nothing is left to an ffmpeg's own rounding:
 *
 * - Each source (a reader, lib/exportReaders.ts) first gets a frame for every
 *   grid frame, on the source's own clock: a reader opened at a seek is moved
 *   back to the source's time, and `fps` gives each grid frame from where it
 *   starts the source frame on screen there, however long before that frame
 *   was stored — a screen recording only stores one when the picture changes,
 *   a phone under load skips some. Past the source's last frame, that frame
 *   stays on screen as far as any of its ranges reaches: a range runs on past
 *   the picture's end with its sound, and can start there when the grid has
 *   only the media's duration to go by, not where its picture ends
 *   (lib/pictureEnd.ts), and the picture ends first. Each range then finds
 *   the frame its first grid frame shows in its own stretch of the source,
 *   and never takes the frame before it from the range played before.
 * - Each source is cut into the ranges' windows by one `segment` filter:
 *   every frame goes to the one range whose stretch of the source it is in,
 *   rather than through a trim for every range. ffmpeg looks over the whole
 *   graph each time a filter runs, so a frame visiting every range's trim made
 *   a long edit's render grow with the square of its cuts. Windows that share
 *   frames (cuts a frame or two apart) go to separate `segment`s, each fed a
 *   copy (`split`). Each range keeps its own window of what it gets (`select`,
 *   which never closes: `segment` stops altogether when one of its outputs
 *   closes early); the last of a `segment`'s ranges cuts its window with
 *   `trim`, which closes it, and with it the reading of that copy.
 * - Each range's `setpts` puts every frame on the grid frame it first shows
 *   on: its source frame number (its time in frames) through the grid's
 *   mapping — integers both ways, never a tie. The window starts at the
 *   frame the range's first grid frame shows, which also stays through a
 *   pause opening the edit.
 * - The ranges are joined by a `concat` of their own, apart from the sound
 *   (whose stretches are exact lengths, not whole frames). `concat` starts
 *   each segment where it estimates the last one's streams ended, and its
 *   estimate of a video stream is wrong wherever frames are missing (a slowed
 *   range, a pause, a gap in the source). So each segment pairs silence
 *   exactly one range's frames long, made on the spot, with the previous
 *   range's frames, timed that many frames early: their timestamps are all
 *   negative, the silence is always the longer, and every frame lands on its
 *   own grid frame. (The first segment's frame is a copy of the first range's,
 *   ten seconds early, dropped below.) The silence goes to a null output.
 * - One last `fps` then repeats each frame through any frames without one — a
 *   pause after a range, a slowed range — and keeps the last of any frames on
 *   one (a sped-up range), as the grid's mapping says.
 *   The last range's window runs on past its end (with clones of the media's
 *   last frame, should it end first), so `fps` meets a frame past the edit's
 *   last and decides that one too without its end-of-stream handling, which
 *   differs between versions; and the output stops at the edit's length.
 *
 * There are no sink filters inside the graph: ffmpeg 7.0 aborts
 * ("best_input") when one ends while every input has.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import type { FrameRate } from "./exportArgs";
import { floorDiv, msText, sourceFrameAt, type FrameGrid, type GridSegment } from "./frameGrid";

/** How far before the edit the first segment's frame goes, in seconds: `fps` drops it. */
const LEAD_FRAME_S = 10;
/** Sample rate of the silence the frames are joined by: its lengths are whole 10 µs, which `concat` (in µs) adds up exactly. */
const PACING_RATE = 100_000;

/** `seconds` to the microsecond (as ffmpeg parses a time). */
function us(seconds: number): string {
  return seconds.toFixed(6);
}

/** The source frame the mapping gives frame `j` of `s` (unclamped), from the grid's integers. */
function mapped(s: GridSegment, j: number): number {
  return floorDiv(2 * s.phase + 1 + 2 * j * s.speed.p, 2 * s.speed.q);
}

/** Where a range's frames come from. */
export interface VideoSource {
  /** The frames' label: a reader's video stream. */
  label: string;
  /** The reader's seek, in milliseconds: its clock's zero in the source. */
  seekMs: number;
}

/** One range: the source frames it takes (its window) and its frames' timing. */
interface Window {
  s: GridSegment;
  /** Its window, source frames [from, to]; none (to < from) for a range with no frames. */
  from: number;
  to: number;
  /** Grid frames it takes: its pauses' and its own. */
  total: number;
  last: boolean;
}

/**
 * Where a frame of window `w` goes, as a setpts expression: its own frame x
 * (the first whose source frame reaches its number k: x = lead +
 * ⌈(2q·k − 2·phase − 1) / 2p⌉), frames up to its first own frame on its
 * frame 0; past its own frames (the last range only), after its end in
 * order. Timed from where its paired sound starts (see the module comment).
 */
function slotExpression(w: Window, rate: FrameRate): string {
  const { s, total } = w;
  const { p, q } = s.speed;
  const k = `round(T*${rate.num}/${rate.den})`;
  const x = `${s.lead}+ceil((${2 * q}*${k}-${2 * s.phase + 1})/${2 * p})`;
  const end = s.lead + s.frames;
  const placed = w.last ? `if(gte(ld(0),${end}),ld(0)+${total - end},ld(0))` : "ld(0)";
  // Rounded: `setpts` truncates, and a frame's time base is a frame (`fps`), so a hair under a whole frame
  // would put it a frame late.
  return `st(0,${x});round((if(lte(ld(0),${s.lead}),0,${placed})-${total})*${rate.den}/(${rate.num}*TB))`;
}

/** Windows into layers whose windows share no frame, each in order: greedy, first layer that fits. */
function layered(windows: Window[]): Window[][] {
  const layers: Window[][] = [];
  for (const w of [...windows].sort((a, b) => a.from - b.from)) {
    const layer = layers.find((l) => l[l.length - 1].to < w.from);
    if (layer) layer.push(w);
    else layers.push([w]);
  }
  return layers;
}

/** Grid frame `frame`'s start in pacing samples (rounded): consecutive differences add up exactly. */
function pacingAt(frame: number, rate: FrameRate): number {
  return Math.round((frame * PACING_RATE * rate.den) / rate.num);
}

/**
 * The filtergraph parts that render `grid`'s frames into `[videoOut]`, range
 * `i`'s from `sourceOf(i)`, and the silence they're joined by into
 * `[pacingOut]`, for a null output.
 */
export function gridVideoParts(grid: FrameGrid, sourceOf: (i: number) => VideoSource, videoOut: string, pacingOut: string): string[] {
  const { rate, segments } = grid;
  const frameS = rate.den / rate.num;
  const parts: string[] = [];
  const windows = segments.map((s, n) => {
    const source = sourceOf(s.range);
    const last = n === segments.length - 1;
    const total = s.lead + s.frames + s.hold;
    const from = sourceFrameAt(grid, s, 0);
    // Its last frame; the last range's, two past the frame its first frame past its end would show.
    const to = total === 0 ? from - 1 : last ? mapped(s, s.frames + 1) + 1 : Math.max(from, mapped(s, s.frames - 1));
    const w: Window = { s, from, to, total, last };
    return { w, source };
  });
  /** The frame after the last any window of a source takes, by its label. */
  const reach = new Map<string, number>();
  for (const { w, source } of windows) reach.set(source.label, Math.max(reach.get(source.label) ?? 0, w.to + 1));
  /** Each source's frames on the grid, on the source's clock, by its label. */
  const onGrid = new Map<string, string>();
  for (const { source } of windows) {
    if (onGrid.has(source.label)) continue;
    const out = `[gc${onGrid.size}]`;
    // From the start (the first frame held until it's stored, as a player shows it), or for a seeked reader
    // from the first frame it reads, the keyframe before its seek. `fps` rounds every frame from its
    // `start_time`, which off a grid frame's own time would move them all. Then its last frame held as far as
    // its windows reach (made only should the media end first).
    // A seeked reader's times are shifted by the seek rounded to its stream's time base (1/600 on an
    // iPhone's): adding the exact seek back is off by up to half a unit, so it's rounded back onto the
    // source's own clock, or a frame stored on a half slot lands on the slot before.
    const placed = source.seekMs > 0 ? `setpts=round(PTS+${msText(source.seekMs)}/TB),fps=${rate.num}/${rate.den}` : `fps=${rate.num}/${rate.den}:start_time=0`;
    parts.push(`${source.label}${placed},tpad=stop_mode=clone:stop_duration=${us(reach.get(source.label)! * frameS)}${out}`);
    onGrid.set(source.label, out);
  }
  // A frame's time base is a frame, and `segment` and `trim` round their times to it: a window's edges go on
  // whole frames (its first, and the one after its last), never on a half, where the rounding could go either
  // way. `select` compares seconds: half a frame either side.
  const at = (frame: number) => us(frame * frameS);
  const half = (frame: number) => us((frame - 0.5) * frameS);
  // Route each source's frames to its ranges.
  const bySource = new Map<string, Window[]>();
  for (const { w, source } of windows) {
    const label = onGrid.get(source.label)!;
    bySource.set(label, [...(bySource.get(label) ?? []), w]);
  }
  let feed = 0;
  /** Each range's routed frames, by range index. */
  const routed = new Map<number, string>();
  for (const [label, mine] of bySource) {
    const layers = layered(mine);
    const feeds = layers.length === 1 ? [label] : layers.map(() => `[gf${feed++}]`);
    if (layers.length > 1) parts.push(`${label}split=${layers.length}${feeds.join("")}`);
    layers.forEach((layer, l) => {
      const outs = layer.map((w) => `[gr${w.s.range}]`);
      if (layer.length > 1) parts.push(`${feeds[l]}segment=timestamps=${layer.slice(1).map((w) => at(w.from)).join("|")}${outs.join("")}`);
      layer.forEach((w, k) => {
        const input = layer.length > 1 ? outs[k] : feeds[l];
        const cut = k === layer.length - 1 ? `trim=start=${at(w.from)}:end=${at(w.to + 1)}` : `select='between(t,${half(w.from)},${half(w.to + 1)})'`;
        routed.set(w.s.range, `${input}${cut}`);
      });
    });
  }
  // Each range's frames on the grid; the last range's clones of its last frame run on past the end, cut one frame past it.
  for (const { w } of windows) {
    const i = w.s.range;
    const pad = w.last ? `,tpad=stop_mode=clone:stop_duration=${us((w.to - w.from + 3) * frameS)}` : "";
    const past = w.last ? `,trim=end=${at(1)}` : "";
    parts.push(`${routed.get(i)}${pad},setpts='${slotExpression(w, rate)}'${past}[gv${i}]`);
  }
  // The first segment's frame: a copy of the first range's first, well before the edit.
  const order = windows.map(({ w }) => w);
  const first = order[0].s.range;
  parts.push(`[gv${first}]split=2[gv${first}a][gv${first}b]`, `[gv${first}b]trim=end_frame=1,setpts=PTS-${LEAD_FRAME_S}/TB[glead]`);
  // Segment c: the frames of range c − 1, and silence as long as range c's frames (none after the last).
  const video = (w: Window) => (w.s.range === first ? `[gv${first}a]` : `[gv${w.s.range}]`);
  const pairs = [...order, null].map((w, c) => {
    const frames = w ? pacingAt(w.s.frame + w.total, rate) - pacingAt(w.s.frame, rate) : 0;
    parts.push(`anullsrc=r=${PACING_RATE}:cl=mono:n=65535:d=${us(frames / PACING_RATE)}[gs${c}]`);
    return (c === 0 ? "[glead]" : video(order[c - 1])) + `[gs${c}]`;
  });
  parts.push(
    `${pairs.join("")}concat=n=${pairs.length}:v=1:a=1[gvcat]${pacingOut}`,
    // Every frame on its own frame, repeated through any frame without one; the edit's own length, its last
    // frame cloned should the last range have none at its end.
    `[gvcat]fps=${rate.num}/${rate.den}:start_time=0,tpad=stop_mode=clone:stop=${grid.frames},trim=end_frame=${grid.frames}${videoOut}`
  );
  return parts;
}
