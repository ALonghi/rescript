/**
 * The per-channel scan read during extraction (lib/audio/channelScan.ts) and
 * the audio check built on it (lib/audio/audioCheck.ts). Log lines are as
 * ffmpeg.wasm 5.1.4 and native 7.0.2 print them for a one-sided recording, a
 * clipped one and an ordinary stereo one.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { audioCheck, suggestedDenoiseAmount } from "../lib/audio/audioCheck";
import {
  createChannelScanParser,
  detectOneSided,
  downmixLoudnessOffsetDb,
  isClipped,
  parseChannelStats,
  type ChannelStats,
} from "../lib/audio/channelScan";
import { DEFAULT_CLEANUP_SETTINGS } from "../lib/audio/cleanupSettings";
import type { PauseNoise } from "../lib/audio/pauseNoise";
import { extractAudioArgs } from "../lib/exportArgs";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

function scan(log: string): ChannelStats[] | null {
  const parser = createChannelScanParser();
  for (const line of log.split("\n")) parser.push(line);
  return parser.result();
}

const P = "[Parsed_astats_0 @ 0xe30c80] ";
/** Voice on the left, the right input's own hiss on the right (native prints -inf noise floors). */
const ONE_SIDED = [
  "  Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 44100 Hz, stereo, s16, 1411 kb/s",
  `${P}Channel: 1`,
  `${P}Peak level dB: -5.185448`,
  `${P}RMS level dB: -24.712750`,
  `${P}Flat factor: 0.000000`,
  `${P}Peak count: 2`,
  `${P}Noise floor dB: -inf`,
  `${P}Channel: 2`,
  `${P}Peak level dB: -70.308734`,
  `${P}RMS level dB: -75.212432`,
  `${P}Flat factor: 0.277410`,
  `${P}Peak count: 35497`,
  `${P}Noise floor dB: -inf`,
  "size=N/A time=00:00:24.00 bitrate=N/A speed= 165x",
].join("\n");

const CLIPPED_MONO = [
  `${P}Channel: 1`,
  `${P}Peak level dB: 0.000265`,
  `${P}RMS level dB: -12.893540`,
  `${P}Flat factor: 26.134750`,
  `${P}Peak count: 5420`,
].join("\n");

{
  const stats = scan(ONE_SIDED);
  assert(stats && stats.length === 2, "two channels read");
  eq(stats[1], { rmsDb: -75.212432, peakDb: -70.308734, peakCount: 35497, flatFactor: 0.27741 }, "channel 2");
  eq(detectOneSided(stats), { live: 0, gapDb: 50 }, "voice on the left");
  eq(detectOneSided([stats[1], stats[0]]), { live: 1, gapDb: 50 }, "voice on the right");
  // The dead side's hiss hits its own peak thousands of times; that isn't clipping.
  assert(!stats.some(isClipped), "a quiet channel's peak count is not clipping");
  // The editor's loudness estimate under-reads one-sided recordings: by 3 dB as recorded, 6 dB centred.
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  assert(near(downmixLoudnessOffsetDb(stats, false), 3.01) && near(downmixLoudnessOffsetDb(stats, true), 6.02), "one-sided offsets");
  assert(downmixLoudnessOffsetDb(null, true) === 0, "no scan, no offset");
  console.log("one-sided: ok");
}

{
  const stats = scan(CLIPPED_MONO);
  assert(stats && stats.length === 1 && isClipped(stats[0]), "clipped");
  assert(detectOneSided(stats) === null, "mono is never one-sided");
  // Normalised to full scale, touching it twice: fine.
  assert(!isClipped({ rmsDb: -20, peakDb: 0, peakCount: 2, flatFactor: 0 }), "normalised peak is not clipping");
  // A digitally silent channel: -inf parses, and isn't one-sided against silence.
  const silent = { rmsDb: -Infinity, peakDb: -Infinity, peakCount: 0, flatFactor: 0 };
  assert(detectOneSided([silent, silent]) === null, "a silent file isn't one-sided");
  const wide = { rmsDb: -22, peakDb: -3, peakCount: 1, flatFactor: 0 };
  assert(detectOneSided([wide, { ...wide, rmsDb: -31 }]) === null, "wide stereo (9 dB apart) isn't one-sided");
  console.log("clipping and edge cases: ok");
}

{
  // Incomplete logs and malformed IPC values give nothing rather than a guess.
  assert(scan("") === null, "no lines, no stats");
  assert(scan(`${P}Channel: 1\n${P}Peak level dB: -3`) === null, "a partial block is no result");
  eq(parseChannelStats(scan(ONE_SIDED)), scan(ONE_SIDED), "IPC round trip");
  assert(parseChannelStats([{ rmsDb: "x", peakDb: 0, peakCount: 0, flatFactor: 0 }]) === null, "rejects strings");
  assert(parseChannelStats([]) === null && parseChannelStats(null) === null, "rejects empty");
  console.log("parsing: ok");
}

{
  // The audio check: every finding names its fix, and a fix that's on reads as fixed.
  const noisy: PauseNoise = {
    sample: { start: 7.1, end: 8.4, levelDb: -45 },
    noiseFloorDb: -45,
    speechLevelDb: -26,
    digitalSilence: false,
  };
  const items = audioCheck({
    channels: scan(ONE_SIDED),
    pauseNoise: noisy,
    loudnessLufs: -31.2,
    cleanup: DEFAULT_CLEANUP_SETTINGS,
    loudnessTargetOn: false,
  });
  eq(items.map((i) => [i.id, i.status, i.fix]), [
    ["loudness", "warn", { tool: "loudnessTarget" }],
    ["noise", "warn", { tool: "denoise", amount: 1 }],
    ["channels", "warn", { tool: "centre" }],
    ["clipping", "good", null],
  ], "a quiet, noisy, one-sided recording");

  const fixed = audioCheck({
    channels: scan(ONE_SIDED),
    pauseNoise: noisy,
    loudnessLufs: -31.2,
    cleanup: { ...DEFAULT_CLEANUP_SETTINGS, centre: true, denoise: { enabled: true, amount: 1 } },
    loudnessTargetOn: true,
  });
  eq(fixed.map((i) => i.status), ["fixed", "fixed", "fixed", "good"], "with every fix on");

  const unknown = audioCheck({
    channels: null,
    pauseNoise: null,
    loudnessLufs: null,
    cleanup: DEFAULT_CLEANUP_SETTINGS,
    loudnessTargetOn: false,
  });
  assert(unknown.every((i) => i.status === "unknown" && i.fix === null), "nothing measured, nothing claimed");

  const gated = audioCheck({
    channels: scan(CLIPPED_MONO),
    pauseNoise: { sample: null, noiseFloorDb: null, speechLevelDb: -20, digitalSilence: true },
    loudnessLufs: -16,
    cleanup: DEFAULT_CLEANUP_SETTINGS,
    loudnessTargetOn: false,
  });
  eq(gated.map((i) => [i.id, i.status]), [
    ["loudness", "good"], ["noise", "good"], ["channels", "good"], ["clipping", "warn"],
  ], "gated, clipped, loud enough");

  // Denoise strength follows how far the background is from clean.
  eq([50, 40, 33, 25, 10].map(suggestedDenoiseAmount), [0.3, 0.3, 0.35, 0.75, 1], "suggested amounts");
  console.log("audio check: ok");
}


/** A 16-bit stereo WAV: a 220 Hz tone on the left at -12 dBFS, the right channel silent but for a little hiss. */
function oneSidedWav(seconds: number): Uint8Array {
  const rate = 48000;
  const n = rate * seconds;
  const buf = new ArrayBuffer(44 + n * 4);
  const v = new DataView(buf);
  const str = (o: number, t: string) => [...t].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 4, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); str(36, "data");
  v.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) {
    v.setInt16(44 + i * 4, Math.round(0.25 * 32767 * Math.sin((2 * Math.PI * 220 * i) / rate)), true);
    v.setInt16(46 + i * 4, (i * 7919) % 3 - 1, true);
  }
  return new Uint8Array(buf);
}

async function extractionScan() {
  // The extraction the app runs, through the real ffmpeg.wasm core: the PCM
  // comes out as before, and the log now carries the per-channel scan.
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const coreDir = join(import.meta.dirname, "..", "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js")) as (opts: object) => Promise<{
    FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array };
    exec(...args: string[]): number;
    setLogger(fn: (e: { message: string }) => void): void;
  }>;
  const core = await createCore({
    wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
    locateFile: (p: string) => join(coreDir, p),
  });
  const parser = createChannelScanParser();
  core.setLogger(({ message }) => parser.push(message));
  core.FS.writeFile("/in.wav", oneSidedWav(2));
  eq(core.exec(...extractAudioArgs("/in.wav", "/out.pcm")), 0, "extraction exits 0");
  const pcm = core.FS.readFile("/out.pcm");
  eq(pcm.byteLength, 2 * 16000 * 4, "2 s of mono 16 kHz float, as before");
  const stats = parser.result();
  assert(stats && stats.length === 2, `scan read two channels: ${JSON.stringify(stats)}`);
  assert(Math.abs(stats[0].rmsDb - -15.05) < 0.2, `left RMS: ${stats[0].rmsDb}`);
  eq(detectOneSided(stats)?.live, 0, "found the voice on the left");
  console.log("extraction scan (ffmpeg.wasm): ok");
}

await extractionScan();

console.log("ALL CHANNEL SCAN TESTS PASSED");
