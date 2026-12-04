/**
 * Edits that play the source out of order or at another speed, through every
 * export path:
 * - the play-order sequence (lib/sequence.ts) and the ranges it gives the
 *   export, for a duplicate, a section moved to the start, speed regions, a
 *   sped-up copy and a pause after one;
 * - which reader (input) reads which range (lib/exportReaders.ts), and the
 *   filtergraph: seeked readers with their own trims, envelopes and
 *   clean-up, `setpts` / `atempo` for speed, chapters mapped in;
 * - the request the desktop's main process validates;
 * - chapters as FFMETADATA, WebVTT and a YouTube list;
 * - real renders through ffmpeg.wasm and native ffmpeg: lengths, the copy's
 *   frames and audio identical to its source's (bit for bit from PCM; from
 *   AAC, without a click where the copy starts), a mute on the source heard
 *   in its copy too, speed keeping the pitch, chapters in MP4, WebM and M4A,
 *   a section slowed late in the source placed in the NLE files and Blender
 *   where the render plays it — and memory: a section moved to the start of
 *   a long 720p recording takes no more than playing it in order does, and
 *   neither holds more than a few frames;
 * - the frame grid (lib/frameGrid.ts) on both engines: cuts mid-frame and on
 *   exact half frames, pauses, copies, 1.5× and 0.5×, at 30 and 29.97 fps —
 *   every output frame the grid's source frame (read from a stripe that
 *   numbers each source frame), stored on its own frame, the same on both
 *   engines, and the sound within half a frame of the picture;
 * - where a source's picture ends (lib/pictureEnd.ts), read alike by both
 *   engines from every kind of file that puts it somewhere its duration
 *   doesn't say; and sources whose picture ends before their sound (239
 *   NTSC frames under 8 s, 240 frames under 8.01 s) rendered on that
 *   picture's grid, edits running to their end frame for frame.
 * The render part skips when native ffmpeg hasn't been fetched.
 * Run: bun tests/sequence-export-test.ts
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AudioRequest } from "../lib/audio/exportGraph";
import { planBlend } from "../lib/blend/blendPlan";
import { chaptersFromStart, ffmetadata, tidyChapters, webvttChapters, youtubeChapters, youtubeChaptersValid } from "../lib/chapters";
import { getKeepRanges } from "../lib/edits";
import { buildAudioExport, buildVideoExport, frameRateArgs, type FrameRate, type HeldRange } from "../lib/exportArgs";
import { assignReaders, READER_PREROLL_S } from "../lib/exportReaders";
import { parseExportRequest } from "../lib/exportRequest";
import { WASM_ENCODER_TUNING } from "../lib/ffmpeg";
import { frameGrid, gridSourceFrames, TICKS_PER_SECOND } from "../lib/frameGrid";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { editSequence, exportRanges } from "../lib/sequence";
import { serializeTimelineXml } from "../lib/serializeTimeline";
import { atempoChain, NORMAL_SPEED, rateMap } from "../lib/speed";
import type { Insertion, TimeRange } from "../lib/types";
import {
  assert,
  audioSeconds,
  frameHashes,
  nativeBinary,
  nativeRender,
  rmsDb,
  run,
  samples,
  seekedSamples,
  SPEECH_FIXTURE,
  wasmRender,
  type PlanFor,
  type Render,
} from "./renderHarness";
import { blenderPicture } from "./blenderRetiming";
import { fcpClipFrames, xmemlVideoClips } from "./nleSampling";
import { heardSourceTimes, makeStripeClip, shownFrames } from "./stripeClip";
import { nativePictureEnd, pictureEndCases, wasmPictureEnd } from "./pictureEndMedia";

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}
function near(actual: number, expected: number, message: string, eps = 1e-6) {
  if (Math.abs(actual - expected) > eps) throw new Error(`${message}: expected ${expected}, got ${actual}`);
}

const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });
const ranges = (keeps: TimeRange[], insertions: Insertion[], cuts: TimeRange[] = [], speed = NORMAL_SPEED, duration = 8) => {
  const seq = editSequence(keeps, placeInsertions(insertions, cuts, duration), speed);
  return { ranges: exportRanges(seq), length: seq.length };
};

/** Duplicate: [2, 3] played again right after itself. */
const DUP = ranges([{ start: 0, end: 8 }], [copyInsertion(1, 3, { start: 2, end: 3 })]);
/** Move to start: [5, 6] played first, cut where it was. */
const MOVED_CUTS = [{ start: 5, end: 6 }];
const MOVE = ranges(getKeepRanges(MOVED_CUTS, 8), [copyInsertion(1, 0, { start: 5, end: 6 })], MOVED_CUTS);
/** Speed: [2, 4] at 2×. */
const FAST = ranges([{ start: 0, end: 8 }], [], [], rateMap([{ id: 1, start: 2, end: 4, rate: 2 }]));

// --- the sequence and the ranges the export gets -----------------------------------------
{
  eq(DUP.ranges, [{ start: 0, end: 3 }, { start: 2, end: 3 }, { start: 3, end: 8 }], "duplicate: the media, its copy, the rest");
  near(DUP.length, 9, "a second longer");
  eq(MOVE.ranges, [{ start: 5, end: 6 }, { start: 0, end: 5 }, { start: 6, end: 8 }], "moved to the start: first, and gone from its place");
  near(MOVE.length, 8, "same length");
  eq(FAST.ranges, [{ start: 0, end: 2 }, { start: 2, end: 4, rate: 2 }, { start: 4, end: 8 }], "a 2× stretch is its own range");
  near(FAST.length, 7, "a second shorter");
  // A copy plays at its own speed; a pause after it holds the copy's last frame.
  const sped = ranges([{ start: 0, end: 8 }], [copyInsertion(1, 8, { start: 1, end: 3 }, 0.5), pause(2, 8, 1)]);
  eq(sped.ranges[1], { start: 1, end: 3, rate: 0.5, holdAfter: { seconds: 1 } }, "the copy at half speed, the pause held on it");
  near(sped.length, 8 + 4 + 1, "the copy takes twice its length");
  // Copies at one point play in the order they're listed; a pause first opens the edit on the copy's first frame.
  const opening = ranges([{ start: 0, end: 8 }], [pause(3, 0, 0.5), copyInsertion(1, 0, { start: 6, end: 7 })]);
  eq(opening.ranges[0], { start: 6, end: 7, holdBefore: { seconds: 0.5 } }, "a pause opening the edit holds the copy's first frame");
  console.log("sequence: ok");
}

// --- readers ------------------------------------------------------------------------------
{
  eq(assignReaders([{ start: 0, end: 2 }, { start: 3, end: 5 }]).of, [0, 0], "in order: one reader");
  const dup = assignReaders(DUP.ranges);
  eq(dup.of, [0, 1, 0], "the copy reads the source again, the rest goes on with the first reader");
  near(dup.readers[1].seek, 2 - READER_PREROLL_S, "opened a little ahead of the copy");
  const move = assignReaders(MOVE.ranges);
  eq(move.of, [0, 1, 0], "moved: the first reader starts with it, the second plays what came before");
  near(move.readers[1].seek, 0, "never before the start");
  // A hundred copies each before the last: a reader each, up to the cap, then the first reader again.
  const many = Array.from({ length: 30 }, (_, i) => ({ start: 100 - i, end: 101 - i }));
  const plan = assignReaders(many);
  assert(plan.readers.length === 24 && plan.of.slice(24).every((r) => r === 0), "capped, the rest back on the first reader");
  console.log("readers: ok");
}

// --- the filtergraph ----------------------------------------------------------------------
{
  const plan = buildVideoExport(DUP.ranges, { withAudio: true }, {}, null, undefined, { sourcePath: "/src.mp4" });
  eq(plan.inputArgs, ["-noaccurate_seek", "-ss", "1.500", "-i", "/src.mp4"], "the copy's reader: the source again, seeked, from the keyframe before");
  // Its frames back on the source's clock, one for every grid frame from the keyframe before its seek
  // (lib/videoGraph.ts); its window from its first frame (source 2 s) to the one after its last, on whole
  // frames, each frame's number its time in frames.
  assert(
    plan.filter.includes("[1:v]setpts=round(PTS+1.500/TB),fps=30/1,tpad=stop_mode=clone:stop_duration=3.000000[gc1]") &&
      plan.filter.includes("[gc1]trim=start=2.000000:end=3.000000,setpts='st(0,0+ceil((2*round(T*30/1)-121)/2))"),
    `the copy's frames on the source's clock:\n${plan.filter}`
  );
  assert(plan.filter.includes("[1:a]atrim=start=0[rdr1_]") && plan.filter.includes("[rdr1_]atrim=start=0.500:end=1.500"), "its audio from the seek on, on its reader's clock");
  assert(plan.filter.includes("[0:v]fps=30/1:start_time=0,tpad=stop_mode=clone:stop_duration=8.100000[gc0]") && plan.filter.includes("trim=start=3.000000:end=8.100000"), "the rest from the first reader");
  // Speed: each frame to the grid frame whose sound reaches it, audio tempo with its pitch.
  const fast = buildVideoExport(FAST.ranges, { withAudio: true });
  assert(fast.filter.includes("setpts='st(0,0+ceil((2*round(T*30/1)-121)/4))"), `video at 2×, two source frames a frame, from its first:\n${fast.filter}`);
  assert(fast.filter.includes("atempo=2,apad=whole_dur=1.0000,asetpts=N/SR/TB,atrim=duration=1.0000"), "audio at 2×, held to its length");
  // The output's rate is the grid's: every frame on it, the edit's own length.
  const regridded = buildVideoExport(FAST.ranges, { withAudio: true, frameRate: { num: 25, den: 1 } });
  assert(regridded.filter.includes("[gvcat]fps=25/1:start_time=0,tpad=stop_mode=clone:stop=175,trim=end_frame=175[outv]"), `on the 25 fps grid, 7 s:\n${regridded.filter}`);
  // A held, slowed range: 2 s of frames at half speed, its 0.5 s pause none of its own (the last fps holds
  // its last frame through it): 50 + 13 frames (62.5 rounded up), timed that many frames early (lib/videoGraph.ts).
  const slowHeld = buildVideoExport([{ start: 1, end: 2, rate: 0.5, holdAfter: { seconds: 0.5 } }], { withAudio: false, frameRate: { num: 25, den: 1 } });
  assert(
    slowHeld.filter.includes("setpts='st(0,0+ceil((4*round(T*25/1)-101)/2));round((if(lte(ld(0),0),0,if(gte(ld(0),50),ld(0)+13,ld(0)))-63)*1/(25*TB))'"),
    `a held, slowed range on the grid:\n${slowHeld.filter}`
  );
  // A sped range too short for atempo to give any sound (or past the audio's end) is padded with
  // silence that has no timestamps of its own: stamped from its samples, or concat pads without end.
  const sliver = buildVideoExport([{ start: 0, end: 1 }, { start: 1.01, end: 1.03, rate: 2 }, { start: 2, end: 3 }], { withAudio: true });
  assert(sliver.filter.includes("atempo=2,apad=whole_dur=0.0100,asetpts=N/SR/TB,atrim=duration=0.0100"), `a sliver's padding stamped:\n${sliver.filter}`);
  eq(atempoChain(0.25), ["atempo=0.5", "atempo=0.5"], "below atempo's range: chained");
  eq(atempoChain(3), ["atempo=2", "atempo=1.5"], "above 2: chained");
  eq(atempoChain(1), [], "1×: nothing");
  // A held, sped range: 30 frames at 2×, and its 1 s pause after it, 30 more.
  const held = buildVideoExport([{ start: 0, end: 2, rate: 2, holdAfter: { seconds: 1 } }], { withAudio: false });
  assert(held.filter.includes("if(gte(ld(0),30),ld(0)+30,ld(0)))-60)"), `held at 2×:\n${held.filter}`);
  // Audio processing per reader: each has its own envelope (seeked with it) and its own labels.
  const graph = {
    sampleRate: 48000,
    channels: 2,
    envelope: { path: "/env.wav", stream: { sampleRate: 48000, channels: 2 } },
    cleanup: {
      request: { denoise: { reductionDb: 12, floorDb: -50 }, sample: { start: 0.2, end: 0.8 } },
      sourcePath: "/src.mp4",
      stream: { sampleRate: 48000, channels: 2 },
      roomToneEnvelope: "/room.wav",
      bleepEnvelope: "/bleep.wav",
      holdTone: true,
    },
    gainDb: 0,
    limit: true,
    oversample: false,
  };
  const withAudio = buildVideoExport(DUP.ranges, { withAudio: true }, {}, null, graph, { sourcePath: "/src.mp4" });
  const inputs = withAudio.inputArgs.join(" ");
  assert(inputs.includes("-noaccurate_seek -ss 1.500 -i /src.mp4 -ss 1.500 -i /env.wav"), `the second reader's envelope is seeked with it:\n${inputs}`);
  assert(inputs.includes("-ss 1.500 -i /room.wav") && inputs.includes("-ss 1.500 -i /bleep.wav"), "its room-tone and bleep envelopes too");
  // Every filter chain ends in the labels it makes: none may be made twice.
  const produced = withAudio.filter.split(";").flatMap((chain) => {
    const tail: string[] = [];
    let rest = chain;
    for (let m = /\[(\w+)\]$/.exec(rest); m; m = /\[(\w+)\]$/.exec(rest)) {
      tail.unshift(m[1]);
      rest = rest.slice(0, m.index);
    }
    return tail;
  });
  assert(produced.length > 20 && new Set(produced).size === produced.length, `every label made once:\n${produced.join(" ")}`);
  assert(withAudio.filter.includes("afftdn@rsdnr1_") && withAudio.filter.includes("afftdn@rsdn="), "each reader's denoiser has its own name (its commands reach it alone)");
  // Chapters: input after everything else, mapped in; WAV can't hold them.
  const chaptered = buildVideoExport(DUP.ranges, { withAudio: false }, {}, null, undefined, { sourcePath: "/s", chaptersPath: "/c.ffmeta" });
  eq(chaptered.inputArgs.slice(-4), ["-f", "ffmetadata", "-i", "/c.ffmeta"], "the chapters input last");
  eq(chaptered.streamArgs.slice(-2), ["-map_chapters", "2"], "mapped from it");
  eq(buildAudioExport([{ start: 0, end: 1 }], { format: "wav" }, undefined, { chaptersPath: "/c" }).streamArgs, ["-map", "[outa]", "-map_chapters", "-1"], "WAV: none");
  console.log("filtergraph: ok");
}

// --- the desktop request -------------------------------------------------------------------
{
  const request = {
    kind: "video",
    keepRanges: [{ start: 5, end: 6, rate: 1.5 }, { start: 0, end: 5 }],
    editedDuration: 5.67,
    options: { withAudio: true, format: "mp4", resolution: "original", frameRate: null, duration: 8, pictureEnd: 7.97 },
    chapters: [{ start: 0, title: "Teaser" }, { start: 0.67, title: "Intro" }],
  };
  eq(parseExportRequest(request), request, "out of order, at a speed, with chapters: through as sent");
  eq(parseExportRequest({ ...request, keepRanges: [{ start: 0, end: 1, rate: 1 }] })?.keepRanges, [{ start: 0, end: 1 }], "1× is the default");
  console.log("request: ok");
}

// --- chapters --------------------------------------------------------------------------------
{
  const untitled = (n: number) => `Chapter ${n}`;
  const chapters = tidyChapters(
    [{ start: 75, title: "Second\nline" }, { start: 12.4, title: "" }, { start: 12.4004, title: "dup" }, { start: 500, title: "past" }],
    300,
    untitled
  );
  eq(chapters, [{ start: 12.4, title: "Chapter 1" }, { start: 75, title: "Second line" }], "sorted, inside, one per time, titled, one line");
  const meta = ffmetadata([{ start: 0, title: "A=b;c#d\\e" }, { start: 75, title: "End" }], 300);
  assert(meta.startsWith(";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=75000\ntitle=A\\=b\\;c\\#d\\\\e\n"), `FFMETADATA:\n${meta}`);
  assert(meta.includes("START=75000\nEND=300000\ntitle=End"), "the last to the end");
  eq(chaptersFromStart(chapters, "Intro"), [{ start: 0, title: "Intro" }, ...chapters], "rendered media: an intro at 0:00 before a later first marker");
  eq(chaptersFromStart([{ start: 0.0004, title: "Cold open" }, { start: 9, title: "B" }], "Intro"), [{ start: 0, title: "Cold open" }, { start: 9, title: "B" }], "a marker at the start is the first");
  eq(chaptersFromStart([], "Intro"), [], "no markers, no chapters");
  // A marker a word click put at 0.001 (or anywhere in the first second) starts the edit: no 1 ms intro.
  eq(chaptersFromStart([{ start: 0.001, title: "Welcome" }, { start: 9, title: "B" }], "Intro"), [{ start: 0, title: "Welcome" }, { start: 9, title: "B" }], "a first marker at 0.001: at 0");
  eq(chaptersFromStart([{ start: 0.9, title: "Welcome" }], "Intro"), [{ start: 0, title: "Welcome" }], "inside the first second: at 0, as the YouTube list has it");
  eq(chaptersFromStart([{ start: 1, title: "Later" }], "Intro").map((c) => c.title), ["Intro", "Later"], "from 1 s: an intro before it");
  const vtt = webvttChapters(chapters, 300);
  assert(vtt.startsWith("WEBVTT\n\n1\n00:00:12.400 --> 00:01:15.000\nChapter 1\n\n2\n00:01:15.000 --> 00:05:00.000\nSecond line"), `WebVTT:\n${vtt}`);
  eq(youtubeChapters(chapters, 300, "Intro"), "00:00 Intro\n00:12 Chapter 1\n01:15 Second line", "YouTube: 00:00 first, an intro put there");
  eq(youtubeChapters([{ start: 0.4, title: "Start" }, { start: 3725, title: "Late" }], 4000, "Intro"), "0:00:00 Start\n1:02:05 Late", "a marker at the start is the first; hours when long");
  assert(youtubeChaptersValid([{ start: 0, title: "a" }, { start: 20, title: "b" }, { start: 40, title: "c" }], 60), "three of 10 s or more: valid");
  assert(!youtubeChaptersValid([{ start: 20, title: "b" }, { start: 25, title: "c" }], 60), "too short a chapter: not");
  console.log("chapters: ok");
}

// --- real renders ------------------------------------------------------------------------------
const FPS = 25;
const lossless = (keeps: HeldRange[]): PlanFor => (g, sources) => {
  const plan = buildVideoExport(keeps, { withAudio: true, format: "mp4", frameRate: { num: FPS, den: 1 } }, WASM_ENCODER_TUNING, null, g, sources);
  return { ...plan, codecArgs: ["-r", String(FPS), "-c:v", "ffv1", "-c:a", "pcm_s16le"], ext: "mkv" };
};

/** Max difference between two stretches of audio (mono 48 kHz), after `skip` seconds at each edge. */
function maxDiff(a: Float32Array, b: Float32Array, skip = 0.02): number {
  const n = Math.min(a.length, b.length);
  const edge = Math.round(skip * 48000);
  let worst = 0;
  for (let i = edge; i < n - edge; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  return worst;
}

/**
 * Where `a` sits in `b` (whose first `lead` samples come before where it
 * should start), and how far apart they are there: the best shift within
 * ±`lead` samples, and the max difference at it (edges skipped).
 */
function aligned(a: Float32Array, b: Float32Array, lead: number): { shift: number; diff: number } {
  let best = { shift: 0, diff: Infinity };
  for (let shift = -lead; shift <= lead; shift++) {
    let diff = 0;
    for (let i = 960; i < a.length - 960 && diff < best.diff; i++) diff = Math.max(diff, Math.abs(a[i] - b[lead + shift + i]));
    if (diff < best.diff) best = { shift, diff };
  }
  return best;
}

/**
 * A section slowed late in the source (at 1× its place would run past the
 * media's end) and a slowed copy of the source's end opening the edit,
 * rendered: the Premiere / Resolve file puts every clip where the render
 * plays it — the rendered frame there is the clip's first source frame — the
 * Final Cut file and the Blender plan show every frame the render does, by
 * their own arithmetic (./nleSampling.ts, ./blenderRetiming.ts), with sound
 * and without.
 */
async function slowedLate(bin: string, render: Render, src: string, source: string[], label: (what: string) => string) {
  const edits: Array<[string, HeldRange[]]> = [
    ["slowed late", [{ start: 0, end: 5 }, { start: 5, end: 7, rate: 0.5 }, { start: 7, end: 8 }]],
    ["slowed copy of the end", [{ start: 6, end: 8, rate: 0.5 }, { start: 0, end: 6 }]],
  ];
  for (const [name, keeps] of edits) {
    for (const withAudio of [false, true]) {
      const what = (s: string) => label(`${name}, ${withAudio ? "with" : "without"} audio: ${s}`);
      const edited = keeps.reduce((sum, r) => sum + (r.end - r.start) / (r.rate ?? 1), 0);
      const out = await render(src, {
        request: undefined,
        plan: (g, sources) => ({
          ...buildVideoExport(keeps, { withAudio, format: "mp4", frameRate: { num: FPS, den: 1 } }, WASM_ENCODER_TUNING, null, g, sources),
          codecArgs: ["-r", String(FPS), "-c:v", "ffv1", ...(withAudio ? ["-c:a", "pcm_s16le"] : [])],
          ext: "mkv",
        }),
        ranges: keeps,
        editedDuration: edited,
      });
      const rendered = frameHashes(bin, out.file);
      assert(rendered.length === edited * FPS, what(`${rendered.length} frames, expected ${edited * FPS}`));
      /** Whether the render plays source frame `from` at frame `at`. */
      const plays = (at: number, from: number) => rendered[at] === source[from];
      const options = { keepRanges: keeps, duration: 8, mediaFileName: "talk.mkv", frameRate: "25" as const, withVideo: true, withAudio };
      // FCP7 XML: each clipitem's first frame, and a clipitem of its own for a frame Resolve's nearest whole frame
      // would show past the media's last (the slowed copy's last: 199.75, rounded from whole frames to 200).
      const items = xmemlVideoClips(serializeTimelineXml(options, "premiere"));
      eq(items.filter((c) => !(c.end - c.start === 1 && c.in === 8 * FPS - 1)).length, keeps.length, what("a clipitem per range, and any held frame's"));
      for (const c of items) assert(plays(c.start, c.in), what(`XML: frame ${c.start} is source frame ${c.in}`));
      // Final Cut, by its own sampling of each clip's time map (./nleSampling.ts): every frame the render's.
      const clips = fcpClipFrames(serializeTimelineXml(options, "fcpx"), { num: FPS, den: 1 });
      eq(clips.length, keeps.length, what("an asset-clip per range"));
      for (const clip of clips) clip.shown.forEach((from, j) => assert(plays(clip.at + j, from), what(`FCPXML: frame ${clip.at + j} is source frame ${from}`)));
      // Blender, retimed: by its own arithmetic (./blenderRetiming.ts), every frame the render's.
      const blend = planBlend(keeps, { num: FPS, den: 1 }, { duration: 8 }, { video: true, audio: withAudio });
      assert(blend.frames === rendered.length, what(`Blender's timeline ${blend.frames} frames, the render ${rendered.length}`));
      blenderPicture(blend).forEach((from, at) => assert(plays(at, from), what(`Blender: frame ${at} is source frame ${from}`)));
    }
  }
}

/** The dominant frequency of a tone, from its zero crossings. */
function pitch(s: Float32Array): number {
  let crossings = 0;
  for (let i = 1; i < s.length; i++) if ((s[i - 1] < 0) !== (s[i] < 0)) crossings++;
  return crossings / 2 / (s.length / 48000);
}

async function renders() {
  const bin = nativeBinary();
  if (!bin || !existsSync(bin)) {
    console.log("SKIP sequence renders: native ffmpeg not fetched (bun run fetch:ffmpeg --host)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-sequence-export-"));
  try {
    // Speech (from 1.6 s) over a noise floor, which room tone loops from the
    // quiet lead-in; H.264 video with PCM
    // audio: a seeked read of PCM is bit for bit the source's, so the copy's
    // sound can be compared exactly.
    const src = join(dir, "talk.mkv");
    const made = run(bin, [
      "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=160x120:rate=${FPS}:duration=8`, "-i", SPEECH_FIXTURE,
      "-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.004:duration=8:seed=7",
      "-filter_complex", "[1:a][2:a]amix=inputs=2:duration=shortest:normalize=0[a]",
      "-map", "0:v", "-map", "[a]", "-t", "8", "-c:v", "libx264", "-preset", "ultrafast", "-g", "50",
      "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", src,
    ]);
    assert(made.status === 0, made.stderr);
    // The same speech as AAC in MP4, as phones record it. Its decoder needs a
    // run-in after a seek (lib/exportReaders.ts READER_PREROLL_S), else the
    // copy starts with a click. (Noise isn't mixed in here: AAC codes noise
    // bands as random noise, whose generator restarts at every seek.)
    const aacSrc = join(dir, "talk.mp4");
    const aacMade = run(bin, [
      "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=160x120:rate=${FPS}:duration=8`, "-i", SPEECH_FIXTURE,
      "-filter_complex", "[1:a]atrim=start=4,asetpts=PTS-STARTPTS[a]", "-map", "0:v", "-map", "[a]", "-t", "8",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "50", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", aacSrc,
    ]);
    assert(aacMade.status === 0, aacMade.stderr);
    const tone = join(dir, "tone.m4a");
    assert(run(bin, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=4:sample_rate=48000", "-c:a", "aac", tone]).status === 0, "tone source");
    const source = frameHashes(bin, src);
    assert(source.length === 8 * FPS, `source frames ${source.length}`);
    // A mute on the source's [2.2, 2.6] (the copy plays it too), room tone filling it.
    const muted: AudioRequest = {
      duration: 8,
      curve: { times: [0, 2.19, 2.2, 2.6, 2.61, 8], gains: [1, 1, 0, 0, 1, 1] },
      cleanup: { sample: { start: 0.05, end: 0.45 } },
      fill: { roomTone: { times: [0, 2.19, 2.2, 2.6, 2.61, 8], gains: [0, 0, 1, 1, 0, 0] } },
    };

    for (const [name, render] of [["native", nativeRender(bin, dir)], ["wasm", await wasmRender(dir)]] as [string, Render][]) {
      const label = (what: string) => `${name}: ${what}`;
      // Duplicate: lengths, and the copy is the source's frames and sound.
      const dup = await render(src, { request: undefined, plan: lossless(DUP.ranges), ranges: DUP.ranges, editedDuration: DUP.length });
      const hashes = frameHashes(bin, dup.file);
      assert(Math.abs(hashes.length - DUP.length * FPS) <= 2, label(`duplicate: ${hashes.length} frames, expected ${DUP.length * FPS}`));
      near(audioSeconds(bin, dup.file), DUP.length, label("duplicate: audio length"), 0.05);
      const copyFrames = hashes.slice(3 * FPS, 4 * FPS);
      eq(copyFrames, source.slice(2 * FPS, 3 * FPS), label("the copy's frames are the source's, frame for frame"));
      eq(hashes.slice(4 * FPS, 9 * FPS), source.slice(3 * FPS, 8 * FPS), label("and the media after it carries on from where it was"));
      // Within the container's timestamp precision: Matroska keeps milliseconds,
      // and ffmpeg 5.1 (the wasm core) seeks PCM in it to the block's.
      const copy = aligned(samples(bin, dup.file, 3, 4), samples(bin, src, 1.99, 3.01), Math.round(0.01 * 48000));
      assert(Math.abs(copy.shift) <= 48 && copy.diff < 1e-4, label(`the copy's audio is the source's, sample for sample (shift ${copy.shift}, max difference ${copy.diff.toFixed(6)})`));
      // From AAC: what a decoder run in from before the copy gives, exactly; and
      // where the copy starts, the source's own sound — no click.
      const aac = await render(aacSrc, { request: undefined, plan: lossless(DUP.ranges), ranges: DUP.ranges, editedDuration: DUP.length });
      const aacCopy = samples(bin, aac.file, 3, 4);
      const runIn = seekedSamples(bin, aacSrc, 2 - READER_PREROLL_S, READER_PREROLL_S, 1);
      const exact = maxDiff(aacCopy, runIn);
      assert(exact < 1e-4, label(`from AAC: the copy is the source decoded from its run-in (max difference ${exact.toFixed(6)})`));
      const start = maxDiff(aacCopy.subarray(0, 1200), samples(bin, aacSrc, 2, 2.025), 0.005);
      assert(start < 0.005, label(`no click where the copy starts (max difference ${start.toFixed(5)} over its first 25 ms)`));

      // Move to start: the moved second first, the rest after, frame for frame.
      const move = await render(src, { request: undefined, plan: lossless(MOVE.ranges), ranges: MOVE.ranges, editedDuration: MOVE.length });
      const moved = frameHashes(bin, move.file);
      eq(moved.slice(0, FPS), source.slice(5 * FPS, 6 * FPS), label("moved: [5, 6] plays first"));
      eq(moved.slice(FPS, 6 * FPS), source.slice(0, 5 * FPS), label("then [0, 5]"));
      eq(moved.slice(6 * FPS, 8 * FPS), source.slice(6 * FPS, 8 * FPS), label("then [6, 8]"));

      // The copy sounds like its source: the mute on the source is heard in the copy too, filled with room tone.
      const quiet = await render(src, { request: muted, plan: lossless(DUP.ranges), ranges: DUP.ranges, editedDuration: DUP.length });
      const there = rmsDb(bin, quiet.file, 2.25, 2.55);
      const inCopy = rmsDb(bin, quiet.file, 3.25, 3.55);
      const speech = rmsDb(bin, src, 2.25, 2.55);
      assert(there < speech - 20 && inCopy < speech - 20, label(`muted in place (${there.toFixed(1)}) and in the copy (${inCopy.toFixed(1)}), speech ${speech.toFixed(1)} dBFS`));
      assert(inCopy > -90, label(`room tone fills the copy's mute (${inCopy.toFixed(1)} dBFS)`));

      // Speed: 2× takes half the time, frames every other one, pitch kept.
      const fast = await render(src, { request: undefined, plan: lossless(FAST.ranges), ranges: FAST.ranges, editedDuration: FAST.length });
      const f = frameHashes(bin, fast.file);
      assert(Math.abs(f.length - FAST.length * FPS) <= 2, label(`2×: ${f.length} frames, expected ${FAST.length * FPS}`));
      near(audioSeconds(bin, fast.file), FAST.length, label("2×: audio length"), 0.05);
      // Each output frame of the 2× stretch is two source frames on from the last.
      const at = f.slice(2 * FPS, 3 * FPS).map((h) => source.indexOf(h));
      const steps = at.slice(1).filter((x, k) => x - at[k] === 2).length;
      assert(at.every((x) => x >= 2 * FPS && x < 4 * FPS + 1) && steps >= FPS - 3, label(`2×: every other source frame (${at.join(" ")})`));
      const toneFast: HeldRange[] = [{ start: 0.5, end: 3.5, rate: 2 }];
      const pitched = await render(tone, {
        request: undefined,
        plan: (g, sources) => buildAudioExport(toneFast, { format: "wav" }, g, sources),
        ranges: toneFast,
        editedDuration: 1.5,
      });
      near(audioSeconds(bin, pitched.file), 1.5, label("a 3 s tone at 2×: 1.5 s"), 0.03);
      const hz = pitch(samples(bin, pitched.file, 0.2, 1.3));
      assert(Math.abs(hz - 440) < 10, label(`pitch kept at 2× (${hz.toFixed(1)} Hz)`));
      await slowedLate(bin, render, src, source, label);

      // Chapters, in MP4, WebM and M4A.
      const chapters = ffmetadata([{ start: 0, title: "Teaser" }, { start: 1, title: "Intro" }, { start: 6, title: "Ending" }], MOVE.length);
      for (const format of ["mp4", "webm"] as const) {
        const out = await render(src, {
          request: undefined,
          plan: (g, sources) => buildVideoExport(MOVE.ranges, { withAudio: true, format, frameRate: { num: FPS, den: 1 } }, WASM_ENCODER_TUNING, null, g, sources),
          ranges: MOVE.ranges,
          editedDuration: MOVE.length,
          chapters,
        });
        // As ffmpeg reads them: an ffprobe beside the binary (none ships with the bundled builds) would refuse the
        // -nostats `run` passes, and read nothing.
        const read = run(bin, ["-v", "error", "-i", out.file, "-f", "ffmetadata", "-"]).stdout;
        for (const title of ["Teaser", "Intro", "Ending"]) assert(read.includes(title), label(`${format}: chapter "${title}" in the file:\n${read}`));
      }
      // MP4 and M4A start the first chapter at 0 whatever its START: a first
      // marker after 0:00 keeps its time only behind an intro chapter.
      const later = ffmetadata(chaptersFromStart([{ start: 2, title: "Part" }, { start: 6, title: "Ending" }], "Intro"), MOVE.length);
      for (const [format, plan] of [
        ["m4a", (g, sources) => buildAudioExport(MOVE.ranges, { format: "m4a" }, g, sources)],
        ["mp4", (g, sources) => buildVideoExport(MOVE.ranges, { withAudio: true, format: "mp4", frameRate: { num: FPS, den: 1 } }, WASM_ENCODER_TUNING, null, g, sources)],
      ] as const satisfies readonly (readonly [string, PlanFor])[]) {
        const out = await render(src, { request: undefined, plan, ranges: MOVE.ranges, editedDuration: MOVE.length, chapters: later });
        const meta = run(bin, ["-v", "error", "-i", out.file, "-f", "ffmetadata", "-"]).stdout;
        const starts = [...meta.matchAll(/START=(\d+)\nEND=\d+\ntitle=(\w+)/g)].map((m) => `${m[2]}@${m[1]}`);
        eq(starts, ["Intro@0", "Part@2000", "Ending@6000"], label(`${format}: chapters where the markers are`));
      }
      const m4a = await render(src, {
        request: undefined,
        plan: (g, sources) => buildAudioExport(MOVE.ranges, { format: "m4a" }, g, sources),
        ranges: MOVE.ranges,
        editedDuration: MOVE.length,
        chapters,
      });
      const m4aMeta = run(bin, ["-v", "error", "-i", m4a.file, "-f", "ffmetadata", "-"]).stdout;
      assert(m4aMeta.includes("title=Intro") && m4aMeta.includes("START=1000"), label(`m4a chapters:\n${m4aMeta}`));
      console.log(`${name}: duplicate, move, mute in the copy, speed, slowed late (placed as rendered) and chapters rendered`);
    }

    await pictureEnds(bin, dir);
    await onTheGrid(bin, [["native", nativeRender(bin, dir)], ["wasm", await wasmRender(dir)]], dir);
    await memory(bin, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A section near the end of a 40 s 720p recording moved to the start, against
 * the same recording exported in order: the readers keep the peak where it
 * was. One input feeding every trim would hold 30 s of decoded 720p frames —
 * over a gigabyte.
 */
async function memory(bin: string, dir: string) {
  const src = join(dir, "long.mp4");
  const made = run(bin, [
    "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=40",
    "-f", "lavfi", "-i", "sine=frequency=300:duration=40:sample_rate=48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-pix_fmt", "yuv420p", "-c:a", "aac", src,
  ]);
  assert(made.status === 0, made.stderr);
  const inOrder: HeldRange[] = [{ start: 0, end: 40 }];
  const moved: HeldRange[] = [{ start: 30, end: 36 }, { start: 0, end: 30 }, { start: 36, end: 40 }];
  const plan = (keeps: HeldRange[]): PlanFor => (g, sources) =>
    buildVideoExport(keeps, { withAudio: true, frameRate: { num: 30, den: 1 } }, { x264Preset: "ultrafast" }, null, g, sources);
  const native = nativeRender(bin, dir);
  const base = await native(src, { request: undefined, plan: plan(inOrder), ranges: inOrder, editedDuration: 40 });
  const move = await native(src, { request: undefined, plan: plan(moved), ranges: moved, editedDuration: 40 });
  const mb = (b: number) => `${Math.round(b / 1e6)} MB`;
  assert(base.peakBytes > 0, "native peak measured");
  // Joined frames wait for nothing: a render holds a few frames at a time, never a stretch of the source.
  assert(base.peakBytes < 600e6, `native: in order ${mb(base.peakBytes)}`);
  assert(move.peakBytes < base.peakBytes + 250e6, `native: moved ${mb(move.peakBytes)} vs in order ${mb(base.peakBytes)}`);
  const wasm = await wasmRender(dir);
  const wBase = await wasm(src, { request: undefined, plan: plan(inOrder), ranges: inOrder, editedDuration: 40 });
  const wMove = await wasm(src, { request: undefined, plan: plan(moved), ranges: moved, editedDuration: 40 });
  assert(wMove.peakBytes < wBase.peakBytes + 250e6, `wasm: moved heap ${mb(wMove.peakBytes)} vs in order ${mb(wBase.peakBytes)}`);
  assert(wBase.peakBytes < 600e6, `wasm: in order, heap ${mb(wBase.peakBytes)}`);
  near(audioSeconds(bin, wMove.file), 40, "wasm: the moved export is the whole recording", 0.1);
  console.log(
    `memory: native peak ${mb(move.peakBytes)} moved vs ${mb(base.peakBytes)} in order; ` +
      `wasm heap ${mb(wMove.peakBytes)} vs ${mb(wBase.peakBytes)}`
  );
}

/** Where each kind of file's picture ends, read by each engine as the app reads it (lib/pictureEnd.ts). */
async function pictureEnds(bin: string, dir: string) {
  for (const c of pictureEndCases(bin, dir)) {
    for (const [engine, end] of [["native", await nativePictureEnd(bin, c.path, dir)], ["wasm", await wasmPictureEnd(c.path)]] as const) {
      if (c.end === null) eq(end, null, `${engine}, ${c.name}: no picture`);
      else near(end ?? Number.NaN, c.end, `${engine}, ${c.name}: where the picture ends`, c.tolerance);
    }
  }
  console.log("picture end: both engines, every kind of file");
}

/** Edits whose cuts fall anywhere in a frame, on an 8 s source. */
const GRID_EDITS: Array<[string, HeldRange[]]> = [
  ["two cuts on exact half frames", [{ start: 0.25, end: 1.1 }, { start: 2.25, end: 3.1 }, { start: 4, end: 5 }]],
  ["a pause, then cuts on half frames", [{ start: 0, end: 1, holdAfter: { seconds: 0.75 } }, { start: 1.25, end: 2.1 }, { start: 3.25, end: 4.1 }, { start: 5, end: 6 }]],
  ["1.5× and 0.5× mid-frame, a pause after the slowed one", [{ start: 0.2, end: 1.15, rate: 1.5 }, { start: 1.3, end: 2.05, rate: 0.5, holdAfter: { seconds: 0.5 } }, { start: 2.5, end: 3.0167 }]],
  ["copies out of order, one at 1.5×", [{ start: 5.25, end: 6.1 }, { start: 0.1, end: 2.05 }, { start: 1.0167, end: 1.55, rate: 1.5 }, { start: 6.5, end: 7.9 }]],
  ["a pause opening the edit, and the media's end", [{ start: 3.05, end: 3.6, holdBefore: { seconds: 0.4 } }, { start: 7.25, end: 8, holdAfter: { seconds: 0.3 } }]],
];

/**
 * Edits running to the end of a source whose picture ends before its sound: the review's. Nothing cut, the range
 * starts in the source's first frame and can't start a frame earlier: its last frames hold the picture's last.
 */
const END_EDITS: Array<[string, HeldRange[]]> = [
  ["to the end at 1×", [{ start: 0, end: 3 }, { start: 5, end: 8 }]],
  ["0.5× to the end, a pause after", [{ start: 0, end: 3 }, { start: 6, end: 8, rate: 0.5, holdAfter: { seconds: 0.3 } }]],
  ["nothing cut", [{ start: 0, end: 8 }]],
  ["nothing cut, at 0.5×", [{ start: 0, end: 8, rate: 0.5 }]],
];

/**
 * Every edit of {@link GRID_EDITS} rendered by each engine from a stripe clip
 * (tests/stripeClip.ts): what a player shows at each frame is the grid's
 * source frame, every frame is stored on its own frame (none moved a frame
 * early, none left for the player to hold), both engines alike — and the
 * sound heard in the middle of each frame is from that frame (within half a
 * frame of its middle; at a speed, within the half frame `atempo` keeps its
 * own time to).
 * And sources whose picture ends before their sound ({@link END_EDITS}), on
 * the grid of the picture each engine reads (lib/pictureEnd.ts): no frame
 * past its last, the last held.
 */
async function onTheGrid(bin: string, engines: Array<[string, Render]>, dir: string) {
  // `frames`: the picture's (an 8 s clip cut to its shortest stream has 239 at 29.97 fps); `sound`: sound running past it.
  const grids: Array<{ text: string; rate: FrameRate; seconds: number; frames: number; sound?: boolean; edits: Array<[string, HeldRange[]]> }> = [
    { text: "30", rate: { num: 30, den: 1 }, seconds: 8, frames: 240, edits: GRID_EDITS },
    { text: "30000/1001", rate: { num: 30000, den: 1001 }, seconds: 8, frames: 239, edits: GRID_EDITS.slice(1, 3) },
    { text: "30000/1001", rate: { num: 30000, den: 1001 }, seconds: 8, frames: 239, sound: true, edits: END_EDITS },
    { text: "30", rate: { num: 30, den: 1 }, seconds: 8.01, frames: 240, sound: true, edits: [["0.5× to the end", [{ start: 0, end: 3 }, { start: 7, end: 8.01, rate: 0.5 }]]] },
    { text: "30", rate: { num: 30, den: 1 }, seconds: 8.02, frames: 240, sound: true, edits: [["nothing cut", [{ start: 0, end: 8.02 }]]] },
  ];
  for (const { text, rate, seconds, frames, sound, edits } of grids) {
    const fps = rate.num / rate.den;
    const src = join(dir, `stripe-${rate.num}-${seconds}${sound ? "-sound" : ""}.mov`);
    makeStripeClip(bin, src, seconds, text, sound ? frames : undefined);
    // Where its picture ends, each engine's reading.
    const native = await nativePictureEnd(bin, src, dir);
    const wasm = await wasmPictureEnd(src);
    near(native ?? Number.NaN, (frames * rate.den) / rate.num, `${text} fps, ${frames} frames: the picture's end`);
    near(wasm ?? Number.NaN, native ?? Number.NaN, `${text} fps: both engines read it alike`, 1e-9);
    const pictureEnd = native!;
    for (const [name, keeps] of edits) {
      const grid = frameGrid(keeps, rate, { duration: pictureEnd });
      const want = gridSourceFrames(grid);
      if (sound) assert(Math.max(...want) === frames - 1, `${text} fps, ${name}: to the picture's last frame, ${frames - 1}`);
      const edited = grid.segments.reduce((sum, g) => sum + g.timing.ticks / TICKS_PER_SECOND + (g.timing.beforeMs + g.timing.afterMs) / 1000, 0);
      const seen: string[] = [];
      for (const [engine, render] of engines) {
        const what = (s: string) => `${engine}, ${text} fps, ${name}: ${s}`;
        const out = await render(src, {
          request: undefined,
          plan: (g, sources) => ({
            ...buildVideoExport(keeps, { withAudio: true, format: "mp4", frameRate: rate, duration: seconds, pictureEnd }, WASM_ENCODER_TUNING, null, g, sources),
            codecArgs: [...frameRateArgs(rate), "-c:v", "ffv1", "-c:a", "pcm_s16le"],
            ext: "mkv",
          }),
          ranges: keeps,
          editedDuration: edited,
        });
        const shown = shownFrames(bin, out.file, fps);
        eq(shown.frames, want, what("the grid's source frame at every frame"));
        assert(shown.stored === want.length && shown.gaps.length === 0 && shown.offGrid === 0, what(`every frame stored on its own (${shown.stored} stored, gaps ${shown.gaps}, ${shown.offGrid} off the grid)`));
        // The sound in the middle of each frame: the source its range's sound reaches there (its moment, in source
        // frames), which the grid shows the frame of (a tie the frame before). A clip reaching the picture's last
        // frame starts a source frame earlier rather than show one past it, and one that can't (it starts in the
        // source's first) holds the picture's last frame (lib/frameGrid.ts): a frame further.
        const momentAt = (k: number) => {
          const s = grid.segments.find((g) => k >= g.frame + g.lead && k < g.frame + g.lead + g.frames);
          if (!s) return null;
          const at = (s.at * fps) / TICKS_PER_SECOND;
          return { moment: (s.timing.startMs * fps) / 1000 + ((k + 0.5 - at) * s.speed.p) / s.speed.q, retimed: s.speed.p !== s.speed.q };
        };
        const heard = heardSourceTimes(bin, out.file, want.map((_, k) => (k + 0.5) / fps));
        let checked = 0;
        heard.forEach((t, k) => {
          if (t === null) return;
          const at = momentAt(k);
          if (at?.retimed) {
            // Through `atempo`: its moment, within the half frame its splices wander (as tests/vfr-export-test.ts has
            // it), the picture being the grid's (above). Not read within 0.1 s of the source's whole seconds, where
            // the time code jumps and a time stretch's window mixes both sides of it (tests/blend-render-test.ts).
            const second = at.moment / fps;
            if (Math.abs(second - Math.round(second)) < 0.1) return;
            checked++;
            assert(Math.abs(t * fps - at.moment) <= 0.5, what(`frame ${k}: the sound ${(t * fps - at.moment).toFixed(3)} frames from its moment`));
            return;
          }
          checked++;
          // At 1×, against the frame shown: within half a frame of its middle, a frame further where it's ahead.
          const ahead = at ? Math.floor(at.moment - 1e-9) - want[k] : 0;
          const off = t * fps - (shown.frames[k] + 0.5);
          assert(Math.abs(off - ahead) <= 0.5 + 0.02, what(`frame ${k}: the sound ${off.toFixed(3)} frames from the picture`));
        });
        assert(checked > want.length / 2, what(`the sound read at ${checked} of ${want.length} frames`));
        seen.push(JSON.stringify(shown.frames));
      }
      assert(seen.every((s) => s === seen[0]), `${text} fps, ${name}: both engines show the same frames`);
    }
  }
  // The edit that found it: ffmpeg 7.0 started its later clips a frame early (t26, t51) where 5.1 and Blender
  // had them (t27, t52), and ran a frame short; on the grid they start at t27 and t52, 81 frames in all.
  const repro = frameGrid(GRID_EDITS[0][1], { num: 30, den: 1 }, { duration: 8 });
  eq([repro.frames, ...repro.segments.map((g) => g.frame + 1)], [81, 1, 27, 52], "the half-frame cuts: 81 frames, clips at t1, t27, t52");
  console.log("frame grid: both engines frame for frame, sound in sync");
}

renders()
  .then(() => console.log("ALL SEQUENCE EXPORT TESTS PASSED"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
