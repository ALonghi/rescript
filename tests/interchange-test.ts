/**
 * Copies, speed and markers in the interchange files (lib/serializeTimeline.ts,
 * lib/interchange/nleExtras.ts):
 * - FCPXML: a copy is a clip at its source range; a retimed clip gets a
 *   linear `timeMap` and its start on its own clock; markers become chapter
 *   markers in the clip or gap they fall in;
 * - Premiere / Resolve XML: a retimed clipitem plays its whole source range
 *   (`in`–`out`) over its timeline span with Time Remap at its speed; markers
 *   on the sequence;
 * - Reaper: play rate and project markers; Samplitude and AAF: no speed, the
 *   clip keeps its place and length;
 * - a section slowed late in the source (longer on the timeline than the
 *   media has left): written, every clip where the render plays it;
 * - retimed clips frame for frame, by each editor's own sampling
 *   (./nleSampling.ts): FCP shows the render's source frame on every frame;
 *   Premiere and Resolve, from whole source frames, within one of it;
 * - the picture's end (lib/pictureEnd.ts): an NTSC clip's 239 frames under
 *   8 s of sound, 240 frames under 8.01 s — no clip shows a frame past the
 *   picture's last; a video stopping long before its sound — its clips there
 *   still play their sound;
 * - a marker in the edit's last frame inside the clip that frame is in;
 * - thousands of clips and markers written in well under a second;
 * and that each file still reads back (the library's own readers).
 * Run: bun tests/interchange-test.ts
 */
import { aafPlan } from "../lib/aaf/aafPlan";
import { readFCPXML } from "../node_modules/@chatoctopus/timeline/dist/fcpxml/reader.js";
import { readXMEML } from "../node_modules/@chatoctopus/timeline/dist/xmeml/reader.js";
import type { FrameRate, HeldRange } from "../lib/exportArgs";
import { frameGrid, gridSourceFrames, mediaFrames, pictureFrames } from "../lib/frameGrid";
import { fcpTime, spineOf } from "../lib/interchange/nleExtras";
import {
  serializeReaperRpp,
  serializeSamplitudeEdl,
  serializeTimelineXml,
  type TimelineExportOptions,
  type TimelineFrameRate,
} from "../lib/serializeTimeline";
import { fcpClipFrames, xmemlFrame, xmemlLinkProblems, xmemlSoundClips, xmemlVideoClips } from "./nleSampling";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

/**
 * Played: [0, 2], a 1 s pause, a copy of [1, 2] (out of order), [2, 6] at 2×.
 * On the timeline: 0–2, gap 2–3, copy 3–4, 2× clip 4–6.
 */
const RANGES: HeldRange[] = [
  { start: 0, end: 2, holdAfter: { seconds: 1 } },
  { start: 1, end: 2 },
  { start: 2, end: 6, rate: 2 },
];
const MARKERS = [
  { start: 0, name: "Intro" },
  { start: 2.48, name: "In the pause" },
  { start: 3.52, name: "Teaser & more" },
  { start: 5, name: "Fast" },
];
const options: TimelineExportOptions = {
  keepRanges: RANGES,
  markers: MARKERS,
  duration: 10,
  mediaFileName: "talk.mp4",
  frameRate: "25",
  withVideo: true,
  withAudio: true,
};
const FPS = { num: 25, den: 1 };

// --- the spine as the writers lay it out -----------------------------------------------------
{
  eq(
    spineOf(RANGES).map((i) => [i.kind, i.offset, i.length]),
    [["clip", 0, 2], ["gap", 2, 1], ["clip", 3, 1], ["clip", 4, 2]],
    "clips at their timeline length, gaps for pauses"
  );
  eq([fcpTime(0, FPS), fcpTime(1.5, FPS), fcpTime(1.5, { num: 30, den: 1 }), fcpTime(0.04, FPS), fcpTime(3, { num: 30000, den: 1001 })], ["0s", "38/25s", "3/2s", "1/25s", "3003/1000s"], "FCP times, on the frame grid");
  console.log("spine: ok");
}

// --- FCPXML ---------------------------------------------------------------------------------------
{
  const xml = serializeTimelineXml(options, "fcpx");
  const clips = [...xml.matchAll(/<asset-clip [^>]*>/g)].map((m) => m[0]);
  eq(clips.length, 3, "three clips");
  assert(/offset="3s" duration="1s" start="1s"/.test(clips[1]), `the copy plays its source from 1 s at 3 s:\n${clips[1]}`);
  // The 2× clip starts where the render does (lib/frameGrid.ts): its first frame shows the source frame its sound
  // reaches in the middle of it — 2.04 s, where frame 50 ends and 51 starts: the earlier — 1 s on its own clock.
  assert(/offset="4s" duration="2s" start="1s"/.test(clips[2]), `the 2× clip: 2 s long, from the render's first frame on its own clock:\n${clips[2]}`);
  assert(/<sequence duration="6s"/.test(xml), "the sequence: everything on it");
  // Through the render's positions (lib/frameGrid.ts), half a step into the frames it shows: source frame 50.5 on
  // its first frame (1 s on its clock), so FCP, rounding each frame's down, shows 50, 52, … 148, as the render does —
  // and on over the media: from its clock's 0 (source frame 0.5) to the asset's end (frame 250, at 4.99 s).
  assert(
    xml.includes('<timept time="0s" value="1/50s" interp="linear"/>') && xml.includes('<timept time="499/100s" value="10s" interp="linear"/>'),
    `the 2× clip's time map, over the media:\n${xml}`
  );
  assert(xml.includes('<chapter-marker start="0s" duration="1/25s" value="Intro" posterOffset="0s"/>'), "a marker at the start of the first clip");
  assert(/<gap [^>]*>\s*<chapter-marker start="12\/25s"[^>]*value="In the pause"/.test(xml), `a marker in the gap, at its own time:\n${xml}`);
  assert(xml.includes('<chapter-marker start="38/25s" duration="1/25s" value="Teaser &amp; more"'), "in the copy: 1.52 s on the source's clock, escaped");
  assert(xml.includes('<chapter-marker start="2s" duration="1/25s" value="Fast"'), "in the 2× clip: 1 s in, on its own clock (start 1 s)");
  const read = readFCPXML(xml);
  const items = read.timeline.tracks[0].items;
  eq(items.map((i) => i.kind), ["clip", "gap", "clip", "clip"], "reads back: clips and the gap in order");
  console.log("fcpxml: ok");
}

// --- Premiere / Resolve XML ------------------------------------------------------------------------
{
  for (const format of ["premiere", "resolve"] as const) {
    const xml = serializeTimelineXml(options, format);
    const items = [...xml.matchAll(/<clipitem id="clipitem-video-(\d+)">([\s\S]*?)<\/clipitem>/g)];
    eq(items.length, 3, `${format}: three video clipitems`);
    const field = (body: string, tag: "start" | "end" | "in" | "out") => {
      const open = body.indexOf(`<${tag}>`);
      return Number(body.slice(open + tag.length + 2, body.indexOf(`</${tag}>`, open)));
    };
    const copy = items[1][2];
    eq([field(copy, "start"), field(copy, "end"), field(copy, "in"), field(copy, "out")], [75, 100, 25, 50], `${format}: the copy, from source 1 s at 3 s`);
    const fast = items[2][2];
    eq([field(fast, "start"), field(fast, "end"), field(fast, "in"), field(fast, "out")], [100, 150, 50, 150], `${format}: 2×: 2 s of timeline, 4 s of source from the render's first frame`);
    assert(fast.includes("<effectid>timeremap</effectid>") && /<parameterid>speed<\/parameterid>\s*<name>speed<\/name>\s*<value>200<\/value>/.test(fast), `${format}: Time Remap at 200 %`);
    assert(!copy.includes("timeremap"), `${format}: none on a 1× clip`);
    const markers = [...xml.matchAll(/<marker>\s*<comment\/>\s*<name>([^<]*)<\/name>\s*<in>(\d+)<\/in>/g)].map((m) => [m[1], Number(m[2])]);
    eq(markers, [["Intro", 0], ["In the pause", 62], ["Teaser &amp; more", 88], ["Fast", 125]], `${format}: sequence markers on the frame grid`);
    const read = readXMEML(xml);
    assert(read.timeline.tracks.length >= 1, `${format}: reads back`);
  }
  console.log("xmeml: ok");
}

// --- slowed late in the source ---------------------------------------------------------------------
{
  // A 60 s source with [45, 55] at half speed (20 s of timeline, past the media's end at 1×),
  // and a copy of its last 10 s, slowed, opening the edit. The writers check each clip's source
  // range against the media; it's in source time, so both pass, and each clip plays where the
  // render plays it.
  const late: TimelineExportOptions = {
    keepRanges: [{ start: 0, end: 45 }, { start: 45, end: 55, rate: 0.5 }, { start: 55, end: 60 }],
    duration: 60,
    mediaFileName: "talk.mp4",
    frameRate: "25",
    withVideo: true,
    withAudio: true,
  };
  const copy: TimelineExportOptions = { ...late, keepRanges: [{ start: 50, end: 60, rate: 0.5 }, { start: 0, end: 60 }] };
  /** Each video clipitem's first `<start>`, `<end>`, `<in>` and `<out>` (its own, ahead of its file). */
  const spans = (xml: string) =>
    [...xml.matchAll(/<clipitem id="clipitem-video-\d+">([\s\S]*?)<\/clipitem>/g)].map((m) =>
      (["start", "end", "in", "out"] as const).map((tag) => {
        const open = m[1].indexOf(`<${tag}>`);
        return Number(m[1].slice(open + tag.length + 2, m[1].indexOf(`</${tag}>`, open)));
      })
    );
  for (const format of ["premiere", "resolve"] as const) {
    const xml = serializeTimelineXml(late, format);
    eq(spans(xml), [[0, 1125, 0, 1125], [1125, 1625, 1125, 1375], [1625, 1750, 1375, 1500]], `${format}: the slowed clip 20 s long from 10 s of source, the rest after it`);
    assert(/<duration>1750<\/duration>[\s\S]*?<out>1750<\/out>/.test(xml.slice(0, xml.indexOf("<media>"))), `${format}: the sequence is 70 s`);
    // Its last frame shows source frame 1499 (1499.75): from whole frames at 50 %, Resolve takes the nearest, 1250 +
    // 249.5 rounded, 1500, past the media's last — so that frame is a clipitem of its own, frame 1499 at 1×.
    eq(spans(serializeTimelineXml(copy, format)), [[0, 499, 1250, 1500], [499, 500, 1499, 1500], [500, 2000, 0, 1500]], `${format}: a slowed copy of the source's end`);
    assert(readXMEML(xml).timeline.tracks.length >= 1, `${format}: reads back`);
  }
  const fcpx = serializeTimelineXml(late, "fcpx");
  const clips = [...fcpx.matchAll(/<asset-clip [^>]*>/g)].map((m) => m[0]);
  assert(/offset="45s" duration="20s" start="90s"/.test(clips[1]), `FCPXML: the slowed clip 20 s long, from 45 s of source on its own clock:\n${clips[1]}`);
  assert(/offset="65s" duration="5s" start="55s"/.test(clips[2]), `FCPXML: the rest after it:\n${clips[2]}`);
  // The writer's own time reads "60/1s"; FCP takes it as it takes "60s".
  assert(/<asset [^>]*duration="60\/1s"/.test(fcpx) && /<sequence duration="70s"/.test(fcpx), `FCPXML: the asset is the media, the sequence the edit:\n${fcpx}`);
  // Half speed through its first frame's source frame 1125.25 (90 s on its clock): 1125, 1125, 1126, 1126, … — from
  // its clock's 0 (source frame 0.25) to the asset's end, 60 s, at 119.98 s.
  assert(
    fcpx.includes('<timept time="0s" value="1/100s" interp="linear"/>') && fcpx.includes('<timept time="5999/50s" value="60s" interp="linear"/>'),
    `FCPXML: a half-speed time map over the media:\n${fcpx}`
  );
  eq(readFCPXML(fcpx).timeline.tracks[0].items.length, 3, "FCPXML: reads back");
  const copiedXml = serializeTimelineXml(copy, "fcpx");
  const copied = [...copiedXml.matchAll(/<asset-clip [^>]*>/g)].map((m) => m[0]);
  assert(/offset="0s" duration="20s" start="100s"/.test(copied[0]) && /offset="20s" duration="60s" start="0s"/.test(copied[1]), `FCPXML: a slowed copy of the source's end:\n${copied.join("\n")}`);
  // Its sound ends at 120 s on its clock, a quarter frame after the line reaches the asset's end: the map holds that
  // end there rather than run past it, after its last frame's start (119.96 s), so no frame changes.
  assert(
    copiedXml.includes('<timept time="5999/50s" value="60s" interp="linear"/>\n') && copiedXml.includes('<timept time="120s" value="60s" interp="linear"/>'),
    `FCPXML: the map to the clip's out point, never past the asset's end:\n${copiedXml}`
  );
  console.log("slowed late in the source: ok");
}

// --- Reaper, Samplitude, AAF ------------------------------------------------------------------------
{
  const rpp = serializeReaperRpp(options);
  const items = rpp.split("<ITEM").slice(1);
  eq(items.map((i) => Number(/POSITION ([\d.]+)/.exec(i)![1])), [0, 3, 4], "Reaper: positions, the pause a gap");
  eq(items.map((i) => Number(/LENGTH ([\d.]+)/.exec(i)![1])), [2, 1, 2], "Reaper: timeline lengths");
  eq(items.map((i) => Number(/SOFFS ([\d.]+)/.exec(i)![1])), [0, 1, 2], "Reaper: source offsets (the copy from 1 s)");
  eq(items.map((i) => Number(/PLAYRATE ([\d.]+)/.exec(i)![1])), [1, 1, 2], "Reaper: the 2× item's play rate");
  assert(rpp.includes('MARKER 1 0 "Intro" 0 0 1') && rpp.includes('MARKER 4 5 "Fast" 0 0 1'), `Reaper: project markers:\n${rpp.slice(0, 400)}`);
  const edl = serializeSamplitudeEdl({ ...options, audioRate: 1000 });
  const rows = edl.split("\n").filter((l) => /^\s+1\s+1\s/.test(l)).map((l) => l.trim().split(/\s+/).map(Number));
  eq(rows.map((r) => [r[2], r[3], r[4], r[5]]), [[0, 2000, 0, 2000], [3000, 4000, 1000, 2000], [4000, 6000, 2000, 4000]], "Samplitude: no speed, the clip keeps its place and length");
  const aaf = aafPlan(RANGES, FPS, options, MARKERS);
  eq(aaf.picture, [
    { kind: "clip", start: 0, length: 50 },
    { kind: "filler", length: 25 },
    { kind: "clip", start: 25, length: 25 },
    { kind: "speed", length: 50, start: 50, sourceLength: 99, ratio: { num: 50, den: 99 }, speed: { num: 2, den: 1 }, from: { num: 1, den: 2 }, to: { num: 201, den: 2 } },
  ], "AAF picture, in frames: Filler for the pause; the 2× clip Motion Control over the 99 source frames it shows, from the render's first");
  eq(aaf.sound, [
    { kind: "clip", start: 0, length: 50 },
    { kind: "filler", length: 25 },
    { kind: "clip", start: 25, length: 25 },
    { kind: "clip", start: 50, length: 50 },
  ], "AAF sound: no speed, the 2× clip's own audio at 1× for its place");
  eq(aaf.markers.map((m) => m.position), [0, 62, 88, 125], "AAF markers on the frames their times round to");
  console.log("daw formats: ok");
}

const RATES: Record<TimelineFrameRate, FrameRate> = {
  "23.976": { num: 24000, den: 1001 },
  "24": { num: 24, den: 1 },
  "25": { num: 25, den: 1 },
  "29.97": { num: 30000, den: 1001 },
  "30": { num: 30, den: 1 },
  "50": { num: 50, den: 1 },
  "59.94": { num: 60000, den: 1001 },
  "60": { num: 60, den: 1 },
};

/** Options for `keepRanges` of media `duration` long (its picture ending at `pictureEnd`), at `frameRate`. */
function edit(keepRanges: HeldRange[], frameRate: TimelineFrameRate, duration: number, pictureEnd?: number): TimelineExportOptions {
  return { keepRanges, duration, pictureEnd, mediaFileName: "talk.mp4", frameRate, withVideo: true, withAudio: true };
}

// --- retimed clips, frame for frame, by each editor's sampling ---------------------------------------
{
  const edits: Array<[string, TimelineExportOptions]> = [
    // The review's: FCP showed 36, 40, 44… where the render shows 34, 38, 42…, and 49, 50, 52, 53… for 50, 52, 53, 55….
    ["4× from 1.1 s", edit([{ start: 1.1, end: 5.1, rate: 4 }], "30", 10)],
    ["1.5× from 2 s", edit([{ start: 2, end: 5, rate: 1.5 }], "25", 10)],
    ["every preset, a pause", edit([{ start: 0.2, end: 1.15, rate: 1.5 }, { start: 1.3, end: 2.05, rate: 0.5, holdAfter: { seconds: 0.5 } }, { start: 2.5, end: 3.0167 }, { start: 3.25, end: 4.45, rate: 0.75 }, { start: 5, end: 6.2, rate: 2 }, { start: 6.3, end: 7.4, rate: 1.25 }], "29.97", 8)],
    ["typed speeds", edit([{ start: 0.5, end: 30, rate: 1.37 }, { start: 31.25, end: 40, rate: 0.63 }], "23.976", 40)],
    ["slowed to the media's end", edit([{ start: 0, end: 8 }, { start: 8, end: 10, rate: 0.5 }], "59.94", 10)],
    ["copies at speed, a pause first", edit([{ start: 5.25, end: 6.1, rate: 0.75, holdBefore: { seconds: 0.4 } }, { start: 0.1, end: 2.05 }, { start: 1.0167, end: 1.55, rate: 1.5 }], "50", 8)],
  ];
  let premiereOff = 0;
  let resolveOff = 0;
  let retimed = 0;
  for (const [name, options] of edits) {
    const fps = RATES[options.frameRate];
    const want = gridSourceFrames(frameGrid(options.keepRanges, fps, { duration: options.duration }));
    const fcp = fcpClipFrames(serializeTimelineXml(options, "fcpx"), fps);
    eq(fcp.length, options.keepRanges.length, `${name}: every clip`);
    for (const clip of fcp) eq(clip.shown, want.slice(clip.at, clip.at + clip.frames), `${name}: FCP shows the render's source frame on every frame of the clip at ${clip.at}`);
    // FCP7 XML can't say how far into its first source frame the render's position is: whole frames from `in`, at
    // the speed. Its first frame the render's; the rest within one of it — exactly at 1× and whole speeds.
    for (const format of ["premiere", "resolve"] as const) {
      const sampling = format === "premiere" ? "floor" : "nearest";
      for (const clip of xmemlVideoClips(serializeTimelineXml(options, format))) {
        const whole = clip.speed.n % clip.speed.d === BigInt(0);
        for (let j = 0; j < clip.end - clip.start; j++) {
          const off = xmemlFrame(clip, j, sampling) - want[clip.start + j];
          assert(Math.abs(off) <= (j === 0 || whole ? 0 : 1), `${name}, ${format}: frame ${j} of the clip at ${clip.start} is ${off} from the render's`);
          if (!whole) {
            if (format === "premiere") premiereOff += off === 0 ? 0 : 1;
            else resolveOff += off === 0 ? 0 : 1;
            if (format === "premiere") retimed++;
          }
        }
      }
    }
  }
  console.log(`retimed frame for frame: FCP every frame; FCP7 XML at fractional speeds, ${premiereOff}/${retimed} frames one off by Premiere's sampling, ${resolveOff}/${retimed} by Resolve's`);
}

// --- the picture's end --------------------------------------------------------------------------------
{
  const ntsc = (239 * 1001) / 30000;
  const ends: Array<[string, TimelineExportOptions, number]> = [
    ["NTSC: 239 frames under 8 s of sound", edit([{ start: 0, end: 3 }, { start: 5, end: 8 }], "29.97", 8, ntsc), 239],
    ["NTSC: 0.5× to the end and a pause", edit([{ start: 0, end: 3 }, { start: 6, end: 8, rate: 0.5, holdAfter: { seconds: 0.3 } }], "29.97", 8, ntsc), 239],
    ["240 frames under 8.01 s, 0.5× to the end", edit([{ start: 0, end: 3 }, { start: 7, end: 8.01, rate: 0.5 }], "30", 8.01, 8), 240],
    // The review's: nothing cut, a range from the source's first frame, which the grid can't start a frame earlier.
    ["NTSC: nothing cut", edit([{ start: 0, end: 8 }], "29.97", 8, ntsc), 239],
    ["NTSC: nothing cut, at 0.5×", edit([{ start: 0, end: 8, rate: 0.5 }], "29.97", 8, ntsc), 239],
    ["240 frames under 8.02 s: nothing cut", edit([{ start: 0, end: 8.02 }], "30", 8.02, 8), 240],
    ["240 frames under 8.02 s: nothing cut, at 0.5×", edit([{ start: 0, end: 8.02, rate: 0.5 }], "30", 8.02, 8), 240],
  ];
  for (const [name, options, frames] of ends) {
    const fps = RATES[options.frameRate];
    eq(pictureFrames(options.pictureEnd!, fps), frames, `${name}: the picture's frames`);
    const grid = frameGrid(options.keepRanges, fps, options);
    const want = gridSourceFrames(grid);
    assert(want.every((f) => f < frames), `${name}: the render shows none past the picture's last`);
    // Before, the grid took the duration's 240 or 241 frames (mediaFrames): a clip reaching the end showed one past the picture.
    const before = (mediaFrames(options.duration, fps) * fps.den) / fps.num;
    assert(gridSourceFrames(frameGrid(options.keepRanges, fps, { duration: before })).some((f) => f >= frames), `${name}: the duration's frames reach past the picture`);
    // FCP: every frame the render's, the held ones too; every frame of the edit on a clip.
    const fcp = fcpClipFrames(serializeTimelineXml(options, "fcpx"), fps);
    for (const clip of fcp) eq(clip.shown, want.slice(clip.at, clip.at + clip.frames), `${name}: FCP shows the render's frames, none past the picture's last`);
    eq(fcp.reduce((n, c) => n + c.frames, 0), grid.frames - grid.segments.reduce((n, s) => n + s.lead + s.hold, 0), `${name}: FCP's clips cover the render's frames`);
    // FCP7 XML: no clipitem's source past the picture, nor either editor's sampling of it; at 1× the render's frames.
    for (const format of ["premiere", "resolve"] as const) {
      const clips = xmemlVideoClips(serializeTimelineXml(options, format));
      assert(clips.every((c) => c.out <= frames), `${name}, ${format}: no clipitem's source past the picture (${clips.map((c) => c.out)})`);
      for (const c of clips) {
        for (let j = 0; j < c.end - c.start; j++) {
          for (const sampling of ["floor", "nearest"] as const) {
            const shown = xmemlFrame(c, j, sampling);
            assert(shown < frames, `${name}, ${format}: ${sampling} sampling shows source frame ${shown} at ${c.start + j}, past the picture`);
            if (c.speed.n === c.speed.d) eq(shown, want[c.start + j], `${name}, ${format}: at 1× the render's frame at ${c.start + j}`);
          }
        }
      }
    }
    const aaf = aafPlan(options.keepRanges, fps, options, []);
    let source = 0;
    for (const item of aaf.picture) {
      if (item.kind === "clip") source = Math.max(source, item.start + item.length);
      if (item.kind === "speed") source = Math.max(source, item.start + item.sourceLength);
    }
    assert(source <= frames, `${name}: AAF: no picture past its last frame (${source})`);
  }
  // Nothing cut from the NTSC clip: 240 frames of edit, 239 of picture. The clip's picture runs to frame 238 and a
  // one-frame clip holds it, its picture alone, while the clip's sound plays on under it to its end: a split edit in
  // FCPXML, the audio clipitems over the whole place in FCP7 XML. A marker in the held frame goes on the hold.
  {
    const fps = RATES["29.97"];
    const at = (frames: number) => fcpTime((frames * fps.den) / fps.num, fps);
    const whole = { ...edit([{ start: 0, end: 8 }], "29.97", 8, ntsc), markers: [{ start: 7.99, name: "Last" }] };
    const fcpx = serializeTimelineXml(whole, "fcpx");
    const tags = [...fcpx.matchAll(/<asset-clip [^>]*>/g)].map((m) => m[0]);
    eq(tags.length, 2, "FCPXML: the clip and its hold");
    assert(tags[0].includes(`offset="0s" duration="${at(239)}" start="0s" audioStart="0s" audioDuration="${at(240)}"`), `FCPXML: the picture to frame 238, the sound to the end:\n${tags[0]}`);
    assert(tags[1].includes(`offset="${at(239)}" duration="${at(1)}" start="${at(238)}" srcEnable="video"`), `FCPXML: frame 238 held, picture alone:\n${tags[1]}`);
    eq(/srcEnable="video">\s*<chapter-marker start="([^"]+)"[^>]*value="Last"/.exec(fcpx)?.[1], at(238), "FCPXML: the marker on the hold, at its frame");
    eq(readFCPXML(fcpx).timeline.tracks[0].items.map((i) => i.kind), ["clip", "clip"], "FCPXML: reads back");
    for (const format of ["premiere", "resolve"] as const) {
      const xml = serializeTimelineXml(whole, format);
      eq(xmemlVideoClips(xml).map((c) => [c.start, c.end, c.in, c.out]), [[0, 239, 0, 239], [239, 240, 238, 239]], `${format}: the picture to frame 238, then frame 238 held`);
      eq(xmemlSoundClips(xml), [[0, 240, 0, 240], [0, 240, 0, 240]], `${format}: the sound, both channels, over the whole place`);
      assert(readXMEML(xml).timeline.tracks.length >= 1, `${format}: reads back`);
    }
    // At 0.5×: the render shows frames 0, 0, 1, 1, … 238, 238, then holds 238 twice. FCP takes the render's frames; from
    // whole frames at 50 %, Resolve rounds frame 477's 238.5 up, so FCP7 XML holds from there.
    const slow = edit([{ start: 0, end: 8, rate: 0.5 }], "29.97", 8, ntsc);
    eq(fcpClipFrames(serializeTimelineXml(slow, "fcpx"), fps).map((c) => [c.at, c.frames]), [[0, 478], [478, 1], [479, 1]], "FCPXML at 0.5×: two frames held");
    const slowXml = serializeTimelineXml(slow, "premiere");
    eq(xmemlVideoClips(slowXml).map((c) => [c.start, c.end, c.in, c.out]), [[0, 477, 0, 239], [477, 478, 238, 239], [478, 479, 238, 239], [479, 480, 238, 239]], "FCP7 XML at 0.5×: three held");
    eq(xmemlSoundClips(slowXml), [[0, 480, 0, 240], [0, 480, 0, 240]], "FCP7 XML at 0.5×: the sound over the whole place");
  }
  // A video stopping at 8 s under 30 s of sound: a clip past its end plays its own sound (from 10 s), and FCP and the
  // NLEs show their own end of the picture, where the render holds its last frame.
  const past = edit([{ start: 0, end: 2 }, { start: 10, end: 12 }], "25", 30, 8);
  const fcpx = serializeTimelineXml(past, "fcpx");
  assert(/offset="2s" duration="2s" start="10s"/.test(fcpx), `FCPXML: the clip past the picture plays from 10 s, its sound's:\n${fcpx}`);
  eq(xmemlVideoClips(serializeTimelineXml(past, "premiere")).map((c) => [c.in, c.out]), [[0, 50], [250, 300]], "FCP7 XML: from its sound's source");
  const pastAaf = aafPlan(past.keepRanges, RATES["25"], past, []);
  eq(pastAaf.picture, [{ kind: "clip", start: 0, length: 50 }, { kind: "filler", length: 50 }], "AAF: Filler where the picture has ended");
  eq(pastAaf.sound, [{ kind: "clip", start: 0, length: 50 }, { kind: "clip", start: 250, length: 50 }], "AAF: its sound, from 10 s");
  console.log("the picture's end: ok");
}

// --- FCP7 XML at the picture's end, every speed ---------------------------------------------------------------
{
  // The review's sweep: a clip to the end of a picture shorter than its sound, at fractional speeds. A clipitem's `out`
  // ran past the picture (in 429 of 1260), and Resolve's nearest frame from whole source frames reached the frame
  // after the picture's last (148): the clipitem now stops before either, and holds the picture's last frame.
  let cases = 0;
  let held = 0;
  for (const fr of ["30", "25", "29.97"] as const) {
    const fps = RATES[fr];
    for (const rate of [1.5, 1.25, 1.37, 0.75, 0.63, 2.5, 3.33]) {
      for (let k = 0; k < 60; k++) {
        const options = edit([{ start: 0, end: 2 }, { start: 3 + k * 0.0113, end: 8, rate }], fr, 8.01, 8);
        const frames = pictureFrames(8, fps);
        const want = gridSourceFrames(frameGrid(options.keepRanges, fps, options));
        cases++;
        for (const format of ["premiere", "resolve"] as const) {
          const xml = serializeTimelineXml(options, format);
          const clips = xmemlVideoClips(xml);
          if (format === "premiere") held += clips.length - 2;
          // A hold has a picture and no sound: every clip's items still link to one another where they are.
          eq(xmemlLinkProblems(xml), [], `${fr} fps, ${rate}×, cut-in ${k}: ${format}'s links`);
          for (const c of clips) {
            assert(c.out <= frames, `${fr} fps, ${rate}×, cut-in ${k}: ${format}'s clipitem's source to ${c.out}, past the picture's ${frames} frames`);
            for (let j = 0; j < c.end - c.start; j++) {
              for (const sampling of ["floor", "nearest"] as const) {
                const shown = xmemlFrame(c, j, sampling);
                assert(shown < frames, `${fr} fps, ${rate}×, cut-in ${k}: ${format} by ${sampling} sampling shows source frame ${shown}`);
                assert(Math.abs(shown - want[c.start + j]) <= 1, `${fr} fps, ${rate}×, cut-in ${k}: ${format} by ${sampling} sampling within one of the render's frame`);
              }
            }
          }
        }
        for (const clip of fcpClipFrames(serializeTimelineXml(options, "fcpx"), fps)) eq(clip.shown, want.slice(clip.at, clip.at + clip.frames), `${fr} fps, ${rate}×, cut-in ${k}: FCP shows the render's frames`);
      }
    }
  }
  console.log(`FCP7 XML at the picture's end: ${cases} edits at every fractional speed, none past the picture (${held} frames held)`);
}

// --- time maps over the media ---------------------------------------------------------------------------------
{
  // A retimed clip's map sets its range (the DTD's "adjusted time range": its first and last points). Through the render's
  // positions alone it was the clip's own frames, so an editor couldn't extend it into the source; it runs on over the
  // media now, on one line, at every speed, wherever the clip is: from its clock's 0 to the asset's end — or, its sound
  // running past where that falls, to its out point, holding the asset's end there, past its last frame's start.
  type Q = [bigint, bigint];
  const q = (time: string): Q => {
    const [n, d = "1"] = time.slice(0, -1).split("/");
    return [BigInt(n), BigInt(d)];
  };
  const plus = (a: Q, b: Q): Q => [a[0] * b[1] + b[0] * a[1], a[1] * b[1]];
  const minus = (a: Q, b: Q): Q => [a[0] * b[1] - b[0] * a[1], a[1] * b[1]];
  const cmp = (a: Q, b: Q) => {
    const x = a[0] * b[1] - b[0] * a[1];
    return x > BigInt(0) ? 1 : x < BigInt(0) ? -1 : 0;
  };
  const attr = (tag: string, name: string) => {
    const key = ` ${name}="`;
    const at = tag.indexOf(key);
    return at < 0 ? undefined : tag.slice(at + key.length, tag.indexOf('"', at + key.length));
  };
  let maps = 0;
  let holds = 0;
  for (const fr of ["23.976", "25", "29.97", "50", "59.94"] as const) {
    const fps = RATES[fr];
    const frame: Q = [BigInt(fps.den), BigInt(fps.num)];
    const asset: Q = [BigInt(mediaFrames(10, fps) * fps.den), BigInt(fps.num)];
    for (const rate of [0.25, 0.5, 0.63, 0.75, 1.25, 1.37, 1.5, 2, 2.5, 3.33, 4]) {
      const [p, d] = [BigInt(Math.round(rate * 100)), BigInt(100)];
      for (const [start, end] of [[0, 2.5], [2.37, 5.01], [6.5, 10], [7.9833, 10]]) {
        const what = `${fr} fps, ${rate}× [${start}, ${end}]`;
        const options = edit([{ start: 0.5, end: 1.5 }, { start, end, rate }], fr, 10);
        const xml = serializeTimelineXml(options, "fcpx");
        const want = gridSourceFrames(frameGrid(options.keepRanges, fps, options));
        for (const clip of fcpClipFrames(xml, fps)) eq(clip.shown, want.slice(clip.at, clip.at + clip.frames), `${what}: FCP shows the render's frames`);
        const m = /<asset-clip ([^>]*)>\s*<timeMap>([\s\S]*?)<\/timeMap>/.exec(xml);
        assert(m, `${what}: a time map`);
        maps++;
        const clipStart = q(attr(m[1], "start")!);
        const lastFrame = minus(plus(clipStart, q(attr(m[1], "duration")!)), frame);
        const out = plus(clipStart, q(attr(m[1], "audioDuration") ?? attr(m[1], "duration")!));
        const points = [...m[2].matchAll(/<timept time="([^"]+)" value="([^"]+)" interp="linear"\/>/g)].map((t) => ({ time: q(t[1]), value: q(t[2]) }));
        assert(points.length === 2 || points.length === 3, `${what}: two points, or three`);
        assert(points[0].time[0] === BigInt(0), `${what}: from its clock's 0`);
        // Under a frame of its speed into the media there: value · fps < p/q.
        const [v, vd] = points[0].value;
        assert(v >= BigInt(0) && v * BigInt(fps.num) * d < vd * BigInt(fps.den) * p, `${what}: under a frame of its speed into the media at 0`);
        // One line at its speed to the asset's end: Δvalue · q = Δtime · p.
        const dv = minus(points[1].value, points[0].value);
        const dt = minus(points[1].time, points[0].time);
        assert(dv[0] * dt[1] * d === dt[0] * dv[1] * p, `${what}: one line at its speed`);
        assert(cmp(points[1].value, asset) === 0, `${what}: to the asset's end`);
        assert(cmp(clipStart, points[0].time) >= 0 && cmp(points[points.length - 1].time, out) >= 0, `${what}: the clip inside the map`);
        if (points.length === 3) {
          holds++;
          assert(cmp(points[2].value, asset) === 0 && cmp(points[2].time, out) === 0, `${what}: holding the asset's end to its out point`);
          assert(cmp(points[1].time, out) < 0 && cmp(points[1].time, lastFrame) > 0, `${what}: the hold after its last frame's start`);
        }
      }
    }
  }
  console.log(`time maps over the media: ${maps} retimed clips at every speed, from their clock's 0 to the asset's end (${holds} holding it to their out point)`);
}

// --- sound alone ----------------------------------------------------------------------------------------------
{
  // An audio project's grid has every frame of its sound (lib/frameGrid.ts `sourceLength`). Counted as a picture's
  // frames, a last part-frame under half a frame was dropped, a last range running to the end started a frame early,
  // and its clip played up to a frame and a half of sound the edit cut — 125.003 s with [60.0852, end] at 30 fps
  // started at source frame 1802, not 1803. The review's sweep: each format's clip plays within half a frame of the
  // render's sound, which plays the range's cut-in (to the millisecond) at its edited start, 40 s: frame 1200.
  const seconds = (time: string) => {
    const [n, d = "1"] = time.slice(0, -1).split("/");
    return Number(n) / Number(d);
  };
  let edits = 0;
  for (let i = 0; i < 50; i++) {
    const duration = 125 + i * 0.0137 + 0.003;
    for (let k = 0; k < 40; k++) {
      const a = 60 + k * 0.0071;
      const options: TimelineExportOptions = { keepRanges: [{ start: 10, end: 50 }, { start: a, end: duration }], duration, pictureEnd: null, mediaFileName: "podcast.wav", frameRate: "30", withVideo: false, withAudio: true };
      const what = `${duration.toFixed(4)} s, cut-in ${a.toFixed(4)}`;
      // Frames from the render's sound of a clip at timeline frame `at` playing source frame `from` there.
      const off = (at: number, from: number) => from - at - ((Math.round(a * 1000) * 30) / 1000 - 1200);
      edits++;
      const fcpx = [...serializeTimelineXml(options, "fcpx").matchAll(/<asset-clip [^>]*offset="([^"]+)"[^>]*start="([^"]+)"/g)][1];
      const fcpOff = off(Math.round(seconds(fcpx[1]) * 30), Math.round(seconds(fcpx[2]) * 30));
      assert(Math.abs(fcpOff) <= 0.5 + 1e-9, `${what}: FCPXML's clip plays its sound ${fcpOff.toFixed(3)} frames from the render's`);
      for (const format of ["premiere", "resolve"] as const) {
        const [start, , from] = xmemlSoundClips(serializeTimelineXml(options, format))[1];
        assert(Math.abs(off(start, from)) <= 0.5 + 1e-9, `${what}: ${format}'s clip plays its sound ${off(start, from).toFixed(3)} frames from the render's`);
      }
      const aaf = aafPlan(options.keepRanges, RATES["30"], options, []);
      let at = 0;
      const sound: Array<[number, number]> = [];
      for (const item of aaf.sound) {
        if (item.kind === "clip") sound.push([at, item.start]);
        at += item.length;
      }
      assert(Math.abs(off(...sound[1])) <= 0.5 + 1e-9, `${what}: AAF's clip plays its sound ${off(...sound[1]).toFixed(3)} frames from the render's`);
    }
  }
  console.log(`sound alone: ${edits} edits, every format's clips within half a frame of the render's sound`);
}

// --- a marker in the edit's last frame --------------------------------------------------------------------
{
  // [0–4][6–10] at 30 fps: 240 frames. A marker at 7.99 s rounds to frame 240, past the last: it goes on frame 239,
  // in the second clip, 9.9667 s into the source — inside the clip, as AAF and Blender have it.
  const options: TimelineExportOptions = { ...edit([{ start: 0, end: 4 }, { start: 6, end: 10 }], "30", 10), markers: [{ start: 7.99, name: "End" }, { start: -1, name: "Before" }] };
  const fcpx = serializeTimelineXml(options, "fcpx");
  const clip = /<asset-clip [^>]*offset="4s"[^>]*>([\s\S]*?)<\/asset-clip>/.exec(fcpx);
  assert(clip && clip[1].includes('<chapter-marker start="299/30s" duration="1/30s" value="End"'), `FCPXML: the marker on the clip's last frame:\n${fcpx}`);
  assert(/<asset-clip [^>]*offset="0s"[^>]*>\s*<chapter-marker start="0s"[^>]*value="Before"/.test(fcpx), "FCPXML: one before the edit on its first frame");
  const markers = [...serializeTimelineXml(options, "premiere").matchAll(/<marker>\s*<comment\/>\s*<name>([^<]*)<\/name>\s*<in>(\d+)<\/in>/g)].map((m) => [m[1], Number(m[2])]);
  eq(markers, [["End", 239], ["Before", 0]], "FCP7 XML: sequence markers within the edit's frames");
  eq(aafPlan(options.keepRanges, RATES["30"], options, options.markers).markers.map((m) => m.position), [239, 0], "as AAF has them");
  console.log("a marker in the last frame: ok");
}

// --- thousands of clips and markers -------------------------------------------------------------------------
{
  const keepRanges: HeldRange[] = Array.from({ length: 5000 }, (_, i) => ({ start: i * 0.2, end: i * 0.2 + 0.15, ...(i % 3 === 0 ? { rate: 1.5 } : {}), ...(i % 7 === 0 ? { holdAfter: { seconds: 0.2 } } : {}) }));
  const options: TimelineExportOptions = { ...edit(keepRanges, "30", 1000), markers: Array.from({ length: 1000 }, (_, i) => ({ start: i * 0.7, name: `Chapter ${i + 1}` })) };
  for (const format of ["fcpx", "premiere"] as const) {
    // A guard against the quadratic marker search (107 s for FCPXML before), not a benchmark: bun run check runs
    // the heavy export tests beside this one, and on a loaded machine Premiere's ~1 s alone becomes 4.5 s of wall
    // time and 5.3 s of CPU. CPU time, with room for that.
    const t0 = process.cpuUsage();
    const xml = serializeTimelineXml(options, format);
    const used = process.cpuUsage(t0);
    const ms = (used.user + used.system) / 1000;
    eq((xml.match(/<chapter-marker |<marker>/g) ?? []).length, 1000, `${format}: every marker`);
    // Every element's markers found once, not each marker looked for in every element.
    assert(ms < 30_000, `${format}: 5000 clips and 1000 markers in ${ms.toFixed(0)} ms of CPU`);
    console.log(`5000 clips, 1000 markers: ${format} in ${ms.toFixed(0)} ms of CPU`);
  }
}

console.log("ALL INTERCHANGE TESTS PASSED");
