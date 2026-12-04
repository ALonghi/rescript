/**
 * The video half of an export's filtergraph: every range's frames, its
 * pauses' held frames and its speed put exactly where the frame grid
 * (lib/frameGrid.ts) has them, the same on every ffmpeg the app runs — 5.1
 * in the browser, 6.0 (Apple Silicon) to 7.0 on the desktop.
 *
 * Nothing is left to an ffmpeg's own rounding:
 *
 * - Each source (a reader, or a reader through one layer of captions) is
 *   cut into the ranges' windows by one `segment` filter: every frame goes to
 *   the one range whose stretch of the source it is in, rather than through a
 *   trim for every range. ffmpeg looks over the whole graph each time a filter
 *   runs, so a frame visiting every range's trim made a long edit's render
 *   grow with the square of its cuts. Windows that share frames (cuts a frame
 *   or two apart) go to separate `segment`s, each fed a copy (`split`). Each
 *   range keeps its own window of what it gets (`select`, which never closes:
 *   `segment` stops altogether when one of its outputs closes early); the
 *   last of a `segment`'s ranges cuts its window with `trim`, which closes it,
 *   and with it the reading of that copy.
 * - Each range's `setpts` puts every frame on the grid frame it first shows
 *   on: its source frame number (its time on the reader's clock plus the
 *   reader's seek, in frames, rounded) through the grid's mapping — integers
 *   both ways, never a tie. Earlier frames of the window go on the range's
 *   first frame; the last of them shows there (through a pause opening the
 *   edit).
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
 *   pause after a range, a slowed range, a stretch the source has no frames
 *   for — and keeps the last of any frames on one, as the grid's mapping says.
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

/**
 * How far ahead of a range its window starts: where the source skips frames
 * (variable frame rate), the frame on screen at its first frame is earlier.
 */
const LOOKBACK_S = 0.25;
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
  /** The frames' label: a reader's stream, or a caption layer's output. */
  label: string;
  /** The reader's seek, in milliseconds: its clock's zero in the source. */
  seekMs: number;
}

/** One range: its window on its reader's clock and its frames' timing. */
interface Window {
  s: GridSegment;
  seekMs: number;
  /** Seconds on its reader's clock: the window is [lo, hi]; empty (lo = hi) for a range with no frames. */
  lo: number;
  hi: number;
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
  const k = `round((T+${msText(w.seekMs)})*${rate.num}/${rate.den})`;
  const x = `${s.lead}+ceil((${2 * q}*${k}-${2 * s.phase + 1})/${2 * p})`;
  const end = s.lead + s.frames;
  const placed = w.last ? `if(gte(ld(0),${end}),ld(0)+${total - end},ld(0))` : "ld(0)";
  return `st(0,${x});(if(lte(ld(0),${s.lead}),0,${placed})-${total})*${rate.den}/(${rate.num}*TB)`;
}

/** Windows into layers whose windows don't overlap, each in order: greedy, first layer that fits. */
function layered(windows: Window[]): Window[][] {
  const layers: Window[][] = [];
  for (const w of [...windows].sort((a, b) => a.lo - b.lo)) {
    const layer = layers.find((l) => l[l.length - 1].hi <= w.lo + 1e-9);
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
    const seek = source.seekMs / 1000;
    const first = sourceFrameAt(grid, s, 0);
    const from = Math.max(0, first - Math.ceil(LOOKBACK_S / frameS));
    // Its last frame; the last range's, two past the frame its first frame past its end would show.
    const to = last ? mapped(s, s.frames + 1) + 1 : Math.max(first, mapped(s, s.frames - 1));
    const lo = (from - 0.5) * frameS - seek;
    const w: Window = { s, seekMs: source.seekMs, lo, hi: total === 0 ? lo : (to + 0.5) * frameS - seek, total, last };
    return { w, label: source.label };
  });
  // Route each source's frames to its ranges.
  const bySource = new Map<string, Window[]>();
  for (const { w, label } of windows) bySource.set(label, [...(bySource.get(label) ?? []), w]);
  let feed = 0;
  /** Each range's routed frames, by range index. */
  const routed = new Map<number, string>();
  for (const [label, mine] of bySource) {
    const layers = layered(mine);
    const feeds = layers.length === 1 ? [label] : layers.map(() => `[gf${feed++}]`);
    if (layers.length > 1) parts.push(`${label}split=${layers.length}${feeds.join("")}`);
    layers.forEach((layer, l) => {
      const outs = layer.map((w) => `[gr${w.s.range}]`);
      if (layer.length > 1) parts.push(`${feeds[l]}segment=timestamps=${layer.slice(1).map((w) => us(w.lo)).join("|")}${outs.join("")}`);
      layer.forEach((w, k) => {
        const input = layer.length > 1 ? outs[k] : feeds[l];
        const cut = k === layer.length - 1 ? `trim=start=${us(w.lo)}:end=${us(w.hi)}` : `select='between(t,${us(w.lo)},${us(w.hi)})'`;
        routed.set(w.s.range, `${input}${cut}`);
      });
    });
  }
  // Each range's frames on the grid; the last range's clones of its last frame run on past the end, cut one frame past it.
  for (const { w } of windows) {
    const i = w.s.range;
    const pad = w.last ? `,tpad=stop_mode=clone:stop_duration=${us(w.hi - w.lo + 2 * frameS)}` : "";
    const past = w.last ? `,trim=end=${us(0.5 * frameS)}` : "";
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
