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
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AudioGraph, AudioRequest } from "../lib/audio/exportGraph";
import { audioSegmentParts, UNPROCESSED_AUDIO } from "../lib/audio/exportGraph";
import { planBlendStrips } from "../lib/blend/writeBlend";
import {
  buildAudioExport,
  buildVideoExport,
  MAX_HOLD_S,
  type HeldRange,
} from "../lib/exportArgs";
import { parseExportRequest } from "../lib/exportRequest";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { MAX_INSERTIONS, MAX_PAUSE_S, placeInsertions } from "../lib/insertions";
import { editSequence, exportRanges } from "../lib/sequence";
import { NORMAL_SPEED } from "../lib/speed";
import {
  aafItems,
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
  SPEECH_FIXTURE as FIXTURE,
  wasmRender,
  type PlanFor,
} from "./renderHarness";
const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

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
const aaf = aafItems(SILENT_RANGES);
  assert(aaf.map((i) => i.kind).join(" ") === "clip filler clip filler clip", `AAF: pauses as Filler between the clips (${aaf.map((i) => i.kind)})`);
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
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await renders();
console.log("ALL PAUSE EXPORT TESTS PASSED");
