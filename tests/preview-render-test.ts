/**
 * The preview's clean-up renders (lib/audio/previewRender.ts,
 * lib/audio/previewWindow.ts): where the first window goes, and — through
 * the real ffmpeg.wasm core, and native ffmpeg when it's been fetched — that
 * a window render lines up with the whole-recording render to the sample
 * (playback switches between them mid-play), and that the loudness reading
 * taken alongside matches an independent measurement.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "../electron/ffmpegRunner";
import type { CleanupStage } from "../lib/audio/cleanupStage";
import { readEbur128 } from "../lib/audio/loudness";
import { cleanedTrackArgs, loudnessShiftFrom } from "../lib/audio/previewRender";
import { cleanupSettingsKey, mediaCacheKey } from "../lib/audio/previewCache";
import { PREVIEW_WINDOW_LEAD_S, PREVIEW_WINDOW_S, previewWindow } from "../lib/audio/previewWindow";
import { hiss, SYNTH_RATE, SYNTH_SECONDS, voice, wav } from "./audioSynth";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

function windowTests() {
  eq(previewWindow(10, PREVIEW_WINDOW_S * 2), null, "short media: render it whole");
  eq(previewWindow(0, 600), { start: 0, end: PREVIEW_WINDOW_S }, "from the start");
  eq(previewWindow(100, 600), { start: 100 - PREVIEW_WINDOW_LEAD_S, end: 100 - PREVIEW_WINDOW_LEAD_S + PREVIEW_WINDOW_S },
    "around the playhead, a little before it");
  eq(previewWindow(599, 600), { start: 600 - PREVIEW_WINDOW_S, end: 600 }, "kept inside the media at the end");
  eq(previewWindow(0, NaN), null, "unknown duration: whole");
  console.log("window placement: ok");
}

function cacheKeyTests() {
  const a = mediaCacheKey({ name: "talk.mp4", size: 1000 });
  eq(a, mediaCacheKey({ name: "talk.mp4", size: 1000 }), "the same media, the same key");
  assert(a !== mediaCacheKey({ name: "talk.mp4", size: 1001 }) && a !== mediaCacheKey({ name: "talk2.mp4", size: 1000 }),
    "another file, another key");
  assert(/^[0-9a-f]{8}-\d+$/.test(mediaCacheKey({ name: "../a/b c?.mp4", size: 7 })), "safe as a file name");
  const take = { name: "Recording.wav", size: 5_292_044 };
  assert(mediaCacheKey(take, new Uint8Array([1, 2, 3])) !== mediaCacheKey(take, new Uint8Array([1, 2, 4])),
    "two takes with the same name and length, but other audio, are other recordings");
  const on = { clarity: { enabled: true, amount: 0.6 }, denoise: { enabled: false, amount: 0.5 }, centre: false };
  eq(cleanupSettingsKey({ ...on, muteFill: "roomTone" } as typeof on), cleanupSettingsKey({ ...on, muteFill: "silence" } as typeof on),
    "what fills a mute doesn't change the render");
  assert(cleanupSettingsKey(on) !== cleanupSettingsKey({ ...on, centre: true }), "centring does");
  console.log("cache keys: ok");
}

const RATE = SYNTH_RATE;
const N = RATE * SYNTH_SECONDS;

const stage = (sourcePath: string): CleanupStage => ({
  request: {
    centreFrom: 1,
    denoise: { reductionDb: 22, floorDb: -33 },
    sample: { start: 5.3, end: 6.7 },
    clarity: { amount: 0.8, speechLevelDb: -24 },
  },
  sourcePath,
  stream: { sampleRate: RATE, channels: 2, layout: "stereo" },
  roomToneEnvelope: null,
  bleepEnvelope: null,
});

function argsTests() {
  const whole = cleanedTrackArgs(stage("/in.wav"), SYNTH_SECONDS, null);
  assert(!whole.args.includes("-ss") || whole.args.indexOf("-ss") > whole.args.indexOf("/in.wav"),
    "the whole render reads the source from the start");
  assert(whole.length === SYNTH_SECONDS && (whole.args.join(" ").match(/ebur128@/g) ?? []).length === 2,
    "the whole render measures both sides");
  assert(!whole.args.join(" ").includes("aselect"), "a short render measures every second");
  const long = cleanedTrackArgs(stage("/in.wav"), 600, null).args.join(" ");
  eq(long.match(/aselect='lt\(mod\(t\\,60\)\\,6\)',ebur128@/g)?.length, 2, "a long one, the same 6 s of each minute on both sides");
  const win = cleanedTrackArgs(stage("/in.wav"), 600, { start: 120, end: 150 });
  eq(win.args.slice(0, 6), ["-ss", "120.000", "-t", "30.000", "-i", "/in.wav"], "a window seeks the source");
  assert(win.length === 30, "a window is its own length");
  console.log("arguments: ok");
}

type Run = (input: Uint8Array, args: (input: string) => string[]) => Promise<{ out: Float32Array; log: string }>;

const root = join(import.meta.dirname, "..");

async function wasmEngine(): Promise<Run> {
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js")) as (opts: object) => Promise<{
    FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array };
    exec(...args: string[]): number;
    setLogger(fn: (e: { message: string }) => void): void;
  }>;
  const wasmBinary = readFileSync(join(coreDir, "ffmpeg-core.wasm"));
  return async (input, args) => {
    const lines: string[] = [];
    const core = await createCore({ wasmBinary, locateFile: (p: string) => join(coreDir, p), print: () => {}, printErr: () => {} });
    core.setLogger((e) => lines.push(e.message));
    core.FS.writeFile("/in.wav", input);
    const code = core.exec(...args("/in.wav"), "-f", "f32le", "-y", "/out.f32");
    eq(code, 0, "wasm render exits 0");
    const bytes = core.FS.readFile("/out.f32");
    return { out: new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), log: lines.join("\n") };
  };
}

function nativeEngine(bin: string, dir: string): Run {
  return async (input, args) => {
    const src = join(dir, "in.wav");
    const out = join(dir, "out.f32");
    writeFileSync(src, input);
    const r = spawnSync(bin, ["-hide_banner", ...args(src), "-f", "f32le", "-y", out], { encoding: "utf8" });
    eq(r.status, 0, `native render exits 0: ${r.stderr.slice(-500)}`);
    const bytes = readFileSync(out);
    return { out: new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), log: r.stderr };
  };
}

/** RMS of a − b over [from, to) seconds of a, with b starting `offset` seconds into a, in dB of a's RMS there. */
function differenceDb(a: Float32Array, b: Float32Array, offset: number, from: number, to: number): number {
  let diff = 0;
  let ref = 0;
  for (let i = Math.round(from * RATE) * 2; i < Math.round(to * RATE) * 2; i++) {
    const j = i - Math.round(offset * RATE) * 2;
    diff += (a[i] - b[j]) ** 2;
    ref += a[i] ** 2;
  }
  return 10 * Math.log10(diff / ref);
}

/** Integrated loudness of interleaved stereo float samples, by `ebur128` in `run`. */
async function loudnessOf(run: Run, samples: Float32Array): Promise<number> {
  const left = new Float32Array(samples.length / 2);
  const right = new Float32Array(samples.length / 2);
  for (let i = 0; i < left.length; i++) {
    left[i] = samples[2 * i];
    right[i] = samples[2 * i + 1];
  }
  const { log } = await run(wav([left, right]), (input) => ["-i", input, "-af", "ebur128=framelog=verbose"]);
  const lufs = readEbur128(log).lufs;
  assert(lufs !== null, "independent loudness reading");
  return lufs;
}

async function renderTests(name: string, run: Run): Promise<number> {
  const v = voice();
  // One-sided: the voice and its background on the right, the left input's own faint hiss on the left.
  const bg = hiss(N, -45, 7);
  const right = v.map((x, i) => x + bg[i]);
  const source = wav([hiss(N, -75, 3), right]);

  const whole = await run(source, (input) => cleanedTrackArgs(stage(input), SYNTH_SECONDS, null).args);
  eq(whole.out.length, N * 2, `${name}: whole render, as long as the source`);
  const win = { start: 6, end: 11.5 };
  const part = await run(source, (input) => cleanedTrackArgs(stage(input), SYNTH_SECONDS, win).args);
  eq(part.out.length, Math.round((win.end - win.start) * RATE) * 2, `${name}: window render, the window's length`);

  // Once its filters have settled, the window is the whole render's same stretch, to the sample.
  const diff = differenceDb(whole.out, part.out, win.start, 7.5, 11);
  assert(diff < -30, `${name}: window lines up with the whole render (difference ${diff.toFixed(1)} dB)`);
  const shifted = differenceDb(whole.out, part.out, win.start + 1 / RATE, 7.5, 11);
  assert(shifted > diff + 6, `${name}: …and a sample off is clearly worse (${shifted.toFixed(1)} dB)`);

  // The loudness reading: what the clean-up does on top of centring.
  const shift = loudnessShiftFrom(whole.log);
  assert(shift !== null, `${name}: loudness shift read from the log`);
  const centred = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) centred[2 * i] = centred[2 * i + 1] = right[i];
  const expected = (await loudnessOf(run, whole.out)) - (await loudnessOf(run, centred));
  assert(Math.abs(shift - expected) < 0.05,
    `${name}: shift matches an independent measurement (${shift.toFixed(2)} vs ${expected.toFixed(2)} LU)`);
  assert(loudnessShiftFrom(part.log) !== null, `${name}: the window measures too`);

  console.log(`${name}: ok (window ${diff.toFixed(1)} dB from the whole render, loudness shift ${shift.toFixed(2)} LU)`);
  return shift;
}

async function main() {
  windowTests();
  cacheKeyTests();
  argsTests();
  const wasm = await renderTests("ffmpeg.wasm 5.1", await wasmEngine());
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (bin && existsSync(bin)) {
    const dir = mkdtempSync(join(tmpdir(), "rescript-preview-render-"));
    try {
      const native = await renderTests("native ffmpeg", nativeEngine(bin, dir));
      assert(Math.abs(native - wasm) < 0.05, `engines agree on the shift (${wasm.toFixed(2)} / ${native.toFixed(2)})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else {
    console.log("native ffmpeg not fetched (bun run fetch:ffmpeg --host): skipped");
  }
  console.log("ALL PREVIEW RENDER TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
