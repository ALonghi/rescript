/**
 * Burned-in captions on the export's own frames (lib/captionFrames.ts): each
 * frame shows the caption the preview shows with the playhead on its
 * picture, the moment in the middle of the frame (a pause's frame, the one it
 * holds), timed on a clock of frames so libass can't round it.
 *
 * - The frame opening a range after a cut-in often shows the source frame
 *   the cut-in falls inside, stored before it; it still shows the range's
 *   caption, never a gap (before: about half of all cut-ins blinked off for
 *   that frame, captions being burned onto source frames by their times).
 * - Pauses hold their frame's caption; speed, copies and many rounded cuts
 *   keep every caption on the frames whose picture is its words'; a 240 fps
 *   grid gives every frame its own centisecond.
 * - Renders through both engines, every frame checked: no caption where the
 *   preview shows none, and frames showing the same caption identical, a new
 *   one exactly where the preview's changes — through a cut-in on a pre-cut
 *   source frame, a pause, a slowed range and a copy, at 30 and 29.97 fps,
 *   every frame on its own frame of the grid; and the frame clock's time
 *   bases exact at every kind of rate.
 * - An NTSC clip with fewer frames than its duration says (239 under 8 s of
 *   sound), on the grid of where its picture ends (lib/pictureEnd.ts), read
 *   by each engine: a caption across a cut-in, and the last range on past
 *   the picture's end with a pause after — each frame the preview's caption
 *   and the grid's source frame, the picture's last held, both engines.
 * The renders skip without native ffmpeg.
 * Run: bun tests/caption-frames-test.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeExportArgs, prepareCaptionJob, resolveCaptionFontsDir, runFFmpeg } from "../electron/ffmpegRunner";
import { buildCaptionAss, captionEventAt, captionEvents, type CaptionTrack } from "../lib/captionAss";
import { captionMoments, captionScript, frameClockBurn, frameClockTrack, rangeLayout } from "../lib/captionFrames";
import { CAPTION_FONTS, CAPTION_PRESETS, type CaptionStyle } from "../lib/captionStyle";
import { buildVideoExport, exportGrid, frameRateArgs, type FrameRate, type HeldRange, type VideoExportOptions } from "../lib/exportArgs";
import { frameGrid, gridSourceFrames, sourceFrameAt, type FrameGrid } from "../lib/frameGrid";
import { assert, nativeBinary, root, run } from "./renderHarness";
import { nativePictureEnd, wasmPictureEnd } from "./pictureEndMedia";
import { storedTimes } from "./stripeClip";

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

const R30: FrameRate = { num: 30, den: 1 };
const NTSC: FrameRate = { num: 30000, den: 1001 };
/** A frame on the frame clock: frame k at k cs. */
const frameOf = (t: number) => Math.round(t * 100);

/** The caption track of "alpha beta gamma" said across the cut [1.6, 3.008] (the review's case), on the edited timeline. */
const CUT_IN: { ranges: HeldRange[]; track: CaptionTrack } = {
  ranges: [{ start: 0, end: 1.6 }, { start: 3.008, end: 6 }],
  track: {
    frame: { width: 640, height: 360 },
    // alpha at 1.0, beta at 3.05 (edited 1.6 + 0.042), gamma at 3.6 (edited 2.192); held to 2.992.
    cues: [{ start: 1, end: 2.992, lines: [[{ text: "alpha", start: 1 }, { text: "beta", start: 1.642 }, { text: "gamma", start: 2.192 }]] }],
  },
};

/**
 * A pause after a range, a slowed range, then a copy of the start (a reader
 * of its own), each with its captions. No boundary falls exactly on the
 * middle of a frame, where the preview's own lookup would show the next
 * range's caption on the last frame of this one.
 */
const MIXED: { ranges: HeldRange[]; track: CaptionTrack } = {
  ranges: [
    { start: 0.5, end: 2, holdAfter: { seconds: 0.6 } },
    { start: 3, end: 4, rate: 0.5 },
    { start: 5.25, end: 6.02 },
    { start: 0.5, end: 1.5 },
  ],
  track: {
    frame: { width: 640, height: 360 },
    cues: [
      // Over the first range and on through its pause; then one over the slowed range, its second word half way.
      { start: 0.2, end: 1.9, lines: [[{ text: "one", start: 0.2 }, { text: "two", start: 1.1 }]] },
      { start: 2.3, end: 4.1, lines: [[{ text: "slow", start: 2.3 }, { text: "words", start: 3.1 }]] },
      // Over the cut into the third range, and one over the copy of the start.
      { start: 4.2, end: 4.6, lines: [[{ text: "cut", start: 4.2 }]] },
      { start: 4.87, end: 5.5, lines: [[{ text: "again", start: 4.87 }]] },
    ],
  },
};

// --- the frame each caption is on ---------------------------------------------------------------
{
  const { ranges, track } = CUT_IN;
  const grid = frameGrid(ranges, R30, { duration: 6 });
  const b = grid.segments[1];
  eq([b.frame, sourceFrameAt(grid, b, 0)], [48, 90], "the second range opens on frame 48, on source frame 90 (3.000 s, before its cut-in at 3.008)");
  const moment = captionMoments(grid, ranges);
  // Frame 48's middle is 1/60 s after the cut: the range's own moment, after its cut-in.
  assert(Math.abs(moment(48) - (1.6 + 1 / 60)) < 1e-9 && moment(47) < 1.6, `frame 48 at ${moment(48)}, frame 47 at ${moment(47)}`);
  const [cue] = frameClockTrack(track, ranges, grid).cues;
  eq([frameOf(cue.start), frameOf(cue.end)], [30, 90], "the caption on frames 30–89, through the cut-in without a gap");
  eq(cue.lines[0].map((w) => frameOf(w.start)), [30, 49, 66], "each word lit from the first frame whose middle has reached it");

  // A pause holds its frame's caption; a pause opening the edit, the first frame's.
  const held: HeldRange[] = [{ start: 1, end: 2, holdBefore: { seconds: 0.5 }, holdAfter: { seconds: 0.5 } }, { start: 3, end: 4 }];
  const g = frameGrid(held, R30, { duration: 6 });
  const m = captionMoments(g, held);
  eq([g.segments[0].lead, g.segments[0].frames, g.segments[0].hold], [15, 30, 15], "15 frames of pause either side of 30");
  eq([m(0), m(14)].map((t) => t.toFixed(6)), [m(15), m(15)].map((t) => t.toFixed(6)), "the opening pause: its first frame's moment");
  eq([m(45), m(59)].map((t) => t.toFixed(6)), [m(44), m(44)].map((t) => t.toFixed(6)), "the pause after: its last frame's");
  assert(m(60) >= rangeLayout(held)[1].at, "the next range's first frame: its own moment");

  // Slowed to half: a word half way through the source second lights half way through its two edited ones.
  const slow: HeldRange[] = [{ start: 1, end: 2, rate: 0.5 }];
  const s = frameClockTrack({ frame: track.frame, cues: [{ start: 0, end: 2, lines: [[{ text: "a", start: 0 }, { text: "b", start: 1 }]] }] }, slow, frameGrid(slow, R30, { duration: 6 }));
  eq(s.cues[0].lines[0].map((w) => frameOf(w.start)), [0, 30], "at 0.5×, the second word on frame 30");

  // 500 cuts the render rounds to the millisecond, each 0.8 ms longer than the edit's: 0.4 s apart by the end,
  // yet every caption starting with its range still starts on that range's first frame (captions follow the source).
  const many: HeldRange[] = Array.from({ length: 500 }, (_, i) => ({ start: i + 0.1004, end: i + 0.6996 }));
  const mg = frameGrid(many, R30, { duration: 501 });
  const layout = rangeLayout(many);
  const cues = layout.map(({ at, length }, i) => ({ start: at, end: at + length, lines: [[{ text: `w${i}`, start: at }]] }));
  const placed = frameClockTrack({ frame: track.frame, cues }, many, mg).cues;
  eq(placed.length, 500, "every range's caption");
  placed.forEach((c, i) => {
    const own = mg.segments[i];
    assert(frameOf(c.start) === own.frame && frameOf(c.end) === own.frame + own.frames, `cut ${i}: frames ${frameOf(c.start)}–${frameOf(c.end)}, its range ${own.frame}–${own.frame + own.frames}`);
  });
  const drift = mg.segments[499].at / 10_000 - layout[499].at;
  assert(drift > 0.39, `the render's clock is ${drift.toFixed(3)} s ahead of the edit's by the last cut`);

  // 240 fps: a frame is under a centisecond, but on the frame clock every frame has its own.
  const fast: HeldRange[] = [{ start: 0, end: 2 }];
  const fg = frameGrid(fast, { num: 240, den: 1 }, { duration: 2 });
  const short = frameClockTrack({ frame: track.frame, cues: [{ start: 0.5, end: 0.51, lines: [[{ text: "x", start: 0.5 }]] }] }, fast, fg).cues;
  eq(short.map((c) => [frameOf(c.start), frameOf(c.end)]), [[120, 122]], "10 ms at 240 fps: frames 120 and 121");
  assert(buildCaptionAss({ style: CAPTION_PRESETS.classic, track: { ...track, cues: short } }).includes("Dialogue: 2,0:00:01.20,0:00:01.22,"), "in the script: their centiseconds");
  eq(frameClockBurn("ass=filename=c.ass", NTSC), "settb=1/200,setpts=2*N+1,ass=filename=c.ass,settb=1001/30000,setpts=N", "burned on the frame clock, then back on the grid");
  eq(frameClockTrack(track, ranges, { ...grid, frames: 0 }).cues, [], "no frames, no captions");
  console.log("captions on frames: ok");
}

// --- renders ------------------------------------------------------------------------------------
const W = 640;
const H = 360;
const STYLE: CaptionStyle = { ...CAPTION_PRESETS.classic, outlineWidth: 0, highlight: "word", highlightColor: "#ff0000", size: 9 };

/** Per frame, how many red (lit word) and white (the rest) pixels: the caption's picture. */
function inkByFrame(bin: string, file: string): Array<[number, number]> {
  const raw = spawnSync(bin, ["-v", "error", "-i", file, "-map", "0:v", "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 30 }).stdout as Buffer;
  const size = W * H * 3;
  const out: Array<[number, number]> = [];
  for (let f = 0; f < raw.length / size; f++) {
    let red = 0;
    let white = 0;
    for (let i = f * size; i < (f + 1) * size; i += 3) {
      if (raw[i] > 200 && raw[i + 1] < 70 && raw[i + 2] < 70) red++;
      else if (raw[i] > 200 && raw[i + 1] > 200 && raw[i + 2] > 200) white++;
    }
    out.push([red, white]);
  }
  return out;
}

/**
 * What the preview shows at each frame (the oracle, independent of
 * lib/captionFrames.ts): the caption event at the middle of the frame on the
 * edited timeline — the middle of the frame a pause holds — by the preview's
 * own lookup. For edits whose times the render keeps exactly.
 */
function previewEvents(grid: FrameGrid, track: CaptionTrack): string[] {
  const events = captionEvents(track, STYLE);
  const out: string[] = [];
  for (const s of grid.segments) {
    for (let j = 0; j < s.lead + s.frames + s.hold; j++) {
      const own = Math.min(Math.max(0, j - s.lead), Math.max(0, s.frames - 1));
      const e = captionEventAt(events, (s.frame + s.lead + own + 0.5) * (grid.rate.den / grid.rate.num));
      out.push(e ? `${e.cue}:${e.active}` : "");
    }
  }
  return out;
}

/** Render `ranges` from `src` with `track` burned in, through `engine` (on the grid of a picture ending at `pictureEnd`, when given); resolves the output file. */
async function render(
  engine: "native" | "wasm",
  bin: string,
  dir: string,
  src: string,
  ranges: HeldRange[],
  track: CaptionTrack,
  rate: FrameRate,
  name: string,
  pictureEnd: number | null = null
): Promise<string> {
  const burnIn = { style: STYLE, track };
  const options: VideoExportOptions = { withAudio: true, frameRate: rate, duration: 8, pictureEnd };
  const lossless = { codecArgs: [...frameRateArgs(rate), "-c:v", "ffv1", "-c:a", "pcm_s16le"], ext: "mkv" };
  if (engine === "native") {
    const job = await prepareCaptionJob(join(dir, `${name}-job`), burnIn, resolveCaptionFontsDir({ packaged: false, resourcesPath: "", repoRoot: root }), ranges, options);
    try {
      const plan = { ...buildVideoExport(ranges, options, {}, job.files, undefined, { sourcePath: src }), ...lossless };
      const graph = join(dir, `${name}.txt`);
      writeFileSync(graph, plan.filter);
      const out = join(dir, `${name}-native.mkv`);
      const outcome = await runFFmpeg(bin, nativeExportArgs(src, graph, plan, out), { cwd: job.cwd, env: job.env });
      assert(outcome.ok, `native ${name}: ${outcome.ok ? "" : outcome.stderrTail.slice(-2000)}`);
      return out;
    } finally {
      await job.dispose();
    }
  }
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js"));
  const core = await createCore({ wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")), locateFile: (p: string) => join(coreDir, p), print: () => {}, printErr: () => {} });
  const lines: string[] = [];
  core.setLogger((e: { message: string }) => lines.push(e.message));
  // Where lib/ffmpegFiles.ts writeCaptionFiles puts them.
  const font = CAPTION_FONTS[STYLE.font];
  core.FS.writeFile("/input_video", readFileSync(src));
  core.FS.mkdir("/caption-fonts");
  core.FS.writeFile(`/caption-fonts/${font.file}`, readFileSync(join(root, "assets", "caption-fonts", font.file)));
  core.FS.writeFile("/captions.ass", new TextEncoder().encode(captionScript(burnIn, ranges, exportGrid(ranges, options))));
  const files = { assPath: "/captions.ass", fontsDir: "/caption-fonts", displaySize: track.frame };
  const plan = { ...buildVideoExport(ranges, options, {}, files, undefined, { sourcePath: "/input_video" }), ...lossless };
  const code = core.exec("-i", "/input_video", ...plan.inputArgs, "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs, "-y", "/out.mkv", ...(plan.extraOutputs ?? []));
  assert(code === 0, `wasm ${name}:\n${lines.slice(-30).join("\n")}`);
  const out = join(dir, `${name}-wasm.mkv`);
  writeFileSync(out, core.FS.readFile("/out.mkv"));
  return out;
}

/**
 * The frame clock and back ({@link frameClockBurn}, `null` standing in for
 * `ass`) at every kind of rate a grid takes: `settb` reads its time base as a
 * double, and every frame must come back on its own grid frame, in the
 * grid's own time base.
 */
function frameClockRoundTrip(bin: string) {
  const rates: FrameRate[] = [R30, NTSC, { num: 24000, den: 1001 }, { num: 60000, den: 1001 }, { num: 25, den: 1 }, { num: 24, den: 1 }, { num: 50, den: 1 }, { num: 120, den: 1 }, { num: 240, den: 1 }, { num: 2997, den: 100 }, { num: 1499, den: 100 }];
  for (const rate of rates) {
    const r = run(bin, ["-f", "lavfi", "-i", `color=s=16x16:r=${rate.num}/${rate.den}:d=0.25`, "-vf", `${frameClockBurn("null", rate)},showinfo`, "-f", "null", "-"]);
    const tb = /config in time_base: (\d+)\/(\d+)/.exec(r.stderr);
    const g = (a: number, b: number): number => (b === 0 ? a : g(b, a % b));
    const k = g(rate.num, rate.den);
    eq(tb && [Number(tb[1]), Number(tb[2])], [rate.den / k, rate.num / k], `${rate.num}/${rate.den}: back in the grid's time base`);
    const pts = [...r.stderr.matchAll(/n: *(\d+) pts: *(\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    assert(pts.length > 2 && pts.every(([n, t]) => n === t), `${rate.num}/${rate.den}: frame n back at n (${JSON.stringify(pts.slice(0, 4))})`);
  }
  console.log(`the frame clock and back: exact at ${rates.length} rates`);
}

/**
 * `file`, a render on `grid` with captions burned in, against `want` (the
 * preview's caption at each frame, {@link previewEvents}): every frame on its
 * own frame of the grid; no caption where the preview shows none; each
 * caption with its word being said lit, drawn identically wherever it shows,
 * and different captions drawn differently.
 */
function checkCaptions(bin: string, file: string, grid: FrameGrid, want: string[], label: string) {
  const what = (s: string) => `${label}: ${s}`;
  const { rate } = grid;
  const times = storedTimes(bin, file);
  eq(times.length, grid.frames, what("a frame for every frame of the grid"));
  times.forEach((t, k) => assert(Math.abs(t * (rate.num / rate.den) - k) < 0.05, what(`frame ${k} at ${t} s`)));
  const ink = inkByFrame(bin, file);
  const picture = new Map<string, string>();
  ink.forEach(([red, white], k) => {
    const event = want[k];
    if (!event) {
      assert(red === 0 && white === 0, what(`frame ${k}: no caption in the preview, ${red} red and ${white} white pixels burned`));
      return;
    }
    // Every caption has its word being said lit (a one-word caption is all lit).
    assert(red > 50, what(`frame ${k}: caption ${event} in the preview, ${red} red and ${white} white pixels burned`));
    const seen = picture.get(event);
    if (seen === undefined) picture.set(event, `${red},${white}`);
    else assert(seen === `${red},${white}`, what(`frame ${k}: caption ${event} drawn differently (${red},${white} vs ${seen})`));
  });
  // Different captions look different (so the checks above tell them apart).
  eq(new Set(picture.values()).size, picture.size, what("each caption its own picture"));
}

/** Rows at the top of the {@link pastThePicture} clip holding each frame's number in blue (bit b in the 32 px block b). */
const NUMBER_ROWS = 24;

/** The frame number in blue at the top of each frame of `file` (the {@link pastThePicture} clip and its renders). */
function blueNumbers(bin: string, file: string): number[] {
  const rows = 16;
  const raw = spawnSync(bin, ["-v", "error", "-i", file, "-map", "0:v", "-fps_mode", "passthrough", "-vf", `crop=${W}:${rows}:0:4,format=rgb24`, "-f", "rawvideo", "-"], { maxBuffer: 1 << 30 }).stdout as Buffer;
  const size = W * rows * 3;
  const out: number[] = [];
  for (let f = 0; f < raw.length / size; f++) {
    let n = 0;
    for (let b = 0; b < 10; b++) {
      let blue = 0;
      for (let y = 0; y < rows; y++) for (let x = 32 * b + 8; x < 32 * b + 24; x++) blue += raw[f * size + (y * W + x) * 3 + 2];
      if (blue / (rows * 16) >= 128) n |= 1 << b;
    }
    out.push(n);
  }
  return out;
}

/**
 * An NTSC clip whose picture ends before its sound, as an NTSC recording cut
 * to its shortest stream does: 239 frames under 8 s of sound (8 s says 240).
 * {@link CUT_IN}'s caption across its cut-in at 29.97 fps, then the second
 * range on to the sound's end, past the picture's (7.975 s), with "the end"
 * over its last 0.6 s and a pause after holding its last frame. On the grid
 * of the picture each engine reads (lib/pictureEnd.ts) that range starts a
 * source frame early rather than show one past the picture's last; the
 * captions keep the preview's moments. Each frame of both engines' renders:
 * the preview's caption, and the grid's source frame (each frame's number in
 * blue at the top, apart from the captions' red and white).
 */
async function pastThePicture(bin: string, dir: string) {
  const src = join(dir, "ntsc-239.mp4");
  const video = `color=c=black:s=${W}x${H}:r=30000/1001:d=9,format=rgb24,geq=r=0:g=0:b='if(lt(Y,${NUMBER_ROWS}),255*mod(floor(N/pow(2,floor(X/32))),2),0)',format=yuv420p,trim=end_frame=239`;
  const made = run(bin, [
    "-v", "error", "-y", "-f", "lavfi", "-i", video, "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=8",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", src,
  ]);
  assert(made.status === 0, made.stderr);
  eq(blueNumbers(bin, src), Array.from({ length: 239 }, (_, k) => k), "the clip: 239 frames, each with its number");
  const native = await nativePictureEnd(bin, src, dir);
  const wasm = await wasmPictureEnd(src);
  assert(native !== null && Math.abs(native - (239 * 1001) / 30000) < 1e-6, `the picture ends at ${native}`);
  assert(wasm !== null && Math.abs(wasm - native) < 1e-9, `both engines read it alike (${wasm}, ${native})`);
  const ranges: HeldRange[] = [{ start: 0, end: 1.6 }, { start: 3.008, end: 8, holdAfter: { seconds: 0.5 } }];
  const track: CaptionTrack = {
    frame: { width: W, height: H },
    cues: [...CUT_IN.track.cues, { start: 6, end: 6.592, lines: [[{ text: "the", start: 6 }, { text: "end", start: 6.3 }]] }],
  };
  const grid = exportGrid(ranges, { frameRate: NTSC, duration: 8, pictureEnd: native });
  eq(grid.pictureFrames, 239, "the grid: the picture's 239 frames");
  const b = grid.segments[1];
  eq(sourceFrameAt(grid, b, b.frames - 1), 238, "the second range ends on the picture's last frame");
  const shows = gridSourceFrames(grid);
  // On the grid of the duration's 240 frames, the range would show source frame 239 (none) at its end and from 90 on
  // at its start; on the picture's, it starts a frame early: frame 89, stored before its cut-in like 90.
  const byDuration = frameGrid(ranges, NTSC, { duration: 8 });
  eq([byDuration.pictureFrames, sourceFrameAt(byDuration, byDuration.segments[1], 0)], [240, 90], "the duration's grid: from frame 90");
  eq(sourceFrameAt(grid, b, 0), 89, "the picture's grid: from frame 89");
  const want = previewEvents(grid, track);
  const cue = (k: number) => want[k].split(":")[0];
  assert(want[b.frame - 1] !== "" && cue(b.frame) === cue(b.frame - 1), `the caption runs on across the cut-in (${want[b.frame - 1]} to ${want[b.frame]})`);
  assert(want.slice(b.frame + b.frames).every((e) => e === want[b.frame + b.frames - 1] && e !== ""), "the pause holds the last frame's caption");
  for (const engine of ["native", "wasm"] as const) {
    const file = await render(engine, bin, dir, src, ranges, track, NTSC, "past-the-picture", native);
    checkCaptions(bin, file, grid, want, `${engine}, NTSC, 239 frames under 8 s`);
    eq(blueNumbers(bin, file), shows, `${engine}, NTSC, 239 frames under 8 s: the grid's source frame at every frame, the picture's last held`);
  }
  console.log(`NTSC, 239 frames under 8 s of sound: ${grid.frames} frames, each with the preview's caption and the grid's source frame, both engines`);
}

async function renders() {
  const bin = nativeBinary();
  if (!bin || !existsSync(bin)) {
    console.log("SKIP caption frame renders: native ffmpeg not fetched (bun run fetch:ffmpeg --host)");
    return;
  }
  frameClockRoundTrip(bin);
  const dir = mkdtempSync(join(tmpdir(), "rescript-caption-frames-"));
  try {
    for (const [text, rate] of [["30", R30], ["30000/1001", NTSC]] as Array<[string, FrameRate]>) {
      const src = join(dir, `black-${rate.num}.mp4`);
      const made = run(bin, [
        "-v", "error", "-y", "-f", "lavfi", "-i", `color=c=black:size=${W}x${H}:rate=${text}:duration=8`,
        "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=8",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", src,
      ]);
      assert(made.status === 0, made.stderr);
      mkdirSync(join(dir, text.replace("/", "-")), { recursive: true });
      for (const [name, { ranges, track }] of [["cut-in", CUT_IN], ["pause, slowed, copy", MIXED]] as const) {
        const grid = frameGrid(ranges, rate, { duration: 8 });
        const want = previewEvents(grid, track);
        const tag = `${text} fps, ${name}`;
        // Each engine against the same preview, frame by frame: both show the same caption on every frame. (Not
        // pixel for pixel: their libass and freetype builds draw a glyph a few pixels apart, "cut" 325 red
        // pixels natively and 344 in wasm.)
        for (const engine of ["native", "wasm"] as const) {
          const file = await render(engine, bin, join(dir, text.replace("/", "-")), src, ranges, track, rate, name.replace(/\W+/g, "-"));
          checkCaptions(bin, file, grid, want, `${engine}, ${tag}`);
        }
        console.log(`${tag}: ${grid.frames} frames, each with the preview's caption, both engines`);
      }
    }
    await pastThePicture(bin, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

renders()
  .then(() => console.log("ALL CAPTION FRAME TESTS PASSED"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
