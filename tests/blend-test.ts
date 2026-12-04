/**
 * Unit tests for Blender (.blend) timeline export and source frame-rate parsing.
 * Run: bun tests/blend-test.ts
 */
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { BlendFile, StructView, truncateUtf8, type BlendBlock } from "../lib/blend/blendFile";
import { audioOnlyRate, planBlend, RETIME_CONTENT, type BlendTimelinePlan } from "../lib/blend/blendPlan";
import { blenderFps, writeBlendProject, type BlendExportInput } from "../lib/blend/writeBlend";
import { parseVideoFrameRate, type FrameRate, type HeldRange } from "../lib/exportArgs";
import { frameGrid, gridSourceFrames, mediaFrames, TICKS_PER_SECOND } from "../lib/frameGrid";
import { blenderPicture, blenderSourceSeconds } from "./blenderRetiming";

const scaffold = readFileSync(resolve("assets/blend/scaffold.blend"));
globalThis.fetch = (async (input: RequestInfo | URL) => {
  if (String(input).includes("scaffold.blend")) return new Response(scaffold, { status: 200 });
  throw new Error(`unexpected fetch ${String(input)}`);
}) as typeof fetch;

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

function eq<T>(actual: T, expected: T, msg: string) {
  const json = (v: unknown) =>
    JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
  const a = json(actual);
  const e = json(expected);
  if (a !== e) throw new Error(`${msg}: expected ${e}, got ${a}`);
}

async function parse(blob: Blob): Promise<BlendFile> {
  return new BlendFile(await blob.arrayBuffer());
}

function strips(file: BlendFile) {
  const byAddress = file.byAddress();
  const ed = file.blocks.find((b) => b.code === "DATA" && file.typeOf(b) === "Editing")!;
  const out: StructView[] = [];
  let at = new StructView(file.sdna, "Editing", ed).getPointer("seqbase.first");
  let prev = BigInt(0);
  while (at !== BigInt(0)) {
    const block = byAddress.get(at);
    assert(!!block, "strip list points at a saved block");
    const s = new StructView(file.sdna, "Sequence", block!);
    eq(s.getPointer("prev"), prev, "strip prev link");
    out.push(s);
    prev = at;
    at = s.getPointer("next");
  }
  eq(new StructView(file.sdna, "Editing", ed).getPointer("seqbase.last"), prev, "list last");
  return out;
}

/** Every pointer in every DATA block resolves to a saved block (or is null). */
function assertNoDanglingPointers(file: BlendFile, blocks: BlendBlock[]) {
  const byAddress = file.byAddress();
  for (const b of blocks) {
    const type = file.typeOf(b);
    const view = new DataView(b.data.buffer, b.data.byteOffset, b.data.byteLength);
    for (const p of file.sdna.pointers(type)) {
      const v = view.getBigUint64(p.offset, true);
      assert(v === BigInt(0) || byAddress.has(v), `${type}.${p.name} dangles`);
    }
  }
}

const BOTH = { video: true, audio: true };

/**
 * Plan `ranges` and hold Blender's arithmetic on the plan against the render's
 * grid: every frame it shows, and the source second its sound plays at every
 * frame boundary of every sound strip. Checks each strip's fields agree as
 * Blender derives them, too: a movie's content its picture's frames (to
 * `pictureEnd`, lib/pictureEnd.ts), a sound's at least the media's.
 */
function checkPlan(name: string, ranges: HeldRange[], rate: FrameRate, media: number, tracks = BOTH, pictureEnd?: number): BlendTimelinePlan {
  const plan = planBlend(ranges, rate, { duration: media, pictureEnd }, tracks);
  const grid = frameGrid(ranges, rate, { duration: media, pictureEnd, withVideo: tracks.video });
  const fps = rate.num / rate.den;
  eq(plan.frames, grid.frames, `${name}: the render's length`);
  if (tracks.video) eq(blenderPicture(plan), gridSourceFrames(grid), `${name}: Blender shows the render's frames`);
  for (const s of plan.strips) {
    const what = `${name}, clip ${s.clip + 1} ${s.role}`;
    const content = s.keys.length ? s.keys[s.keys.length - 1].frame : s.len;
    eq([s.left, s.right], [s.start + s.startofs, s.start + content - s.endofs], `${what}: handles as Blender has them`);
    assert(Number.isInteger(s.start) && Number.isInteger(s.startofs) && s.right > s.left, `${what}: on whole frames`);
    assert(s.keys.every((k) => k.factor >= 0 && k.factor <= 1), `${what}: keys within the content`);
    const g = grid.segments[s.clip];
    const { p, q } = g.speed;
    if (s.role !== "audio") {
      eq(s.animStartofs + s.len + s.animEndofs, grid.pictureFrames, `${what}: content within the picture`);
      if (s.keys.length > 0) assert(s.len >= 2 && s.len * q <= RETIME_CONTENT, `${what}: ${s.len} frames of content at q ${q}`);
      continue;
    }
    if (s.keys.length > 0) eq(s.len * q, s.keys[1].frame * p, `${what}: exactly its speed`);
    else assert(s.len >= mediaFrames(media, rate), `${what}: the media's sound, all of it`);
    const from = (g.at * fps) / TICKS_PER_SECOND;
    assert(s.left - 1 >= from - 1e-9 && s.right - 1 <= from + (g.timing.ticks * fps) / TICKS_PER_SECOND + 1e-9, `${what}: inside the render's sound`);
    for (let f = s.left; f <= s.right; f++) {
      const render = g.timing.startMs / 1000 + (p / q) * ((f - 1) / fps - g.at / TICKS_PER_SECOND);
      const heard = blenderSourceSeconds(s, f / fps, fps);
      // Blender's speed is single precision: off by up to 2⁻²³ of the source time (15 µs at 300 s, under a sample).
      assert(Math.abs(heard - render) < 2e-6 + 2 ** -23 * render, `${what}: at frame ${f} Blender plays ${heard} s, the render ${render} s`);
    }
  }
  return plan;
}

/** Every strip of `file` is the plan's, field for field, its retiming keys too. */
function writtenAsPlanned(file: BlendFile, plan: BlendTimelinePlan, fps: number) {
  const list = strips(file);
  const byAddress = file.byAddress();
  eq(list.length, plan.strips.length, "a strip for each planned");
  list.forEach((s, i) => {
    const p = plan.strips[i];
    const keys: Array<[number, number]> = [];
    for (let k = 0; k < s.getInt("retiming_handle_num"); k++) {
      const key = new StructView(file.sdna, "SeqRetimingHandle", byAddress.get(s.getPointer("retiming_handles"))!, k);
      keys.push([key.getDouble("strip_frame_index"), key.getFloat("retiming_factor")]);
    }
    eq(
      [s.getInt("type"), s.getInt("machine"), s.getInt("len"), s.getInt("anim_startofs"), s.getInt("anim_endofs"), s.getFloat("start"), s.getFloat("startofs"), s.getFloat("endofs"), s.getInt("startdisp"), s.getInt("enddisp"), keys],
      [p.role === "audio" ? 4 : 3, p.role === "audio" ? 1 : 2, p.len, p.animStartofs, p.animEndofs, p.start, p.startofs, p.endofs, p.left, p.right, p.keys.map((k) => [k.frame, Math.fround(k.factor)])],
      `strip ${i} as planned`
    );
    if (p.role === "audio") {
      eq(s.getFloat("sound_offset"), Math.fround(p.soundOffset), `strip ${i}: sound offset`);
    } else {
      eq(s.getFloat("media_playback_rate"), Math.fround(fps), `strip ${i}: the media's rate`);
    }
  });
}

const base: BlendExportInput = {
  keepRanges: [
    { start: 0, end: 3.412 },
    { start: 4.187, end: 9.903 },
    { start: 11.25, end: 20.071 },
    { start: 22.538, end: 46.866667 },
  ],
  duration: 46.866667,
  mediaFileName: "interview.mp4",
  frameRate: { num: 30, den: 1 },
  withVideo: true,
  withAudio: true,
  width: 1080,
  height: 1920,
};

async function main() {
  // ffmpeg stream lines → frame rate (tbr first; Blender reads the same rate).
  {
    const line = (rates: string) =>
      `  Stream #0:1[0x2](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1080x1920, 15228 kb/s, ${rates}, 600 tbn (default)`;
    eq(parseVideoFrameRate(line("29.97 fps, 30 tbr")), { num: 30, den: 1 }, "VFR phone video uses tbr");
    eq(parseVideoFrameRate(line("23.98 fps, 23.98 tbr")), { num: 24000, den: 1001 }, "23.976");
    eq(parseVideoFrameRate(line("29.97 fps, 29.97 tbr")), { num: 30000, den: 1001 }, "29.97");
    eq(parseVideoFrameRate(line("59.94 fps, 59.94 tbr")), { num: 60000, den: 1001 }, "59.94");
    eq(parseVideoFrameRate(line("25 fps, 25 tbr")), { num: 25, den: 1 }, "25");
    eq(parseVideoFrameRate(line("12.5 fps, 12.5 tbr")), { num: 1250, den: 100 }, "12.5");
    eq(parseVideoFrameRate(line("30 fps")), { num: 30, den: 1 }, "fps without tbr");
    // A browser's MediaRecorder WebM: its timestamps' 1 ms resolution reads as the tbr; the average is the rate.
    eq(parseVideoFrameRate(line("30.30 fps, 1k tbr")), { num: 3030, den: 100 }, "a timestamp resolution is no rate: the average");
    eq(parseVideoFrameRate(line("1k tbr")), { num: 1000, den: 1 }, "no average: the tbr (the export then runs at 30)");
    eq(
      parseVideoFrameRate(
        "  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc), 600x600, 90k tbr, 90k tbn (attached pic)"
      ),
      null,
      "cover art is not video"
    );
    eq(
      parseVideoFrameRate("  Stream #0:0: Audio: aac (LC), 44100 Hz, stereo, fltp, 251 kb/s"),
      null,
      "audio line"
    );
    console.log("frame rate parsing: ok");
  }

  // The plan is the render's (lib/frameGrid.ts). The base edit, by the numbers:
  {
    const plan = planBlend(base.keepRanges, base.frameRate, base, BOTH);
    // The kept sound is 42.278 s, 1268.34 frames: the render is 1268 frames (its last frame ends within half a
    // frame of its sound), and so is the timeline.
    eq(plan.frames, 1268, "timeline length: the render's");
    const video = plan.strips.filter((s) => s.role !== "audio");
    eq(video.map((s) => [s.left, s.right, s.startofs]), [[1, 103, 0], [103, 275, 125], [275, 539, 338], [539, 1269, 676]], "frames shown and placement");
    const sounds = plan.strips.filter((s) => s.role === "audio");
    // The second clip's sound starts 102.36 frames in, so its strip starts on the next whole frame, 104, from
    // where the render's sound is then: the cut (125.61) plus 0.64 of a frame.
    eq(sounds[1].left, 104, "sound strip on the first whole frame of the render's sound");
    assert(Math.abs(sounds[1].startofs - sounds[1].soundOffset * 30 - 126.25) < 1e-9, "sound in-point");
    // 3.412 s of audio is 102.36 frames; Blender cuts audio on whole frames, so
    // it stops on frame 102 rather than play the deleted audio after the cut.
    eq(sounds[0].right - sounds[0].left, 102, "sound stops before the cut-out");
    eq(plan.noSourceCache, false, "nothing slowed: Blender's source cache stays on");
    eq(blenderFps({ num: 30000, den: 1001 }), { fps: 30, base: 1.001 }, "NTSC fps");
    eq(blenderFps({ num: 25, den: 1 }), { fps: 25, base: 1 }, "integer fps");
  }

  // By Blender's own arithmetic (tests/blenderRetiming.ts), every plan shows the render's every frame and plays its
  // sound from the render's source time — at 1× and every speed, through pauses, cuts on half frames, copies, a
  // clip too short for a frame, and the media's ends.
  {
    const at30 = { num: 30, den: 1 };
    const checked = (name: string, ranges: HeldRange[], media: number, rate: FrameRate = at30, tracks = BOTH) =>
      checkPlan(name, ranges, rate, media, tracks);
    checked("cut times rounded to ms like the ffmpeg filter", [{ start: 1.0004, end: 2 }], 100 / 30);
    // Keeps of 58 ms (1.74 frames each) end on the frames their sound does — 1.74, 3.48 and 5.22, rounded — so
    // they take 2, 1 and 2 frames, back to back, with or without sound.
    const short = [{ start: 0.001, end: 0.059 }, { start: 1.001, end: 1.059 }, { start: 2.001, end: 2.059 }];
    for (const tracks of [BOTH, { video: true, audio: false }]) {
      const plan = checked("three 58 ms keeps", short, 100 / 30, at30, tracks);
      eq(plan.strips.filter((s) => s.role === "video").map((s) => [s.left, s.right]), [[1, 3], [3, 4], [4, 6]], "where the render plays them");
      eq(plan.frames, 5, "the timeline: the 174 ms of the three, to the frame");
    }
    // A keep under half a frame long: no frame of it (it rounds to none), the next clip where it would be.
    const tiny = checked("a keep holding no frame", [{ start: 0, end: 1 }, { start: 1.01, end: 1.02 }, { start: 2, end: 3 }], 100 / 30);
    eq(tiny.strips.map((s) => [s.clip, s.role, s.left, s.right]), [[0, "video", 1, 31], [0, "audio", 1, 31], [2, "video", 31, 61], [2, "audio", 32, 61]], "no strip for it");
    const audioOnly = checked("audio only, on the 1 ms grid", [{ start: 1.001, end: 2.004 }, { start: 3, end: 4.5, rate: 1.5 }], 5, { num: 1000, den: 1 }, { video: false, audio: true });
    eq(audioOnly.strips.map((s) => [s.left, s.right]), [[1, 1004], [1004, 2004]], "audio-only cuts land exactly on the grid");
    // A range running on past the media's end holds its last frame there, as the render does.
    const past = checked("past the media's end", [{ start: 9.9, end: 10.5 }], 10, at30, { video: true, audio: false });
    eq(past.strips.map((s) => [s.role, s.left, s.right, s.startofs]), [["video", 1, 4, 297], ["hold", 4, 19, 299]], "never past the source's last frame");
    // A pause opening the edit holds the first frame through it.
    const opened = checked("a pause opening the edit", [{ start: 2, end: 3, holdBefore: { seconds: 0.5 } }], 10);
    eq(opened.strips.slice(0, 2).map((s) => [s.role, s.left, s.right, s.len, s.startofs, s.endofs]), [["lead", 1, 16, 61, 60, -14], ["video", 16, 46, 300, 60, 210]], "the first frame held for the 15 frames ahead of the clip");
    // Speed: retimed, so the clip after it lands where the render plays it. Slowed late in a 60 s source: its 10 s
    // play over 20 s.
    for (const tracks of [BOTH, { video: true, audio: false }]) {
      const late = checked("slowed late", [{ start: 0, end: 45 }, { start: 45, end: 55, rate: 0.5 }, { start: 55, end: 60 }], 60, at30, tracks);
      eq(late.strips.filter((s) => s.role !== "audio").map((s) => [s.left, s.right, s.keys.length]), [[1, 1351, 0], [1351, 1951, 2], [1951, 2101, 0]], "the slowed clip in its 20 s, retimed");
      eq(late.noSourceCache, true, "a slowed strip: Blender's source cache off");
    }
    checked("2× then 1×", [{ start: 0, end: 10, rate: 2 }, { start: 10, end: 12 }], 20);
    checked("every preset speed, a pause after one", [{ start: 0.2, end: 1.15, rate: 1.5 }, { start: 1.3, end: 2.05, rate: 0.5, holdAfter: { seconds: 0.5 } }, { start: 2.5, end: 3.0167 }, { start: 3.25, end: 4.45, rate: 0.75 }, { start: 5, end: 6.2, rate: 2 }, { start: 6.5, end: 7.5, rate: 1.25 }], 8);
    checked("cuts on half frames", [{ start: 0.25, end: 1.1, holdBefore: { seconds: 0.4 } }, { start: 2.25, end: 3.1 }, { start: 4, end: 5, rate: 1.25 }, { start: 7.25, end: 8, holdAfter: { seconds: 0.3 } }], 8);
    checked("copies, sped and slowed", [{ start: 5.25, end: 6.1 }, { start: 0.1, end: 2.05 }, { start: 1.0167, end: 1.55, rate: 1.5 }, { start: 6.5, end: 7.9, rate: 0.5 }], 8);
    // The slowest from the media's start (its first frames ahead of any key: held), the fastest to its end.
    const ends = checked("0.25× from the start, 4× to the end", [{ start: 0, end: 2, rate: 0.25 }, { start: 2, end: 8, rate: 4 }], 8);
    eq(ends.strips.filter((s) => s.clip === 0 && s.role !== "audio").map((s) => [s.role, s.left, s.right]), [["lead", 1, 3], ["video", 3, 241]], "frame 0 held until a key can reach it");
    const toEnd = checked("1.5× to the media's end", [{ start: 6, end: 8, rate: 1.5 }], 8);
    eq(toEnd.strips.filter((s) => s.role !== "audio").map((s) => [s.role, s.left, s.right, s.startofs]), [["video", 1, 40, 0], ["hold", 40, 41, 239]], "its last frame past any key: held");
    checked("NTSC", [{ start: 0.5, end: 3, rate: 1.25 }, { start: 3, end: 6, rate: 0.75 }, { start: 6.2, end: 7.9 }], 8, { num: 30000, den: 1001 });
    checked("59.94", [{ start: 0.5, end: 3, rate: 0.5, holdBefore: { seconds: 0.25 } }, { start: 3.7, end: 7.1, rate: 1.75 }], 8, { num: 60000, den: 1001 });
    // An odd speed (1.37 = 137/100) over a long clip: its content cut where Blender's float error could reach a tie.
    const long = checked("1.37× for 400 s", [{ start: 0, end: 400, rate: 1.37 }], 400);
    const pieces = long.strips.filter((s) => s.role === "video");
    assert(pieces.length === 3 && pieces.every((s) => s.len * 100 <= RETIME_CONTENT), `1.37× in 3 pieces, each short enough (${pieces.map((s) => s.len)})`);
    checked("1.01× for 300 s", [{ start: 0, end: 300, rate: 1.01 }, { start: 300, end: 310, rate: 0.99 }], 310);
    // A picture ending before its sound (lib/pictureEnd.ts): the movie's content its own frames, none past the last —
    // Blender shows its magenta missing-media frame there — and the sound to the media's end.
    const ntsc = { num: 30000, den: 1001 };
    const ntscEnd = (239 * 1001) / 30000;
    const toNtscEnd = checkPlan("NTSC: 239 frames under 8 s of sound", [{ start: 0, end: 3 }, { start: 5, end: 8 }], ntsc, 8, BOTH, ntscEnd);
    eq(toNtscEnd.strips.filter((s) => s.role === "video").map((s) => [s.left, s.right, s.startofs, s.len]), [[1, 91, 0, 239], [91, 181, 149, 239]], "frames 149–238: the picture's last");
    const slowedNtsc = checkPlan("NTSC: 0.5× to the end, a pause", [{ start: 0, end: 3 }, { start: 6, end: 8, rate: 0.5, holdAfter: { seconds: 0.3 } }], ntsc, 8, BOTH, ntscEnd);
    eq(slowedNtsc.strips.filter((s) => s.role === "hold").map((s) => [s.left, s.right, s.startofs]), [[211, 220, 238]], "the pause holds frame 238");
    checkPlan("240 frames under 8.01 s, 0.5× to the end", [{ start: 0, end: 3 }, { start: 7, end: 8.01, rate: 0.5 }], at30, 8.01, BOTH, 8);
    // Nothing cut: a range from the source's first frame, which can't start a frame earlier, holds the picture's last.
    const whole = checkPlan("NTSC: nothing cut", [{ start: 0, end: 8 }], ntsc, 8, BOTH, ntscEnd);
    eq(whole.strips.filter((s) => s.role !== "audio").map((s) => [s.role, s.left, s.right, s.startofs]), [["video", 1, 240, 0], ["hold", 240, 241, 238]], "frames 0–238, then 238 held");
    const wholeSlow = checkPlan("NTSC: nothing cut, at 0.5×", [{ start: 0, end: 8, rate: 0.5 }], ntsc, 8, BOTH, ntscEnd);
    eq(wholeSlow.strips.filter((s) => s.role === "hold").map((s) => [s.left, s.right, s.startofs]), [[479, 481, 238]], "at 0.5×: 238 held twice");
    checkPlan("240 frames under 8.02 s: nothing cut", [{ start: 0, end: 8.02 }], at30, 8.02, BOTH, 8);
    checkPlan("240 frames under 8.02 s: nothing cut, at 0.5×", [{ start: 0, end: 8.02, rate: 0.5 }], at30, 8.02, BOTH, 8);
    const stops = checkPlan("a picture stopping 22 s before its sound", [{ start: 6, end: 10, rate: 1.5 }, { start: 12, end: 14 }, { start: 20, end: 21, rate: 0.5 }], { num: 25, den: 1 }, 30, BOTH, 8);
    // Its sped clip to the picture's end (frame 199), then that frame held: the rest of it, and the clips past the end
    // (still strips of their own: nothing of theirs moves).
    eq(
      stops.strips.filter((s) => s.role !== "audio").map((s) => [s.role, s.left, s.right, s.keys.length > 0 ? "retimed" : s.startofs]),
      [["video", 1, 34, "retimed"], ["hold", 34, 68, 199], ["video", 68, 118, 199], ["video", 118, 168, 199]],
      "the picture to its end, then its last frame held"
    );
    // Its sound, every clip of it, on the whole frames inside the render's (66.67 frames for the sped clip: to 67).
    eq(stops.strips.filter((s) => s.role === "audio").map((s) => [s.left, s.right]), [[1, 67], [68, 117], [118, 167]], "the sound, every clip of it");
    console.log("frame plan: ok");
  }

  // The scaffold ships in every export: no machine-specific paths in it.
  {
    const text = scaffold.toString("latin1");
    for (const path of ["/home/", "/Users/", ":\\Users\\"]) {
      assert(!text.includes(path), `scaffold.blend contains a local path (${path})`);
    }
    const blob = await writeBlendProject(base);
    const exported = Buffer.from(await blob.arrayBuffer()).toString("latin1");
    for (const path of ["/home/", "/Users/", "ownloads/"]) {
      assert(!exported.includes(path), `export contains a local path (${path})`);
    }
    const file = await parse(blob);
    const dirs = file.blocks
      .filter((b) => b.code === "DATA" && file.typeOf(b) === "Strip")
      .map((b) => new StructView(file.sdna, "Strip", b).getString("dir"));
    eq([...new Set(dirs)], ["//"], "every strip points next to the .blend");
    console.log("no local paths: ok");
  }

  // Video + audio: a movie and a sound strip per keep (plus a hold strip where
  // the render holds a frame), linked by relative path.
  {
    const file = await parse(await writeBlendProject(base));
    const list = strips(file);
    const names = list.map((s) => s.getString("name"));
    eq(new Set(names).size, names.length, "unique strip names");
    assert(!names.some((n) => n.includes("RESCRIPT")), "template strips removed");
    const span = (s: StructView) => [
      s.getInt("type") === 3 ? "movie" : "sound",
      s.getInt("machine"),
      s.getFloat("start") + s.getFloat("startofs"),
      s.getFloat("start") + s.getInt("len") - s.getFloat("endofs"),
    ];
    eq(
      list.map(span),
      [
        ["movie", 2, 1, 103],
        ["sound", 1, 1, 103],
        ["movie", 2, 103, 275],
        ["sound", 1, 104, 274],
        ["movie", 2, 275, 539],
        ["sound", 1, 275, 539],
        ["movie", 2, 539, 1269],
        ["sound", 1, 540, 1269],
      ],
      "strips on the timeline"
    );
    const byAddress = file.byAddress();
    writtenAsPlanned(file, planBlend(base.keepRanges, base.frameRate, base, BOTH), 30);
    const movies = list.filter((s) => s.getInt("type") === 3);
    movies.forEach((s) => {
      const strip = new StructView(file.sdna, "Strip", byAddress.get(s.getPointer("strip"))!);
      eq(strip.getString("dir"), "//", "movie dir is the .blend's folder");
      const elem = new StructView(file.sdna, "StripElem", byAddress.get(strip.getPointer("stripdata"))!);
      eq(elem.getString("name"), "interview.mp4", "movie file name");
    });
    const sound = file.blocks.filter((b) => b.code === "SO");
    eq(sound.length, 1, "one shared sound");
    const so = new StructView(file.sdna, "bSound", sound[0]);
    eq(so.getString("name"), "//interview.mp4", "sound path");
    eq(so.getString("id.name"), "SOinterview.mp4", "sound name");
    const sc = new StructView(file.sdna, "Scene", file.blocks.find((b) => b.code === "SC")!);
    eq([sc.getShort("r.frs_sec"), sc.getFloat("r.frs_sec_base")], [30, 1], "scene fps");
    eq([sc.getInt("r.xsch"), sc.getInt("r.ysch")], [1080, 1920], "resolution");
    eq([sc.getInt("r.sfra"), sc.getInt("r.efra")], [1, 1268], "scene range: the render's 1268 frames");
    assertNoDanglingPointers(
      file,
      file.blocks.filter((b) => b.code === "DATA" && file.typeOf(b).startsWith("Strip"))
    );
    assertNoDanglingPointers(
      file,
      file.blocks.filter((b) => b.code === "DATA" && file.typeOf(b) === "Sequence")
    );
    console.log("video + audio project: ok");
  }

  // Audio-only: sound strips on a 100 fps grid; silent video: no sound datablock.
  {
    const audio = await parse(
      await writeBlendProject({ ...base, withVideo: false, mediaFileName: "talk.mp3" })
    );
    const list = strips(audio);
    eq(list.length, 4, "one sound strip per keep");
    assert(list.every((s) => s.getInt("type") === 4), "sound strips only");
    const sc = new StructView(audio.sdna, "Scene", audio.blocks.find((b) => b.code === "SC")!);
    eq(sc.getShort("r.frs_sec"), 100, "audio-only: 100 fps");
    // Its rate: 100 fps, or the finest that fits Blender's timeline (which ends on frame 1,048,574) — 2.9 hours at 100.
    const edit = (seconds: number) => [{ start: 0, end: seconds }];
    eq([audioOnlyRate(edit(60), 60), audioOnlyRate(edit(10_000), 10_000), audioOnlyRate(edit(11_000), 11_000), audioOnlyRate(edit(50_000), 50_000), audioOnlyRate(edit(200_000), 200_000)].map((r) => r.num), [100, 100, 50, 10, 10], "audio-only rates by length");
    // A video edit Blender's timeline can't hold at its rate: refused, not cut short.
    let refused = "";
    try {
      await writeBlendProject({ ...base, keepRanges: edit(18_000), duration: 18_000, frameRate: { num: 60, den: 1 } });
    } catch (err) {
      refused = err instanceof Error ? err.message : String(err);
    }
    assert(refused.includes("too long") && refused.includes("1048574"), `a 5-hour 60 fps edit: ${refused}`);

    const silent = await parse(await writeBlendProject({ ...base, withAudio: false }));
    eq(strips(silent).length, 4, "one movie strip per keep");
    eq(silent.blocks.filter((b) => b.code === "SO").length, 0, "no sound datablock");
    console.log("audio-only / silent video: ok");
  }

  // Speed and markers: each sped clip's strips retimed by keys (shown, as Blender shows the keys it sets), Blender's
  // source cache off for the slowed ones, and the markers as the scene's, in order, on the frames their times round to.
  {
    const keepRanges = [
      { start: 0.2, end: 1.15, rate: 1.5 },
      { start: 1.3, end: 2.05, rate: 0.5, holdAfter: { seconds: 0.5 } },
      { start: 2.5, end: 3.0167 },
      { start: 5, end: 6.2, rate: 2 },
    ];
    const long = `${"Kapitel über Geschwindigkeit ".repeat(4)}`;
    const markers = [{ start: 0, name: "Start" }, { start: 3.55, name: "Three & a half" }, { start: 1.0, name: long }, { start: 99, name: "past the end" }];
    const file = await parse(await writeBlendProject({ ...base, keepRanges, duration: 8, markers }));
    const plan = planBlend(keepRanges, base.frameRate, { duration: 8 }, BOTH);
    writtenAsPlanned(file, plan, 30);
    const keyed = strips(file).map((s) => [s.getString("name").slice(2), s.getInt("retiming_handle_num"), (s.getInt("flag") & (1 << 19)) !== 0]);
    eq(
      keyed,
      [
        ["interview.mp4 1", 2, true], ["interview.mp4 1 audio", 2, true],
        ["interview.mp4 2", 2, true], ["interview.mp4 2 hold", 0, false], ["interview.mp4 2 audio", 2, true],
        ["interview.mp4 3", 0, false], ["interview.mp4 3 audio", 0, false],
        ["interview.mp4 4", 2, true], ["interview.mp4 4 audio", 2, true],
      ],
      "the sped clips' strips retimed, their keys shown"
    );
    const ed = new StructView(file.sdna, "Editing", file.blocks.find((b) => b.code === "DATA" && file.typeOf(b) === "Editing")!);
    eq(ed.getInt("cache_flag") & 9, 8, "a slowed clip: Blender's source cache off, its final cache on");
    const sc = new StructView(file.sdna, "Scene", file.blocks.find((b) => b.code === "SC")!);
    const byAddress = file.byAddress();
    const written: Array<[number, string]> = [];
    let prev = BigInt(0);
    for (let at = sc.getPointer("markers.first"); at !== BigInt(0); ) {
      const m = new StructView(file.sdna, "TimeMarker", byAddress.get(at)!);
      eq(m.getPointer("prev"), prev, "marker list links");
      written.push([m.getInt("frame"), m.getString("name")]);
      prev = at;
      at = m.getPointer("next");
    }
    eq(sc.getPointer("markers.last"), prev, "marker list end");
    eq(
      written,
      [[1, "Start"], [108, "Three & a half"], [31, truncateUtf8(long, 63)], [plan.frames, "past the end"]],
      "markers on the frames their times round to, the last never past the timeline's end"
    );
    assertNoDanglingPointers(file, file.blocks.filter((b) => b.code === "DATA" && ["Sequence", "TimeMarker"].includes(file.typeOf(b))));
    const none = await parse(await writeBlendProject({ ...base, markers: [] }));
    eq(new StructView(none.sdna, "Scene", none.blocks.find((b) => b.code === "SC")!).getPointer("markers.first"), BigInt(0), "no markers, none written");
    console.log("speed and markers: ok");
  }

  // A pause opening the edit: a lead strip from frame 1 whose only content is
  // the clip's first frame, which Blender holds until the clip starts.
  {
    const opened = await parse(
      await writeBlendProject({
        ...base,
        withAudio: false,
        keepRanges: [{ start: 2, end: 3, holdBefore: { seconds: 0.5 } }],
        duration: 10,
      })
    );
    const list = strips(opened);
    const shown = (s: StructView) => [
      s.getFloat("start") + s.getFloat("startofs"),
      s.getFloat("start") + s.getInt("len") - s.getFloat("endofs"),
    ];
    eq(list.map(shown), [[1, 16], [16, 46]], "the lead strip, then the clip");
    const lead = list[0];
    eq([lead.getInt("len"), lead.getFloat("startofs"), lead.getFloat("endofs")], [61, 60, -14], "only the first frame is content");
    console.log("pause opening the edit: ok");
  }

  // NTSC rate, non-ASCII and long names, many clips.
  {
    const name = `${"日本語の長いファイル名".repeat(4)}.mov`;
    const keeps = Array.from({ length: 1000 }, (_, i) => ({ start: i * 0.5, end: i * 0.5 + 0.3 }));
    const file = await parse(
      await writeBlendProject({
        ...base,
        keepRanges: keeps,
        duration: 500,
        mediaFileName: name,
        frameRate: { num: 30000, den: 1001 },
      })
    );
    const list = strips(file);
    assert(list.length >= 2000, "a movie and a sound strip per keep");
    assert(
      list.every((s) => new TextEncoder().encode(s.getString("name")).byteLength <= 63),
      "names fit char[64]"
    );
    eq(new Set(list.map((s) => s.getString("name"))).size, list.length, "unique truncated names");
    const sc = new StructView(file.sdna, "Scene", file.blocks.find((b) => b.code === "SC")!);
    assert(Math.abs(sc.getFloat("r.frs_sec_base") - 1.001) < 1e-6, "NTSC base");
    eq(truncateUtf8("aé", 2), "a", "truncate on a character boundary");
    console.log("NTSC / long names / 1000 clips: ok");
  }

  // Rejections.
  {
    const rejects = async (input: BlendExportInput, text: string) => {
      let message = "";
      try {
        await writeBlendProject(input);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      assert(message.includes(text), `expected "${text}", got "${message}"`);
    };
    await rejects({ ...base, keepRanges: [] }, "nothing to export");
    await rejects({ ...base, keepRanges: [{ start: 1.01, end: 1.02 }] }, "nothing to export");
    await rejects({ ...base, withVideo: false, withAudio: false }, "Nothing to put");
    await rejects({ ...base, mediaFileName: `${"x".repeat(300)}.mp4` }, "too long");
    console.log("rejections: ok");
  }

  // Load the file in Blender when it's installed (optional — skip otherwise).
  {
    const probe = spawnSync("blender", ["--version"], { encoding: "utf8" });
    if (probe.status !== 0) {
      console.warn("SKIP: blender not installed; .blend load check skipped");
    } else {
      const dir = mkdtempSync(join(tmpdir(), "rescript-blend-"));
      try {
        const path = join(dir, "edit.blend");
        writeFileSync(path, Buffer.from(await (await writeBlendProject(base)).arrayBuffer()));
        const py = spawnSync(
          "blender",
          [
            "-b",
            "--factory-startup",
            path,
            "--python-expr",
            `
import bpy, sys
sc = bpy.context.scene
ss = sorted(sc.sequence_editor.strips_all, key=lambda s: (s.frame_final_start, s.channel))
got = [(s.type, s.frame_final_start, s.frame_final_end) for s in ss]
want = [("SOUND", 1, 103), ("MOVIE", 1, 103), ("MOVIE", 103, 275), ("SOUND", 104, 274),
        ("SOUND", 275, 539), ("MOVIE", 275, 539), ("MOVIE", 539, 1269), ("SOUND", 540, 1269)]
ok = (got == want and sc.render.fps == 30 and sc.frame_end == 1268
      and all(s.filepath == "//interview.mp4" for s in ss if s.type == "MOVIE")
      and [w.workspace.name for w in bpy.data.window_managers[0].windows] == ["Video Editing"])
print("BLENDER_CHECK", "ok" if ok else got)
sys.exit(0 if ok else 1)
`,
          ],
          { encoding: "utf8", timeout: 120_000 }
        );
        const line = py.stdout.split("\n").find((l) => l.startsWith("BLENDER_CHECK"));
        if (py.status !== 0 || !line?.endsWith("ok")) {
          console.error(py.stdout.slice(-2000), py.stderr.slice(-2000));
          throw new Error("Blender load check failed");
        }
        console.log("blender load: ok");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  console.log("ALL BLEND TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
