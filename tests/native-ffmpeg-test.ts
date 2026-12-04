/**
 * The desktop app's native media engine, end to end against the same static
 * ffmpeg it bundles (scripts/fetch-ffmpeg.mjs --host): every export preset
 * through the exact argv electron/media.ts runs, audio extraction, progress,
 * cancellation, and the "binary can't run here" classification that sends the
 * renderer back to ffmpeg.wasm.
 *
 * Skips the rendering half when the binary hasn't been fetched, so the tests still
 * pass without network; CI fetches it first.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildAudioExport,
  buildVideoExport,
  extractAudioArgs,
  parseVideoFrameRate,
  VIDEOTOOLBOX_QUALITY,
  type ExportPlan,
  type FrameRate,
} from "../lib/exportArgs";
import {
  nativeExportArgs,
  parseVideoStream,
  probeFFmpeg,
  probeHardwareEncoder,
  probeVideoStream,
  REQUIRED_ENCODERS,
  REQUIRED_FILTERS,
  resolveBinary,
  resolveCaptionFontsDir,
  runAttempts,
  runFFmpeg,
  wantsHardwareDecode,
} from "../electron/ffmpegRunner";
import { runRenderJob } from "../electron/exportRender";
import { CAPTION_PRESETS } from "../lib/captionStyle";
import * as fetchScript from "../scripts/fetch-ffmpeg.mjs";
import { renderRatio, type ProgressReport } from "../lib/ffmpegProgress";
import { frameGrid } from "../lib/frameGrid";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

const root = join(import.meta.dirname, "..");

/** Duration of a media file, as ffmpeg itself reads it back. */
function probeDuration(bin: string, file: string): number {
  const out = spawnSync(bin, ["-hide_banner", "-i", file, "-f", "null", "-"], {
    encoding: "utf8",
  });
  const matches = [...out.stderr.matchAll(/time=(\d+):(\d+):(\d+\.\d+)/g)];
  const last = matches.at(-1);
  assert(last, `could not read back ${file}:\n${out.stderr.slice(-2000)}`);
  return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
}

/**
 * Video frame timestamps in seconds (one packet each; no decode) and the rate
 * ffmpeg reads for `file`.
 */
function videoFrames(bin: string, file: string): { times: number[]; rate: FrameRate | null } {
  const out = spawnSync(
    bin,
    ["-hide_banner", "-i", file, "-map", "0:v", "-c", "copy", "-f", "framecrc", "-"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  );
  assert(out.status === 0, `could not count frames of ${file}:\n${out.stderr.slice(-2000)}`);
  const tb = /^#tb 0: (\d+)\/(\d+)$/m.exec(out.stdout);
  assert(tb, `no time base for ${file}`);
  const times = out.stdout
    .split("\n")
    .filter((l) => /^\s*0,/.test(l))
    .map((l) => (Number(l.split(",")[2]) * Number(tb[1])) / Number(tb[2]))
    .sort((a, b) => a - b);
  const rate = out.stderr.split(/\r?\n/).map(parseVideoFrameRate).find(Boolean) ?? null;
  return { times, rate };
}

function staticChecks() {
  // The build script and the runtime probe must agree on what a usable build has.
  const script = fetchScript as {
    REQUIRED_ENCODERS: string[];
    REQUIRED_FILTERS: string[];
    TARGETS: Record<string, string>;
    ASSETS: Record<string, unknown>;
  };
  assert(
    JSON.stringify(script.REQUIRED_ENCODERS) === JSON.stringify(REQUIRED_ENCODERS),
    "fetch-ffmpeg and ffmpegRunner require the same encoders"
  );
  assert(
    JSON.stringify(script.REQUIRED_FILTERS) === JSON.stringify(REQUIRED_FILTERS),
    "fetch-ffmpeg and ffmpegRunner require the same filters"
  );

  // Every os/arch electron-builder targets needs a binary, or that installer
  // would ship without one (after-pack.cjs fails the build; this fails sooner).
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const wanted: string[] = [];
  for (const os of ["mac", "win", "linux"]) {
    for (const target of pkg.build[os].target) {
      const arches: string[] = typeof target === "string" ? ["x64"] : target.arch ?? ["x64"];
      for (const arch of arches) wanted.push(`${os}-${arch}`);
    }
  }
  for (const target of new Set(wanted)) {
    const asset = script.TARGETS[target];
    assert(asset, `no ffmpeg target for ${target}`);
    assert(script.ASSETS[asset], `no pinned digests for ${asset}`);
  }

  // Binary resolution.
  const base = { resourcesPath: "/res", repoRoot: "/repo", env: {} };
  assert(
    resolveBinary({ ...base, packaged: true, platform: "darwin", arch: "arm64" }) ===
      join("/res", "ffmpeg", "ffmpeg"),
    "packaged builds use resources/ffmpeg"
  );
  assert(
    resolveBinary({ ...base, packaged: true, platform: "win32", arch: "x64" }) ===
      join("/res", "ffmpeg", "ffmpeg.exe"),
    "Windows binary has .exe"
  );
  assert(
    resolveBinary({ ...base, packaged: false, platform: "darwin", arch: "x64" }) ===
      join("/repo", "build", "ffmpeg", "mac-x64", "ffmpeg"),
    "dev builds use build/ffmpeg/<os>-<arch>"
  );
  assert(
    resolveBinary({ ...base, packaged: true, env: { RESCRIPT_MEDIA_ENGINE: "wasm" } }) === null,
    "RESCRIPT_MEDIA_ENGINE=wasm disables native"
  );
  assert(
    resolveBinary({ ...base, packaged: true, env: { RESCRIPT_FFMPEG_PATH: "/x/ffmpeg" } }) ===
      "/x/ffmpeg",
    "RESCRIPT_FFMPEG_PATH overrides"
  );

  // Input dumps as the bundled builds print them.
  const streams: Array<[string, ReturnType<typeof parseVideoStream>]> = [
    [
      "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 16050 kb/s, 30 fps",
      { codec: "h264", pixFmt: "yuv420p", width: 1920, height: 1080 },
    ],
    [
      // iPhone HDR: commas and slashes inside the colour info.
      "  Stream #0:0[0x1](und): Video: hevc (Main 10) (hvc1 / 0x31637668), yuv420p10le(tv, bt2020nc/bt2020/arib-std-b67), 3840x2160, 46000 kb/s, 29.97 fps",
      { codec: "hevc", pixFmt: "yuv420p10le", width: 3840, height: 2160 },
    ],
    [
      "  Stream #0:0: Video: prores (HQ) (apch / 0x68637061), yuv422p10le(tv, bt709, progressive), 1920x1080, 176000 kb/s",
      { codec: "prores", pixFmt: "yuv422p10le", width: 1920, height: 1080 },
    ],
    [
      "  Stream #0:0: Video: vp9 (Profile 0), yuv420p(tv, bt709), 1280x720, SAR 1:1 DAR 16:9, 30 fps",
      { codec: "vp9", pixFmt: "yuv420p", width: 1280, height: 720 },
    ],
    [
      // Cover art on an audio file is not a video to decode.
      "  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x600 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)",
      null,
    ],
    ["  Stream #0:0: Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp", null],
  ];
  for (const [line, expected] of streams) {
    const got = parseVideoStream(`Input #0, mov,mp4, from 'x.mp4':\n${line}`);
    assert(
      JSON.stringify(got) === JSON.stringify(expected),
      `parseVideoStream(${line.trim().slice(0, 40)}…) = ${JSON.stringify(got)}`
    );
  }

  // Hardware decode only where it was measured to win: HEVC / ProRes / AV1 on a Mac.
  const info = (codec: string) => ({ codec, pixFmt: "yuv420p", width: 3840, height: 2160 });
  assert(wantsHardwareDecode(info("hevc"), "darwin"), "HEVC decodes on the GPU");
  assert(wantsHardwareDecode(info("prores"), "darwin"), "ProRes decodes on the GPU");
  assert(!wantsHardwareDecode(info("h264"), "darwin"), "H.264 stays in software (faster)");
  assert(!wantsHardwareDecode(info("hevc"), "win32"), "no hardware decode off macOS");
  assert(!wantsHardwareDecode(null, "darwin"), "no video stream, no hardware decode");
  assert(
    nativeExportArgs("in.mov", "g.txt", buildVideoExport([{ start: 0, end: 1 }]), "o.mp4", {
      hardwareDecode: true,
    }).slice(0, 4).join(" ") === "-hwaccel videotoolbox -i in.mov",
    "hardware decode is an input option"
  );
}

async function render(
  bin: string,
  dir: string,
  input: string,
  plan: ExportPlan,
  name: string
): Promise<{ out: string; progress: ProgressReport[] }> {
  const graph = join(dir, `${name}.txt`);
  writeFileSync(graph, plan.filter);
  const out = join(dir, `${name}.${plan.ext}`);
  const progress: ProgressReport[] = [];
  const outcome = await runFFmpeg(bin, nativeExportArgs(input, graph, plan, out), {
    onProgress: (r) => progress.push(r),
  });
  assert(outcome.ok, `${name} failed: ${outcome.ok ? "" : outcome.detail}\n${outcome.stderrTail.slice(-2000)}`);
  assert(statSync(out).size > 0, `${name} wrote output`);
  return { out, progress };
}

async function main() {
  staticChecks();

  // A missing binary is "unavailable" (fall back), never a job failure.
  {
    const missing = await runFFmpeg(join(tmpdir(), "no-such-ffmpeg"), ["-version"]);
    assert(!missing.ok && missing.code === "unavailable", "missing binary is unavailable");
    const probe = await probeFFmpeg(join(tmpdir(), "no-such-ffmpeg"));
    assert(!probe.ok, "probe fails for a missing binary");
  }

  const bin = resolveBinary({
    packaged: false,
    resourcesPath: "",
    repoRoot: root,
    env: {},
  });
  if (!bin || !existsSync(bin)) {
    console.log(
      "SKIPPED native render tests (run `bun run fetch:ffmpeg --host` to enable)"
    );
    console.log("ALL NATIVE FFMPEG TESTS PASSED");
    return;
  }

  const probe = await probeFFmpeg(bin);
  assert(probe.ok, `bundled ffmpeg passes the probe: ${probe.ok ? "" : probe.detail}`);

  const dir = mkdtempSync(join(tmpdir(), "rescript-native-test-"));
  try {
    // 6s source: 320x240 test pattern + 440 Hz tone, with spaces in the path
    // (the user's media lives wherever they keep it).
    const input = join(dir, "source clip.mp4");
    const made = spawnSync(bin, [
      "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-shortest", "-y", input,
    ]);
    assert(made.status === 0, `fixture: ${made.stderr}`);
    const silent = join(dir, "silent.mp4");
    spawnSync(bin, [
      "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=3",
      "-c:v", "libx264", "-preset", "ultrafast", "-y", silent,
    ]);

    const ranges = [
      { start: 0, end: 1 },
      { start: 2, end: 3.5 },
      { start: 4.25, end: 6 },
    ];
    const kept = 1 + 1.5 + 1.75;

    const cases: Array<[string, ExportPlan]> = [
      ["mp4-original", buildVideoExport(ranges, {}, { x264Preset: "veryfast" })],
      ["mp4-720", buildVideoExport(ranges, { resolution: "720" }, { x264Preset: "veryfast" })],
      ["webm", buildVideoExport(ranges, { format: "webm" })],
      ["m4a", buildAudioExport(ranges, { format: "m4a" })],
      ["mp3", buildAudioExport(ranges, { format: "mp3" })],
      ["wav", buildAudioExport(ranges, { format: "wav" })],
    ];
    for (const [name, plan] of cases) {
      const { out, progress } = await render(bin, dir, input, plan, name);
      const duration = probeDuration(bin, out);
      assert(
        Math.abs(duration - kept) < 0.15,
        `${name}: expected ~${kept}s, got ${duration}s`
      );
      assert(progress.length > 0, `${name}: reported progress`);
      assert(progress.every((r) => r.seconds === null || r.seconds >= 0), `${name}: progress is never negative`);
      // A video export counts its frames, never past the grid's; an audio one its time. Either only moves on.
      if (plan.frames !== undefined) {
        assert(progress.every((r) => r.frame !== null && r.frame <= plan.frames!), `${name}: frames counted, never past the grid's ${plan.frames}`);
      }
      const ratios = progress.map((r) => renderRatio(r, plan.frames, kept)).filter((r) => r !== null);
      assert(ratios.length > 0 && ratios.every((r, i) => i === 0 || r >= ratios[i - 1]), `${name}: progress only moves on (${ratios})`);
    }

    // A silent source renders without its (missing) audio track.
    {
      const plan = buildVideoExport([{ start: 0.5, end: 2.5 }], { withAudio: false });
      const { out } = await render(bin, dir, silent, plan, "silent-out");
      assert(Math.abs(probeDuration(bin, out) - 2) < 0.15, "silent export duration");
    }

    // The whole render job (electron/exportRender.ts) when its plan can't be made: on a Mac it asks the
    // source's probe first, which throws here. The job resolves a failure the renderer tells apart (a throw
    // would cross the IPC as "Error invoking remote method"), and nothing it laid out before is left: the
    // caption directory, the audio's files, the chapters.
    {
      const tmp = join(dir, "failing-job");
      mkdirSync(tmp);
      let made = 0;
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const hardware = process.env.RESCRIPT_MEDIA_HW;
      Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
      delete process.env.RESCRIPT_MEDIA_HW;
      let result: Awaited<ReturnType<typeof runRenderJob>>;
      try {
        result = await runRenderJob({
          bin,
          input,
          request: {
            kind: "video",
            keepRanges: ranges,
            editedDuration: kept,
            options: { withAudio: true, format: "mp4", resolution: "original", frameRate: null, duration: 6, pictureEnd: null },
            captions: {
              style: CAPTION_PRESETS.classic,
              track: { frame: { width: 320, height: 240 }, cues: [{ start: 0.2, end: 0.9, lines: [[{ text: "Hello", start: 0.2 }]] }] },
            },
            audio: { duration: 6, loudnessTarget: -16 },
            chapters: [{ start: 0, title: "One" }, { start: 1, title: "Two" }],
          },
          captionFontsDir: resolveCaptionFontsDir({ packaged: false, resourcesPath: "", repoRoot: root }),
          tempPath: (ext) => join(tmp, `${made++}${ext}`),
          signal: new AbortController().signal,
          probeVideo: async () => {
            throw new Error("probe broke");
          },
          onProgress: () => {},
        });
      } finally {
        Object.defineProperty(process, "platform", platform);
        if (hardware !== undefined) process.env.RESCRIPT_MEDIA_HW = hardware;
      }
      eq(result.ok ? "rendered" : { code: result.code, detail: result.detail }, { code: "failed", detail: "probe broke" }, "a plan that can't be made: a failure, not a throw");
      assert(made >= 3, `the job laid out its captions, audio and chapters first (${made} temp paths)`);
      eq(readdirSync(tmp), [], "nothing left of the failed job");
    }

    // Many cuts: a graph far past what would fit on a Windows command line.
    {
      const many = Array.from({ length: 300 }, (_, i) => ({
        start: i * 0.02,
        end: i * 0.02 + 0.012,
      }));
      const plan = buildVideoExport(many, {}, { x264Preset: "veryfast" });
      assert(plan.filter.length > 32_768, "graph is past Windows' command-line limit");
      await render(bin, dir, input, plan, "many-cuts");
    }

    // Frame rate: a cut export keeps the source's rate, a frame for every frame of
    // the grid (lib/frameGrid.ts). setpts clears the rate in ffmpeg 6.1+, and
    // without frameRate the encoder fell back to 25 fps, dropping every sixth
    // frame of a 30 fps source.
    {
      const source = (name: string, video: string, extra: string[] = []) => {
        const file = join(dir, `${name}.mp4`);
        const made = spawnSync(bin, [
          "-hide_banner", "-loglevel", "error",
          "-f", "lavfi", "-i", video,
          "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
          ...extra,
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-shortest", "-y", file,
        ]);
        assert(made.status === 0, `${name} fixture: ${made.stderr}`);
        return file;
      };

      const cfr: Array<[string, string, FrameRate, string]> = [
        ["30fps", "testsrc=size=320x240:rate=30:duration=6", { num: 30, den: 1 }, "mp4"],
        ["30fps-webm", "testsrc=size=320x240:rate=30:duration=6", { num: 30, den: 1 }, "webm"],
        ["ntsc", "testsrc=size=320x240:rate=30000/1001:duration=6", { num: 30000, den: 1001 }, "mp4"],
      ];
      for (const [name, video, expected, format] of cfr) {
        const src = source(name, video);
        const { times, rate: read } = videoFrames(bin, src);
        eq(read, expected, `${name}: source rate as extraction reads it`);
        const plan = buildVideoExport(ranges, { frameRate: read, format: format as "mp4" | "webm" }, { x264Preset: "veryfast" });
        const { out } = await render(bin, dir, src, plan, `${name}-cut`);
        const got = videoFrames(bin, out);
        eq(got.rate, expected, `${name}: export keeps the source frame rate`);
        // The kept 4.25 s, to the frame: 128 at 30 fps (127.5 rounded up), 127 at 29.97.
        const want = frameGrid(ranges, expected, { duration: 6 }).frames;
        assert(times.length === 180 || times.length === 179, `${name}: the source's frames (${times.length})`);
        assert(got.times.length === want, `${name}: expected ${want} frames, got ${got.times.length}`);
        assert(Math.abs(probeDuration(bin, out) - kept) < 0.05, `${name}: duration unchanged`);
      }

      // Variable frame rate (a phone dipping under load): every fourth frame
      // missing from 2–4 s. It reads as its nominal 30 (tbr), and comes out
      // constant at that rate, gaps filled, instead of resampled to 25.
      const vfr = source(
        "vfr",
        "testsrc=size=320x240:rate=30:duration=6,select='not(between(t,2,4)*eq(mod(n,4),0))'",
        ["-fps_mode", "vfr"]
      );
      const vfrRate = videoFrames(bin, vfr).rate;
      eq(vfrRate, { num: 30, den: 1 }, "VFR source reads as its nominal rate");
      {
        const plan = buildVideoExport(ranges, { frameRate: vfrRate }, { x264Preset: "veryfast" });
        const got = videoFrames(bin, (await render(bin, dir, vfr, plan, "vfr-cut")).out);
        eq(got.rate, { num: 30, den: 1 }, "VFR export is constant at the nominal rate");
        const frames = got.times.length;
        assert(Math.abs(frames - kept * 30) <= ranges.length, `VFR export: ~${kept * 30} frames, got ${frames}`);
      }

      // Unknown rate: the grid at 30 fps, on every version (ffmpeg's own choice was
      // 25 fps from 6.1, where `setpts` clears the rate, and the source's 30 on 6.0).
      {
        const plan = buildVideoExport(ranges, { frameRate: null }, { x264Preset: "veryfast" });
        const src = join(dir, "30fps.mp4");
        const got = videoFrames(bin, (await render(bin, dir, src, plan, "unknown-rate")).out);
        eq(got.rate, { num: 30, den: 1 }, "an unknown rate: 30 fps");
        eq(got.times.length, frameGrid(ranges, { num: 30, den: 1 }, { duration: 6 }).frames, "a frame for every frame of the 30 fps grid");
      }
    }

    // Extraction: 16 kHz mono f32 — 6s is 96000 samples.
    {
      const pcm = join(dir, "audio.f32");
      let rate: FrameRate | null = null;
      const outcome = await runFFmpeg(bin, extractAudioArgs(input, pcm), {
        onStderrLine: (line) => {
          rate ??= parseVideoFrameRate(line);
        },
      });
      assert(outcome.ok, "extraction succeeds");
      assert(JSON.stringify(rate) === '{"num":25,"den":1}', `frame rate read while extracting, got ${JSON.stringify(rate)}`);
      const samples = statSync(pcm).size / 4;
      assert(Math.abs(samples - 96_000) < 1_600, `extracted ~96000 samples, got ${samples}`);
    }

    // No audio track: a job failure (no-audio upstream), not "unavailable".
    {
      let rate: FrameRate | null = null;
      const outcome = await runFFmpeg(bin, extractAudioArgs(silent, join(dir, "none.f32")), {
        onStderrLine: (line) => {
          rate ??= parseVideoFrameRate(line);
        },
      });
      assert(!outcome.ok && outcome.code === "failed", "silent extraction fails as a job");
      assert(JSON.stringify(rate) === '{"num":25,"den":1}', "a silent video still reports its frame rate");
    }

    // A corrupt input is a job failure too — falling back wouldn't help.
    {
      const junk = join(dir, "junk.mp4");
      writeFileSync(junk, "not a video");
      const outcome = await runFFmpeg(bin, extractAudioArgs(junk, join(dir, "junk.f32")));
      assert(!outcome.ok && outcome.code === "failed", "corrupt input is failed");
      assert(outcome.stderrTail.length > 0, "stderr is kept for the report");
    }

    // Fallback: a failing first attempt hands over to the next, which
    // renders the same plan into the same output path.
    {
      const plan = buildAudioExport(ranges, { format: "wav" });
      const graph = join(dir, "fallback.txt");
      writeFileSync(graph, plan.filter);
      const out = join(dir, "fallback.wav");
      const good = nativeExportArgs(input, graph, plan, out);
      const broken = good.map((arg) => (arg === "pcm_s16le" ? "no_such_encoder" : arg));
      let retries = 0;
      const result = await runAttempts(
        bin,
        [
          { label: "broken", args: broken },
          { label: "software", args: good },
        ],
        { beforeRetry: () => void retries++ }
      );
      assert(result.outcome.ok && result.used === 1, "falls back to the working attempt");
      assert(retries === 1, "beforeRetry runs between attempts");
      assert(
        result.fallbacks.length === 1 && result.fallbacks[0].startsWith("broken:"),
        "the abandoned attempt is reported"
      );
      assert(Math.abs(probeDuration(bin, out) - kept) < 0.15, "fallback output is the full edit");

      // ...but a cancelled run is not retried.
      const controller = new AbortController();
      controller.abort();
      const cancelled = await runAttempts(
        bin,
        [
          { label: "first", args: good },
          { label: "second", args: good },
        ],
        { signal: controller.signal }
      );
      assert(
        !cancelled.outcome.ok && cancelled.outcome.code === "cancelled" && cancelled.used === 0,
        "cancellation ends the attempts"
      );
    }

    // Short-side scaling: a vertical 1080×1920 video at 720p is 720×1280,
    // not 404×720 (what a height cap would make of it).
    {
      const tall = join(dir, "tall.mp4");
      spawnSync(bin, [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=size=1080x1920:rate=25:duration=1",
        "-f", "lavfi", "-i", "sine=duration=1",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-shortest", "-y", tall,
      ]);
      const plan = buildVideoExport([{ start: 0, end: 1 }], { resolution: "720" }, { x264Preset: "veryfast" });
      const { out } = await render(bin, dir, tall, plan, "tall-720");
      const stream = await probeVideoStream(bin, out);
      assert(
        stream?.width === 720 && stream.height === 1280,
        `vertical 720p export is 720x1280, got ${stream?.width}x${stream?.height}`
      );
    }

    // macOS: VideoToolbox decode + encode on an HEVC 10-bit source, the iPhone
    // case it exists for. Intel Macs without constant-quality VideoToolbox
    // skip it (they use libx264).
    if (process.platform === "darwin" && (await probeHardwareEncoder(bin, VIDEOTOOLBOX_QUALITY))) {
      const hevc = join(dir, "iphone.mov");
      const made = spawnSync(bin, [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=6,format=p010le",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
        "-c:v", "hevc_videotoolbox", "-profile:v", "main10", "-tag:v", "hvc1", "-b:v", "4M",
        "-c:a", "aac", "-shortest", "-y", hevc,
      ]);
      assert(made.status === 0, `HEVC fixture: ${made.stderr}`);
      const source = await probeVideoStream(bin, hevc);
      assert(source?.codec === "hevc" && wantsHardwareDecode(source), "HEVC source is detected");

      const plan = buildVideoExport(ranges, { resolution: "720" }, { h264Encoder: "h264_videotoolbox" });
      const graph = join(dir, "vt.txt");
      writeFileSync(graph, plan.filter);
      const out = join(dir, "vt.mp4");
      const progress: ProgressReport[] = [];
      const outcome = await runFFmpeg(
        bin,
        nativeExportArgs(hevc, graph, plan, out, { hardwareDecode: true }),
        { onProgress: (r) => progress.push(r) }
      );
      assert(outcome.ok, `VideoToolbox export: ${outcome.ok ? "" : outcome.stderrTail.slice(-1500)}`);
      const result = await probeVideoStream(bin, out);
      assert(
        result?.codec === "h264" && result.pixFmt === "yuv420p",
        `VideoToolbox export is 8-bit H.264, got ${JSON.stringify(result)}`
      );
      assert(Math.abs(probeDuration(bin, out) - kept) < 0.15, "VideoToolbox export duration");
      assert(progress.length > 0, "VideoToolbox export reports progress");
    } else {
      console.log("SKIPPED VideoToolbox render (not an Apple Silicon Mac)");
    }

    // Cancellation kills the encode promptly.
    {
      const controller = new AbortController();
      const plan = buildVideoExport([{ start: 0, end: 3600 }], {
        format: "webm",
        withAudio: false,
      });
      const graph = join(dir, "cancel.txt");
      writeFileSync(graph, plan.filter);
      const looped = [
        "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=3600",
      ];
      const started = Date.now();
      const pending = runFFmpeg(
        bin,
        [...looped, ...nativeExportArgs(input, graph, plan, join(dir, "cancel.webm")).slice(2)],
        { signal: controller.signal }
      );
      setTimeout(() => controller.abort(), 300);
      const outcome = await pending;
      assert(!outcome.ok && outcome.code === "cancelled", "aborted run reports cancelled");
      assert(Date.now() - started < 5000, "cancellation is prompt");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log("ALL NATIVE FFMPEG TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
