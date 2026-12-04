/**
 * Real export renders for tests, through both engines exactly as the app
 * drives them: the ffmpeg.wasm core the web app uses (lib/ffmpeg.ts's way:
 * input and envelopes in its in-memory filesystem, the measuring pass, then
 * the render) and the native binary through the desktop's own
 * electron/audioJob.ts. Plus what the tests read back out of a render:
 * decoded audio and its level, frame hashes, and how much memory the render
 * took at its peak (native: resident set; wasm: the heap it grew to).
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { nativeExportArgs, resolveBinary } from "../electron/ffmpegRunner";
import { prepareNativeAudio } from "../electron/audioJob";
import type { AudioGraph, AudioRequest } from "../lib/audio/exportGraph";
import { prepareAudioGraph } from "../lib/audio/exportJob";
import { encodeFloatWav } from "../lib/audio/wav";
import type { ExportPlan, ExportSources, HeldRange } from "../lib/exportArgs";

export function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export const root = join(import.meta.dirname, "..");
export const SPEECH_FIXTURE = join(root, "tests", "fixtures", "testaudio_44100_test01_20s.wav");

/** The native binary, or null when it hasn't been fetched (`bun run fetch:ffmpeg --host`). */
export function nativeBinary(): string | null {
  return resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
}

export function run(bin: string, args: string[]) {
  return spawnSync(bin, ["-hide_banner", "-nostats", ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
}

/** A stream of `file` decoded: audio as mono 48 kHz floats, video as `framemd5` lines. */
export function decoded(bin: string, file: string, stream: "a" | "v", from = 0, to = 1e9): Buffer {
  const args = ["-v", "error", "-i", file, "-ss", String(from), "-to", String(to), "-map", `0:${stream}`];
  const tail = stream === "a" ? ["-ac", "1", "-ar", "48000", "-f", "f32le", "-"] : ["-f", "framemd5", "-"];
  return spawnSync(bin, [...args, ...tail], { maxBuffer: 1 << 30 }).stdout as Buffer;
}

/** Mono 48 kHz samples of `file` between `from` and `to` seconds. */
export function samples(bin: string, file: string, from = 0, to = 1e9): Float32Array {
  const raw = decoded(bin, file, "a", from, to);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

/** `length` seconds of `file` decoded the way an export reader reads it: input-seeked to `seek`, trimmed from `offset`. */
export function seekedSamples(bin: string, file: string, seek: number, offset: number, length: number): Float32Array {
  const filter = `atrim=start=${offset}:end=${offset + length},asetpts=PTS-STARTPTS`;
  const args = ["-v", "error", "-ss", String(seek), "-i", file, "-af", filter, "-ac", "1", "-ar", "48000", "-f", "f32le", "-"];
  const raw = spawnSync(bin, args, { maxBuffer: 1 << 30 }).stdout as Buffer;
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

export function audioSeconds(bin: string, file: string): number {
  return decoded(bin, file, "a").byteLength / 4 / 48000;
}

export function rmsDb(bin: string, file: string, from: number, to: number): number {
  const s = samples(bin, file, from, to);
  let sum = 0;
  for (const v of s) sum += v * v;
  return 10 * Math.log10(sum / Math.max(1, s.length) + 1e-20);
}

/** Every decoded frame's hash, in order. */
export function frameHashes(bin: string, file: string): string[] {
  return decoded(bin, file, "v")
    .toString("utf8")
    .split("\n")
    .filter((l) => /^\d+,/.test(l))
    .map((l) => l.split(",").pop()!.trim());
}

/** Video frames and how many in a row repeat the frame before (lossless: decoded frames compared by hash). */
export function frames(bin: string, file: string): { count: number; longestHold: number } {
  const hashes = frameHashes(bin, file);
  let longest = 0;
  let held = 0;
  hashes.forEach((h, i) => {
    held = i > 0 && h === hashes[i - 1] ? held + 1 : 0;
    longest = Math.max(longest, held);
  });
  return { count: hashes.length, longestHold: longest };
}

/** Builds the plan to render from the audio graph the engine prepared and where its inputs are. */
export type PlanFor = (graph: AudioGraph, sources: ExportSources) => ExportPlan;

export interface RenderJob {
  request: AudioRequest | undefined;
  plan: PlanFor;
  ranges: HeldRange[];
  editedDuration: number;
  /** FFMETADATA chapters to put next to the source (passed to `plan` as `chaptersPath`). */
  chapters?: string;
  /**
   * The core's log lines and progress events (microseconds) during the
   * render itself, as lib/ffmpeg.ts gets them (wasm only).
   */
  watch?: { log: (message: string) => void; progress: (time: number) => void };
}

/** Render `job` from `src`; resolves the output file, and the render's peak memory in bytes. */
export type Render = (src: string, job: RenderJob) => Promise<{ file: string; peakBytes: number }>;

/** The ffmpeg.wasm core the web app runs (its single-threaded build), as Emscripten exposes it. */
export interface WasmCore {
  FS: { writeFile(p: string, d: Uint8Array): void; readFile(p: string): Uint8Array; unlink(p: string): void };
  exec(...args: string[]): number;
  setLogger(fn: (e: { message: string }) => void): void;
  /** Its progress events: `time` is the output time in microseconds, as lib/ffmpeg.ts gets them. */
  setProgress(fn: (e: { progress: number; time: number }) => void): void;
  HEAPU8: Uint8Array;
}

/** A fresh instance of the ffmpeg.wasm core, its log going to `setLogger`'s. */
export async function loadWasmCore(): Promise<WasmCore> {
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js")) as (o: object) => Promise<WasmCore>;
  return createCore({
    wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
    locateFile: (p: string) => join(coreDir, p),
    print: () => {},
    printErr: () => {},
  });
}

/** Renders through the ffmpeg.wasm core, a fresh instance each time (so its heap is the render's own). */
export async function wasmRender(dir: string): Promise<Render> {
  let n = 0;
  return async (src, job) => {
    const core = await loadWasmCore();
    let lines: string[] = [];
    let watching = false;
    core.setLogger((e) => {
      lines.push(e.message);
      if (watching) job.watch?.log(e.message);
    });
    core.setProgress((e) => {
      if (watching) job.watch?.progress(e.time);
    });
    const exec = (args: string[]) => {
      lines = [];
      return { code: core.exec(...args), log: lines.join("\n") };
    };
    core.FS.writeFile("/input_video", readFileSync(src));
    let envelopes = 0;
    const { graph } = await prepareAudioGraph(
      job.request,
      job.ranges,
      {
        sourcePath: "/input_video",
        probeSource: async () => exec(["-i", "/input_video"]).log,
        writeEnvelope: async (s, rate) => {
          const path = `/envelope_${envelopes++}.wav`;
          core.FS.writeFile(path, encodeFloatWav(s, rate));
          return path;
        },
        measure: async (p) => {
          const r = exec(["-i", "/input_video", ...p.inputArgs, "-filter_complex", p.filter, ...p.streamArgs, ...p.codecArgs, "-"]);
          assert(r.code === 0, `wasm measure failed:\n${r.log.slice(-2000)}`);
          return r.log;
        },
      },
      { measureShare: 0.1, onProgress: () => {} }
    );
    let chaptersPath: string | null = null;
    if (job.chapters) {
      chaptersPath = "/chapters.ffmeta";
      core.FS.writeFile(chaptersPath, new TextEncoder().encode(job.chapters));
    }
    const plan = job.plan(graph, { sourcePath: "/input_video", chaptersPath });
    const out = `/output.${plan.ext}`;
    watching = true;
    const r = exec(["-i", "/input_video", ...plan.inputArgs, "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs, "-y", out, ...(plan.extraOutputs ?? [])]);
    watching = false;
    assert(r.code === 0, `wasm render failed:\n${r.log.slice(-3000)}`);
    const file = join(dir, `wasm-${++n}.${plan.ext}`);
    writeFileSync(file, core.FS.readFile(out));
    return { file, peakBytes: core.HEAPU8.length };
  };
}

/** Run native ffmpeg to the end, polling its peak resident set (Linux: VmHWM). */
async function runMeasured(bin: string, args: string[]): Promise<{ ok: boolean; stderr: string; peakBytes: number }> {
  const child = spawn(bin, ["-hide_banner", "-nostats", ...args], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-20_000)));
  let peak = 0;
  const poll = setInterval(() => {
    try {
      const status = readFileSync(`/proc/${child.pid}/status`, "utf8");
      const kb = Number(/VmHWM:\s+(\d+)/.exec(status)?.[1] ?? 0);
      peak = Math.max(peak, kb * 1024);
    } catch {
      // Gone, or not Linux.
    }
  }, 20);
  const code: number = await new Promise((resolve) => child.on("close", (c) => resolve(c ?? 1)));
  clearInterval(poll);
  return { ok: code === 0, stderr, peakBytes: peak };
}

/** Renders through the native binary, as electron/media.ts does (audio prepared by electron/audioJob.ts). */
export function nativeRender(bin: string, dir: string): Render {
  let n = 0;
  return async (src, job) => {
    const audio = await prepareNativeAudio({
      bin,
      input: src,
      keepRanges: job.ranges,
      editedDuration: job.editedDuration,
      request: job.request,
      tempPath: (ext) => join(dir, `tmp-${++n}${ext}`),
      signal: new AbortController().signal,
      measureShare: 0.1,
      onProgress: () => {},
    });
    try {
      let chaptersPath: string | null = null;
      if (job.chapters) {
        chaptersPath = join(dir, `chapters-${++n}.ffmeta`);
        writeFileSync(chaptersPath, job.chapters);
      }
      const plan = job.plan(audio.graph, { sourcePath: src, chaptersPath });
      const graphPath = join(dir, `graph-${++n}.txt`);
      writeFileSync(graphPath, plan.filter);
      const file = join(dir, `native-${n}.${plan.ext}`);
      const outcome = await runMeasured(bin, nativeExportArgs(src, graphPath, plan, file));
      assert(outcome.ok, `native render failed:\n${outcome.stderr.slice(-3000)}`);
      return { file, peakBytes: outcome.peakBytes };
    } finally {
      await audio.dispose();
    }
  };
}
