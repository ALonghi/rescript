/**
 * AAF export (lib/aaf/): the composition plan on the render's frame grid,
 * the property and compound-file codecs, and written files read back — by
 * pyaaf2, and OpenTimelineIO's AAF adapter, when installed (in
 * RESCRIPT_AAF_PYTHON, the venv the scaffold generator uses, or python3).
 * Sources whose picture ends before their sound (lib/pictureEnd.ts): an NTSC
 * clip's 239 frames under 8 s, 240 frames under 8.01 s, a video stopping
 * long before its sound — the picture never past its last frame, the sound
 * to the media's end, the source's lengths each its own.
 * Run: bun tests/aaf-test.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as CFB from "cfb";
import { aafPlan, type AafPlan } from "../lib/aaf/aafPlan";
import { aafRational, auidBytes, property, string, withProperty } from "../lib/aaf/aafProperties";
import { freeUnusedSectors } from "../lib/aaf/compoundFile";
import { aafMediaFileUrl, fitAafMediaName, secondsToFrames, writeAafComposition, type AafFrameRate } from "../lib/aaf/patchAaf";
import type { FrameRate, HeldRange } from "../lib/exportArgs";
import { floorDiv, frameGrid, gridSourceFrames, mediaFrames, pictureFrames, rawSourceFrame } from "../lib/frameGrid";
import type { NleMarker } from "../lib/interchange/nleExtras";

const scaffold = readFileSync(resolve("assets/aaf/scaffold.aaf"));
globalThis.fetch = (async (input: RequestInfo | URL) => {
  if (String(input).includes("scaffold.aaf")) return new Response(scaffold, { status: 200 });
  throw new Error(`unexpected fetch ${String(input)}`);
}) as typeof fetch;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(actual: unknown, expected: unknown, msg: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg}\n  expected ${e}\n  actual   ${a}`);
}

const RATES: Record<AafFrameRate, FrameRate> = {
  "23.976": { num: 24000, den: 1001 },
  "24": { num: 24, den: 1 },
  "25": { num: 25, den: 1 },
  "29.97": { num: 30000, den: 1001 },
  "30": { num: 30, den: 1 },
  "50": { num: 50, den: 1 },
  "59.94": { num: 60000, den: 1001 },
  "60": { num: 60, den: 1 },
};

/** Edits every check runs on: speeds, pauses, cuts on half frames, copies, the media's ends, a picture ending before the sound. */
const EDITS: Record<string, { ranges: HeldRange[]; media: number; pictureEnd?: number; markers: NleMarker[] }> = {
  held: { ranges: [{ start: 0, end: 1, holdAfter: { seconds: 0.5 } }, { start: 2, end: 3.5 }, { start: 0.5, end: 1 }], media: 5, markers: [] },
  speeds: {
    ranges: [
      { start: 0.2, end: 1.15, rate: 1.5 },
      { start: 1.3, end: 2.05, rate: 0.5, holdAfter: { seconds: 0.5 } },
      { start: 2.5, end: 3.0167 },
      { start: 3.25, end: 4.45, rate: 0.75 },
      { start: 5, end: 6.2, rate: 2 },
    ],
    media: 8,
    markers: [{ start: 0, name: "Start" }, { start: 1, name: "Slow — ünïcode 日本" }, { start: 3.55, name: "Three & a half" }, { start: 99, name: "past the end" }],
  },
  ends: { ranges: [{ start: 0, end: 2, rate: 0.25, holdBefore: { seconds: 0.4 } }, { start: 2, end: 8, rate: 4 }, { start: 7.25, end: 8, rate: 0.5 }], media: 8, markers: [] },
  slowedEnd: { ranges: [{ start: 0, end: 8 }, { start: 8, end: 10, rate: 0.5 }], media: 10, markers: [] },
  odd: { ranges: [{ start: 0.5, end: 30, rate: 1.37 }, { start: 31.25, end: 40, rate: 0.63 }], media: 40, markers: [{ start: 12.5, name: "Odd" }] },
  // 239 frames at 29.97 fps (7.975 s) under 8 s of sound: a clip to the end, and one slowed to it with a pause after.
  ntsc: { ranges: [{ start: 0, end: 3 }, { start: 5, end: 8 }, { start: 6, end: 8, rate: 0.5, holdAfter: { seconds: 0.3 } }], media: 8, pictureEnd: (239 * 1001) / 30000, markers: [] },
  // 240 frames at 30 fps under 8.01 s of sound, slowed to the end.
  soundLonger: { ranges: [{ start: 0, end: 3 }, { start: 7, end: 8.01, rate: 0.5 }], media: 8.01, pictureEnd: 8, markers: [] },
  // A picture stopping at 8 s under 30 s of sound: clips past its end, one across it at 1.5×.
  pictureStops: { ranges: [{ start: 6, end: 10, rate: 1.5 }, { start: 12, end: 14 }, { start: 20, end: 21, rate: 0.5 }], media: 30, pictureEnd: 8, markers: [] },
  // Nothing cut from them: a range from the source's first frame, which can't start a frame earlier.
  wholeNtsc: { ranges: [{ start: 0, end: 8 }], media: 8, pictureEnd: (239 * 1001) / 30000, markers: [] },
  wholeNtscSlow: { ranges: [{ start: 0, end: 8, rate: 0.5 }], media: 8, pictureEnd: (239 * 1001) / 30000, markers: [] },
  whole802: { ranges: [{ start: 0, end: 8.02 }], media: 8.02, pictureEnd: 8, markers: [] },
  whole802Slow: { ranges: [{ start: 0, end: 8.02, rate: 0.5 }], media: 8.02, pictureEnd: 8, markers: [] },
  // The review's audio project: 125.003 s, a last range running to its end (written as sound alone).
  podcast: { ranges: [{ start: 10, end: 50 }, { start: 60.0852, end: 125.003 }], media: 125.003, markers: [{ start: 41, name: "Part 2" }] },
};

/** ⌊num/den⌋ of a fraction plus j steps of another, exactly. */
function floorAt(from: { num: number; den: number }, step: { num: number; den: number }, j: number): number {
  return floorDiv(from.num * step.den + j * step.num * from.den, from.den * step.den);
}

/**
 * The plan against the render's grid: every component where the render plays it, its source the render's, the
 * picture never past its last frame (`pictureEnd`, the media's duration when absent), the sound never past the media's.
 */
function checkPlan(name: string, plan: AafPlan, ranges: HeldRange[], rate: FrameRate, media: number, pictureEnd = media) {
  const grid = frameGrid(ranges, rate, { duration: pictureEnd });
  const shown = gridSourceFrames(grid);
  const pictureLimit = pictureFrames(pictureEnd, rate);
  const soundLimit = mediaFrames(media, rate);
  for (const track of [plan.picture, plan.sound]) eq(track.reduce((n, i) => n + i.length, 0), grid.frames, `${name}: each track the render's ${grid.frames} frames`);
  let at = 0;
  for (const item of plan.picture) {
    if (item.kind === "clip") {
      for (let j = 0; j < item.length; j++) assert(item.start + j === shown[at + j], `${name}: picture frame ${at + j} is source ${shown[at + j]}, not ${item.start + j}`);
      assert(item.start + item.length <= pictureLimit, `${name}: picture clip at ${at} past the picture's ${pictureLimit} frames`);
    } else if (item.kind === "speed") {
      assert(item.start + item.sourceLength <= pictureLimit, `${name}: speed clip at ${at} past the picture's ${pictureLimit} frames`);
      // The offset map, from `start`, floored: the render's frames, every one; its input spans them exactly.
      for (let j = 0; j < item.length; j++) assert(item.start + floorAt(item.from, item.speed, j) === shown[at + j], `${name}: speed frame ${at + j} is source ${shown[at + j]}`);
      eq(item.start + item.sourceLength - 1, shown[at + item.length - 1], `${name}: its input ends on its last frame's source`);
      eq(item.ratio, aafRational(item.length, item.sourceLength), `${name}: SpeedRatio, its length over its input's`);
      eq(item.to, aafRational(item.from.num * item.speed.den + item.length * item.speed.num * item.from.den, item.from.den * item.speed.den), `${name}: the offset map's line at its speed`);
    }
    at += item.length;
  }
  // The sound: each clip from its first frame's source (its picture's, where it has one), never past the source the
  // range plays, nor the media's end.
  let seg = 0;
  at = 0;
  for (const item of plan.sound) {
    if (item.kind === "clip") {
      while (grid.segments[seg].frame + grid.segments[seg].lead + grid.segments[seg].frames <= at) seg++;
      const s = grid.segments[seg];
      const own = at - s.frame - s.lead;
      eq(item.start, Math.min(soundLimit - 1, rawSourceFrame(s, own)), `${name}: sound clip at ${at} from its first frame's source`);
      if (rawSourceFrame(s, own) < pictureLimit) eq(item.start, shown[at], `${name}: sound clip at ${at} from its picture's source`);
      const last = Math.min(soundLimit - 1, rawSourceFrame(s, s.frames - 1));
      assert(item.start + item.length - 1 <= last, `${name}: sound clip at ${at} ends on source ${item.start + item.length - 1}, past ${last}`);
    }
    at += item.length;
  }
}

async function written(name: string, rate: AafFrameRate, withVideo = true, withAudio = true) {
  const { ranges, media, pictureEnd, markers } = EDITS[name];
  const plan = aafPlan(ranges, RATES[rate], { duration: media, pictureEnd, withVideo }, markers);
  const blob = await writeAafComposition({ plan, duration: media, pictureEnd, mediaFileName: "talk.mp4", frameRate: rate, withVideo, withAudio });
  return { plan, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

/** What pyaaf2 reads of `files`: each track's components (with every value the export writes), and its log. */
const DUMP = `
import aaf2, io, json, logging, sys
log = io.StringIO()
logging.basicConfig(stream=log, level=logging.WARNING)
rat = lambda v: [v.numerator, v.denominator]
out = {}
for path in sys.argv[1:]:
    with aaf2.open(path, "r") as f:
        tops = list(f.content.toplevel())
        assert len(tops) == 1, tops
        tracks = []
        for slot in tops[0].slots:
            items = []
            for c in slot.segment.components:
                kind = type(c).__name__
                if kind == "SourceClip":
                    items.append(["clip", c.start, c.length])
                elif kind == "Filler":
                    items.append(["filler", c.length])
                elif kind == "OperationGroup":
                    params = {}
                    for p in c.parameters:
                        if isinstance(p, aaf2.misc.VaryingValue):
                            params[p.parameterdef.name] = [p["Interpolation"].value.name] + [[rat(cp["Time"].value), rat(cp["Value"].value)] for cp in p["PointList"].value]
                        else:
                            params[p.parameterdef.name] = rat(p.value) if hasattr(p.value, "denominator") and not isinstance(p.value, int) else p.value
                    op = c.operation
                    clip = c.segments[0]
                    items.append(["speed", c.length, clip.start, clip.length, op.name, str(op.auid), op["IsTimeWarp"].value, params])
                elif kind == "DescriptiveMarker":
                    items.append(["marker", c["Position"].value, c["Comment"].value, sorted(c["DescribedSlots"].value),
                                  [[t.name, t.value] for t in c["UserComments"].value],
                                  [[t.name, t.value] for t in c["CommentMarkerAttributeList"].value]])
            tracks.append([type(slot).__name__, slot.slot_id, rat(slot.edit_rate), slot.segment.length, items])
        out[path] = tracks
print(json.dumps({"files": out, "log": log.getvalue()}))
`;

/** The media's lengths pyaaf2 reads off each file's source and master mobs: [kind, length] per track. */
const MOB_LENGTHS = `
import aaf2, json, sys
out = {}
for path in sys.argv[1:]:
    with aaf2.open(path, "r") as f:
        out[path] = {type(m).__name__: [[s.media_kind, s.segment.length] for s in m.slots] for m in f.content.mobs if type(m).__name__ in ("SourceMob", "MasterMob")}
print(json.dumps(out))
`;

/** What OpenTimelineIO's AAF adapter reads of a file: each track's items' speed (time scalar) and every marker's name. */
const OTIO = `
import json, sys
import opentimelineio as otio
tl = otio.adapters.read_from_file(sys.argv[1], adapter_name="AAF")
tracks = []
for track in tl.tracks:
    tracks.append({"kind": track.kind, "items": [[type(i).__name__, [e.time_scalar for e in i.effects if hasattr(e, "time_scalar")]] for i in track],
                   "markers": sorted(m.name for m in list(track.markers) + [m for i in track for m in i.markers])})
print(json.dumps(tracks))
`;

/** What OpenTimelineIO's AAF adapter reads of each file: each track's items, with their source range (start, length). */
const OTIO_RANGES = `
import json, sys
import opentimelineio as otio
out = []
for path in sys.argv[1:]:
    tl = otio.adapters.read_from_file(path, adapter_name="AAF")
    out.append([[t.kind, [[type(i).__name__, i.source_range.start_time.value, i.source_range.duration.value] for i in t]] for t in tl.tracks])
print(json.dumps(out))
`;

/** The components pyaaf2 should read back for `plan`, as DUMP lists them. */
function expectedTracks(plan: AafPlan, rate: FrameRate, withVideo: boolean, withAudio: boolean) {
  const r = (x: { num: number; den: number }) => [x.num, x.den];
  const picture = plan.picture.map((i) =>
    i.kind === "clip"
      ? ["clip", i.start, i.length]
      : i.kind === "filler"
        ? ["filler", i.length]
        : [
            "speed", i.length, i.start, i.sourceLength, "Motion Control", "9d2ea890-0968-11d3-8a38-0050040ef7d2", true,
            {
              AvidMotionPulldown: 0,
              AvidMotionOutputFormat: 2,
              AvidPhase: 0,
              PARAM_SPEED_MAP_U: ["AvidCubicInterpolator", [[0, 1], r(i.speed)]],
              PARAM_SPEED_OFFSET_MAP_U: ["LinearInterp", [[0, 1], r(i.from)], [[i.length, 1], r(i.to)]],
              SpeedRatio: r(i.ratio),
              AvidMotionInputFormat: 2,
            },
          ]
  );
  const sound = plan.sound.map((i) => (i.kind === "clip" ? ["clip", i.start, i.length] : ["filler", i.length]));
  const slot = withVideo ? 1 : 2;
  const markers = plan.markers.map((m) => ["marker", m.position, m.name, [slot], [["Comment", m.name]], [["_ATN_CRM_COLOR", "Red"], ["_ATN_CRM_COM", m.name]]]);
  const editRate = r(aafRational(rate.num, rate.den));
  return [
    ["TimelineMobSlot", 1, editRate, withVideo ? plan.frames : 0, withVideo ? picture : []],
    ["TimelineMobSlot", 2, editRate, withAudio ? plan.frames : 0, withAudio ? sound : []],
    ["EventMobSlot", 1000, editRate, 0, markers],
  ];
}

async function main() {
  // Helpers.
  {
    const width = "RESCRIPT_MEDIA_PLACEHOLDER".length;
    assert(fitAafMediaName("a.mp4").length === width && fitAafMediaName("a".repeat(40)).length === width, "fit pads and truncates");
    assert(fitAafMediaName("My Long Interview Recording Final.mp4").endsWith(".mp4"), "a truncated name keeps its extension");
    assert(!fitAafMediaName("short.wav").includes("\0"), "padded name has no nulls");
    eq(aafMediaFileUrl("my clip.mp4"), "file:///my%20clip.mp4", "aaf url encodes spaces");
    eq([secondsToFrames(1, "30"), secondsToFrames(1, "25")], [30, 25], "seconds to frames");
    console.log("helpers: ok");
  }

  // Property streams: a value of another size moves the ones after it; rationals fit 32 bits.
  {
    const two = (pid: number, data: number[]) => [pid & 0xff, pid >> 8, 0x82, 0, data.length, 0];
    const stream = Uint8Array.from([0x4c, 0x20, 2, 0, ...two(0x0602, [1, 2]), ...two(0x0601, [9, 9, 9, 9]), 1, 2, 9, 9, 9, 9]);
    const grown = withProperty(stream, 0x0602, string("Héllo"));
    eq([...(property(grown, 0x0602) ?? [])], [...string("Héllo")], "the new value");
    eq([...(property(grown, 0x0601) ?? [])], [9, 9, 9, 9], "the one after it, moved");
    eq(grown.length, stream.length - 2 + 12, "the stream's new length");
    let threw = false;
    try {
      withProperty(stream, 0x0603, string("x"));
    } catch {
      threw = true;
    }
    assert(threw, "no such property: refused");
    eq(aafRational(150, 99), { num: 50, den: 33 }, "lowest terms");
    eq(aafRational(-6, 4), { num: -3, den: 2 }, "a negative one");
    // π to 15 places doesn't fit 32 bits: its closest convergent that does (to 1e-17).
    const near = aafRational(3141592653589793, 10 ** 15);
    assert(near.num <= 0x7fffffff && near.den <= 0x7fffffff && near.den > 1e8 && Math.abs(near.num / near.den - Math.PI) < 1e-15, `too big: the nearest that fits (${JSON.stringify(near)})`);
    eq(aafRational(-(2 ** 40), 3), { num: -0x7fffffff, den: 1 }, "beyond 32 bits: the largest");
    eq([...auidBytes("72559a80-24d7-11d3-8a50-0050040ef7d2")].map((b) => b.toString(16).padStart(2, "0")).join(""), "809a5572d724d3118a500050040ef7d2", "an AUID in AAF's byte order");
    console.log("property streams: ok");
  }

  // The plan is the render's: every picture frame its source frame (Motion Control's offset map floored at
  // a sped clip), each sound clip its own audio at 1× from its picture's first frame, never past it.
  {
    for (const [name, { ranges, media, pictureEnd, markers }] of Object.entries(EDITS)) {
      for (const rate of ["25", "29.97", "30", "59.94"] as const) {
        checkPlan(`${name} at ${rate}`, aafPlan(ranges, RATES[rate], { duration: media, pictureEnd }, markers), ranges, RATES[rate], media, pictureEnd);
      }
    }
    // The review's: 240 frames under 8.01 s, slowed to the end — Motion Control's input was frames 210–240, a frame
    // past the picture; on the picture's 240 frames it starts a frame earlier, 209–239, as the render does.
    const soundLonger = aafPlan(EDITS.soundLonger.ranges, RATES["30"], { duration: 8.01, pictureEnd: 8 });
    const slowed = soundLonger.picture[1];
    assert(slowed.kind === "speed" && slowed.start === 209 && slowed.sourceLength === 31, `slowed to the picture's end: 209–239 (${JSON.stringify(slowed)})`);
    eq(soundLonger.sound.slice(1), [{ kind: "clip", start: 209, length: 31 }, { kind: "filler", length: 30 }], "its sound from its picture's first frame");
    // NTSC: [5, 8] at 1× on 239 frames — frames 149–238, not 150–239.
    eq(aafPlan([{ start: 5, end: 8 }], RATES["29.97"], { duration: 8, pictureEnd: EDITS.ntsc.pictureEnd }).picture, [{ kind: "clip", start: 149, length: 90 }], "NTSC: to the picture's last frame, 238");
    // A picture stopping at 8 s: Filler where it has ended, the sound playing on.
    const stops = aafPlan(EDITS.pictureStops.ranges, RATES["25"], { duration: 30, pictureEnd: 8 });
    // [6, 10] at 1.5×: 67 frames, the first 33 showing frames 150–199 (to 8 s), the rest and the next two clips Filler.
    eq(stops.picture.map((i) => [i.kind, i.length]), [["speed", 33], ["filler", 34 + 50 + 50]], "picture: the sped clip to the picture's end, then Filler");
    eq(stops.sound.map((i) => (i.kind === "clip" ? [i.start, i.length] : ["filler", i.length])), [[150, 67], [300, 50], [500, 25], ["filler", 25]], "sound: every clip its own, past the picture's end too");
    // Nothing cut from the NTSC clip: 240 frames, its picture 239 of them — 0–238 then Filler, as at the picture's end
    // anywhere; its sound all of it. At 0.5×, frames 0, 0, 1, 1, … 238, 238 over Motion Control, then two of Filler.
    const whole = aafPlan(EDITS.wholeNtsc.ranges, RATES["29.97"], { duration: 8, pictureEnd: EDITS.wholeNtsc.pictureEnd });
    eq([whole.picture, whole.sound], [[{ kind: "clip", start: 0, length: 239 }, { kind: "filler", length: 1 }], [{ kind: "clip", start: 0, length: 240 }]], "NTSC, nothing cut");
    const wholeSlow = aafPlan(EDITS.wholeNtscSlow.ranges, RATES["29.97"], { duration: 8, pictureEnd: EDITS.wholeNtscSlow.pictureEnd });
    eq(wholeSlow.picture.map((i) => [i.kind, i.length]), [["speed", 478], ["filler", 2]], "NTSC, nothing cut, at 0.5×: the picture");
    eq(wholeSlow.sound, [{ kind: "clip", start: 0, length: 240 }, { kind: "filler", length: 240 }], "NTSC, nothing cut, at 0.5×: its sound at 1×, all of it");
    const slowedEnd = aafPlan(EDITS.slowedEnd.ranges, RATES["30"], { duration: 10 });
    eq(slowedEnd.picture.map((i) => [i.kind, i.length]), [["clip", 240], ["speed", 120]], "slowed to the media's end: retimed, all of it inside the media");
    eq(slowedEnd.sound, [{ kind: "clip", start: 0, length: 240 }, { kind: "clip", start: 240, length: 60 }, { kind: "filler", length: 60 }], "its sound at 1× to the media's end, then Filler");
    const paused = aafPlan([{ start: 0, end: 8 }, { start: 8, end: 10, rate: 0.5, holdAfter: { seconds: 1 } }], RATES["30"], { duration: 10 });
    eq(paused.sound.at(-1), { kind: "filler", length: 90 }, "its rest and the pause after it: one Filler");
    const late = aafPlan([{ start: 0, end: 1, holdAfter: { seconds: 1.0066667 } }, { start: 9.52, end: 10 }], RATES["30"], { duration: 10 });
    eq(late.picture.at(-1), { kind: "clip", start: 285, length: 15 }, "a 1× clip ends on the media's last frame");
    eq(aafPlan([{ start: 5, end: 10, rate: 0.9995 }], RATES["30"], { duration: 10 }).picture, [{ kind: "clip", start: 150, length: 150 }], "0.9995× plays at 1×");
    // Sound alone (an audio project) on its own frames, every one (lib/frameGrid.ts `sourceLength`): 125.003 s at 30 fps
    // is 3751 frames, not the 3750 a picture's would be, and its last range, running to its end, isn't started a frame
    // early — from source frame 1803, as before the picture's end was measured, not 1802 (18.5 ms of sound it cut).
    // The review's sweep: 2000 such edits, every clip within half a frame of the render's sound, 221 of them a frame out.
    {
      const podcast = aafPlan([{ start: 10, end: 50 }, { start: 60.0852, end: 125.003 }], RATES["30"], { duration: 125.003, pictureEnd: null, withVideo: false });
      eq(podcast.sound, [{ kind: "clip", start: 300, length: 1200 }, { kind: "clip", start: 1803, length: 1948 }], "sound alone: its last range from frame 1803");
      let edits = 0;
      for (let i = 0; i < 50; i++) {
        const duration = 125 + i * 0.0137 + 0.003;
        for (let k = 0; k < 40; k++) {
          const a = 60 + k * 0.0071;
          const plan = aafPlan([{ start: 10, end: 50 }, { start: a, end: duration }], RATES["30"], { duration, pictureEnd: null, withVideo: false });
          const last = plan.sound[1];
          // At frame 1200 (40 s) the render plays the cut-in (to the millisecond): the clip's source there, within half a frame.
          const off = last.kind === "clip" ? last.start - (Math.round(a * 1000) * 30) / 1000 : NaN;
          assert(Math.abs(off) <= 0.5 + 1e-9, `sound alone, ${duration.toFixed(4)} s from ${a.toFixed(4)}: the clip ${off.toFixed(3)} frames from the render's sound`);
          eq(plan.frames, aafPlan([{ start: 10, end: 50 }, { start: a, end: duration }], RATES["30"], { duration, pictureEnd: null }).frames, "sound alone: as long as the render");
          edits++;
        }
      }
      console.log(`sound alone: ${edits} edits, every clip within half a frame of the render's sound`);
    }
    const sped = aafPlan([{ start: 0, end: 4, rate: 2 }], RATES["25"], { duration: 10 });
    eq(sped.sound, [{ kind: "clip", start: 0, length: 50 }], "2×: as much of its audio at 1× as its place holds");
    const marked = aafPlan(EDITS.speeds.ranges, RATES["30"], { duration: 8 }, EDITS.speeds.markers);
    eq(marked.markers.map((m) => m.position), [0, 30, 107, marked.frames - 1], "markers on the frames their times round to, never past the last");
    console.log("plan: ok");
  }

  // The compound file: FAT entries past the file's end and mini FAT entries past the mini stream's free (MS-CFB 2.3).
  {
    const cfb = CFB.utils.cfb_new();
    CFB.utils.cfb_add(cfb, "small", new Uint8Array(100).fill(7));
    CFB.utils.cfb_add(cfb, "big", new Uint8Array(5000).fill(9));
    const raw = CFB.write(cfb, { type: "array" }) as number[];
    const bytes = freeUnusedSectors(Uint8Array.from(raw));
    const view = new DataView(bytes.buffer);
    const sectors = bytes.length / 512 - 1;
    const fat = view.getUint32(0x4c, true);
    for (let i = sectors; i < 128; i++) eq(view.getUint32((fat + 1) * 512 + 4 * i, true), 0xffffffff, `FAT entry ${i}, past the file's ${sectors} sectors: free`);
    // The mini stream: the root directory entry's stream, its sectors in use, the rest free.
    const miniSectors = Math.ceil(view.getUint32((view.getUint32(0x30, true) + 1) * 512 + 0x78, true) / 64);
    const miniFat = view.getUint32(0x3c, true);
    assert(miniSectors >= 2 && miniSectors < 128, `the mini stream's ${miniSectors} sectors`);
    for (let i = 0; i < 128; i++) {
      const entry = view.getUint32((miniFat + 1) * 512 + 4 * i, true);
      assert(i < miniSectors ? entry !== 0xffffffff : entry === 0xffffffff, `mini FAT entry ${i} (${entry.toString(16)}) of ${miniSectors} in use`);
    }
    const back = CFB.parse(bytes);
    eq([CFB.find(back, "small")?.size, CFB.find(back, "big")?.size], [100, 5000], "still read back");
    console.log("compound file: ok");
  }

  // Written: no cap on clips, pauses or markers; nothing to write refused.
  {
    const keepRanges = Array.from({ length: 2000 }, (_, i) => ({ start: i * 0.5, end: i * 0.5 + 0.3, ...(i % 3 === 0 ? { rate: 1.5 } : {}), ...(i % 2 === 0 ? { holdAfter: { seconds: 0.2 } } : {}) }));
    const markers = Array.from({ length: 1000 }, (_, i) => ({ start: i * 0.4, name: `Chapter ${i + 1}` }));
    const plan = aafPlan(keepRanges, RATES["25"], { duration: 1000 }, markers);
    const big = await writeAafComposition({ plan, duration: 1000, mediaFileName: "talk.mp4", frameRate: "25", withVideo: true, withAudio: true });
    const index = (bytes: Uint8Array, slot: number) => {
      const file = CFB.parse(bytes);
      const entry = CFB.find(file, `Root Entry/Header-2/Content-3b03/Mobs-1901{2}/Slots-4403{${slot}}/Segment-4803/Components-1001 index`);
      return new DataView(Uint8Array.from(entry!.content as ArrayLike<number>).buffer).getUint32(0, true);
    };
    const bigBytes = new Uint8Array(await big.arrayBuffer());
    eq([index(bigBytes, 0), index(bigBytes, 1), index(bigBytes, 2)], [plan.picture.length, plan.sound.length, 1000], "every clip, pause and marker written");
    const rejects = async (input: Parameters<typeof writeAafComposition>[0], text: string) => {
      let message = "";
      try {
        await writeAafComposition(input);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      assert(message.includes(text), `expected "${text}", got "${message}"`);
    };
    const nothing = aafPlan([{ start: 1.01, end: 1.02 }], RATES["30"], { duration: 5 });
    await rejects({ plan: nothing, duration: 5, mediaFileName: "a.mp4", frameRate: "30", withVideo: true, withAudio: true }, "nothing to export");
    await rejects({ plan, duration: 1000, mediaFileName: "a.mp4", frameRate: "25", withVideo: false, withAudio: false }, "Nothing to put");
    const { bytes } = await written("held", "24");
    const buf = Buffer.from(bytes);
    assert(buf.includes(Buffer.from("talk.mp4", "utf16le")) && buf.includes(Buffer.from("file:///talk.mp4", "utf16le")), "media name and URL");
    console.log("write: ok");
  }

  // Read back by pyaaf2: every component as planned, every value written, no warning; and by OpenTimelineIO.
  const venv = resolve(homedir(), ".cache/rescript-aaf-venv/bin/python");
  const python = process.env.RESCRIPT_AAF_PYTHON ?? (existsSync(venv) ? venv : "python3");
  if (spawnSync(python, ["-c", "import aaf2"], { encoding: "utf8" }).status !== 0) {
    console.warn("SKIP: pyaaf2 not installed; AAF read-back skipped");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "rescript-aaf-"));
    try {
      const cases: Array<[string, AafFrameRate, boolean, boolean]> = [
        ["held", "30", true, true],
        ["speeds", "30", true, true],
        ["speeds", "25", false, true],
        ["speeds", "29.97", true, false],
        ["ends", "59.94", true, true],
        ["odd", "23.976", true, true],
        ["ntsc", "29.97", true, true],
        ["soundLonger", "30", true, true],
        ["wholeNtsc", "29.97", true, true],
        ["wholeNtscSlow", "29.97", true, true],
        ["podcast", "30", false, true],
      ];
      const files: string[] = [];
      const want: Record<string, unknown> = {};
      for (const [name, rate, withVideo, withAudio] of cases) {
        const { plan, bytes } = await written(name, rate, withVideo, withAudio);
        const file = join(dir, `${name}-${rate}-${withVideo ? "v" : ""}${withAudio ? "a" : ""}.aaf`);
        writeFileSync(file, bytes);
        files.push(file);
        want[file] = expectedTracks(plan, RATES[rate], withVideo, withAudio);
      }
      const read = spawnSync(python, ["-c", DUMP, ...files], { encoding: "utf8", maxBuffer: 1 << 26 });
      assert(read.status === 0, `pyaaf2 failed:\n${read.stderr.slice(-3000)}`);
      const got = JSON.parse(read.stdout);
      eq(got.log, "", "pyaaf2 reads every file without a warning");
      for (const file of files) eq(got.files[file], want[file], `pyaaf2 reads ${file} as planned`);
      // The source's picture as long as its frames, its sound as the media; the master mob's clips of them the same.
      const lengths = spawnSync(python, ["-c", MOB_LENGTHS, files[6], files[7], files[10]], { encoding: "utf8" });
      assert(lengths.status === 0, `pyaaf2 failed:\n${lengths.stderr.slice(-3000)}`);
      const mobs = JSON.parse(lengths.stdout);
      const both = (picture: number, sound: number) => ({ SourceMob: [["Picture", picture], ["Sound", sound]], MasterMob: [["Picture", picture], ["Sound", sound]] });
      eq(mobs[files[6]], both(239, 240), "NTSC: 239 frames of picture under 240 of sound");
      eq(mobs[files[7]], both(240, 241), "240 frames of picture under 8.01 s of sound");
      eq(mobs[files[10]], both(3751, 3751), "sound alone: its frames, every one");
      console.log("pyaaf2: ok");
      if (spawnSync(python, ["-c", "import opentimelineio"], { encoding: "utf8" }).status !== 0) {
        console.warn("SKIP: OpenTimelineIO not installed; its AAF read-back skipped");
      } else {
        const otio = spawnSync(python, ["-c", OTIO, files[1]], { encoding: "utf8", maxBuffer: 1 << 26 });
        assert(otio.status === 0, `OpenTimelineIO failed:\n${otio.stderr.slice(-3000)}`);
        const [video, audio] = JSON.parse(otio.stdout);
        eq(video.items.map((i: [string, number[]]) => i[1]), [[1.5], [0.5], [], [], [0.75], [2]], "OpenTimelineIO: each clip's speed, from the offset map");
        eq(audio.items.map((i: [string, number[]]) => i[1]).flat(), [], "OpenTimelineIO: no speed on the sound");
        eq(video.markers, EDITS.speeds.markers.map((m) => m.name).sort(), "OpenTimelineIO: every marker, on the picture");
        // The held frame at the picture's end: Filler; the sound under it, all of it.
        const held = spawnSync(python, ["-c", OTIO_RANGES, files[8], files[10]], { encoding: "utf8", maxBuffer: 1 << 26 });
        assert(held.status === 0, `OpenTimelineIO failed:\n${held.stderr.slice(-3000)}`);
        const [whole, podcast] = JSON.parse(held.stdout);
        eq(whole, [["Video", [["Clip", 0, 239], ["Gap", 0, 1]]], ["Audio", [["Clip", 0, 240]]]], "OpenTimelineIO: nothing cut from the NTSC clip, its last frame Filler");
        eq(podcast, [["Audio", [["Clip", 300, 1200], ["Clip", 1803, 1948]]]], "OpenTimelineIO: sound alone, its last range from frame 1803");
        console.log("OpenTimelineIO: ok");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log("ALL AAF TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
