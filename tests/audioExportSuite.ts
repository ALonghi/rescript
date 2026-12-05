/**
 * Audio tools through an export engine: the ffmpeg.wasm core the web app
 * renders with (driven the way lib/ffmpeg.ts drives it, in
 * tests/audio-export-wasm-test.ts) or the native binary through the
 * desktop's own electron/audioJob.ts (tests/audio-export-test.ts). One test
 * file per engine, so the two run side by side in `bun run check`. On quiet
 * speech with two passages turned further down, every export has to:
 * - land within 0.5 LU of the loudness target, with true peak ≤ -1 dBTP,
 *   also where the limiter has several dB of work to do (stereo and 5.1);
 * - keep each segment's length (micro-fades sit inside the cuts), so a
 *   processed export is exactly as long as a plain one, and video stays in
 *   step with audio;
 * - be silent where a word was muted;
 * - handle mono, stereo and 5.1 sources.
 *
 * Native ffmpeg also builds the sources and measures the results for both;
 * the tests skip when it hasn't been fetched (`bun run fetch:ffmpeg --host`).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary, nativeExportArgs, runFFmpeg } from "../electron/ffmpegRunner";
import { prepareNativeAudio } from "../electron/audioJob";
import { analyzeAudio, EXTRACTED_SAMPLE_RATE } from "../lib/audio/analysis";
import { composeGainCurve, levelingPoints, type GainCurve } from "../lib/audio/envelope";
import type { AudioGraph, AudioRequest } from "../lib/audio/exportGraph";
import { prepareAudioGraph } from "../lib/audio/exportJob";
import { levelingGains } from "../lib/audio/leveler";
import { encodeFloatWav } from "../lib/audio/wav";
import {
  buildAudioExport,
  buildVideoExport,
  type ExportPlan,
  type TimeRange,
} from "../lib/exportArgs";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const root = join(import.meta.dirname, "..");
const FIXTURE = join(root, "tests", "fixtures", "testaudio_44100_test01_20s.wav");
const KEEPS: TimeRange[] = [
  { start: 0, end: 5 },
  { start: 5.5, end: 12.25 },
  { start: 13, end: 23.9 },
];
const EDITED = 5 + 6.75 + 10.9;
/** Muted in original time; 18.75–19.75 s of the edit. */
const MUTE = { start: 20, end: 21 };
const MUTE_EDITED = { start: 18.75, end: 19.75 };
const TARGET = -16;

type Engine = {
  name: string;
  /** Prepare the audio graph and render `plan(graph)`; resolves the output file. */
  render(
    src: string,
    request: AudioRequest | undefined,
    plan: (g: AudioGraph) => ExportPlan,
    keeps?: TimeRange[]
  ): Promise<string>;
};

function run(bin: string, args: string[]) {
  const out = spawnSync(bin, ["-hide_banner", "-nostats", ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
  return out;
}

function makeSources(bin: string, dir: string) {
  const dips = join(dir, "dips.m4a");
  const dip = "volume=-14dB,volume=enable='between(t,6,10)':volume=-6dB,volume=enable='between(t,14,18)':volume=-10dB";
  let r = run(bin, ["-v", "error", "-y", "-i", FIXTURE, "-af", dip, "-ac", "2", "-c:a", "aac", "-b:a", "192k", dips]);
  assert(r.status === 0, r.stderr);
  const video = join(dir, "dips.mp4");
  r = run(bin, [
    "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=24", "-i", dips,
    // No -shortest: both streams are 24 s, and ffmpeg 6.0 (the Apple Silicon
    // build) cut the video 9 frames short with it, failing the sync check.
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "copy", video,
  ]);
  assert(r.status === 0, r.stderr);
  const six = join(dir, "six.mp4");
  r = run(bin, ["-v", "error", "-y", "-i", FIXTURE, "-ac", "6", "-c:a", "aac", six]);
  assert(r.status === 0, r.stderr);
  // 8 s cuts for the heavy-limiting cases, which run two oversampled passes.
  const short = (from: string, name: string) => {
    const out = join(dir, name);
    const cut = run(bin, ["-v", "error", "-y", "-i", from, "-t", "8", "-c", "copy", out]);
    assert(cut.status === 0, cut.stderr);
    return out;
  };
  return { dips, video, six, mono: FIXTURE, dipsShort: short(dips, "dips8.m4a"), sixShort: short(six, "six8.mp4") };
}

/** The leveled + muted curve the editor would compose for `src` (energy gate: no transcript here). */
function curveFor(bin: string, src: string): GainCurve {
  const raw = spawnSync(bin, ["-v", "error", "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], {
    maxBuffer: 1 << 30,
  }).stdout;
  const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const analysis = analyzeAudio(samples, EXTRACTED_SAMPLE_RATE);
  const gainsDb = levelingGains({ power: analysis.speechPower, hopS: analysis.hopS, speech: null, amount: 0.8 });
  assert(gainsDb, "leveling has speech");
  const curve = composeGainCurve({
    leveling: levelingPoints({ gainsDb, hopS: analysis.hopS }),
    regions: [{ id: 1, ...MUTE, gainDb: 0, muted: true }],
  });
  assert(curve, "a curve");
  return curve;
}

function loudness(bin: string, file: string): { lufs: number; peak: number } {
  const r = run(bin, ["-i", file, "-filter_complex", "[0:a]ebur128=peak=true:framelog=verbose", "-f", "null", "-"]);
  const lufs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(r.stderr.slice(r.stderr.lastIndexOf("Summary:")))?.[1]);
  const peak = Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(r.stderr.slice(r.stderr.lastIndexOf("Summary:")))?.[1]);
  return { lufs, peak };
}

/** Decoded audio length in seconds (sample count, not container metadata). */
function audioSeconds(bin: string, file: string): number {
  const raw = spawnSync(bin, ["-v", "error", "-i", file, "-map", "0:a", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"], {
    maxBuffer: 1 << 30,
  }).stdout;
  return raw.byteLength / 4 / 48000;
}

function videoFrames(bin: string, file: string): number {
  const r = run(bin, ["-v", "error", "-i", file, "-map", "0:v", "-f", "framecrc", "-"]);
  return r.stdout.split("\n").filter((l) => /^\d+,/.test(l)).length;
}

/** RMS of the edit's audio between `from` and `to`, in dBFS. */
function rmsDb(bin: string, file: string, from: number, to: number): number {
  const raw = spawnSync(bin, ["-v", "error", "-ss", String(from), "-to", String(to), "-i", file, "-ac", "1", "-f", "f32le", "-"], {
    maxBuffer: 1 << 30,
  }).stdout;
  const s = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  let sum = 0;
  for (const v of s) sum += v * v;
  return 10 * Math.log10(sum / Math.max(1, s.length) + 1e-20);
}

async function wasmEngine(dir: string): Promise<Engine> {
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  type Core = {
    FS: { writeFile(p: string, d: Uint8Array): void; readFile(p: string): Uint8Array };
    exec(...args: string[]): number;
    setLogger(fn: (e: { message: string }) => void): void;
  };
  const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js")) as (o: object) => Promise<Core>;
  let n = 0;
  return {
    name: "wasm",
    async render(src, request, planFor, keeps = KEEPS) {
      // One fresh core per render, as the app gets after a watchdog reset.
      const core = await createCore({
        wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
        locateFile: (p: string) => join(coreDir, p),
        print: () => {},
        printErr: () => {},
      });
      let lines: string[] = [];
      core.setLogger((e) => lines.push(e.message));
      const exec = (args: string[]) => {
        lines = [];
        return { code: core.exec(...args), log: lines.join("\n") };
      };
      core.FS.writeFile("/input_video", readFileSync(src));
      const { graph } = await prepareAudioGraph(
        request,
        keeps,
        {
          sourcePath: "/input_video",
          probeSource: async () => exec(["-i", "/input_video"]).log,
          writeEnvelope: async (samples, rate) => {
            core.FS.writeFile("/gain_envelope.wav", encodeFloatWav(samples, rate));
            return "/gain_envelope.wav";
          },
          measure: async (p) => {
            const r = exec(["-i", "/input_video", ...p.inputArgs, "-filter_complex", p.filter, ...p.streamArgs, ...p.codecArgs, "-"]);
            assert(r.code === 0, `wasm measure failed:\n${r.log.slice(-2000)}`);
            return r.log;
          },
        },
        { measureShare: 0.1, onProgress: () => {} }
      );
      const plan = planFor(graph);
      const out = `/output.${plan.ext}`;
      const r = exec(["-i", "/input_video", ...plan.inputArgs, "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs, "-y", out, ...(plan.extraOutputs ?? [])]);
      assert(r.code === 0, `wasm render failed:\n${r.log.slice(-3000)}`);
      const file = join(dir, `wasm-${++n}.${plan.ext}`);
      writeFileSync(file, core.FS.readFile(out));
      return file;
    },
  };
}

function nativeEngine(bin: string, dir: string): Engine {
  let n = 0;
  return {
    name: "native",
    async render(src, request, planFor, keeps = KEEPS) {
      const job = await prepareNativeAudio({
        bin,
        input: src,
        keepRanges: keeps,
        editedDuration: keeps.reduce((sum, r) => sum + r.end - r.start, 0),
        request,
        tempPath: (ext) => join(dir, `tmp-${++n}${ext}`),
        signal: new AbortController().signal,
        measureShare: 0.1,
        onProgress: () => {},
      });
      try {
        const plan = planFor(job.graph);
        const graphPath = join(dir, `graph-${++n}.txt`);
        writeFileSync(graphPath, plan.filter);
        const file = join(dir, `native-${n}.${plan.ext}`);
        const outcome = await runFFmpeg(bin, nativeExportArgs(src, graphPath, plan, file));
        assert(outcome.ok, `native render failed:\n${outcome.stderrTail.slice(-3000)}`);
        return file;
      } finally {
        await job.dispose();
      }
    },
  };
}

/** Runs every check through one engine; exits nonzero on the first that fails. */
export function runAudioExportSuite(which: "native" | "wasm") {
  void suite(which).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

async function suite(which: "native" | "wasm") {
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!bin || !existsSync(bin)) {
    console.log("SKIP audio export test: native ffmpeg not fetched (bun run fetch:ffmpeg --host)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-audio-export-"));
  try {
    const src = makeSources(bin, dir);
    const curve = curveFor(bin, src.dips);
    const duration = 24;
    const full: AudioRequest = { duration, curve, loudnessTarget: TARGET };
    const audioPlan = (g: AudioGraph) => buildAudioExport(KEEPS, { format: "m4a" }, g);

    {
      const engine = which === "native" ? nativeEngine(bin, dir) : await wasmEngine(dir);
      const label = (what: string) => `${engine.name}: ${what}`;

      // Audio export: on target, under the ceiling, as long as a plain export.
      const processed = await engine.render(src.dips, full, audioPlan);
      const plain = await engine.render(src.dips, undefined, audioPlan);
      const { lufs, peak } = loudness(bin, processed);
      assert(Math.abs(lufs - TARGET) <= 0.5, label(`integrated ${lufs} LUFS, target ${TARGET}`));
      assert(peak <= -1.0, label(`true peak ${peak} dBTP over the -1 dBTP ceiling`));
      const before = loudness(bin, plain).lufs;
      assert(before < -30, label(`the source is quiet (${before} LUFS)`));
      const [a, b] = [audioSeconds(bin, processed), audioSeconds(bin, plain)];
      assert(Math.abs(a - b) < 0.002, label(`processing changed the length: ${a} vs ${b} s`));
      assert(Math.abs(a - EDITED) < 0.05, label(`edit length ${a} s, expected ${EDITED}`));

      // The muted word is silent; the audio either side of it isn't.
      const mutedRms = rmsDb(bin, processed, MUTE_EDITED.start + 0.03, MUTE_EDITED.end - 0.03);
      const aroundRms = rmsDb(bin, processed, MUTE_EDITED.end + 0.2, MUTE_EDITED.end + 2);
      assert(mutedRms < -70, label(`muted range at ${mutedRms.toFixed(1)} dBFS`));
      assert(aroundRms > -40, label(`audio after the mute at ${aroundRms.toFixed(1)} dBFS`));

      // Video: on target, and audio and video stay in step.
      const video = await engine.render(src.video, full, (g) =>
        buildVideoExport(
          KEEPS,
          { withAudio: true, format: "mp4", frameRate: { num: 30, den: 1 } },
          engine.name === "wasm" ? WASM_ENCODER_TUNING : { x264Preset: "veryfast" },
          null,
          g
        )
      );
      const v = loudness(bin, video);
      assert(Math.abs(v.lufs - TARGET) <= 0.5 && v.peak <= -1.0, label(`video ${v.lufs} LUFS / ${v.peak} dBTP`));
      const frames = videoFrames(bin, video);
      const audioS = audioSeconds(bin, video);
      assert(Math.abs(frames / 30 - audioS) < 1.5 / 30, label(`video ${frames / 30} s vs audio ${audioS} s`));

      // Mono and 5.1 sources: a flat -6 dB curve lowers them by 6 dB, with
      // their channel layouts intact.
      const half: AudioRequest = { duration, curve: { times: [0], gains: [0.5] } };
      for (const layoutSrc of [src.mono, src.six]) {
        const out = await engine.render(layoutSrc, half, (g) => buildAudioExport(KEEPS, { format: "wav" }, g));
        const ref = await engine.render(layoutSrc, undefined, (g) => buildAudioExport(KEEPS, { format: "wav" }, g));
        const drop = loudness(bin, ref).lufs - loudness(bin, out).lufs;
        assert(Math.abs(drop - 6.02) < 0.3, label(`${layoutSrc}: -6 dB curve changed loudness by ${drop}`));
        const inDump = run(bin, ["-i", layoutSrc]).stderr;
        const outDump = run(bin, ["-i", out]).stderr;
        const layout = (dump: string) => /Audio: .*?, \d+ Hz, ([^,]+)/.exec(dump)?.[1];
        assert(layout(inDump) === layout(outDump), label(`layout ${layout(inDump)} became ${layout(outDump)}`));
      }
      // Hard limiting: a -14 target with a +12 dB selection (stereo), and a
      // surround source pushed 10 dB. The limiter does real work here; the
      // inter-sample peaks it used to let through reached -0.1 dBTP, and the
      // wasm core's alimiter made 5.1 louder than its input (+2.5 dBTP).
      const hardKeeps = [{ start: 0, end: 3 }, { start: 3.5, end: 7.9 }];
      const hard: Array<[string, AudioRequest]> = [
        [src.dipsShort, { duration: 8, curve: composeGainCurve({ leveling: null, regions: [{ id: 1, start: 1, end: 6, gainDb: 12, muted: false }] })!, loudnessTarget: -14 }],
        [src.sixShort, { duration: 8, loudnessTarget: -14 }],
      ];
      for (const [hardSrc, request] of hard) {
        const out = await engine.render(hardSrc, request, (g) => buildAudioExport(hardKeeps, { format: "m4a" }, g), hardKeeps);
        const h = loudness(bin, out);
        assert(Math.abs(h.lufs + 14) <= 0.5, label(`${hardSrc}: ${h.lufs} LUFS through heavy limiting, target -14`));
        assert(h.peak <= -1.0, label(`${hardSrc}: true peak ${h.peak} dBTP through heavy limiting`));
      }
      console.log(`${engine.name}: ${lufs} LUFS (from ${before}), true peak ${peak} dBTP, muted ${mutedRms.toFixed(0)} dBFS`);
    }
    console.log(`ALL ${which.toUpperCase()} AUDIO EXPORT TESTS PASSED`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
