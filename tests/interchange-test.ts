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
 * and that each file still reads back (the library's own readers).
 * Run: bun tests/interchange-test.ts
 */
import { aafPlan } from "../lib/aaf/aafPlan";
import { readFCPXML } from "../node_modules/@chatoctopus/timeline/dist/fcpxml/reader.js";
import { readXMEML } from "../node_modules/@chatoctopus/timeline/dist/xmeml/reader.js";
import type { HeldRange } from "../lib/exportArgs";
import { fcpTime, spineOf } from "../lib/interchange/nleExtras";
import {
  serializeReaperRpp,
  serializeSamplitudeEdl,
  serializeTimelineXml,
  type TimelineExportOptions,
} from "../lib/serializeTimeline";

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
  assert(
    xml.includes('<timept time="0s" value="0s" interp="linear"/>') && xml.includes('<timept time="5s" value="10s" interp="linear"/>'),
    `a linear 2× time map over the asset:\n${xml}`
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
    eq(spans(serializeTimelineXml(copy, format)), [[0, 500, 1250, 1500], [500, 2000, 0, 1500]], `${format}: a slowed copy of the source's end`);
    assert(readXMEML(xml).timeline.tracks.length >= 1, `${format}: reads back`);
  }
  const fcpx = serializeTimelineXml(late, "fcpx");
  const clips = [...fcpx.matchAll(/<asset-clip [^>]*>/g)].map((m) => m[0]);
  assert(/offset="45s" duration="20s" start="90s"/.test(clips[1]), `FCPXML: the slowed clip 20 s long, from 45 s of source on its own clock:\n${clips[1]}`);
  assert(/offset="65s" duration="5s" start="55s"/.test(clips[2]), `FCPXML: the rest after it:\n${clips[2]}`);
  // The writer's own time reads "60/1s"; FCP takes it as it takes "60s".
  assert(/<asset [^>]*duration="60\/1s"/.test(fcpx) && /<sequence duration="70s"/.test(fcpx), `FCPXML: the asset is the media, the sequence the edit:\n${fcpx}`);
  assert(fcpx.includes('<timept time="120s" value="60s" interp="linear"/>'), "FCPXML: a half-speed time map");
  eq(readFCPXML(fcpx).timeline.tracks[0].items.length, 3, "FCPXML: reads back");
  const copied = [...serializeTimelineXml(copy, "fcpx").matchAll(/<asset-clip [^>]*>/g)].map((m) => m[0]);
  assert(/offset="0s" duration="20s" start="100s"/.test(copied[0]) && /offset="20s" duration="60s" start="0s"/.test(copied[1]), `FCPXML: a slowed copy of the source's end:\n${copied.join("\n")}`);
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
  const aaf = aafPlan(RANGES, FPS, options.duration, MARKERS);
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

console.log("ALL INTERCHANGE TESTS PASSED");
