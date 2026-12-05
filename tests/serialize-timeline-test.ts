/**
 * Unit tests for NLE timeline export (XML / FCPXML, Reaper, Samplitude; AAF in ./aaf-test.ts).
 * Run: bun tests/serialize-timeline-test.ts
 */
import {
  buildNleTimeline,
  mediaFileUrl,
  serializeReaperRpp,
  serializeSamplitudeEdl,
  serializeTimelineXml,
  stripFcpxmlModDate,
} from "../lib/serializeTimeline";
import type { HeldRange } from "../lib/exportArgs";
import { frameSpine } from "../lib/interchange/nleExtras";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

const keeps = [
  { start: 0, end: 1 },
  { start: 2, end: 3.5 },
];

async function main() {
{
  assert(mediaFileUrl("clip.mp4").startsWith("file:///"), "file url");
  assert(
    mediaFileUrl("clip.mp4", true).startsWith("file://localhost/"),
    "resolve url"
  );
  assert(
    mediaFileUrl("my clip.mp4").includes("my%20clip.mp4"),
    "xml url encodes spaces"
  );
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
  const spine = frameSpine(ranges, { num: fps, den: 1 }, { duration: 25 });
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
  // A slowed clip mid-source: its own 2 s of audio at 1×, then a gap for the rest of its 4 s place — not the
  // 2 s after its cut-out, which the edit cut; the clip after it plays at its place.
  const slowedMid = sam([{ start: 1, end: 3, rate: 0.5 }, { start: 6, end: 7 }], 1000);
  assert(JSON.stringify(slowedMid) === JSON.stringify([[0, 2000, 1000, 3000], [4000, 5000, 6000, 7000]]), `Samplitude: slowed mid-source, its own audio: ${JSON.stringify(slowedMid)}`);
  // Sped up: as much of its own audio as its place holds.
  const spedMid = sam([{ start: 1, end: 5, rate: 2 }], 1000);
  assert(JSON.stringify(spedMid) === JSON.stringify([[0, 2000, 1000, 3000]]), `Samplitude: sped up, its first part: ${JSON.stringify(spedMid)}`);
  console.log("source never past the media's end: ok");
}

console.log("ALL SERIALIZE TIMELINE TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
