/**
 * Media whose picture ends somewhere its duration doesn't say, each with
 * where it ends — lib/pictureEnd.ts's cases — and that measurement run by
 * each engine: the native binary through electron/ffmpegRunner.ts, the
 * ffmpeg.wasm core through the same scan the web app runs.
 */
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { probePictureEnd } from "../electron/ffmpegRunner";
import { measurePictureEnd } from "../lib/pictureEnd";
import { assert, loadWasmCore, run } from "./renderHarness";

/** A file, where its picture ends (seconds, null for none), and how close a reading must be (its timestamps' precision). */
export interface PictureEndCase {
  name: string;
  path: string;
  end: number | null;
  tolerance: number;
}

const SMALL = "testsrc2=s=64x48";
const X264 = ["-c:v", "libx264", "-preset", "veryfast", "-g", "30", "-pix_fmt", "yuv420p"];

/** Every case, written into `dir` with `bin` (the native ffmpeg). */
export function pictureEndCases(bin: string, dir: string): PictureEndCase[] {
  const make = (name: string, args: string[]) => {
    const made = run(bin, ["-v", "error", "-y", ...args]);
    assert(made.status === 0, `${name}: ${made.stderr}`);
  };
  const tone = (seconds: number) => ["-f", "lavfi", "-i", `sine=f=440:r=48000:d=${seconds}`];
  const at = (file: string) => join(dir, file);
  make("longer sound", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8.01), ...X264, "-c:a", "pcm_s16le", at("sound-longer.mov")]);
  make("NTSC", ["-f", "lavfi", "-i", `${SMALL}:r=30000/1001:d=9,trim=end_frame=239`, ...tone(8), ...X264, "-c:a", "pcm_s16le", at("ntsc.mov")]);
  // Frames 100–109 dropped, timestamps kept (a variable frame rate's gap); and the last ten dropped.
  make("gap", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8), "-vf", "select='not(between(n,100,109))'", "-fps_mode", "vfr", ...X264, "-c:a", "pcm_s16le", at("vfr-gap.mov")]);
  make("early end", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8), "-vf", "select='lt(n,230)'", "-fps_mode", "vfr", ...X264, "-c:a", "pcm_s16le", at("vfr-end.mov")]);
  // Stream-copied from 1.5 s: it starts on the keyframe at 1 s, the frames before 1.5 s an edit list leaves out.
  make("whole", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8), ...X264, "-c:a", "aac", at("whole.mp4")]);
  make("edit list", ["-ss", "1.5", "-i", at("whole.mp4"), "-c", "copy", at("edit-list.mp4")]);
  make("late picture", ["-itsoffset", "0.1", "-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8.1), "-map", "0:v", "-map", "1:a", "-fps_mode", "passthrough", ...X264, "-c:a", "aac", at("late.mp4")]);
  make("Matroska", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8.01), ...X264, "-c:a", "pcm_s16le", at("sound-longer.mkv")]);
  // VP8 and Opus, its pre-skip putting the container's start 7 ms early; and as a browser's MediaRecorder writes it, with no duration.
  make("WebM", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8.01), "-c:v", "libvpx", "-b:v", "200k", "-g", "30", "-c:a", "libopus", at("sound-longer.webm")]);
  make("live WebM", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(8.01), "-c:v", "libvpx", "-b:v", "200k", "-g", "30", "-c:a", "libopus", "-f", "webm", "-live", "1", at("live.webm")]);
  make("short picture", ["-f", "lavfi", "-i", `${SMALL}:r=30:d=8`, ...tone(30), ...X264, "-c:a", "aac", at("short-picture.mp4")]);
  make("sound only", [...tone(3), "-c:a", "pcm_s16le", at("sound.wav")]);
  const exact = 1e-6;
  return [
    { name: "240 frames under 8.01 s of sound", path: at("sound-longer.mov"), end: 8, tolerance: exact },
    { name: "NTSC: 239 frames under 8 s of sound", path: at("ntsc.mov"), end: (239 * 1001) / 30000, tolerance: exact },
    { name: "a variable rate's gap", path: at("vfr-gap.mov"), end: 8, tolerance: exact },
    { name: "a variable rate's frames stopping early", path: at("vfr-end.mov"), end: 230 / 30, tolerance: exact },
    { name: "an edit list", path: at("edit-list.mp4"), end: 6.5, tolerance: exact },
    { name: "a picture starting late", path: at("late.mp4"), end: 8.1, tolerance: exact },
    { name: "Matroska", path: at("sound-longer.mkv"), end: 8, tolerance: 0.002 },
    { name: "WebM", path: at("sound-longer.webm"), end: 8.007, tolerance: 0.002 },
    { name: "WebM without a duration", path: at("live.webm"), end: 8.007, tolerance: 0.002 },
    { name: "a picture stopping 22 s before its sound", path: at("short-picture.mp4"), end: 8, tolerance: exact },
    { name: "sound only", path: at("sound.wav"), end: null, tolerance: 0 },
  ];
}

/** Where `path`'s picture ends, as the desktop app reads it (native ffmpeg). */
export function nativePictureEnd(bin: string, path: string, dir: string): Promise<number | null> {
  return probePictureEnd(bin, path, join(dir, "picture-end.crc"));
}

/** Where `path`'s picture ends, as the web app reads it (the ffmpeg.wasm core: the scan lib/ffmpeg.ts runs). */
export async function wasmPictureEnd(path: string): Promise<number | null> {
  const core = await loadWasmCore();
  core.FS.writeFile("/input_video", readFileSync(path));
  const listing = "/picture_end.crc";
  return measurePictureEnd(
    async (args) => {
      try {
        if (core.exec(...args) !== 0) return null;
        return new TextDecoder().decode(core.FS.readFile(listing));
      } catch {
        return null;
      } finally {
        try {
          core.FS.unlink(listing);
        } catch {
          // Not written.
        }
      }
    },
    "/input_video",
    listing
  );
}
