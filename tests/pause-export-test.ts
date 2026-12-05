/**
 * Pauses through every export path:
 * - the filtergraph (a held frame is the frame grid's: a pause has no frames
 *   of its own, and the last `fps` repeats the one before through it; silence,
 *   or room tone looped from the noise sample) and the request the desktop's
 *   main process validates;
 * - interchange: a gap in FCPXML / XML / Reaper / Samplitude, a held frame in
 *   Blender, left out (back-to-back clips) in AAF;
 * - subtitles and documents shifted by them;
 * - real renders through both engines — the ffmpeg.wasm core the web app
 *   uses (driven as lib/ffmpeg.ts drives it) and the native binary through
 *   the desktop's own electron/audioJob.ts — each as long as the kept media
 *   plus the pauses, audio and video alike, with the frame held and room
 *   tone (or silence) under it; with noise reduction and a copy read by a
 *   reader of its own; and room tone alone leaving a plain cut's peaks be.
 * The render part skips when native ffmpeg hasn't been fetched
 * (`bun run fetch:ffmpeg --host`), which also builds the source.
 * Run: bun tests/pause-export-test.ts
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AudioGraph, AudioRequest } from "../lib/audio/exportGraph";
import { audioSegmentParts, MIN_HOLD_S, UNPROCESSED_AUDIO } from "../lib/audio/exportGraph";
import { prepareAudioGraph } from "../lib/audio/exportJob";
import { aafPlan } from "../lib/aaf/aafPlan";
import { planBlend } from "../lib/blend/blendPlan";
import {
  buildAudioExport,
  buildVideoExport,
  MAX_HOLD_S,
  type ExportPlan,
  type HeldRange,
} from "../lib/exportArgs";
import { parseExportRequest } from "../lib/exportRequest";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { MAX_INSERTIONS, MAX_PAUSE_S, MIN_PAUSE_S, placeInsertions } from "../lib/insertions";
import { editSequence, exportRanges } from "../lib/sequence";
import { NORMAL_SPEED } from "../lib/speed";
import {
  serializeReaperRpp,
  serializeSamplitudeEdl,
  serializeTimelineXml,
  type TimelineExportOptions,
} from "../lib/serializeTimeline";
import { serializeTranscript } from "../lib/serializeTranscript";
import type { Insertion, Word } from "../lib/types";

import {
  assert,
  audioSeconds,
  frames,
  nativeBinary,
  nativeRender,
  rmsDb,
  run,
  samples,
  SPEECH_FIXTURE as FIXTURE,
  wasmRender,
  type PlanFor,
} from "./renderHarness";
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

/**
 * What ffmpeg would reject or waste in a filtergraph: a label made but read
 * other than once (an unconnected output), one read but never made, and an
 * input nothing reads.
 */
function graphProblems(plan: ExportPlan): string[] {
  const made: string[] = [];
  const read: string[] = [];
  for (const chain of plan.filter.split(";")) {
    let rest = chain;
    for (let m = /\[([\w:]+)\]$/.exec(rest); m; m = /\[([\w:]+)\]$/.exec(rest)) {
      made.push(m[1]);
      rest = rest.slice(0, m.index);
    }
    for (let m = /^\[([\w:]+)\]/.exec(rest); m; m = /^\[([\w:]+)\]/.exec(rest)) {
      read.push(m[1]);
      rest = rest.slice(m[0].length);
    }
  }
  const mapped = [...plan.streamArgs, ...(plan.extraOutputs ?? [])].filter((a) => /^\[\w+\]$/.test(a)).map((a) => a.slice(1, -1));
  const times = (list: string[], label: string) => list.filter((l) => l === label).length;
  const inputs = 1 + plan.inputArgs.filter((a) => a === "-i").length;
  return [
    ...made.filter((l) => times(read, l) + times(mapped, l) !== 1).map((l) => `[${l}] read ${times(read, l)} times`),
    ...read.filter((l) => !/^\d+:[av]$/.test(l) && !made.includes(l)).map((l) => `[${l}] never made`),
    ...Array.from({ length: inputs }, (_, i) => i).filter((i) => !read.some((l) => l.startsWith(`${i}:`))).map((i) => `input ${i} never read`),
  ];
}

/** Sample peak, dBFS, of `file` (mono 48 kHz, as decoded for the tests). */
function peakDb(bin: string, file: string): number {
  let peak = 0;
  for (const v of samples(bin, file)) peak = Math.max(peak, Math.abs(v));
  return 20 * Math.log10(peak + 1e-12);
}

/** 8 s source, two kept ranges, a 1.5 s pause inside the first and a 1 s one after it. */
const KEEPS = [
  { start: 0.5, end: 3.5 },
  { start: 4.5, end: 7.5 },
];
const PAUSES = placeInsertions([pause(1, 2, 1.5), pause(2, 3.5, 1)], [{ start: 3.5, end: 4.5 }], 8);
const TONE = 0.9;
const SEQUENCE = editSequence(KEEPS, PAUSES, NORMAL_SPEED);
const RANGES = exportRanges(SEQUENCE, () => TONE);
const SILENT_RANGES = exportRanges(SEQUENCE);
const EDITED = SEQUENCE.length;
/** Where the 1.5 s pause sits in the edit: after 1.5 s of media. */
const HOLD = { start: 1.5, end: 3 };

// --- the filtergraph ---------------------------------------------------------------
{
  assert(EDITED === 6 + 2.5, `edited length ${EDITED}`);
  assert(RANGES.length === 3 && RANGES[0].end === 2 && RANGES[0].holdAfter?.seconds === 1.5, "split at the inner pause");
  assert(RANGES[1].holdAfter?.seconds === 1 && RANGES[1].holdAfter.tone === TONE, "held after the range before the cut");

  const plan = buildVideoExport(SILENT_RANGES, { withAudio: true });
  // The first range's frames (1.5 s from 0.5 s, to its last at 1.967 s) on the grid, timed 90 frames — its own 45
  // and its pause's 45 — early (lib/videoGraph.ts): the pause has no frames, and the last fps holds its last through it.
  assert(
    plan.filter.includes("select='between(t,0.483333,1.983333)',setpts='st(0,0+ceil((2*round(T*30/1)-31)/2));round((if(lte(ld(0),0),0,ld(0))-90)*1/(30*TB))'[gv0]"),
    `the frame held through the pause:\n${plan.filter}`
  );
  assert(plan.filter.includes("apad=whole_dur=1.5000,asetpts=N/SR/TB,afade=t=in:d=0.0050,afade=t=out:st=1.4950:d=0.0050,apad=pad_dur=1.500,asetpts=N/SR/TB[a0]"), "silence after, stamped from its samples");
  assert(plan.filter.includes("concat=n=4:v=1:a=1") && plan.filter.includes("[a0][a1][a2]concat=n=3:v=0:a=1"), "three segments (and a lead frame), their sound joined apart");

  // A pause opening the edit holds the first frame: 22.5 frames at 30 fps, 23 on the grid, every frame up to
  // the range's own first on the first of them.
  const lead = buildVideoExport([{ start: 2, end: 3, holdBefore: { seconds: 0.75 } }], { withAudio: true });
  assert(
    lead.filter.includes("setpts='st(0,23+ceil((2*round(T*30/1)-121)/2));round((if(lte(ld(0),23),0,if(gte(ld(0),53),ld(0)+0,ld(0)))-53)*1/(30*TB))'"),
    `leading hold:\n${lead.filter}`
  );
  assert(lead.filter.includes("adelay=delays=750:all=1,asetpts=N/SR/TB[a0]"), "silence before, stamped from its samples");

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

  // A copy is read by a reader of its own. Each reader reads the noise sample for room tone,
  // splits it from the denoiser's copy and loops it only for the pauses it plays itself: one
  // with none leaves no output of a split unread, and opens no input it doesn't read.
  const denoised: AudioGraph = { ...graph, cleanup: { ...stage, request: { ...stage.request, denoise: { reductionDb: 12, floorDb: -50 } } } };
  const held: Array<[string, HeldRange[]]> = [
    ["the pause on the first reader", [{ start: 4, end: 6, holdAfter: { seconds: 1, tone: TONE } }, { start: 1, end: 2 }, { start: 6, end: 8 }]],
    ["the pause on the copy's reader", [{ start: 4, end: 6 }, { start: 1, end: 2, holdAfter: { seconds: 1, tone: TONE } }, { start: 6, end: 8 }]],
  ];
  for (const [where, ranges] of held) {
    for (const [what, g] of [["noise reduction", denoised], ["room tone alone", graph]] as const) {
      const plan = buildAudioExport(ranges, { format: "wav" }, g, { sourcePath: "/src" });
      const problems = graphProblems(plan);
      assert(problems.length === 0, `${what}, ${where}: ${problems.join(", ")}\n${plan.filter}`);
      const video = buildVideoExport(ranges, { withAudio: true }, {}, null, g, { sourcePath: "/src" });
      assert(graphProblems(video).length === 0, `${what}, ${where}, video: ${graphProblems(video).join(", ")}`);
    }
  }
  const sampleReads = (g: AudioGraph) => buildAudioExport(held[0][1], { format: "wav" }, g, { sourcePath: "/src" }).inputArgs.filter((a) => a === stage.request.sample.start.toFixed(3)).length;
  assert(sampleReads(graph) === 1 && sampleReads(denoised) === 2, "the sample read for room tone where it plays, for the denoiser by every reader");

  // The desktop's request check.
  const request = (keepRanges: unknown) =>
    parseExportRequest({ kind: "audio", keepRanges, editedDuration: 8, options: { format: "wav" } });
  assert(request(RANGES)?.keepRanges[1].holdAfter?.tone === TONE, "holds pass");
  assert(request([{ start: 0, end: 1 }, { start: 2, end: 3, holdBefore: { seconds: 1 } }]) === null, "only the first holds before");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: 0 } }]) === null, "a hold has length");
  // Every pause a cut takes in plays at its start, so one hold can be many of them
  // at their longest: what the edit plan makes, the check lets through.
  const gathered = placeInsertions(
    Array.from({ length: 30 }, (_, i) => pause(i + 1, 1 + i * 0.1, 30)),
    [{ start: 1, end: 5 }],
    8
  );
  const stacked = exportRanges(editSequence([{ start: 0, end: 1 }, { start: 5, end: 8 }], gathered, NORMAL_SPEED));
  assert(stacked[0].holdAfter?.seconds === 900, `thirty 30 s pauses in one cut: one 900 s hold (${stacked[0].holdAfter?.seconds})`);
  assert(request(stacked) !== null, "a hold the plan makes passes");
  assert(MAX_HOLD_S >= MAX_INSERTIONS * MAX_PAUSE_S, "the check allows every pause an edit may have, in one hold");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: MAX_HOLD_S + 1 } }]) === null, "within the limit");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: 1, tone: 99 } }]) === null, "tone within gain limits");
  assert(request([{ start: 0, end: 1, holdAfter: "1" }]) === null, "a malformed hold");
  assert(request([{ start: 0, end: 1 }, { start: 1, end: 2 }]) !== null, "ranges a pause split touch");
  // Every hold is at least a pause at its shortest. A shorter one only a forged request carries:
  // its room tone, cut from an endless loop by a length rounding to nothing, would never end.
  assert(MIN_HOLD_S === MIN_PAUSE_S, "the export's shortest hold is the editor's shortest pause");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: 0.0004, tone: 1 } }]) === null, "a hold too short to render");
  assert(request([{ start: 0, end: 1, holdBefore: { seconds: MIN_PAUSE_S / 2 } }]) === null, "shorter than any pause");
  assert(request([{ start: 0, end: 1, holdAfter: { seconds: MIN_PAUSE_S, tone: 1 } }]) !== null, "a pause at its shortest");
  // The graph, given one anyway: silence, never a room-tone loop it can't stop.
  const forged = audioSegmentParts([{ start: 0, end: 1, holdAfter: { seconds: 0.0004, tone: 1 } }], graph).join(";");
  assert(!forged.includes("aloop") && !forged.includes("atrim=duration=0.000") && forged.includes("apad=pad_dur=0.000"), `a forged hold is silence:\n${forged}`);
}

// --- room tone in the pauses, and nothing else ------------------------------------------------
{
  // No gain anywhere: nothing to measure, nothing to limit — a plain cut's peaks, room tone in its pauses.
  const calls: string[] = [];
  const ports = {
    sourcePath: "/src",
    probeSource: async () => (calls.push("probe"), "  Stream #0:0: Audio: pcm_s16le, 48000 Hz, stereo, s16, 1536 kb/s"),
    writeEnvelope: async () => (calls.push("write"), "/envelope.wav"),
    measure: async () => (calls.push("measure"), ""),
  };
  const opts = { measureShare: 0.2, onProgress: () => {} };
  const toneOnly: AudioRequest = { duration: 8, cleanup: { sample: { start: 0.05, end: 0.45 } } };
  const paused = await prepareAudioGraph(toneOnly, RANGES, ports, opts);
  assert(calls.join() === "probe", `room tone alone: probed, never measured (${calls})`);
  assert(!paused.graph.limit && paused.graph.gainDb === 0 && paused.graph.cleanup?.holdTone, "no limiter, the room tone on");
  assert(paused.progressStart === 0, "the render has the whole progress bar");
  calls.length = 0;
  const noPause = await prepareAudioGraph(toneOnly, [{ start: 0, end: 3 }, { start: 1, end: 2 }], ports, opts);
  assert(noPause.graph === UNPROCESSED_AUDIO && calls.length === 0, "no pause to fill (a copy is no pause): a plain cut");
  const gained = await prepareAudioGraph({ ...toneOnly, curve: { times: [0, 8], gains: [1, 2] } }, RANGES, ports, opts);
  assert(gained.graph.limit && calls.includes("measure"), "with gain, measured and limited as ever");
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
  // On the 25 fps grid, every edge where its edited time rounds to: the gap
  // runs 1.5–3 s, frames 38 (37.5 rounded) to 75.
  assert(/<gap [^>]*offset="38\/25s" duration="37\/25s"/.test(fcpx), `the 1.5 s gap:\n${fcpx}`);
  const xml = serializeTimelineXml(options, "premiere");
  const starts = [...xml.matchAll(/<start>(\d+)<\/start>/g)].map((m) => Number(m[1]));
  // Clips at 0, 3 s and 5.5 s: frames 0, 75 and 138 (137.5 rounded), no drift from rounding each piece.
  assert(starts.includes(0) && starts.includes(75) && starts.includes(138), `XML clip starts ${starts}`);
  const rpp = serializeReaperRpp(options);
  const positions = [...rpp.matchAll(/POSITION ([\d.]+)/g)].map((m) => Number(m[1]));
  assert(positions.length === 3 && positions[1] === 3 && positions[2] === 5.5, `Reaper positions ${positions}`);
  const edl = serializeSamplitudeEdl({ ...options, audioRate: 1000 });
  const rows = edl.split("\n").filter((l) => /^\s+1\s+1\s/.test(l)).map((l) => l.trim().split(/\s+/).map(Number));
  assert(rows.length === 3 && rows[1][2] === 3000 && rows[2][2] === 5500, `Samplitude play-in ${rows.map((r) => r[2])}`);
  const aaf = aafPlan(SILENT_RANGES, { num: 25, den: 1 }, options).picture;
  assert(aaf.map((i) => i.kind).join(" ") === "clip filler clip filler clip", `AAF: pauses as Filler between the clips (${aaf.map((i) => i.kind)})`);
  const blend = planBlend(SILENT_RANGES, { num: 25, den: 1 }, { duration: 8 }, { video: true, audio: true });
  // The first piece (1.5 s) holds its last frame through the 1.5 s pause: 37.5 frames.
  const hold = blend.strips.find((s) => s.clip === 0 && s.role === "hold");
  assert(hold && hold.right - hold.left >= 37 && hold.right - hold.left <= 38, `Blender holds ${hold && hold.right - hold.left}`);
  const second = blend.strips.find((s) => s.clip === 1 && s.role === "video");
  assert(second?.left === 1 + 75, `second clip after the pause: ${second?.left}`);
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
async function renders() {
  const bin = nativeBinary();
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
    // Loud speech, its peaks over the limiter's ceiling, on the same noise floor (PCM: peaks kept exactly).
    const hot = join(dir, "hot.wav");
    const madeHot = run(bin, [
      "-v", "error", "-y", "-i", FIXTURE, "-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.004:duration=8:seed=7",
      "-filter_complex", "[0:a]volume=4.5dB[s];[s][1:a]amix=inputs=2:duration=shortest:normalize=0[a]", "-map", "[a]",
      "-t", "8", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", hot,
    ]);
    assert(madeHot.status === 0, madeHot.stderr);
    // Room tone needs a noise sample to loop: the clean-up request carries it.
    const withTone: AudioRequest = { duration: 8, cleanup: { sample: { start: 0.05, end: 0.45 } } };
    // Lossless video, so held frames compare equal after decoding.
    const lossless = (keeps: HeldRange[]): PlanFor => (g, sources) => {
      const plan = buildVideoExport(keeps, { withAudio: true, format: "mp4", frameRate: { num: 25, den: 1 } }, WASM_ENCODER_TUNING, null, g, sources);
      return { ...plan, codecArgs: ["-r", "25", "-c:v", "ffv1", "-c:a", "pcm_s16le"], ext: "mkv" };
    };
    const job = (request: AudioRequest | undefined, plan: PlanFor, ranges: HeldRange[], editedDuration = EDITED) => ({
      request,
      plan,
      ranges,
      editedDuration,
    });

    for (const [name, renderer] of [["native", nativeRender(bin, dir)], ["wasm", await wasmRender(dir)]] as const) {
      const label = (what: string) => `${name}: ${what}`;
      const render = async (...args: Parameters<typeof job>) => (await renderer(src, job(...args))).file;
      const toned = await render(withTone, lossless(RANGES), RANGES);
      const a = audioSeconds(bin, toned);
      assert(Math.abs(a - EDITED) < 0.05, label(`audio ${a.toFixed(3)} s, expected ${EDITED}`));
      const v = frames(bin, toned);
      assert(Math.abs(v.count - EDITED * 25) <= 2, label(`${v.count} frames, expected ${EDITED * 25}`));
      assert(v.longestHold >= 1.5 * 25 - 2, label(`the frame held through the pause (${v.longestHold} repeats)`));
      const tone = rmsDb(bin, toned, HOLD.start + 0.1, HOLD.end - 0.1);
      assert(tone > -75 && tone < -10, label(`room tone in the pause at ${tone.toFixed(1)} dBFS`));

      const silent = await render(undefined, lossless(SILENT_RANGES), SILENT_RANGES);
      assert(Math.abs(audioSeconds(bin, silent) - EDITED) < 0.05, label("silent pauses keep the length"));
      const quiet = rmsDb(bin, silent, HOLD.start + 0.1, HOLD.end - 0.1);
      assert(quiet < -90, label(`no room tone: silence (${quiet.toFixed(1)} dBFS)`));

      // An audio export, and a pause opening the edit.
      const opening: HeldRange[] = [{ start: 1, end: 3, holdBefore: { seconds: 0.5, tone: TONE } }];
      const audio = await render(withTone, (g, sources) => buildAudioExport(opening, { format: "wav" }, g, sources), opening, 2.5);
      assert(Math.abs(audioSeconds(bin, audio) - 2.5) < 0.05, label("audio export with a pause opening it"));
      const leadVideo = await render(undefined, lossless(opening), opening, 2.5);
      const lv = frames(bin, leadVideo);
      assert(Math.abs(lv.count - 2.5 * 25) <= 2, label(`leading hold: ${lv.count} frames, expected ${2.5 * 25}`));
      assert(lv.longestHold >= 0.5 * 25 - 2, label("the first frame held"));

      // Noise reduction, a pause over room tone, and a copy read by a reader of its own that has no pause.
      const copied: HeldRange[] = [{ start: 4, end: 6, holdAfter: { seconds: 1, tone: TONE } }, { start: 1, end: 2 }, { start: 6, end: 8 }];
      const denoise: AudioRequest = { ...withTone, cleanup: { ...withTone.cleanup, denoise: { reductionDb: 12, floorDb: -50 } } };
      const cleaned = await render(denoise, lossless(copied), copied, 6);
      const ca = audioSeconds(bin, cleaned);
      assert(Math.abs(ca - 6) < 0.05, label(`noise reduction, a pause and a copy: ${ca.toFixed(3)} s of audio, expected 6`));
      assert(Math.abs(frames(bin, cleaned).count - 6 * 25) <= 2, label(`noise reduction, a pause and a copy: ${frames(bin, cleaned).count} frames`));
      const denoisedTone = rmsDb(bin, cleaned, 2.1, 2.9);
      assert(denoisedTone > -90 && denoisedTone < -10, label(`room tone in the pause, denoised (${denoisedTone.toFixed(1)} dBFS)`));

      // Room tone in a pause, and a copy, nothing else on: no gain, so no limiter — the peaks a plain cut has.
      const peaked: HeldRange[] = [{ start: 0.5, end: 4, holdAfter: { seconds: 1, tone: 1 } }, { start: 2, end: 3 }, { start: 4, end: 8 }];
      const asWav: PlanFor = (g, sources) => buildAudioExport(peaked, { format: "wav" }, g, sources);
      const fromHot = async (request: AudioRequest | undefined) => (await renderer(hot, job(request, asWav, peaked, 9.5))).file;
      const plainPeak = peakDb(bin, await fromHot(undefined));
      const hotToned = await fromHot(withTone);
      const tonedPeak = peakDb(bin, hotToned);
      assert(plainPeak > -1.5, `the source's peaks reach over the limiter's ceiling (${plainPeak.toFixed(2)} dBFS)`);
      assert(Math.abs(tonedPeak - plainPeak) < 0.05, label(`room tone alone leaves the peaks be: ${tonedPeak.toFixed(2)} vs ${plainPeak.toFixed(2)} dBFS`));
      const roomTone = rmsDb(bin, hotToned, 3.6, 4.4);
      assert(roomTone > -75 && roomTone < -10, label(`and fills the pause (${roomTone.toFixed(1)} dBFS)`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await renders();
console.log("ALL PAUSE EXPORT TESTS PASSED");
