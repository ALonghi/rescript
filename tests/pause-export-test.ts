/**
 * Pauses through every export path:
 * - the filtergraph (held frame by `tpad` ahead of `setpts`; silence, or
 *   room tone looped from the noise sample) and the request the desktop's
 *   main process validates;
 * - interchange: a gap in FCPXML / XML / Reaper / Samplitude, a held frame in
 *   Blender, left out (back-to-back clips) in AAF;
 * - subtitles and documents shifted by them;
 * - real renders through both engines — the ffmpeg.wasm core the web app
 *   uses (driven as lib/ffmpeg.ts drives it) and the native binary through
 *   the desktop's own electron/audioJob.ts — each as long as the kept media
 *   plus the pauses, audio and video alike, with the frame held and room
 *   tone (or silence) under it.
 * The render part skips when native ffmpeg hasn't been fetched
 * (`bun run fetch:ffmpeg --host`), which also builds the source.
 * Run: bun tests/pause-export-test.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary, nativeExportArgs, runFFmpeg } from "../electron/ffmpegRunner";
import { prepareNativeAudio } from "../electron/audioJob";
import type { AudioGraph, AudioRequest } from "../lib/audio/exportGraph";
import { audioSegmentParts, UNPROCESSED_AUDIO } from "../lib/audio/exportGraph";
import { prepareAudioGraph } from "../lib/audio/exportJob";
import { encodeFloatWav } from "../lib/audio/wav";
import { planBlendStrips } from "../lib/blend/writeBlend";
import {
  buildAudioExport,
  buildVideoExport,
  parseExportRequest,
  type ExportPlan,
  type HeldRange,
} from "../lib/exportArgs";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { editedLength, heldRanges, placeInsertions } from "../lib/insertions";
import {
  joinTouching,
  serializeReaperRpp,
  serializeSamplitudeEdl,
  serializeTimelineXml,
  type TimelineExportOptions,
} from "../lib/serializeTimeline";
import { serializeTranscript } from "../lib/serializeTranscript";
import type { Insertion, Word } from "../lib/types";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const root = join(import.meta.dirname, "..");
const FIXTURE = join(root, "tests", "fixtures", "testaudio_44100_test01_20s.wav");
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

/** 8 s source, two kept ranges, a 1.5 s pause inside the first and a 1 s one after it. */
const KEEPS = [
  { start: 0.5, end: 3.5 },
  { start: 4.5, end: 7.5 },
];
const PAUSES = placeInsertions([pause(1, 2, 1.5), pause(2, 3.5, 1)], [{ start: 3.5, end: 4.5 }], 8);
const TONE = 0.9;
const RANGES = heldRanges(KEEPS, PAUSES, () => TONE);
const SILENT_RANGES = heldRanges(KEEPS, PAUSES);
const EDITED = editedLength(KEEPS, PAUSES);
/** Where the 1.5 s pause sits in the edit: after 1.5 s of media. */
const HOLD = { start: 1.5, end: 3 };

// --- the filtergraph ---------------------------------------------------------------
{
  assert(EDITED === 6 + 2.5, `edited length ${EDITED}`);
  assert(RANGES.length === 3 && RANGES[0].end === 2 && RANGES[0].holdAfter?.seconds === 1.5, "split at the inner pause");
  assert(RANGES[1].holdAfter?.seconds === 1 && RANGES[1].holdAfter.tone === TONE, "held after the range before the cut");

  const plan = buildVideoExport(SILENT_RANGES, { withAudio: true });
  assert(
    plan.filter.includes("[0:v]trim=start=0.500:end=2.000,tpad=stop_mode=clone:stop_duration=1.500,setpts=PTS-STARTPTS[v0]"),
    `held frame ahead of setpts:\n${plan.filter}`
  );
  assert(plan.filter.includes("asetpts=PTS-STARTPTS,afade=t=in:d=0.0050,afade=t=out:st=1.4950:d=0.0050,apad=pad_dur=1.500[a0]"), "silence after");
  assert(plan.filter.includes("concat=n=3:v=1:a=1"), "three segments");

  // A pause opening the edit holds the first frame; the range's source time comes off what follows.
  const lead = buildVideoExport([{ start: 2, end: 3, holdBefore: { seconds: 0.75 } }], { withAudio: true });
  assert(
    lead.filter.includes("trim=start=2.000:end=3.000,tpad=start_mode=clone:start_duration=0.750,setpts='if(gte(T,0.750),PTS-2.000/TB,PTS)'[v0]"),
    `leading hold:\n${lead.filter}`
  );
  assert(lead.filter.includes("adelay=delays=750:all=1[a0]"), "silence before");

  // With room tone to loop, holds play it: one loop per hold, trimmed, faded, at its level.
  const stage = {
    request: { sample: { start: 0.1, end: 0.6 } },
    sourcePath: "/src",
    stream: { sampleRate: 48000, channels: 2 },
    roomToneEnvelope: null,
    bleepEnvelope: null,
    holdTone: true,
  };
  const graph: AudioGraph = { ...UNPROCESSED_AUDIO, cleanup: stage };
  const parts = audioSegmentParts(RANGES, graph).join(";");
  assert(parts.includes("[rtcycle]asplit=2[rtc0][rtc1]"), `room tone loops:\n${parts}`);
  assert(parts.includes("[rth0]atrim=duration=1.500,asetpts=PTS-STARTPTS,volume=0.9000"), "the first hold's tone");
  assert(parts.includes("[ab0][ht0a]concat=n=2:v=0:a=1[a0]"), "held after the segment");
  assert(!parts.includes("apad=pad_dur"), "no silence where there's tone");
  const noTone = audioSegmentParts(RANGES, UNPROCESSED_AUDIO).join(";");
  assert(!noTone.includes("rtcycle") && noTone.includes("apad=pad_dur=1.500"), "no clean-up stage: silence");

  // The desktop's request check.
  const request = (keepRanges: unknown) =>
    parseExportRequest({ kind: "audio", keepRanges, editedDuration: 8, options: { format: "wav" } });
  assert(request(RANGES)?.keepRanges[1].holdAfter?.tone === TONE, "holds pass");
  assert(request([{ start: 0, end: 1 }, { start: 2, end: 3, holdBefore: { seconds: 1 } }]) === null, "only the first holds before");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: 0 } }]) === null, "a hold has length");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: 9999 } }]) === null, "within the limit");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: 1, tone: 99 } }]) === null, "tone within gain limits");
  assert(request([{ start: 0, end: 1, holdAfter: "1" }]) === null, "a malformed hold");
  assert(request([{ start: 0, end: 1 }, { start: 1, end: 2 }]) !== null, "ranges a pause split touch");
}

// --- interchange ----------------------------------------------------------------------
{
  const options: TimelineExportOptions = {
    keepRanges: SILENT_RANGES,
    duration: 8,
    mediaFileName: "talk.mp4",
    frameRate: "25",
    withVideo: true,
    withAudio: true,
  };
  const fcpx = serializeTimelineXml(options, "fcpx");
  assert((fcpx.match(/<gap /g) ?? []).length === 2, "FCPXML: a gap per hold");
  // On the 25 fps grid: 1.5 s rounds to 38 frames, as every clip edge does.
  assert(/<gap [^>]*offset="38\/25s" duration="38\/25s"/.test(fcpx), `the 1.5 s gap:\n${fcpx}`);
  const xml = serializeTimelineXml(options, "premiere");
  const starts = [...xml.matchAll(/<start>(\d+)<\/start>/g)].map((m) => Number(m[1]));
  // Clips at 0, 38 + 38 frames, and 76 + 38 + 25 (each piece and gap on the frame grid).
  assert(starts.includes(0) && starts.includes(76) && starts.includes(139), `XML clip starts ${starts}`);
  const rpp = serializeReaperRpp(options);
  const positions = [...rpp.matchAll(/POSITION ([\d.]+)/g)].map((m) => Number(m[1]));
  assert(positions.length === 3 && positions[1] === 3 && positions[2] === 5.5, `Reaper positions ${positions}`);
  const edl = serializeSamplitudeEdl({ ...options, audioRate: 1000 });
  const rows = edl.split("\n").filter((l) => /^\s+1\s+1\s/.test(l)).map((l) => l.trim().split(/\s+/).map(Number));
  assert(rows.length === 3 && rows[1][2] === 3000 && rows[2][2] === 5500, `Samplitude play-in ${rows.map((r) => r[2])}`);
  const joined = joinTouching(SILENT_RANGES);
  assert(joined.length === 2 && joined[0].start === 0.5 && joined[0].end === 3.5, "AAF: split pieces joined back up");
  const blend = planBlendStrips(SILENT_RANGES, { num: 25, den: 1 }, 200, true);
  // The first piece (1.5 s) holds its last frame through the 1.5 s pause: 37.5 frames.
  assert(blend.clips[0].holdFrames >= 37 && blend.clips[0].holdFrames <= 38, `Blender holds ${blend.clips[0].holdFrames}`);
  assert(blend.clips[1].timelineStart === 1 + 75, `second clip after the pause: ${blend.clips[1].timelineStart}`);
  assert(Math.abs(blend.frames - EDITED * 25) <= 1, `Blender length ${blend.frames}`);
}

// --- subtitles -----------------------------------------------------------------------------
{
  const words: Word[] = [
    { id: 1, text: "Hello", start: 0.5, end: 1.5, speaker: 0, deleted: false },
    { id: 2, text: "world.", start: 2.2, end: 3, speaker: 0, deleted: false },
  ];
  const pauses = placeInsertions([pause(1, 2, 1.5)], [], 8);
  const srt = serializeTranscript(words, "srt", { duration: 8, cuts: [], pauses, shortCues: false });
  assert(srt.includes("00:00:03,700 --> 00:00:04,500"), `"world." after the pause:\n${srt}`);
  assert(srt.includes("00:00:00,500 --> 00:00:01,500"), `"Hello" before it:\n${srt}`);
}

// --- real renders ------------------------------------------------------------------------------
type Render = (src: string, request: AudioRequest | undefined, plan: (g: AudioGraph) => ExportPlan, keeps: HeldRange[]) => Promise<string>;

function run(bin: string, args: string[]) {
  return spawnSync(bin, ["-hide_banner", "-nostats", ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
}

function decoded(bin: string, file: string, stream: "a" | "v", from = 0, to = 1e9): Buffer {
  const args = ["-v", "error", "-i", file, "-ss", String(from), "-to", String(to), "-map", `0:${stream}`];
  const tail = stream === "a" ? ["-ac", "1", "-ar", "48000", "-f", "f32le", "-"] : ["-f", "framemd5", "-"];
  return spawnSync(bin, [...args, ...tail], { maxBuffer: 1 << 30 }).stdout as Buffer;
}

function audioSeconds(bin: string, file: string): number {
  return decoded(bin, file, "a").byteLength / 4 / 48000;
}

function rmsDb(bin: string, file: string, from: number, to: number): number {
  const raw = decoded(bin, file, "a", from, to);
  const s = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  let sum = 0;
  for (const v of s) sum += v * v;
  return 10 * Math.log10(sum / Math.max(1, s.length) + 1e-20);
}

/** Video frames and how many in a row repeat the frame before (lossless: decoded frames compared by hash). */
function frames(bin: string, file: string): { count: number; longestHold: number } {
  const lines = decoded(bin, file, "v").toString("utf8").split("\n").filter((l) => /^\d+,/.test(l));
  let longest = 0;
  let run = 0;
  let prev = "";
  for (const l of lines) {
    const hash = l.split(",").pop()!.trim();
    run = hash === prev ? run + 1 : 0;
    longest = Math.max(longest, run);
    prev = hash;
  }
  return { count: lines.length, longestHold: longest };
}

async function wasmRender(dir: string): Promise<Render> {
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
  return async (src, request, planFor, keeps) => {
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
    const r = exec(["-i", "/input_video", ...plan.inputArgs, "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs, "-y", out]);
    assert(r.code === 0, `wasm render failed:\n${r.log.slice(-3000)}`);
    const file = join(dir, `wasm-${++n}.${plan.ext}`);
    writeFileSync(file, core.FS.readFile(out));
    return file;
  };
}

function nativeRender(bin: string, dir: string): Render {
  let n = 0;
  return async (src, request, planFor, keeps) => {
    const job = await prepareNativeAudio({
      bin,
      input: src,
      keepRanges: keeps,
      editedDuration: EDITED,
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
  };
}

async function renders() {
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!bin || !existsSync(bin)) {
    console.log("SKIP pause renders: native ffmpeg not fetched (bun run fetch:ffmpeg --host)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-pause-export-"));
  try {
    const src = join(dir, "talk.mp4");
    // The fixture's first seconds are digital silence: a room needs a noise floor.
    const made = run(bin, [
      "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=25:duration=8", "-i", FIXTURE,
      "-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.004:duration=8:seed=7",
      "-filter_complex", "[1:a][2:a]amix=inputs=2:duration=shortest:normalize=0[a]", "-map", "0:v", "-map", "[a]",
      "-t", "8", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", src,
    ]);
    assert(made.status === 0, made.stderr);
    // Room tone needs a noise sample to loop: the clean-up request carries it.
    const withTone: AudioRequest = { duration: 8, cleanup: { sample: { start: 0.05, end: 0.45 } } };
    // Lossless video, so held frames compare equal after decoding.
    const lossless = (keeps: HeldRange[]) => (g: AudioGraph) => {
      const plan = buildVideoExport(keeps, { withAudio: true, format: "mp4", frameRate: { num: 25, den: 1 } }, WASM_ENCODER_TUNING, null, g);
      return { ...plan, codecArgs: ["-r", "25", "-c:v", "ffv1", "-c:a", "pcm_s16le"], ext: "mkv" };
    };

    for (const [name, render] of [["native", nativeRender(bin, dir)], ["wasm", await wasmRender(dir)]] as const) {
      const label = (what: string) => `${name}: ${what}`;
      const toned = await render(src, withTone, lossless(RANGES), RANGES);
      const a = audioSeconds(bin, toned);
      assert(Math.abs(a - EDITED) < 0.05, label(`audio ${a.toFixed(3)} s, expected ${EDITED}`));
      const v = frames(bin, toned);
      assert(Math.abs(v.count - EDITED * 25) <= 2, label(`${v.count} frames, expected ${EDITED * 25}`));
      assert(v.longestHold >= 1.5 * 25 - 2, label(`the frame held through the pause (${v.longestHold} repeats)`));
      const tone = rmsDb(bin, toned, HOLD.start + 0.1, HOLD.end - 0.1);
      assert(tone > -75 && tone < -10, label(`room tone in the pause at ${tone.toFixed(1)} dBFS`));

      const silent = await render(src, undefined, lossless(SILENT_RANGES), SILENT_RANGES);
      assert(Math.abs(audioSeconds(bin, silent) - EDITED) < 0.05, label("silent pauses keep the length"));
      const quiet = rmsDb(bin, silent, HOLD.start + 0.1, HOLD.end - 0.1);
      assert(quiet < -90, label(`no room tone: silence (${quiet.toFixed(1)} dBFS)`));

      // An audio export, and a pause opening the edit.
      const opening: HeldRange[] = [{ start: 1, end: 3, holdBefore: { seconds: 0.5, tone: TONE } }];
      const audio = await render(src, withTone, (g) => buildAudioExport(opening, { format: "wav" }, g), opening);
      assert(Math.abs(audioSeconds(bin, audio) - 2.5) < 0.05, label("audio export with a pause opening it"));
      const leadVideo = await render(src, undefined, lossless(opening), opening);
      const lv = frames(bin, leadVideo);
      assert(Math.abs(lv.count - 2.5 * 25) <= 2, label(`leading hold: ${lv.count} frames, expected ${2.5 * 25}`));
      assert(lv.longestHold >= 0.5 * 25 - 2, label("the first frame held"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await renders();
console.log("ALL PAUSE EXPORT TESTS PASSED");
