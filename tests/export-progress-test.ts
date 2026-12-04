/**
 * An export's progress bar (lib/ffmpegProgress.ts): ffmpeg's `-progress`
 * blocks and ffmpeg.wasm's stats lines read into frames and seconds, and the
 * ratio the bar shows — a video export's by the frames its output has written
 * (its frame grid's, lib/frameGrid.ts), an audio export's by its time.
 *
 * Then real renders through both engines, the way the app runs them: the
 * desktop's whole export job (electron/exportRender.ts) and the wasm core fed
 * to the handlers lib/ffmpeg.ts uses. The bar never runs ahead of the frames
 * written, moves only forward, and ends on the plan's frame count. ffmpeg 5.1
 * (the wasm core) and 6.x (the macOS and Windows builds) report the time of
 * the furthest output stream, which is the silence pacing the frames
 * (lib/videoGraph.ts), a whole range ahead of them: a one-range export read
 * 100% at its first frame. And edits running to the end of sources whose
 * picture ends before their sound (lib/pictureEnd.ts): the plan's frames are
 * the grid's on that picture, the render has every one, and the bar ends
 * there. The renders skip without native ffmpeg.
 * Run: bun tests/export-progress-test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runRenderJob } from "../electron/exportRender";
import { nativeExportArgs, runFFmpeg } from "../electron/ffmpegRunner";
import { buildAudioExport, buildVideoExport, type FrameRate, type HeldRange } from "../lib/exportArgs";
import type { ExportRequest } from "../lib/exportRequest";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import {
  createProgressParser,
  progressRatio,
  progressSeconds,
  renderRatio,
  statsReport,
  wasmRenderProgress,
  type ProgressReport,
} from "../lib/ffmpegProgress";
import { frameGrid } from "../lib/frameGrid";
import { assert, nativeBinary, run, wasmRender, type Render } from "./renderHarness";
import { nativePictureEnd, wasmPictureEnd } from "./pictureEndMedia";
import { makeStripeClip, shownFrames } from "./stripeClip";

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

// --- reading ffmpeg's progress ----------------------------------------------------------------
{
  // -progress: one report per block, split anywhere across chunks; N/A and negative times are none.
  const reports: ProgressReport[] = [];
  let ended = 0;
  const feed = createProgressParser((r) => reports.push(r), () => ended++);
  feed("frame=0\nfps=0.00\nout_time_us=N/A\nout_time_ms=N/A\nprogress=continue\n");
  feed("frame=12\nout_time_us=-23220\nprogress=cont");
  feed("inue\nframe=45\nout_time_us=1500");
  feed("000\nout_time_ms=1500000\nprogress=continue\r\n");
  // An audio export's blocks have no frame line.
  feed("out_time_us=3250000\nprogress=end\n");
  eq(reports, [
    { frame: 0, seconds: null },
    { frame: 12, seconds: null },
    { frame: 45, seconds: 1.5 },
    { frame: null, seconds: 3.25 },
  ], "a report per block");
  eq(ended, 1, "progress=end reported once");

  // ffmpeg.wasm's stats lines (5.1): video, audio, the last of each, and lines that aren't one.
  eq(statsReport("frame=  441 fps= 79 q=20.0 size=    1536kB time=00:00:30.00 bitrate= 419.4kbits/s speed=5.37x    "), { frame: 441, seconds: 30 }, "a video stats line");
  eq(statsReport("frame=    1 fps=0.0 q=0.0 size=       0kB time=00:00:30.00 bitrate=   0.0kbits/s speed= 733x    "), { frame: 1, seconds: 30 }, "the first, its time the pacing output's");
  eq(statsReport("size=     256kB time=01:01:05.12 bitrate= 409.6kbits/s speed=10.2x    "), { frame: null, seconds: 3665.12 }, "an audio export's");
  eq(statsReport("frame=  900 fps=120 q=-1.0 Lsize=    3164kB time=00:00:30.00 bitrate= 864.0kbits/s speed=4.1x    "), { frame: 900, seconds: 30 }, "the last");
  eq(statsReport("Lsize=     958kB time=00:00:30.01 bitrate= 261.6kbits/s speed=  21x    "), { frame: null, seconds: 30.01 }, "an audio export's last");
  eq(statsReport("frame=    0 fps=0.0 q=0.0 size=       0kB time=N/A bitrate=N/A speed=N/A    "), { frame: 0, seconds: null }, "no time yet");
  eq(statsReport("frame=   12 fps=0.0 q=0.0 size=       0kB time=-00:00:00.02 bitrate=N/A speed=N/A    "), { frame: 12, seconds: null }, "a negative time is none");
  eq(statsReport("  Stream #0:0: Video: h264 (High), yuv420p(progressive), 320x240, 30 fps"), null, "a stream line");
  eq(statsReport("[libx264 @ 0x1a2b] frame I:2     Avg QP:16.04  size: 13456"), null, "an encoder's summary");
  eq(statsReport("video:1234kB audio:456kB subtitle:0kB other streams:0kB global headers:0kB muxing overhead: 0.5%"), null, "the size summary");

  eq(progressSeconds(1_500_000), 1.5, "microseconds to seconds");
  eq(progressSeconds(0), 0, "at the start");
  // ffmpeg.wasm's first progress event of a run: INT64_MAX, "no timestamp yet".
  eq(progressSeconds(9223372036854775807), null, "no-timestamp sentinel ignored, not finished");
  eq(progressSeconds(-23_000), null, "negative while the muxer settles ignored");
  // Strict: JSON.stringify(NaN) is "null" too, so eq() would miss a NaN.
  eq(progressSeconds(Number.NaN) === null, true, "N/A ignored");
  eq(progressRatio(1.5, 3), 0.5, "progress ratio");
  eq(progressRatio(10, 3), 1, "clamps high");
  eq(progressRatio(-1, 3), 0, "clamps low");
  eq(progressRatio(1, 0), 1, "zero duration does not divide by zero");

  // A video export counts frames: the reviewer's one-range export on 6.1.1, its first report.
  eq(renderRatio({ frame: 0, seconds: 29.49 }, 900, 30), 0, "frame 0 of 900: nothing yet, whatever the time says");
  eq(renderRatio({ frame: 450, seconds: 29.49 }, 900, 30), 0.5, "half its frames: half way");
  eq(renderRatio({ frame: null, seconds: 29.49 }, 900, 30), null, "a video report without frames says nothing");
  eq(renderRatio({ frame: 950, seconds: 31 }, 900, 30), 1, "clamped");
  // An audio export (and a measuring pass) counts its time.
  eq(renderRatio({ frame: null, seconds: 15 }, undefined, 30), 0.5, "audio: by its time");
  eq(renderRatio({ frame: null, seconds: null }, undefined, 30), null, "audio: no time, no ratio");

  // The wasm wiring: stats lines give the frames, progress events only the time.
  const ratios: number[] = [];
  const video = wasmRenderProgress(900, 30, (r) => ratios.push(r));
  video.progress(29_490_000);
  video.log("frame=  225 fps= 60 q=20.0 size=  512kB time=00:00:29.49 bitrate= 142.2kbits/s speed=7.8x");
  video.log("[mp4 @ 0x1] Starting second pass: moving the moov atom to the beginning of the file");
  eq(ratios, [0.25], "video: the stats line's frames only");
  const audio: number[] = [];
  const sound = wasmRenderProgress(undefined, 30, (r) => audio.push(r));
  sound.progress(9_223_372_036_854_775_807);
  sound.progress(15_000_000);
  sound.log("size=     256kB time=00:00:24.00 bitrate= 87.4kbits/s speed=9x");
  eq(audio, [0.5, 0.8], "audio: the time from either");

  // The plans: a video export's frames are its grid's; an audio export has none.
  const ranges: HeldRange[] = [{ start: 0.25, end: 1.1 }, { start: 2.25, end: 3.1, rate: 1.5 }];
  eq(buildVideoExport(ranges, { frameRate: { num: 30000, den: 1001 } }).frames, frameGrid(ranges, { num: 30000, den: 1001 }, { duration: Infinity }).frames, "a video plan: the grid's frames");
  eq(buildAudioExport(ranges).frames, undefined, "an audio plan: none");
  console.log("progress parsing: ok");
}

// --- renders ------------------------------------------------------------------------------------
const SECONDS = 30;
const EDITS: Array<[string, HeldRange[]]> = [
  ["one range", [{ start: 0, end: SECONDS }]],
  ["three ranges", [{ start: 0, end: 5 }, { start: 6, end: 10 }, { start: 11, end: SECONDS }]],
];
const RATE = { num: 30, den: 1 };
const edited = (ranges: HeldRange[]) => ranges.reduce((sum, r) => sum + r.end - r.start, 0);

/** `seen` (each report's ratio and the frames written at it) against `frames`, the plan's. */
function checkTrace(label: string, seen: Array<{ ratio: number; frame: number }>, frames: number) {
  assert(seen.length >= 3, `${label}: ${seen.length} progress reports`);
  seen.forEach(({ ratio, frame }, i) => {
    assert(ratio <= frame / frames + 1e-9, `${label}: report ${i} at ${ratio.toFixed(3)}, ahead of the ${frame} of ${frames} frames written`);
    if (i > 0) assert(ratio >= seen[i - 1].ratio, `${label}: report ${i} went back (${seen[i - 1].ratio} to ${ratio})`);
  });
  assert(seen[0].ratio < 0.5, `${label}: the first report already at ${seen[0].ratio.toFixed(3)}`);
  eq(seen[seen.length - 1].frame, frames, `${label}: the last report counts every frame of the plan`);
}

async function renders() {
  const bin = nativeBinary();
  const dir = mkdtempSync(join(tmpdir(), "rescript-export-progress-"));
  try {
    if (!bin || !existsSync(bin)) {
      console.log("SKIP progress renders: native ffmpeg not fetched (bun run fetch:ffmpeg --host)");
      return;
    }
    const src = join(dir, "talk.mp4");
    const made = run(bin, [
      "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=640x360:rate=30:duration=${SECONDS}`,
      "-f", "lavfi", "-i", `sine=frequency=300:duration=${SECONDS}:sample_rate=48000`,
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-pix_fmt", "yuv420p", "-c:a", "aac", src,
    ]);
    assert(made.status === 0, made.stderr);

    for (const [name, ranges] of EDITS) {
      const length = edited(ranges);
      // Native, report by report: the ratio the desktop shows against ffmpeg's own frame count.
      const plan = buildVideoExport(ranges, { withAudio: true, frameRate: RATE, duration: SECONDS }, { x264Preset: "veryfast" });
      const frames = plan.frames!;
      const graph = join(dir, `${name}.txt`);
      writeFileSync(graph, plan.filter);
      const native: Array<{ ratio: number; frame: number }> = [];
      let timeAhead = 0;
      const outcome = await runFFmpeg(bin, ["-stats_period", "0.1", ...nativeExportArgs(src, graph, plan, join(dir, `${name}.mp4`))], {
        onProgress: (report) => {
          const ratio = renderRatio(report, frames, length);
          if (ratio === null || report.frame === null) return;
          native.push({ ratio, frame: report.frame });
          if (report.seconds !== null) timeAhead = Math.max(timeAhead, progressRatio(report.seconds, length) - ratio);
        },
      });
      assert(outcome.ok, `native ${name}: ${outcome.ok ? "" : outcome.stderrTail.slice(-2000)}`);
      checkTrace(`native, ${name}`, native, frames);

      // The desktop's whole job: a loudness measuring pass, then the render; the bar only ever moves on.
      const request: ExportRequest = {
        kind: "video",
        keepRanges: ranges,
        editedDuration: length,
        options: { withAudio: true, format: "mp4", resolution: "original", frameRate: RATE, duration: SECONDS, pictureEnd: null },
        audio: { duration: SECONDS, loudnessTarget: -16 },
      };
      const tmp = join(dir, `${name}-job`);
      mkdirSync(tmp);
      let made = 0;
      const bar: number[] = [];
      const result = await runRenderJob({
        bin,
        input: src,
        probeVideo: async () => null,
        request,
        captionFontsDir: null,
        tempPath: (ext) => join(tmp, `${made++}${ext}`),
        signal: new AbortController().signal,
        onProgress: (ratio) => bar.push(ratio),
      });
      assert(result.ok, `desktop job, ${name}: ${JSON.stringify(result).slice(0, 2000)}`);
      eq(readdirSync(tmp), [basename(result.path)], `desktop job, ${name}: nothing left but the render`);
      assert(bar.every((r, i) => i === 0 || r >= bar[i - 1]), `desktop job, ${name}: the bar went back (${bar.map((r) => r.toFixed(3))})`);
      const rendering = bar.filter((r) => r > 0.03 + 1e-9);
      assert(rendering.length >= 2 && rendering[0] < 0.5, `desktop job, ${name}: the render's first report at ${rendering[0]?.toFixed(3)} (${bar.map((r) => r.toFixed(3))})`);
      console.log(`native, ${name}: ${native.length} reports, never ahead of the frames (the time ran ahead by up to ${(timeAhead * 100).toFixed(0)}%); the desktop bar ${bar.map((r) => r.toFixed(2)).join(" ")}`);
    }

    // ffmpeg.wasm, through the handlers lib/ffmpeg.ts gives the core's log and progress events.
    const wasm = await wasmRender(dir);
    for (const [name, ranges] of EDITS) {
      const length = edited(ranges);
      const frames = frameGrid(ranges, RATE, { duration: SECONDS }).frames;
      const seen: Array<{ ratio: number; frame: number }> = [];
      let written: number | null = null;
      let firstTime: number | null = null;
      const progress = wasmRenderProgress(frames, length, (ratio) => seen.push({ ratio, frame: written ?? -1 }));
      await wasm(src, {
        request: undefined,
        ranges,
        editedDuration: length,
        plan: (g, sources) => buildVideoExport(ranges, { withAudio: true, frameRate: RATE, duration: SECONDS }, WASM_ENCODER_TUNING, null, g, sources),
        watch: {
          log: (message) => {
            const stats = statsReport(message);
            if (stats?.frame !== null && stats?.frame !== undefined) {
              written = stats.frame;
              if (firstTime === null && stats.seconds !== null) firstTime = stats.seconds;
            }
            progress.log(message);
          },
          progress: (time) => progress.progress(time),
        },
      });
      checkTrace(`wasm, ${name}`, seen, frames);
      console.log(`wasm, ${name}: ${seen.length} reports, never ahead of the frames; its first stats line said ${firstTime} s of ${length}`);
      if (name === "one range") {
        // What the bar read before: the core's time is the pacing output's, the whole edit at the first frame.
        assert(firstTime !== null && progressRatio(firstTime, length) > 0.9, `wasm: the core's own time at the first frame (${firstTime} s)`);
      }
    }

    await pictureEndProgress(bin, dir, wasm);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Progress on edits whose last range runs to the end of a source whose picture ends before its
 * sound (lib/pictureEnd.ts): 240 frames under 8.01 s, and NTSC's 239 frames under 8 s, measured by
 * each engine as the app measures them. The plan's frames are the grid's on that picture; the render
 * writes every one of them, the picture's last held to the edit's end and never a frame past it; and
 * the bar ends there, on both engines and through the desktop's whole job.
 */
async function pictureEndProgress(bin: string, dir: string, wasm: Render) {
  const sources: Array<{ fps: string; rate: FrameRate; seconds: number; picture: number }> = [
    { fps: "30", rate: { num: 30, den: 1 }, seconds: 8.01, picture: 240 },
    { fps: "30000/1001", rate: { num: 30000, den: 1001 }, seconds: 8, picture: 239 },
  ];
  for (const { fps, rate, seconds, picture } of sources) {
    const src = join(dir, `picture-${picture}.mov`);
    makeStripeClip(bin, src, seconds, fps, picture);
    const pictureSeconds = (picture * rate.den) / rate.num;
    const edits: Array<[string, HeldRange[]]> = [
      ["to the picture's end", [{ start: 0, end: 3 }, { start: 5, end: pictureSeconds }]],
      ["to the sound's end, a pause after", [{ start: 0, end: 3 }, { start: 5, end: seconds, holdAfter: { seconds: 0.3 } }]],
    ];
    const engines: Array<[string, number | null]> = [["native", await nativePictureEnd(bin, src, dir)], ["wasm", await wasmPictureEnd(src)]];
    for (const [engine, pictureEnd] of engines) {
      assert(pictureEnd !== null && Math.abs(pictureEnd - pictureSeconds) < 1e-6, `${engine}, ${picture} frames: the picture ends at ${pictureEnd}`);
      for (const [name, ranges] of edits) {
        const label = `${engine}, ${picture} frames under ${seconds} s, ${name}`;
        const length = ranges.reduce((sum, r) => sum + r.end - r.start + (r.holdAfter?.seconds ?? 0), 0);
        const options = { withAudio: true, frameRate: rate, duration: seconds, pictureEnd };
        const grid = frameGrid(ranges, rate, { duration: pictureEnd });
        eq(grid.pictureFrames, picture, `${label}: the grid's picture`);
        const seen: Array<{ ratio: number; frame: number }> = [];
        let file: string;
        let frames: number;
        if (engine === "native") {
          const plan = buildVideoExport(ranges, options, { x264Preset: "veryfast" });
          frames = plan.frames!;
          const graph = join(dir, "picture-end.txt");
          writeFileSync(graph, plan.filter);
          file = join(dir, `picture-end-${picture}.mp4`);
          const outcome = await runFFmpeg(bin, ["-stats_period", "0.05", ...nativeExportArgs(src, graph, plan, file)], {
            onProgress: (report) => {
              const ratio = renderRatio(report, frames, length);
              if (ratio !== null && report.frame !== null) seen.push({ ratio, frame: report.frame });
            },
          });
          assert(outcome.ok, `${label}: ${outcome.ok ? "" : outcome.stderrTail.slice(-2000)}`);
        } else {
          let written = -1;
          frames = grid.frames;
          const progress = wasmRenderProgress(frames, length, (ratio) => seen.push({ ratio, frame: written }));
          ({ file } = await wasm(src, {
            request: undefined,
            ranges,
            editedDuration: length,
            plan: (g, sources) => {
              const plan = buildVideoExport(ranges, options, WASM_ENCODER_TUNING, null, g, sources);
              eq(plan.frames, frames, `${label}: the plan's frames are the grid's`);
              return plan;
            },
            watch: {
              log: (message) => {
                const stats = statsReport(message);
                if (stats?.frame !== null && stats?.frame !== undefined) written = stats.frame;
                progress.log(message);
              },
              progress: (time) => progress.progress(time),
            },
          }));
        }
        eq(frames, grid.frames, `${label}: the plan's frames are the grid's`);
        assert(seen.length > 0, `${label}: no progress`);
        seen.forEach(({ ratio, frame }, i) => {
          assert(ratio <= frame / frames + 1e-9, `${label}: report ${i} at ${ratio.toFixed(3)}, ahead of the ${frame} of ${frames} frames written`);
          if (i > 0) assert(ratio >= seen[i - 1].ratio, `${label}: report ${i} went back`);
        });
        eq(seen[seen.length - 1], { ratio: 1, frame: frames }, `${label}: the last report, every frame of the plan`);
        const shown = shownFrames(bin, file, rate.num / rate.den);
        eq(shown.frames.length, frames, `${label}: frames in the render`);
        eq(Math.max(...shown.frames), picture - 1, `${label}: never a frame past the picture's last`);
        eq(shown.frames[frames - 1], picture - 1, `${label}: the picture's last held to the end`);
      }
    }
    // The desktop's whole job, its request carrying the picture's end as the renderer sends it.
    const ranges: HeldRange[] = [{ start: 0, end: 3 }, { start: 5, end: seconds, holdAfter: { seconds: 0.3 } }];
    const tmp = join(dir, `picture-${picture}-job`);
    mkdirSync(tmp);
    let made = 0;
    const bar: number[] = [];
    const result = await runRenderJob({
      bin,
      input: src,
      probeVideo: async () => null,
      request: {
        kind: "video",
        keepRanges: ranges,
        editedDuration: 3 + (seconds - 5) + 0.3,
        options: { withAudio: true, format: "mp4", resolution: "original", frameRate: rate, duration: seconds, pictureEnd: pictureSeconds },
      },
      captionFontsDir: null,
      tempPath: (ext) => join(tmp, `${made++}${ext}`),
      signal: new AbortController().signal,
      onProgress: (ratio) => bar.push(ratio),
    });
    assert(result.ok, `desktop job, ${picture} frames: ${JSON.stringify(result).slice(0, 2000)}`);
    assert(bar.every((r, i) => i === 0 || r >= bar[i - 1]), `desktop job, ${picture} frames: the bar went back (${bar})`);
    eq(bar[bar.length - 1], 1, `desktop job, ${picture} frames: the bar ends full`);
    eq(shownFrames(bin, result.path, rate.num / rate.den).frames.length, frameGrid(ranges, rate, { duration: pictureSeconds }).frames, `desktop job, ${picture} frames: frames in the render`);
    console.log(`picture end, ${picture} frames under ${seconds} s: both engines end on the plan's frames, the picture's last held; the desktop bar ${bar.map((r) => r.toFixed(2)).join(" ")}`);
  }
}

renders()
  .then(() => console.log("ALL EXPORT PROGRESS TESTS PASSED"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
