/**
 * Clean-up and mute fill through the whole export, on ffmpeg.wasm 5.1 and the
 * desktop app's native ffmpeg: a one-sided, noisy recording with a cut, a
 * muted span filled with room tone and a bleeped one, centring, noise
 * reduction, clarity and the loudness target all at once — prepared by the
 * real `prepareAudioGraph` (the main process's `prepareNativeAudio` for
 * native) and rendered by `buildAudioExport`.
 *
 * The output must be as long as the edit, land on the loudness target with
 * the clean-up included in the measurement, carry the voice on both sides,
 * fill the muted span with something that sounds like the recording's own
 * (cleaned) pauses rather than digital silence, and put a 1 kHz tone over the
 * bleeped span. Native ffmpeg measures loudness; the test skips without it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareNativeAudio } from "../electron/audioJob";
import { nativeExportArgs, resolveBinary, runFFmpeg } from "../electron/ffmpegRunner";
import { cleanupRequest } from "../lib/audio/cleanupGraph";
import { composeGainCurve } from "../lib/audio/envelope";
import type { AudioGraph, AudioRequest } from "../lib/audio/exportGraph";
import { prepareAudioGraph } from "../lib/audio/exportJob";
import { fillCurves } from "../lib/audio/muteFill";
import type { VolumeRegion } from "../lib/audio/regions";
import { encodeFloatWav } from "../lib/audio/wav";
import { buildAudioExport, type ExportPlan, type TimeRange } from "../lib/exportArgs";
import { hiss, SYNTH_RATE, voice, wav } from "./audioSynth";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const root = join(import.meta.dirname, "..");
/** Cut 5.6–6.2 s (in the pause): the edit is 11.3 s. */
const KEEPS: TimeRange[] = [
  { start: 0, end: 5.6 },
  { start: 6.2, end: 11.9 },
];
const EDITED = 5.6 + 5.7;
const CUT_S = 0.6;
/** Original-time spans inside the second phrase; in the edit they sit 0.6 s earlier. */
const MUTE: VolumeRegion = { id: 1, start: 8.0, end: 8.6, gainDb: 0, muted: true };
const BLEEP: VolumeRegion = { id: 2, start: 9.2, end: 9.7, gainDb: 0, muted: true, bleep: true };
const TARGET = -16;

/**
 * The editor's request for: everything on, a sample in the mid pause, and
 * centring when the source is one-sided stereo.
 */
function request(oneSided: boolean): AudioRequest {
  const regions = [MUTE, BLEEP];
  const pauseNoise = { sample: { start: 5.3, end: 6.7, levelDb: -45 }, noiseFloorDb: -45, speechLevelDb: -24, digitalSilence: false };
  const cleanup = cleanupRequest(
    { clarity: { enabled: true, amount: 0.6 }, denoise: { enabled: true, amount: 0.5 }, centre: oneSided, muteFill: "roomTone" },
    { oneSidedLive: oneSided ? 1 : null, pauseNoise }
  )!;
  const fill = fillCurves({ regions, leveling: null, roomTone: true, speechLevelDb: -24 });
  assert(fill.roomTone && fill.bleep, "both fills have curves");
  return {
    duration: 12,
    curve: composeGainCurve({ leveling: null, regions })!,
    loudnessTarget: TARGET,
    cleanup,
    fill: { roomTone: fill.roomTone, bleep: fill.bleep },
  };
}

/** Interleaved samples of a 16-bit PCM WAV, as floats. */
function readWav(file: string): { channels: number; data: Float32Array } {
  const b = readFileSync(file);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const channels = v.getUint16(22, true);
  let o = 12;
  while (o + 8 < b.byteLength && b.toString("ascii", o, o + 4) !== "data") o += 8 + v.getUint32(o + 4, true);
  const n = Math.floor((b.byteLength - o - 8) / 2);
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = v.getInt16(o + 8 + i * 2, true) / 32768;
  return { channels, data };
}

/** RMS (dBFS) of channel `c` between edit times `from` and `to`; or of a 1 kHz band with `tone`. */
function level(w: { channels: number; data: Float32Array }, c: number, from: number, to: number, tone = false): number {
  const a = Math.round(from * SYNTH_RATE);
  const z = Math.round(to * SYNTH_RATE);
  if (!tone) {
    let sum = 0;
    for (let i = a; i < z; i++) sum += w.data[i * w.channels + c] ** 2;
    return 10 * Math.log10(sum / (z - a) + 1e-20);
  }
  // Goertzel at 1 kHz: the RMS of the 1 kHz component.
  const k = (2 * Math.PI * 1000) / SYNTH_RATE;
  let s1 = 0;
  let s2 = 0;
  for (let i = a; i < z; i++) {
    const s0 = w.data[i * w.channels + c] + 2 * Math.cos(k) * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - 2 * Math.cos(k) * s1 * s2;
  // A sinusoid of amplitude A gives |X|² = (A·N/2)², and its RMS² is A²/2.
  return 10 * Math.log10((2 * power) / (z - a) ** 2 + 1e-20);
}

type Engine = { name: string; render(src: string, req: AudioRequest, plan: (g: AudioGraph) => ExportPlan): Promise<string> };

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
  return {
    name: "wasm",
    async render(src, req, planFor) {
      const core = await createCore({
        wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
        locateFile: (p: string) => join(coreDir, p),
      });
      let lines: string[] = [];
      core.setLogger((e) => lines.push(e.message));
      const exec = (args: string[]) => {
        lines = [];
        return { code: core.exec(...args), log: lines.join("\n") };
      };
      core.FS.writeFile("/input.wav", readFileSync(src));
      let written = 0;
      const { graph } = await prepareAudioGraph(
        req,
        KEEPS,
        {
          sourcePath: "/input.wav",
          probeSource: async () => exec(["-i", "/input.wav"]).log,
          writeEnvelope: async (samples, rate) => {
            const path = `/envelope_${written++}.wav`;
            core.FS.writeFile(path, encodeFloatWav(samples, rate));
            return path;
          },
          measure: async (p) => {
            const r = exec(["-i", "/input.wav", ...p.inputArgs, "-filter_complex", p.filter, ...p.streamArgs, ...p.codecArgs, "-"]);
            assert(r.code === 0, `wasm measure failed:\n${r.log.slice(-2000)}`);
            return r.log;
          },
        },
        { measureShare: 0.1, onProgress: () => {} }
      );
      const plan = planFor(graph);
      const r = exec(["-i", "/input.wav", ...plan.inputArgs, "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs, "-y", "/out.wav", ...(plan.extraOutputs ?? [])]);
      assert(r.code === 0, `wasm render failed:\n${r.log.slice(-3000)}`);
      const file = join(dir, "wasm.wav");
      writeFileSync(file, core.FS.readFile("/out.wav"));
      return file;
    },
  };
}

function nativeEngine(bin: string, dir: string): Engine {
  let n = 0;
  return {
    name: "native",
    async render(src, req, planFor) {
      const job = await prepareNativeAudio({
        bin,
        input: src,
        keepRanges: KEEPS,
        editedDuration: EDITED,
        request: req,
        tempPath: (ext) => join(dir, `tmp-${++n}${ext}`),
        signal: new AbortController().signal,
        measureShare: 0.1,
        onProgress: () => {},
      });
      try {
        const plan = planFor(job.graph);
        const graphPath = join(dir, `graph-${++n}.txt`);
        writeFileSync(graphPath, plan.filter);
        const file = join(dir, "native.wav");
        const outcome = await runFFmpeg(bin, nativeExportArgs(src, graphPath, plan, file));
        assert(outcome.ok, `native render failed:\n${outcome.ok ? "" : outcome.stderrTail.slice(-3000)}`);
        return file;
      } finally {
        await job.dispose();
      }
    },
  };
}

function lufs(bin: string, file: string): number {
  const r = spawnSync(bin, ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=framelog=verbose", "-f", "null", "-"], { encoding: "utf8" });
  return Number(/I:\s+(-?[\d.]+) LUFS/.exec(r.stderr.slice(r.stderr.lastIndexOf("Summary:")))?.[1]);
}

async function main() {
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!bin || !existsSync(bin)) {
    console.log("SKIP: no native ffmpeg (bun run fetch:ffmpeg --host) to measure loudness");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-cleanup-export-"));
  try {
    const clean = voice();
    const background = hiss(clean.length, -45, 7);
    const noisy = clean.map((v, i) => v + background[i]);
    const faint = hiss(noisy.length, -75, 3);
    // One-sided stereo: the voice on the right input, the left input's own faint
    // hiss. And 5.1, the voice in every channel but the LFE: surround is limited
    // channel by channel (ffmpeg 5.1's alimiter breaks on 4+ channels), and the
    // room tone and bleep mix has to keep the layout through it.
    for (const { label, channels, oneSided } of [
      { label: "one-sided stereo", channels: [faint, noisy], oneSided: true },
      { label: "5.1", channels: [noisy, noisy, noisy, faint, noisy, noisy], oneSided: false },
    ]) {
      const src = join(dir, "src.wav");
      writeFileSync(src, wav(channels));
      const req = request(oneSided);
      const plan = (g: AudioGraph) => buildAudioExport(KEEPS, { format: "wav" }, g);
      const results: Array<{ name: string; w: ReturnType<typeof readWav>; lufs: number }> = [];
      for (const engine of [await wasmEngine(dir), nativeEngine(bin, dir)]) {
        const file = await engine.render(src, req, plan);
        const w = readWav(file);
        results.push({ name: `${engine.name} ${label}`, w, lufs: lufs(bin, file) });
      }
      for (const { name, w, lufs: measured } of results) {
        const seconds = w.data.length / w.channels / SYNTH_RATE;
        assert(w.channels === channels.length && Math.abs(seconds - EDITED) < 0.002, `${name}: layout kept, ${EDITED} s (got ${seconds})`);
        assert(Math.abs(measured - TARGET) < 0.5, `${name}: lands on ${TARGET} LUFS with clean-up measured (got ${measured})`);
        if (oneSided) {
          let worst = 0;
          for (let i = 0; i < w.data.length; i += 2) worst = Math.max(worst, Math.abs(w.data[i] - w.data[i + 1]));
          assert(worst < 2 / 32768, `${name}: centred, both sides the same (max difference ${worst})`);
        }

        const e = (t: number) => t - CUT_S;
        // The cleaned pause after the second phrase: what room tone should sound like.
        const pause = level(w, 0, e(11.3), e(11.8));
        const muted = level(w, 0, e(MUTE.start + 0.05), e(MUTE.end - 0.05));
        assert(muted > -90, `${name}: muted span isn't digital silence (${muted.toFixed(1)} dBFS)`);
        assert(Math.abs(muted - pause) < 4, `${name}: room tone at the pauses' level (${muted.toFixed(1)} vs ${pause.toFixed(1)} dBFS)`);
        const speech = level(w, 0, e(7.2), e(7.9));
        assert(speech - muted > 20, `${name}: the muted words are gone (${muted.toFixed(1)} vs speech ${speech.toFixed(1)})`);
        const tone = level(w, 0, e(BLEEP.start + 0.05), e(BLEEP.end - 0.05), true);
        const all = level(w, 0, e(BLEEP.start + 0.05), e(BLEEP.end - 0.05));
        assert(all - tone < 0.5, `${name}: the bleeped span is the tone (${tone.toFixed(1)} of ${all.toFixed(1)} dBFS)`);
        assert(Math.abs(tone - (speech - 3)) < 4, `${name}: the tone sits just under the speech (${tone.toFixed(1)} vs ${speech.toFixed(1)})`);
        console.log(
          `${name}: ok (${measured} LUFS, pause ${pause.toFixed(1)}, room tone ${muted.toFixed(1)}, ` +
            `bleep ${tone.toFixed(1)}, speech ${speech.toFixed(1)} dBFS)`
        );
      }
      const [a, b] = results;
      let worst = 0;
      for (let i = 0; i < a.w.data.length; i++) worst = Math.max(worst, Math.abs(a.w.data[i] - b.w.data[i]));
      assert(worst < 0.01, `wasm and native agree (max difference ${worst})`);
      console.log(`${label}: engines agree (max difference ${worst.toFixed(5)})`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("ALL CLEANUP EXPORT TESTS PASSED");
}

await main();
