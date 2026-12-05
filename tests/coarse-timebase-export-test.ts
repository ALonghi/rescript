/**
 * A copy read by a seeked reader shows exactly the frames the same section
 * shows read from the start, on a source with a coarse video time base:
 * 1/600, as an iPhone writes it, its frames on exact half slots of the 30 fps
 * grid (20n + 10 units, where a low-light stretch's 25-unit frames put them).
 * ffmpeg shifts a seeked reader's times by the seek rounded to that time base;
 * lib/videoGraph.ts adds the exact seek back, rounded onto the source's clock.
 * Before (added back and truncated): a seek that rounded up (1.501 s = 900.6
 * units) put every frame of the copy a unit early, and those on half slots on
 * the slot before: the whole copy a frame ahead of the original.
 * Both engines; the renders skip without native ffmpeg.
 * Run: bun tests/coarse-timebase-export-test.ts
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildVideoExport, frameRateArgs, type FrameRate, type HeldRange } from "../lib/exportArgs";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { frameGrid, gridSourceFrames, TICKS_PER_SECOND } from "../lib/frameGrid";
import { nativePictureEnd } from "./pictureEndMedia";
import { assert, nativeBinary, nativeRender, run, wasmRender, type Render } from "./renderHarness";
import { shownFrames } from "./stripeClip";

const rate: FrameRate = { num: 30, den: 1 };
const SECONDS = 8;

/** The stripe clip (tests/stripeClip.ts) with frame n stored at (20n + 10)/600 s, in a 1/600 time base. */
function halfSlotClip(bin: string, path: string) {
  const video =
    `color=c=black:s=320x48:r=30:d=${SECONDS},format=gray,` +
    `geq=lum='if(lt(Y,24),16+219*mod(floor(N/pow(2,floor(X/32))),2),70)',format=yuv420p`;
  const audio = `aevalsrc=exprs='0.9*(2*(t-floor(t))-1)|-0.9+0.075*floor(t)':s=48000:c=stereo:d=${SECONDS}`;
  const plain = path.replace(/\.mov$/, "-plain.mov");
  const made = run(bin, [
    "-v", "error", "-y", "-f", "lavfi", "-i", video, "-f", "lavfi", "-i", audio,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "30", "-bf", "0", "-pix_fmt", "yuv420p",
    "-video_track_timescale", "600", "-c:a", "pcm_s24le", plain,
  ]);
  assert(made.status === 0, made.stderr);
  const shifted = run(bin, ["-v", "error", "-y", "-i", plain, "-map", "0", "-c", "copy", "-bsf:v", "setts=pts=PTS+10:dts=DTS+10", "-video_track_timescale", "600", path]);
  assert(shifted.status === 0, shifted.stderr);
}

async function main() {
  const bin = nativeBinary();
  if (!bin) {
    console.log("SKIP: no native ffmpeg (bun run fetch:ffmpeg --host)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-coarse-tb-"));
  try {
    const src = join(dir, "half-slot.mov");
    halfSlotClip(bin, src);
    const pictureEnd = await nativePictureEnd(bin, src, dir);
    assert(pictureEnd !== null, "the picture's end measured");
    const engines: Array<[string, Render]> = [["native", nativeRender(bin, dir)], ["wasm", await wasmRender(dir)]];
    // 2–3 s in order (reader 0), then a copy of it by a reader seeked to a time whose 1/600 offset rounds up, up, down.
    for (const start of [2.001, 2.003, 2.002]) {
      const keeps: HeldRange[] = [{ start: 2, end: 3 }, { start: 4, end: 5 }, { start, end: 3 }];
      const grid = frameGrid(keeps, rate, { duration: pictureEnd });
      const want = gridSourceFrames(grid);
      const edited = grid.segments.reduce((sum, g) => sum + g.timing.ticks / TICKS_PER_SECOND + (g.timing.beforeMs + g.timing.afterMs) / 1000, 0);
      for (const [engine, render] of engines) {
        const out = await render(src, {
          request: undefined,
          plan: (g, sources) => ({
            ...buildVideoExport(keeps, { withAudio: true, format: "mp4", frameRate: rate, duration: SECONDS, pictureEnd }, WASM_ENCODER_TUNING, null, g, sources),
            codecArgs: [...frameRateArgs(rate), "-c:v", "ffv1", "-c:a", "pcm_s16le"],
            ext: "mkv",
          }),
          ranges: keeps,
          editedDuration: edited,
        });
        assert(existsSync(out.file), `${engine}: rendered`);
        const shown = shownFrames(bin, out.file, 30).frames;
        // What the original section shows for each source slot, against what the copy shows for the same slot.
        const original = new Map<number, number>();
        const [s0, , s2] = grid.segments;
        for (let k = s0.frame; k < s0.frame + s0.frames; k++) original.set(want[k], shown[k]);
        let compared = 0;
        for (let k = s2.frame; k < s2.frame + s2.frames; k++) {
          const o = original.get(want[k]);
          if (o === undefined) continue;
          compared++;
          assert(o === shown[k], `${engine}, copy from ${start} s: slot ${want[k]} shows stripe ${shown[k]}, the original ${o}`);
        }
        assert(compared >= 25, `${engine}, copy from ${start} s: ${compared} slots compared`);
      }
      console.log(`copy from ${start} s (seek ${(start - 0.5).toFixed(3)} s = ${((start - 0.5) * 600).toFixed(1)} units): frame for frame as the original, both engines`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("ALL COARSE TIME BASE EXPORT TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
