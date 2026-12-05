/**
 * Exports of a source with long gaps between its stored frames, through both
 * engines: a screen recording stores a frame only when the picture changes
 * (iOS and macOS captures, Zoom and WebRTC shares), so one frame can stay on
 * screen for seconds. Every frame of the render is the source frame on
 * screen at the moment the frame grid (lib/frameGrid.ts) shows — however long
 * ago it was stored — wherever a range starts: after a cut, opening the edit,
 * in a copy whose reader is seeked past that frame (lib/exportReaders.ts),
 * slowed, sped up, held through a pause, past the media's last frame; at 30
 * and 29.97 fps, both engines alike. And such a recording whose sound runs on
 * past its picture (lib/pictureEnd.ts), on the grid of the picture each engine
 * reads: the picture's last frame held wherever the edit runs past it, a range
 * starting there too, and the sound in step throughout.
 *
 * Before (lib/videoGraph.ts reading a quarter second back from each range):
 * a range starting more than that into a gap showed the previous range's last
 * frame until the source's next stored frame, and the first range showed the
 * frame after the gap early.
 * The renders skip without native ffmpeg.
 * Run: bun tests/vfr-export-test.ts
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildVideoExport, frameRateArgs, type FrameRate, type HeldRange } from "../lib/exportArgs";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { frameGrid, gridSourceFrames, TICKS_PER_SECOND, type GridSegment } from "../lib/frameGrid";
import { assert, nativeBinary, nativeRender, run, wasmRender, type Render } from "./renderHarness";
import { nativePictureEnd, wasmPictureEnd } from "./pictureEndMedia";
import { heardSourceTimes, makeStripeClip, shownFrames } from "./stripeClip";

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

/** The source time (in frames at `fps`) whose sound plays in the middle of segment `s`'s own frame `j`: its range's start, plus that moment's distance from where the range's sound starts, at its speed. */
function soundMoment(s: GridSegment, j: number, fps: number): number {
  const into = (s.frame + s.lead + j + 0.5) / fps - s.at / TICKS_PER_SECOND;
  return (s.timing.startMs / 1000 + (into * s.speed.p) / s.speed.q) * fps;
}

const SECONDS = 8;
/** Stored frames dropped from the stripe clip, by frame number: frame 60 (2 s) stays up to 5 s, frame 180 (6 s) up to 7 s. */
const GAPS: Array<[number, number]> = [[61, 149], [181, 209]];

/** Edits on the 8 s source, each starting (or playing) inside a gap. */
const EDITS: Array<[string, HeldRange[]]> = [
  ["a cut-in 2 s into a gap", [{ start: 0, end: 1 }, { start: 4, end: 6 }]],
  ["the first range inside a gap", [{ start: 3, end: 5.5 }, { start: 6.5, end: 8 }]],
  // The copy's reader opens at 3.5 s, past frame 60 (2 s) on screen at its start.
  ["a copy inside a gap, its reader seeked past the frame on screen", [{ start: 0, end: 6 }, { start: 4, end: 5 }, { start: 6, end: 8 }]],
  ["slowed inside a gap, a pause after, then a cut into the next", [{ start: 2.5, end: 3.5, rate: 0.5, holdAfter: { seconds: 0.5 } }, { start: 6.2, end: 7.4 }]],
  ["sped across a gap, cut mid-frame", [{ start: 1.5, end: 5.517, rate: 2 }, { start: 6.05, end: 6.9 }]],
  // At 29.97 fps the clip's last frame is 238, where a grid given only its duration says 239: the sliver's pause
  // starts past it.
  ["a sliver at the very end, its pause past the last frame", [{ start: 0, end: 2 }, { start: 7.995, end: 8, holdAfter: { seconds: 0.5 } }]],
];

/**
 * The stripe number on screen at source frame `slot` of a clip whose last
 * frame is `last`: the last stored frame at or before it. (A clip of 8 s at
 * 29.97 fps has 239 frames, where a grid given only its duration counts 240
 * (lib/frameGrid.ts `pictureFrames`; the app gives it where the picture
 * ends, lib/pictureEnd.ts): past the last, the last stays on screen.)
 */
function onScreen(slot: number, last: number): number {
  let k = Math.min(slot, last);
  for (const [from, to] of GAPS) if (k >= from && k <= to) k = from - 1;
  return k;
}

/**
 * A stripe clip (tests/stripeClip.ts) as a screen recording stores it: the {@link GAPS}' frames never
 * stored, every other one at its own time (Matroska: milliseconds). `seconds` of sound, and with
 * `frames` that many frames of picture (the sound running on past them).
 */
function screenRecording(bin: string, dir: string, name: string, seconds: number, fps: string, frames?: number): string {
  const cfr = join(dir, `${name}.mov`);
  makeStripeClip(bin, cfr, seconds, fps, frames);
  const kept = GAPS.map(([from, to]) => `between(n,${from},${to})`).join("+");
  const src = join(dir, `${name}.mkv`);
  const made = run(bin, [
    "-v", "error", "-y", "-i", cfr, "-vf", `select='not(${kept})'`, "-fps_mode", "passthrough",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-c:a", "copy", src,
  ]);
  assert(made.status === 0, made.stderr);
  return src;
}

/** Seconds of sound under the {@link pastThePicture} recordings' 8 s of picture. */
const SOUND = 9;

/** Edits on those recordings, running on past the picture's end. */
const PAST_EDITS: Array<[string, HeldRange[]]> = [
  ["a cut-in in a gap, on to the sound's end", [{ start: 0, end: 1 }, { start: 4, end: SOUND }]],
  ["slowed inside a gap, then the last gap on past the picture, a pause after", [{ start: 2.5, end: 3.5, rate: 0.5 }, { start: 6.2, end: 8.6, holdAfter: { seconds: 0.4 } }]],
  ["a range starting past the picture's end, a pause after", [{ start: 0, end: 2 }, { start: 8.4, end: SOUND, holdAfter: { seconds: 0.5 } }]],
  ["sped across a gap, on past the picture", [{ start: 1.5, end: 5.517, rate: 2 }, { start: 6.05, end: 8.75, rate: 1.5 }]],
];

/**
 * Screen recordings whose sound runs a second past their picture (240 frames at 30 fps, 239 at 29.97,
 * under 9 s of sound), the picture's end read by each engine as the app reads it, and edits that run on
 * past it rendered on that picture's grid: every frame the one on screen at its grid moment, the
 * picture's last from its end on (a range starting past it shows that frame, and its pause holds it),
 * both engines alike; and the sound heard in the middle of each of a range's frames is the source's
 * at that frame's moment (a twentieth of a frame at 1×, half a frame through `atempo`), where there's
 * no picture too.
 */
async function pastThePicture(bin: string, engines: Array<[string, Render]>, dir: string) {
  for (const [text, rate, frames] of [["30", { num: 30, den: 1 }, 240], ["30000/1001", { num: 30000, den: 1001 }, 239]] as Array<[string, FrameRate, number]>) {
    const fps = rate.num / rate.den;
    const src = screenRecording(bin, dir, `past-${rate.num}`, SOUND, text, frames);
    const last = frames - 1;
    const native = await nativePictureEnd(bin, src, dir);
    const wasm = await wasmPictureEnd(src);
    // Matroska keeps milliseconds.
    assert(native !== null && Math.abs(native - frames / fps) <= 0.002, `${text} fps: the picture ends at ${native}, not ${frames / fps}`);
    assert(wasm !== null && Math.abs(wasm - native) < 1e-9, `${text} fps: both engines read the picture's end alike (${wasm}, ${native})`);
    for (const [name, keeps] of PAST_EDITS) {
      const grid = frameGrid(keeps, rate, { duration: native });
      eq(grid.pictureFrames, frames, `${text} fps, ${name}: the grid's picture`);
      const want = gridSourceFrames(grid).map((slot) => onScreen(slot, last));
      assert(want[want.length - 1] === last, `${text} fps, ${name}: the edit ends on the picture's last frame`);
      const edited = grid.segments.reduce((sum, g) => sum + g.timing.ticks / TICKS_PER_SECOND + (g.timing.beforeMs + g.timing.afterMs) / 1000, 0);
      const seen: string[] = [];
      for (const [engine, render] of engines) {
        const what = (s: string) => `${engine}, ${text} fps, ${name}: ${s}`;
        const out = await render(src, {
          request: undefined,
          ranges: keeps,
          editedDuration: edited,
          plan: (g, sources) => ({
            ...buildVideoExport(keeps, { withAudio: true, format: "mp4", frameRate: rate, duration: SOUND, pictureEnd: native }, WASM_ENCODER_TUNING, null, g, sources),
            codecArgs: [...frameRateArgs(rate), "-c:v", "ffv1", "-c:a", "pcm_s16le"],
            ext: "mkv",
          }),
        });
        const shown = shownFrames(bin, out.file, fps);
        eq(shown.frames, want, what("the frame on screen at every frame"));
        assert(shown.gaps.length === 0, what(`every frame stored on its own (gaps at ${shown.gaps})`));
        // The sound in the middle of each of a range's own frames: the source's at the frame's moment.
        const moments: Array<{ k: number; source: number; rate: number }> = [];
        for (const s of grid.segments) for (let j = 0; j < s.frames; j++) moments.push({ k: s.frame + s.lead + j, source: soundMoment(s, j, fps), rate: keeps[s.range].rate ?? 1 });
        const heard = heardSourceTimes(bin, out.file, moments.map(({ k }) => (k + 0.5) / fps));
        let checked = 0;
        let past = 0;
        heard.forEach((t, n) => {
          if (t === null) return;
          checked++;
          if (moments[n].source > frames) past++;
          const off = t * fps - moments[n].source;
          // Sample-exact at 1× (a twentieth of a frame: wasm's resampling); `atempo` keeps its own time within half a frame.
          const within = moments[n].rate === 1 ? 0.05 : 0.5;
          assert(Math.abs(off) <= within, what(`frame ${moments[n].k}: the sound ${off.toFixed(3)} frames from its moment`));
        });
        assert(checked > moments.length / 2, what(`the sound read at ${checked} of ${moments.length} frames`));
        assert(past > 0, what("the sound read past the picture's end"));
        seen.push(JSON.stringify(shown.frames));
      }
      assert(seen.every((s) => s === seen[0]), `${text} fps, ${name}: both engines show the same frames`);
      console.log(`${text} fps, sound past the picture, ${name}: both engines, every frame the one on screen, the sound in step`);
    }
  }
}

async function renders() {
  const bin = nativeBinary();
  if (!bin || !existsSync(bin)) {
    console.log("SKIP VFR renders: native ffmpeg not fetched (bun run fetch:ffmpeg --host)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-vfr-export-"));
  try {
    const engines: Array<[string, Render]> = [["native", nativeRender(bin, dir)], ["wasm", await wasmRender(dir)]];
    for (const [text, rate] of [["30", { num: 30, den: 1 }], ["30000/1001", { num: 30000, den: 1001 }]] as Array<[string, FrameRate]>) {
      const fps = rate.num / rate.den;
      const src = screenRecording(bin, dir, `screen-${rate.num}`, SECONDS, text);
      const stored = shownFrames(bin, src, fps);
      const last = stored.frames[stored.frames.length - 1];
      eq(stored.frames.slice(58, 152), Array.from({ length: 94 }, (_, k) => onScreen(58 + k, last)), `${text} fps: frame 60 stays on screen until frame 150`);

      for (const [name, keeps] of EDITS) {
        const want = gridSourceFrames(frameGrid(keeps, rate, { duration: SECONDS })).map((slot) => onScreen(slot, last));
        const edited = frameGrid(keeps, rate, { duration: SECONDS }).segments.reduce(
          (sum, g) => sum + g.timing.ticks / TICKS_PER_SECOND + (g.timing.beforeMs + g.timing.afterMs) / 1000,
          0
        );
        const seen: string[] = [];
        for (const [engine, render] of engines) {
          const what = (s: string) => `${engine}, ${text} fps, ${name}: ${s}`;
          const out = await render(src, {
            request: undefined,
            ranges: keeps,
            editedDuration: edited,
            plan: (g, sources) => ({
              ...buildVideoExport(keeps, { withAudio: true, format: "mp4", frameRate: rate, duration: SECONDS }, WASM_ENCODER_TUNING, null, g, sources),
              codecArgs: [...frameRateArgs(rate), "-c:v", "ffv1", "-c:a", "pcm_s16le"],
              ext: "mkv",
            }),
          });
          const shown = shownFrames(bin, out.file, fps);
          eq(shown.frames, want, what("the frame on screen at every frame"));
          assert(shown.gaps.length === 0, what(`every frame stored on its own (gaps at ${shown.gaps})`));
          seen.push(JSON.stringify(shown.frames));
        }
        assert(seen.every((s) => s === seen[0]), `${text} fps, ${name}: both engines show the same frames`);
        console.log(`${text} fps, ${name}: both engines, every frame the one on screen`);
      }
    }
    await pastThePicture(bin, engines, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

renders()
  .then(() => console.log("ALL VFR EXPORT TESTS PASSED"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
