/**
 * Unit tests for NLE timeline export (XML / FCPXML / AAF).
 * Run: bun tests/serialize-timeline-test.ts
 */
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import {
  buildNleTimeline,
  mediaFileUrl,
  serializeReaperRpp,
  serializeSamplitudeEdl,
  serializeTimelineXml,
  aafItems,
  stripFcpxmlModDate,
} from "../lib/serializeTimeline";
import type { HeldRange } from "../lib/exportArgs";
import { placeInsertions } from "../lib/insertions";
import { frameSpine } from "../lib/interchange/nleExtras";
import { editSequence, exportRanges } from "../lib/sequence";
import { NORMAL_SPEED } from "../lib/speed";
import {
  AAF_MAX_CLIPS,
  AAF_MAX_FILLERS,
  aafComponents,
  aafMediaFileUrl,
  aafPlacement,
  fitAafMediaName,
  secondsToFrames,
  writeAafComposition,
} from "../lib/aaf/patchAaf";

// Node 18+ has fetch; polyfill scaffold loading from disk for AAF tests.
const scaffoldPath = resolve("assets/aaf/scaffold.aaf");
const scaffoldBuf = readFileSync(scaffoldPath);
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("scaffold.aaf")) {
    return new Response(scaffoldBuf, { status: 200 });
  }
  return realFetch(input);
}) as typeof fetch;

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

const keeps = [
  { start: 0, end: 1 },
  { start: 2, end: 3.5 },
];

async function main() {
{
  const width = "RESCRIPT_MEDIA_PLACEHOLDER".length;
  assert(fitAafMediaName("a.mp4").length === width, "fit pads");
  assert(fitAafMediaName("a".repeat(40)).length === width, "fit truncates");
  const longNamed = fitAafMediaName("My Long Interview Recording Final.mp4");
  assert(longNamed.length === width, "long name width");
  assert(longNamed.trimEnd().endsWith(".mp4"), "long name keeps extension");
  assert(
    !fitAafMediaName("short.wav").includes("\0"),
    "padded name has no nulls"
  );
  assert(mediaFileUrl("clip.mp4").startsWith("file:///"), "file url");
  assert(
    mediaFileUrl("clip.mp4", true).startsWith("file://localhost/"),
    "resolve url"
  );
  assert(
    mediaFileUrl("my clip.mp4").includes("my%20clip.mp4"),
    "xml url encodes spaces"
  );
  assert(
    aafMediaFileUrl("my clip.mp4") === "file:///my%20clip.mp4",
    "aaf url encodes spaces"
  );
  assert(secondsToFrames(1, "30") === 30, "30fps frames");
  assert(secondsToFrames(1, "25") === 25, "25fps frames");
  console.log("helpers: ok");
}

{
  const timeline = buildNleTimeline({
    keepRanges: keeps,
    duration: 5,
    mediaFileName: "interview.mp4",
    frameRate: "30",
    withVideo: true,
    withAudio: true,
  });
  assert(timeline.tracks.length === 2, "v+a tracks");
  assert(timeline.tracks[0].items.length === 2, "two video clips");
  assert(timeline.tracks[1].items.length === 2, "two audio clips");
  console.log("build timeline: ok");
}

{
  // Ten 0.5 s pauses at 25 fps: 12.5 frames each. Rounded one by one they'd
  // come out 13 frames and push every later clip 20 ms more each time; on the
  // grid every clip starts on the frame its edited time rounds to.
  const fps = 25;
  const paused = Array.from({ length: 10 }, (_, i) => ({
    start: i * 2 + 0.02,
    end: i * 2 + 1.02,
    ...(i < 9 ? { holdAfter: { seconds: 0.5 } } : {}),
  }));
  // A pause opening the edit, and a 2× clip (0.48 s of timeline) among them.
  paused[0] = { ...paused[0], holdBefore: { seconds: 0.5 } } as (typeof paused)[number];
  const sped = { ...paused[4], end: paused[4].start + 0.96, rate: 2 };
  const ranges = [...paused.slice(0, 4), sped, ...paused.slice(5)];
  const spine = frameSpine(ranges, { num: fps, den: 1 }, 25);
  let frames = 0;
  let exact = 0.5;
  let clip = 0;
  for (const item of spine) {
    assert(item.at === frames, "each item starts where the one before ends");
    if (item.kind === "clip") {
      assert(frames === Math.round(exact * fps), `clip ${clip + 1} starts on frame ${Math.round(exact * fps)}, not ${frames}`);
      const r = ranges[clip++];
      exact += (r.end - r.start) / (("rate" in r ? r.rate : 1) as number) + (r.holdAfter?.seconds ?? 0);
    }
    frames += item.frames;
  }
  assert(clip === 10, "ten clips");
  assert(frames === Math.round(exact * fps), `timeline ends on frame ${Math.round(exact * fps)}, not ${frames}`);
  // The writers' model: every item a whole number of frames, a clip its source range in source time.
  const timeline = buildNleTimeline({
    keepRanges: ranges,
    duration: 25,
    mediaFileName: "interview.mp4",
    frameRate: "25",
    withVideo: true,
    withAudio: false,
  });
  timeline.tracks[0].items.forEach((item, i) => {
    const d = item.kind === "transition" ? null : item.sourceRange?.duration;
    assert(!!d && (d.num * fps) % d.den === 0, "every item a whole number of frames");
    const placed = spine[i];
    const want = placed.kind === "clip" ? placed.sourceFrames : placed.frames;
    assert((d!.num * fps) / d!.den === want, `item ${i + 1}: ${want} frames`);
  });
  const fast = spine.filter((item) => item.kind === "clip")[4];
  assert(fast.kind === "clip" && fast.frames === 12 && fast.sourceFrames === 24, "the 2× clip: 12 frames on the timeline, 24 of source");

  // AAF: the same, its Fillers and clips on the grid, at least a frame each.
  const placed = aafPlacement(aafItems(ranges, 25), "25", secondsToFrames(25, "25"));
  let at = 0;
  let edited = 0;
  aafItems(ranges, 25).forEach((item, i) => {
    if (item.kind === "clip") assert(at === Math.round(edited * fps), `AAF clip at frame ${at}, not ${Math.round(edited * fps)}`);
    if (item.kind === "clip") assert(placed[i].length >= 1, "an AAF clip at least a frame");
    at += placed[i].length;
    edited += item.length;
  });
  assert(at === Math.round(edited * fps), "AAF sequence length on the grid");
  console.log("record positions on the frame grid: ok");
}

{
  const premiere = serializeTimelineXml(
    {
      keepRanges: keeps,
      duration: 5,
      mediaFileName: "interview.mp4",
      frameRate: "24",
      withVideo: true,
      withAudio: true,
    },
    "premiere"
  );
  assert(premiere.includes("<xmeml"), "premiere xmeml root");
  assert(premiere.includes("<sequence"), "premiere sequence");
  assert(premiere.includes("interview.mp4"), "premiere media name");
  assert(premiere.includes("<clipitem"), "premiere clipitems");
  console.log("premiere xml: ok");
}

{
  const resolve = serializeTimelineXml(
    {
      keepRanges: keeps,
      duration: 5,
      mediaFileName: "interview.mp4",
      frameRate: "24",
      withVideo: true,
      withAudio: true,
    },
    "resolve"
  );
  assert(resolve.includes("<xmeml"), "resolve xmeml");
  assert(resolve.includes("file://localhost/"), "resolve localhost url");
  console.log("resolve xml: ok");
}

{
  const fcpx = serializeTimelineXml(
    {
      keepRanges: keeps,
      duration: 5,
      mediaFileName: "interview.mp4",
      frameRate: "25",
      withVideo: true,
      withAudio: true,
    },
    "fcpx"
  );
  assert(fcpx.includes("<fcpxml"), "fcpxml root");
  assert(fcpx.includes("<spine>") || fcpx.includes("<spine "), "fcpxml spine");
  assert(fcpx.includes("asset-clip") || fcpx.includes("asset"), "fcpxml assets");
  // FCP fails DTD validation on an unparseable modDate, so we omit it.
  assert(!fcpx.includes("modDate"), "fcpxml has no modDate");
  // V1/A1 are the same media over the same ranges; a single asset-clip per
  // range carries both, so no duplicate connected clips in lane 1.
  assert(!fcpx.includes("lane="), "fcpxml has no connected-clip lanes");
  assert(
    fcpx.match(/<asset-clip/g)?.length === keeps.length,
    "one fcpxml asset-clip per keep range"
  );
  console.log("fcpxml: ok");
}

{
  // Audio-only projects have a single track and must still land on the spine.
  const fcpx = serializeTimelineXml(
    {
      keepRanges: keeps,
      duration: 5,
      mediaFileName: "podcast.m4a",
      frameRate: "30",
      withVideo: false,
      withAudio: true,
    },
    "fcpx"
  );
  assert(fcpx.includes('hasAudio="1"'), "fcpxml audio-only asset");
  assert(!fcpx.includes('hasVideo="1"'), "fcpxml audio-only has no video");
  assert(
    fcpx.match(/<asset-clip/g)?.length === keeps.length,
    "audio-only fcpxml asset-clips"
  );
  console.log("fcpxml audio-only: ok");
}

{
  assert(
    stripFcpxmlModDate('<project name="a" modDate="2026-01-01 00:00:00 UTC">') ===
      '<project name="a">',
    "strips modDate"
  );
  assert(
    stripFcpxmlModDate('<project modDate="x" uid="u"/>') === '<project uid="u"/>',
    "strips modDate mid-tag"
  );
  // Only the project tag; a clip named "modDate=..." must survive untouched.
  const kept = '<asset-clip name="my modDate=&quot;x&quot; take.mp4"/>';
  assert(stripFcpxmlModDate(kept) === kept, "leaves non-project tags alone");
  console.log("strip modDate: ok");
}

{
  // Premiere/Resolve still need the parallel audio track.
  const premiere = serializeTimelineXml(
    {
      keepRanges: keeps,
      duration: 5,
      mediaFileName: "interview.mp4",
      frameRate: "24",
      withVideo: true,
      withAudio: true,
    },
    "premiere"
  );
  assert(premiere.includes("<video>"), "premiere keeps video track");
  assert(premiere.includes("<audio>"), "premiere keeps audio track");
  console.log("xmeml tracks intact: ok");
}

{
  // Audio-only timeline
  const xml = serializeTimelineXml(
    {
      keepRanges: keeps,
      duration: 5,
      mediaFileName: "podcast.m4a",
      frameRate: "30",
      withVideo: false,
      withAudio: true,
    },
    "premiere"
  );
  assert(xml.includes("<audio>"), "audio track present");
  console.log("audio-only xml: ok");
}

{
  const rpp = serializeReaperRpp({
    keepRanges: keeps,
    duration: 5,
    mediaFileName: "interview.mp4",
    projectName: "Interview",
    frameRate: "30",
    withVideo: true,
    withAudio: true,
  });
  assert(rpp.startsWith("<REAPER_PROJECT"), "rpp root");
  assert(rpp.includes('<SOURCE VIDEO'), "rpp video source");
  assert(rpp.includes('FILE "interview.mp4"'), "rpp media file");
  assert(rpp.includes("SOFFS 0"), "rpp first source offset");
  assert(rpp.includes("SOFFS 2"), "rpp second source offset");
  assert(rpp.includes("POSITION 0"), "rpp first position");
  assert(rpp.includes("POSITION 1"), "rpp second position after 1s clip");
  assert(rpp.includes("LENGTH 1.5"), "rpp second length");
  console.log("reaper rpp: ok");
}

{
  const rpp = serializeReaperRpp({
    keepRanges: keeps,
    duration: 5,
    mediaFileName: "podcast.mp3",
    frameRate: "30",
    withVideo: false,
    withAudio: true,
  });
  assert(rpp.includes("<SOURCE MP3"), "rpp mp3 source");
  console.log("reaper rpp audio: ok");
}

{
  const edl = serializeSamplitudeEdl({
    keepRanges: keeps,
    duration: 5,
    mediaFileName: "interview.mp4",
    projectName: "Interview",
    frameRate: "30",
    withVideo: true,
    withAudio: true,
    audioRate: 48000,
  });
  assert(edl.startsWith("Samplitude EDL File Format Version 1.5"), "edl header");
  assert(edl.includes('Title: "Interview"'), "edl title");
  assert(edl.includes("Sample Rate: 48000"), "edl sample rate");
  assert(edl.includes('1 "interview.mp4"'), "edl source table");
  assert(edl.includes("Track 1:"), "edl track");
  // First clip: play 0–48000, record 0–48000
  assert(edl.includes("            0        48000            0        48000"), "edl clip 1 samples");
  // Second clip starts at timeline sample 48000, source at 2s = 96000
  assert(edl.includes("        48000       120000        96000       168000"), "edl clip 2 samples");
  console.log("samplitude edl: ok");
}

{
  // RPP has no escapes: a quoted string runs to the next of its quote. Each takes one it doesn't
  // hold, as REAPER writes them; with all three, backticks, its own made '. A backslash stays one.
  const quoted: Array<[string, string]> = [
    ['Intro "cold" open', `'Intro "cold" open'`],
    ["Rock 'n' roll", `"Rock 'n' roll"`],
    ["Take `two`", '"Take `two`"'],
    [`He said "it's"`, "`He said \"it's\"`"],
    ["all `three` \"kinds\" 'here'", "`all 'three' \"kinds\" 'here'`"],
    ["C:\\Media\\take.wav", '"C:\\Media\\take.wav"'],
    ["two\nlines", '"two lines"'],
  ];
  for (const [name, token] of quoted) {
    const rpp = serializeReaperRpp({
      keepRanges: keeps,
      markers: [{ start: 0.5, name }],
      duration: 5,
      mediaFileName: name,
      projectName: name,
      frameRate: "30",
      withVideo: false,
      withAudio: true,
    });
    const line = (prefix: string) => rpp.split("\n").find((l) => l.startsWith(prefix));
    assert(line("  MARKER") === `  MARKER 1 0.5 ${token} 0 0 1`, `marker ${JSON.stringify(name)}: ${line("  MARKER")}`);
    assert(line("    NAME") === `    NAME ${token}`, `track name ${JSON.stringify(name)}: ${line("    NAME")}`);
    assert(line("        FILE") === `        FILE ${token}`, `file ${JSON.stringify(name)}: ${line("        FILE")}`);
  }
  console.log("reaper quoting: ok");
}

{
  // A slowed clip at the media's end: at 1× its source would run 2 s past it (10 s, [8, 10] at 0.5×).
  const slowedEnd: HeldRange[] = [{ start: 0, end: 8 }, { start: 8, end: 10, rate: 0.5 }];
  const items = aafItems(slowedEnd, 10);
  assert(
    JSON.stringify(items) === JSON.stringify([{ kind: "clip", start: 0, length: 8 }, { kind: "clip", start: 8, length: 2 }, { kind: "filler", length: 2 }]),
    `AAF: the slowed clip's source to the media's end, the rest of its place Filler: ${JSON.stringify(items)}`
  );
  const placed = aafPlacement(items, "30", secondsToFrames(10, "30"));
  assert(
    JSON.stringify(placed) === JSON.stringify([{ kind: "clip", start: 0, length: 240 }, { kind: "clip", start: 240, length: 60 }, { kind: "filler", length: 60 }]),
    `AAF: source frames 240–300 of 300, then 60 frames of Filler: ${JSON.stringify(placed)}`
  );
  // With a pause after it, the two are one Filler, counted once against the cap.
  const paused = aafItems([slowedEnd[0], { ...slowedEnd[1], holdAfter: { seconds: 1 } }], 10);
  assert(JSON.stringify(paused[2]) === JSON.stringify({ kind: "filler", length: 3 }) && aafComponents(paused).fillers === 1, `AAF: one Filler: ${JSON.stringify(paused)}`);
  // A 1× clip whose start rounds a frame late: 10 s at 30 fps, the last clip 0.48 s from 9.52 s
  // (frame 285.6, rounded to 286) is 15 frames on the grid, which would end on frame 301 of 300.
  const late = aafPlacement(aafItems([{ start: 0, end: 1, holdAfter: { seconds: 1.0066667 } }, { start: 9.52, end: 10 }], 10), "30", 300);
  assert(JSON.stringify(late.at(-1)) === JSON.stringify({ kind: "clip", start: 285, length: 15 }), `AAF: starts a frame earlier, ends on the media's last: ${JSON.stringify(late)}`);
  // Filler that rounds to no frames is left out, not made a frame long (which pushed what follows late).
  const sliver = aafPlacement(aafItems([{ start: 5, end: 10, rate: 0.9995 }], 10), "30", 300);
  assert(JSON.stringify(sliver) === JSON.stringify([{ kind: "clip", start: 150, length: 150 }, { kind: "filler", length: 0 }]), `AAF: 2.5 ms past the end, no frame: ${JSON.stringify(sliver)}`);
  for (const [path, ranges] of [["/tmp/rescript-test-slowed-end.aaf", slowedEnd], ["/tmp/rescript-test-late-start.aaf", [{ start: 0, end: 1, holdAfter: { seconds: 1.0066667 } }, { start: 9.52, end: 10 }]], ["/tmp/rescript-test-sliver.aaf", [{ start: 5, end: 10, rate: 0.9995 }]]] as const) {
    const blob = await writeAafComposition({ items: aafItems(ranges, 10), duration: 10, mediaFileName: "talk.mp4", frameRate: "30", withVideo: true, withAudio: true });
    writeFileSync(path, Buffer.from(await blob.arrayBuffer()));
  }

  // Samplitude, the same edit and a clip after it: the slowed clip's source to the media's last
  // sample, then a gap for the rest of its place; what follows plays after it.
  const sam = (keepRanges: HeldRange[], audioRate: number) =>
    serializeSamplitudeEdl({ keepRanges, duration: 10, mediaFileName: "talk.wav", frameRate: "30", withVideo: false, withAudio: true, audioRate })
      .split("\n")
      .filter((l) => /^\s+1\s+1\s/.test(l))
      .map((l) => l.trim().split(/\s+/).slice(2, 6).map(Number));
  const rows = sam([...slowedEnd, { start: 0, end: 1 }], 48000);
  assert(
    JSON.stringify(rows) === JSON.stringify([[0, 384000, 0, 384000], [384000, 480000, 384000, 480000], [576000, 624000, 0, 48000]]),
    `Samplitude: record-out at the media's 480000 samples, a 2 s gap: ${JSON.stringify(rows)}`
  );
  // Only rounding past the end (1000 Hz: the last clip from sample 9499.7, rounded to 9500, 501 on
  // the grid): it starts a sample earlier, its length and place kept.
  const nudged = sam([{ start: 0, end: 2, holdAfter: { seconds: 0.5003 } }, { start: 9.4997, end: 10 }], 1000);
  assert(JSON.stringify(nudged) === JSON.stringify([[0, 2000, 0, 2000], [2500, 3001, 9499, 10000]]), `Samplitude: rounding, nudged: ${JSON.stringify(nudged)}`);
  console.log("source never past the media's end: ok");
}

{
  // A pause held after the first clip (Filler), and a copy of part of it played last (out of order).
  const held = [
    { start: 0, end: 1, holdAfter: { seconds: 0.5 } },
    { start: 2, end: 3.5 },
    { start: 0.5, end: 1 },
  ];
  const blob = await writeAafComposition({
    items: aafItems(held, 5),
    duration: 5,
    mediaFileName: "interview.mp4",
    frameRate: "30",
    withVideo: true,
    withAudio: true,
  });
  assert(blob.size > 100_000, `aaf size ${blob.size}`);
  const buf = Buffer.from(await blob.arrayBuffer());
  // Compound File magic / CFB signature often starts with D0 CF 11 E0
  assert(buf[0] === 0xd0 && buf[1] === 0xcf, "cfb magic");
  assert(buf.includes(Buffer.from("interview.mp4", "utf16le")), "aaf has filename");
  assert(
    buf.includes(Buffer.from("file:///interview.mp4", "utf16le")),
    "aaf has encoded-safe url"
  );
  writeFileSync("/tmp/rescript-test.aaf", buf);
  console.log("aaf write: ok");
}

{
  const spaced = await writeAafComposition({
    items: aafItems(keeps, 5),
    duration: 5,
    mediaFileName: "my clip.mp4",
    frameRate: "24",
    withVideo: true,
    withAudio: true,
  });
  const spacedBuf = Buffer.from(await spaced.arrayBuffer());
  assert(
    spacedBuf.includes(Buffer.from("file:///my%20clip.mp4", "utf16le")),
    "aaf encodes spaces in locator url"
  );
  console.log("aaf url encoding: ok");
}

{
  const tooMany = Array.from({ length: AAF_MAX_CLIPS + 1 }, (_, i) => ({
    start: i,
    end: i + 0.5,
  }));
  let threw = false;
  try {
    await writeAafComposition({
      items: aafItems(tooMany, AAF_MAX_CLIPS + 2),
      duration: AAF_MAX_CLIPS + 2,
      mediaFileName: "interview.mp4",
      frameRate: "30",
      withVideo: true,
      withAudio: true,
    });
  } catch (err) {
    threw = err instanceof Error && err.message.includes(String(AAF_MAX_CLIPS));
  }
  assert(threw, "aaf rejects >64 clips");
  console.log("aaf clip cap: ok");
}

{
  // The export dialog's check counts what the writer writes, from the same items: a clip per
  // range — a pause inside one splits it in two — and a Filler per run of pauses.
  const pausesIn = (n: number) => {
    const pauses = Array.from({ length: n }, (_, i) => ({ id: i + 1, at: 1 + i, duration: 0.5, fill: { kind: "pause" as const } }));
    return exportRanges(editSequence([{ start: 0, end: 100 }], placeInsertions(pauses, [], 100), NORMAL_SPEED));
  };
  const counts = (ranges: HeldRange[]) => JSON.stringify(aafComponents(aafItems(ranges, 100)));
  assert(
    counts(pausesIn(40)) === JSON.stringify({ clips: 41, fillers: 40, overClips: false, overFillers: false }),
    `forty pauses in one kept range: 41 clips and 40 Fillers (${counts(pausesIn(40))})`
  );
  assert(aafComponents(aafItems(pausesIn(AAF_MAX_CLIPS), 100)).overClips, "sixty-four pauses in one range: a clip too many");
  // A pause after each of 64 clips, and one opening the edit: one Filler too many.
  const fillers = Array.from({ length: AAF_MAX_CLIPS }, (_, i) => ({
    start: i,
    end: i + 0.5,
    holdAfter: { seconds: 0.5 },
    ...(i === 0 ? { holdBefore: { seconds: 0.5 } } : {}),
  }));
  const over = aafComponents(aafItems(fillers, 70));
  assert(!over.overClips && over.overFillers && over.fillers === AAF_MAX_FILLERS + 1, `Fillers over the cap (${JSON.stringify(over)})`);
  let message = "";
  try {
    await writeAafComposition({ items: aafItems(fillers, 70), duration: 70, mediaFileName: "a.mp4", frameRate: "30", withVideo: true, withAudio: true });
  } catch (err) {
    message = err instanceof Error ? err.message : "";
  }
  assert(message.includes(String(AAF_MAX_FILLERS)), `the writer refuses the same (${message})`);
  console.log("aaf limits counted as written: ok");
}

// Validate with pyaaf2 when available: RESCRIPT_AAF_PYTHON, the venv the
// scaffold generator uses (~/.cache/rescript-aaf-venv), or the system python.
{
  const { spawnSync } = await import("child_process");
  const { existsSync } = await import("fs");
  const { homedir } = await import("os");
  const venv = resolve(homedir(), ".cache/rescript-aaf-venv/bin/python");
  const python = process.env.RESCRIPT_AAF_PYTHON ?? (existsSync(venv) ? venv : "python3");
  const probe = spawnSync(
    python,
    ["-c", "import aaf2"],
    { encoding: "utf8" }
  );
  if (probe.status !== 0) {
    console.warn("SKIP: pyaaf2 not installed; AAF round-trip check skipped");
  } else {
    const py = spawnSync(
      python,
      [
        "-c",
        `
import aaf2, sys
with aaf2.open("/tmp/rescript-test.aaf", "r") as f:
    tops = list(f.content.toplevel())
    assert len(tops) == 1, tops
    comp = tops[0]
    slots = list(comp.slots)
    assert len(slots) == 2, len(slots)
    for slot in slots:
        comps = list(slot.segment.components)
        kinds = [type(c).__name__ for c in comps]
        assert kinds == ["SourceClip", "Filler", "SourceClip", "SourceClip"], kinds
        assert comps[0].start == 0 and comps[0].length == 30, (comps[0].start, comps[0].length)
        assert comps[1].length == 15, comps[1].length
        assert comps[2].start == 60 and comps[2].length == 45, (comps[2].start, comps[2].length)
        assert comps[3].start == 15 and comps[3].length == 15, (comps[3].start, comps[3].length)
        assert slot.segment.length == 105, slot.segment.length
print("pyaaf2: ok")
`,
      ],
      { encoding: "utf8" }
    );
    if (py.status !== 0) {
      console.error(py.stdout, py.stderr);
      throw new Error("pyaaf2 validation failed");
    }
    process.stdout.write(py.stdout);
    // Clips never past the source's 300 frames: each composition's components and length, as read back.
    const expected = {
      "/tmp/rescript-test-slowed-end.aaf": [[["SourceClip", 0, 240], ["SourceClip", 240, 60], ["Filler", null, 60]], 360],
      "/tmp/rescript-test-late-start.aaf": [[["SourceClip", 0, 30], ["Filler", null, 30], ["SourceClip", 285, 15]], 75],
      "/tmp/rescript-test-sliver.aaf": [[["SourceClip", 150, 150]], 150],
    };
    const inside = spawnSync(
      python,
      [
        "-c",
        `
import aaf2, json, sys
for path, (want, length) in json.loads(sys.argv[1]).items():
    with aaf2.open(path, "r") as f:
        comp = list(f.content.toplevel())[0]
        for slot in comp.slots:
            got = [[type(c).__name__, getattr(c, "start", None) if type(c).__name__ == "SourceClip" else None, c.length] for c in slot.segment.components]
            assert got == want, (path, got)
            assert slot.segment.length == length, (path, slot.segment.length)
print("pyaaf2, inside the source: ok")
`,
        JSON.stringify(expected),
      ],
      { encoding: "utf8" }
    );
    if (inside.status !== 0) {
      console.error(inside.stdout, inside.stderr);
      throw new Error("pyaaf2 validation failed");
    }
    process.stdout.write(inside.stdout);
  }
}

console.log("ALL SERIALIZE TIMELINE TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
