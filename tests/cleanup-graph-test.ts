/**
 * The clean-up stage of the audio graph (lib/audio/cleanupGraph.ts): how
 * settings and measurements become a request, the request validation the
 * desktop main process relies on, and — through the real ffmpeg.wasm core,
 * and native ffmpeg when it's been fetched — that the rendered audio is as
 * long as the source, lines up with it to the sample (afftdn delays its
 * output by 25 ms; the chain compensates), quietens the pauses without
 * touching the speech, and centres a one-sided recording.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "../electron/ffmpegRunner";
import {
  AFFTDN_DELAY_S,
  cleanupInputArgs,
  cleanupParts,
  cleanupRequest,
  parseCleanupRequest,
  type CleanupRequest,
} from "../lib/audio/cleanupGraph";
import { DEFAULT_CLEANUP_SETTINGS, normalizeCleanupSettings } from "../lib/audio/cleanupSettings";
import type { PauseNoise } from "../lib/audio/pauseNoise";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

const noise: PauseNoise = {
  sample: { start: 5.3, end: 6.7, levelDb: -45 },
  noiseFloorDb: -45,
  speechLevelDb: -24,
  digitalSilence: false,
};

function requestTests() {
  eq(cleanupRequest(DEFAULT_CLEANUP_SETTINGS, { oneSidedLive: 0, pauseNoise: noise }), undefined,
    "nothing on: no request (centre needs the setting, not just the detection)");
  const on = {
    ...DEFAULT_CLEANUP_SETTINGS,
    centre: true,
    denoise: { enabled: true, amount: 0.5 },
    clarity: { enabled: true, amount: 0.6 },
  };
  eq(cleanupRequest(on, { oneSidedLive: 1, pauseNoise: noise }), {
    centreFrom: 1,
    denoise: { reductionDb: 22, floorDb: -33.5 },
    sample: { start: 5.3, end: 6.7 },
    clarity: { amount: 0.6, speechLevelDb: -24 },
  }, "everything on, from the measurements");
  eq(cleanupRequest(on, { oneSidedLive: null, pauseNoise: null }), {
    denoise: { reductionDb: 22, floorDb: -50 },
    clarity: { amount: 0.6, speechLevelDb: -26 },
  }, "nothing measured: afftdn's defaults, unprimed; centring needs a one-sided source");
  eq(cleanupRequest(on, { oneSidedLive: null, pauseNoise: { ...noise, digitalSilence: true } })?.denoise, undefined,
    "digital silence in the pauses: nothing to reduce");
  eq(cleanupRequest({ ...on, denoise: { enabled: true, amount: 1 } }, { oneSidedLive: null, pauseNoise: { ...noise, noiseFloorDb: -30 } })?.denoise,
    { reductionDb: 36, floorDb: -20 }, "floor clamped to afftdn's range");

  // Saved settings: older projects have none; junk falls back.
  eq(normalizeCleanupSettings(undefined), DEFAULT_CLEANUP_SETTINGS, "no settings");
  eq(normalizeCleanupSettings({ clarity: { enabled: true, amount: 7 }, centre: "yes", muteFill: "silence" }), {
    clarity: { enabled: true, amount: 1 },
    denoise: DEFAULT_CLEANUP_SETTINGS.denoise,
    centre: false,
    muteFill: "silence",
  }, "lenient read");

  // Across the process boundary.
  const req = cleanupRequest(on, { oneSidedLive: 1, pauseNoise: noise })!;
  eq(parseCleanupRequest(JSON.parse(JSON.stringify(req))), req, "valid request round-trips");
  for (const bad of [
    null, "x", { centreFrom: 2 }, { denoise: { reductionDb: 0, floorDb: -40 } },
    { denoise: { reductionDb: 12, floorDb: -10 } }, { sample: { start: 5, end: 5.05 } },
    { sample: { start: -1, end: 1 } }, { clarity: { amount: 2, speechLevelDb: -20 } },
    { clarity: { amount: 0.5, speechLevelDb: "-20" } },
  ]) {
    eq(parseCleanupRequest(bad), null, `rejects ${JSON.stringify(bad)}`);
  }
  eq(cleanupInputArgs(req, "/in.mp4"), ["-ss", "5.300", "-t", "1.400", "-i", "/in.mp4"], "sample input");
  eq(cleanupInputArgs({ clarity: req.clarity }, "/in.mp4"), [], "no sample input without denoise");

  // The graph: the primer is formatted and centred like the source, afftdn is
  // padded and trimmed by its delay, clarity follows.
  const parts = cleanupParts(req, { source: "[0:a]", sampleInput: "[2:a]", sampleFormat: "aresample=48000" }, "[clean]");
  eq(parts.slice(0, 2), [
    "[2:a]aresample=48000,pan=stereo|c0=c1|c1=c1,apad=whole_dur=1.400,atrim=duration=1.400,asetpts=PTS-STARTPTS[dnprime]",
    "[0:a]pan=stereo|c0=c1|c1=c1,asetpts=PTS-STARTPTS[dnsrc]",
  ], "primer and source");
  assert(parts[2].startsWith(
    "[dnprime][dnsrc]concat=n=2:v=0:a=1,apad=pad_dur=0.025," +
      "asendcmd=c='0 afftdn@dn sn start;1.400 afftdn@dn sn stop',afftdn@dn=nr=22:nf=-33.5," +
      "atrim=start=1.425,asetpts=PTS-STARTPTS,highpass=f=60:poles=2,"
  ), `denoise then clarity: ${parts[2]}`);
  assert(parts[2].endsWith("[clean]"), "ends at the output label");
  eq(cleanupParts({}, { source: "[0:a]", sampleInput: null, sampleFormat: "" }, "[clean]"), [], "empty request, no parts");
  console.log("requests and graph: ok");
}

// ---------------------------------------------------------------------------
// Rendering, through the engines.

const RATE = 44100;
const SECONDS = 12;
/** Where the synthetic voice speaks; the rest is background. */
const SPEECH = [
  { start: 1.5, end: 5.0 },
  { start: 7.0, end: 11.0 },
];

/** A harmonic "voice" with a syllable-rate envelope in SPEECH, and nothing elsewhere. */
function voice(): Float32Array {
  const out = new Float32Array(RATE * SECONDS);
  for (const s of SPEECH) {
    for (let i = Math.round(s.start * RATE); i < Math.round(s.end * RATE); i++) {
      const t = i / RATE;
      const f0 = 110 + 15 * Math.sin(2 * Math.PI * 0.7 * t);
      const syllable = 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t);
      let v = 0;
      for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * f0 * h * t + h) / h;
      out[i] = 0.12 * syllable * v;
    }
  }
  return out;
}

/** Deterministic white-ish noise at about `db` dBFS RMS. */
function hiss(length: number, db: number, seed: number): Float32Array {
  const out = new Float32Array(length);
  const amp = Math.pow(10, db / 20) * Math.sqrt(3);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    out[i] = amp * (x / 2 ** 31 - 1);
  }
  return out;
}

/** A float WAV of interleaved `channels`. */
function wav(channels: Float32Array[]): Uint8Array {
  const n = channels[0].length;
  const c = channels.length;
  const buf = new ArrayBuffer(44 + n * c * 4);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * c * 4, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 3, true); v.setUint16(22, c, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * c * 4, true); v.setUint16(32, c * 4, true);
  v.setUint16(34, 32, true); str(36, "data"); v.setUint32(40, n * c * 4, true);
  for (let i = 0; i < n; i++) for (let k = 0; k < c; k++) v.setFloat32(44 + (i * c + k) * 4, channels[k][i], true);
  return new Uint8Array(buf);
}

function rmsDb(x: Float32Array, from: number, to: number, stride = 1, offset = 0): number {
  let sum = 0;
  let n = 0;
  for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) {
    sum += x[i * stride + offset] ** 2;
    n++;
  }
  return 10 * Math.log10(sum / n);
}

/** The lag of `b` against `a` (samples) that matches them best, over the speech. */
function bestLag(a: Float32Array, b: Float32Array, stride: number): number {
  let best = 0;
  let bestValue = -Infinity;
  for (let lag = -80; lag <= 80; lag++) {
    let c = 0;
    for (let i = Math.round(7.5 * RATE); i < Math.round(10.5 * RATE); i += 2) c += a[i] * b[(i + lag) * stride];
    if (c > bestValue) {
      bestValue = c;
      best = lag;
    }
  }
  return best;
}

type Render = (input: Uint8Array, args: (input: string) => string[]) => Promise<Float32Array>;

const root = join(import.meta.dirname, "..");

async function wasmEngine(): Promise<Render> {
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js")) as (opts: object) => Promise<{
    FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array };
    exec(...args: string[]): number;
    reset?: () => void;
  }>;
  const wasmBinary = readFileSync(join(coreDir, "ffmpeg-core.wasm"));
  return async (input, args) => {
    // One fresh core per render, as the app does.
    const core = await createCore({ wasmBinary, locateFile: (p: string) => join(coreDir, p), print: () => {}, printErr: () => {} });
    core.FS.writeFile("/in.wav", input);
    const code = core.exec(...args("/in.wav"), "-f", "f32le", "-y", "/out.f32");
    eq(code, 0, "wasm render exits 0");
    const bytes = core.FS.readFile("/out.f32");
    return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  };
}

function nativeEngine(bin: string, dir: string): Render {
  return async (input, args) => {
    const src = join(dir, "in.wav");
    const out = join(dir, "out.f32");
    writeFileSync(src, input);
    const r = spawnSync(bin, ["-hide_banner", "-loglevel", "error", ...args(src), "-f", "f32le", "-y", out], { encoding: "utf8" });
    eq(r.status, 0, `native render exits 0: ${r.stderr}`);
    const bytes = readFileSync(out);
    return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  };
}

function plan(request: CleanupRequest): (input: string) => string[] {
  return (input) => [
    "-i", input, ...cleanupInputArgs(request, input),
    "-filter_complex", cleanupParts(request, { source: "[0:a]", sampleInput: "[1:a]", sampleFormat: "" }, "[o]").join(";"),
    "-map", "[o]",
  ];
}

async function renderTests(name: string, render: Render): Promise<Float32Array[]> {
  const clean = voice();
  const n = clean.length;
  const bg = hiss(n, -45, 7);
  const noisy = clean.map((v, i) => v + bg[i]);
  const stereo = wav([noisy, noisy]);
  const denoise: CleanupRequest = {
    denoise: { reductionDb: 22, floorDb: -33 },
    sample: { start: 5.3, end: 6.7 },
  };

  // Denoise, primed from the pause between the two phrases.
  const out = await render(stereo, plan(denoise));
  eq(out.length, n * 2, `${name}: as long as the source, to the sample`);
  const lag = bestLag(clean, out, 2);
  assert(Math.abs(lag) <= 1, `${name}: lines up with the source (lag ${lag} samples; afftdn alone is ${AFFTDN_DELAY_S * RATE})`);
  // Before the sample point too: the primer taught it from the start.
  const leadIn = rmsDb(out, 0.3, 1.3, 2) - rmsDb(noisy, 0.3, 1.3);
  const tail = rmsDb(out, 11.2, 11.9, 2) - rmsDb(noisy, 11.2, 11.9);
  assert(leadIn < -10 && tail < -10, `${name}: pauses quieter, before and after the sample (${leadIn.toFixed(1)}, ${tail.toFixed(1)} dB)`);
  const speech = rmsDb(out, 7.5, 10.5, 2) - rmsDb(clean, 7.5, 10.5);
  assert(Math.abs(speech) < 1, `${name}: speech level kept (${speech.toFixed(2)} dB)`);

  // A one-sided recording: voice on the right, the left input's own hiss on the left.
  const oneSided = wav([hiss(n, -75, 3), noisy]);
  const centred = await render(oneSided, plan({ ...denoise, centreFrom: 1 }));
  eq(centred.length, n * 2, `${name}: centred, same length`);
  let maxDiff = 0;
  for (let i = 0; i < n; i++) maxDiff = Math.max(maxDiff, Math.abs(centred[2 * i] - centred[2 * i + 1]));
  assert(maxDiff < 1e-6, `${name}: both sides carry the voice (max difference ${maxDiff})`);
  assert(Math.abs(rmsDb(centred, 7.5, 10.5, 2, 0) - rmsDb(clean, 7.5, 10.5)) < 1, `${name}: at the voice's level`);

  // Clarity on its own adds no delay either (its EQ shifts phase, which can
  // move the best match by a sample, but nothing is held back).
  const clarity = await render(stereo, plan({ clarity: { amount: 1, speechLevelDb: -24 } }));
  eq(clarity.length, n * 2, `${name}: clarity, same length`);
  const clarityLag = bestLag(clean, clarity, 2);
  assert(Math.abs(clarityLag) <= 1, `${name}: clarity lines up (lag ${clarityLag})`);

  console.log(`${name}: ok (pauses ${leadIn.toFixed(1)} / ${tail.toFixed(1)} dB, speech ${speech.toFixed(2)} dB)`);
  return [out, centred, clarity];
}

async function main() {
  requestTests();
  const wasm = await renderTests("ffmpeg.wasm 5.1", await wasmEngine());
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!bin || !existsSync(bin)) {
    console.log("SKIP native: no native ffmpeg (bun run fetch:ffmpeg --host)");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "rescript-cleanup-"));
    try {
      const native = await renderTests("native ffmpeg", nativeEngine(bin, dir));
      // The two engines are different ffmpeg versions; the preview may render
      // on one and the export on the other.
      for (const [i, label] of ["denoise", "centre", "clarity"].entries()) {
        let worst = 0;
        for (let k = 0; k < wasm[i].length; k++) worst = Math.max(worst, Math.abs(wasm[i][k] - native[i][k]));
        assert(worst < 1e-3, `${label}: wasm and native agree (max difference ${worst})`);
      }
      console.log("engines agree: ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log("ALL CLEANUP GRAPH TESTS PASSED");
}

await main();
