/**
 * WebM export through the ffmpeg.wasm core the web app exports with: the
 * real core runs the plan lib/ffmpeg.ts builds (its WASM_ENCODER_TUNING) on a
 * cut, and the output has to decode as VP8 + Opus with the right frame
 * count, frame rate and duration.
 *
 * Regression: the wasm plan used libvpx-vp9, which crashes the pinned
 * @ffmpeg/core 0.12.10 ("RuntimeError: Out of bounds memory access"), so every
 * browser WebM export failed.
 *
 * Native ffmpeg only builds the source and reads the result back; the test
 * skips when it hasn't been fetched (`bun run fetch:ffmpeg --host`).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "../electron/ffmpegRunner";
import { buildVideoExport } from "../lib/exportArgs";
import { exportCoreKind, WASM_ENCODER_TUNING } from "../lib/ffmpeg";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

const root = join(import.meta.dirname, "..");
const FPS = 30;
/** Keep 0–1.5 s and 3–5 s of a 6 s source: 45 + 60 frames, 3.5 s. */
const KEEPS = [
  { start: 0, end: 1.5 },
  { start: 3, end: 5 },
];
const EDITED = 3.5;

/** A 640×360 / 30 fps test pattern with a stereo tone, 6 s long. */
function makeSource(bin: string, dir: string): string {
  const src = join(dir, "src.mp4");
  const out = spawnSync(bin, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=size=640x360:rate=${FPS}:duration=6`,
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=6",
    // Stereo, as most video is: the wasm core's libopus crashed on it at its
    // default complexity (WASM_ENCODER_TUNING keeps it below that).
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", src,
  ], { encoding: "utf8" });
  assert(out.status === 0, `source: ${out.stderr}`);
  return src;
}

/** The web export, minus the worker: one fresh core per render. */
async function wasmRender(src: string): Promise<Uint8Array> {
  eq(exportCoreKind(), "st", "export runs on the single-threaded core");
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js")) as (
    opts: object
  ) => Promise<{
    FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array };
    exec(...args: string[]): number;
  }>;
  const core = await createCore({
    wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
    locateFile: (p: string) => join(coreDir, p),
    print: () => {},
    printErr: () => {},
  });
  core.FS.writeFile("/input_video", readFileSync(src));
  // As the app runs it: the source rate (read while extracting audio) included.
  const plan = buildVideoExport(
    KEEPS,
    { withAudio: true, format: "webm", frameRate: { num: 30, den: 1 } },
    WASM_ENCODER_TUNING
  );
  eq([plan.ext, plan.mime], ["webm", "video/webm"], "WebM container");
  const code = core.exec(
    "-i", "/input_video", "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs,
    "-y", "/out.webm", ...(plan.extraOutputs ?? [])
  );
  eq(code, 0, "wasm WebM export exits 0");
  return core.FS.readFile("/out.webm");
}

/** What native ffmpeg reads back: stream lines, duration and decoded frame count. */
function inspect(bin: string, file: string) {
  const info = spawnSync(bin, ["-hide_banner", "-i", file], { encoding: "utf8" }).stderr;
  const video = info.split("\n").find((l) => / Video: /.test(l)) ?? "";
  const audio = info.split("\n").find((l) => / Audio: /.test(l)) ?? "";
  const [, h, m, s] = info.match(/Duration: (\d+):(\d+):([\d.]+)/) ?? [];
  const decode = spawnSync(bin, [
    "-hide_banner", "-v", "error", "-nostats", "-i", file,
    "-map", "0:v", "-f", "null", "-progress", "pipe:1", "-",
  ], { encoding: "utf8" });
  assert(decode.status === 0 && decode.stderr.trim() === "", `output decodes cleanly: ${decode.stderr}`);
  const frames = [...decode.stdout.matchAll(/^frame=(\d+)$/gm)].at(-1)?.[1];
  return {
    videoCodec: video.match(/Video: (\w+)/)?.[1],
    fps: Number(video.match(/([\d.]+) fps/)?.[1]),
    audioCodec: audio.match(/Audio: (\w+)/)?.[1],
    duration: Number(h) * 3600 + Number(m) * 60 + Number(s),
    frames: Number(frames),
  };
}

async function main() {
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!bin || !existsSync(bin)) {
    console.log("SKIP: no native ffmpeg (bun run fetch:ffmpeg --host) to make the source and read it back");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-webm-"));
  try {
    const out = join(dir, "out.webm");
    writeFileSync(out, await wasmRender(makeSource(bin, dir)));
    const got = inspect(bin, out);
    eq([got.videoCodec, got.audioCodec], ["vp8", "opus"], "VP8 video, Opus audio");
    eq(got.fps, FPS, "frame rate kept");
    eq(got.frames, Math.round(EDITED * FPS), "one frame per kept source frame");
    assert(Math.abs(got.duration - EDITED) < 0.05, `duration ${got.duration}s, expected ${EDITED}s`);
    console.log(`wasm WebM export: ${JSON.stringify(got)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("ALL WEBM EXPORT TESTS PASSED");
}

await main();
