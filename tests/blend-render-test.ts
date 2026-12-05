/**
 * The .blend export, rendered by Blender itself against the export: edits of
 * a clip whose every frame and sample says where in it they came from
 * (./stripeClip.ts), at every preset speed, through pauses, cuts on half
 * frames and copies, written as .blend and as a native (desktop) export.
 * Blender loads each with the strips, retiming keys and markers planned
 * (lib/blend/blendPlan.ts), renders the export's frames, frame for frame,
 * and mixes down the export's sound, its source within a few milliseconds.
 * Sources whose picture ends before their sound too — 239 NTSC frames under
 * 8 s, 240 frames under 8.01 s and 8.02 s — their picture's end read as the
 * desktop reads it (lib/pictureEnd.ts): edits running to it, nothing cut from
 * them, no frame of Blender's its magenta missing-media frame.
 *
 * Needs `blender` (5.2+) on PATH and the native ffmpeg
 * (`bun run fetch:ffmpeg --host`); skipped without either.
 * Run: bun tests/blend-render-test.ts
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { audioOnlyRate, planBlend, type BlendStripPlan, type BlendTimelinePlan } from "../lib/blend/blendPlan";
import { writeBlendProject } from "../lib/blend/writeBlend";
import { buildVideoExport, frameRateArgs, type FrameRate, type HeldRange } from "../lib/exportArgs";
import { frameGrid, gridSourceFrames, TICKS_PER_SECOND, type FrameGrid, type GridSegment } from "../lib/frameGrid";
import type { NleMarker } from "../lib/interchange/nleExtras";
import { assert, nativeBinary, nativeRender } from "./renderHarness";
import { heardSourceTimes, makeStripeClip, shownFrames } from "./stripeClip";
import { nativePictureEnd } from "./pictureEndMedia";

/** A stripe clip: its rate (and as ffmpeg writes it), its seconds of sound, and — when fewer — its frames of picture. */
interface Source {
  rate: FrameRate;
  text: string;
  seconds: number;
  frames?: number;
}

const AT_30: Source = { rate: { num: 30, den: 1 }, text: "30", seconds: 8 };
const NTSC_UNDER_8: Source = { rate: { num: 30000, den: 1001 }, text: "30000/1001", seconds: 8, frames: 239 };
const SOUND_PAST_240: Source = { rate: { num: 30, den: 1 }, text: "30", seconds: 8.01, frames: 240 };
const SOUND_PAST_240_BY_8_02: Source = { rate: { num: 30, den: 1 }, text: "30", seconds: 8.02, frames: 240 };

const scaffold = readFileSync(resolve("assets/blend/scaffold.blend"));
globalThis.fetch = (async (input: RequestInfo | URL) => {
  if (String(input).includes("scaffold.blend")) return new Response(scaffold, { status: 200 });
  throw new Error(`unexpected fetch ${String(input)}`);
}) as typeof fetch;

const EDITS: Array<{ name: string; ranges: HeldRange[]; markers: NleMarker[]; source?: Source }> = [
  {
    name: "every preset speed, a pause after a slowed clip",
    ranges: [
      { start: 0.2, end: 1.15, rate: 1.5 },
      { start: 1.3, end: 2.05, rate: 0.5, holdAfter: { seconds: 0.5 } },
      { start: 2.5, end: 3.0167 },
      { start: 3.25, end: 4.45, rate: 0.75 },
      { start: 5, end: 6.2, rate: 2 },
    ],
    markers: [{ start: 0, name: "Start" }, { start: 1, name: "Slow" }, { start: 3.55, name: "Three & a half" }],
  },
  {
    name: "cuts on half frames, pauses, 1.25×",
    ranges: [
      { start: 0.25, end: 1.1, holdBefore: { seconds: 0.4 } },
      { start: 2.25, end: 3.1 },
      { start: 4, end: 5, rate: 1.25 },
      { start: 7.25, end: 8, holdAfter: { seconds: 0.3 } },
    ],
    markers: [{ start: 2, name: "Two" }],
  },
  {
    name: "copies, sped and slowed",
    ranges: [
      { start: 5.25, end: 6.1 },
      { start: 0.1, end: 2.05 },
      { start: 1.0167, end: 1.55, rate: 1.5 },
      { start: 6.5, end: 7.9, rate: 0.5 },
    ],
    markers: [],
  },
  // The review's: Blender showed its magenta missing-media frame for the frame one past the picture's last.
  { name: "NTSC, 239 frames under 8 s: to the end at 1×", ranges: [{ start: 0, end: 3 }, { start: 5, end: 8 }], markers: [{ start: 7.99, name: "End" }], source: NTSC_UNDER_8 },
  { name: "NTSC, 239 frames under 8 s: 0.5× to the end, a pause", ranges: [{ start: 0, end: 3 }, { start: 6, end: 8, rate: 0.5, holdAfter: { seconds: 0.3 } }], markers: [], source: NTSC_UNDER_8 },
  { name: "240 frames under 8.01 s: 0.5× to the end", ranges: [{ start: 0, end: 3 }, { start: 7, end: 8.01, rate: 0.5 }], markers: [], source: SOUND_PAST_240 },
  // Nothing cut: a range from the source's first frame, which can't start a frame earlier, holds the picture's last.
  { name: "NTSC, 239 frames under 8 s: nothing cut", ranges: [{ start: 0, end: 8 }], markers: [{ start: 7.99, name: "Held" }], source: NTSC_UNDER_8 },
  { name: "NTSC, 239 frames under 8 s: nothing cut, at 0.5×", ranges: [{ start: 0, end: 8, rate: 0.5 }], markers: [], source: NTSC_UNDER_8 },
  { name: "240 frames under 8.02 s: nothing cut", ranges: [{ start: 0, end: 8.02 }], markers: [], source: SOUND_PAST_240_BY_8_02 },
  { name: "240 frames under 8.02 s: nothing cut, at 0.5×", ranges: [{ start: 0, end: 8.02, rate: 0.5 }], markers: [], source: SOUND_PAST_240_BY_8_02 },
];

/** What Blender has loaded: its strips (with their keys' timeline frames), markers and cache. */
const INSPECT = `
import bpy, json, sys
sc = bpy.context.scene
strips = []
for s in sorted(sc.sequence_editor.strips_all, key=lambda s: (s.channel, s.frame_final_start)):
    strips.append({"name": s.name, "type": s.type, "left": s.frame_final_start, "right": s.frame_final_end,
                   "keys": [k.timeline_frame for k in s.retiming_keys], "shown": s.show_retiming_keys,
                   "pitch": getattr(s, "pitch_correction", None)})
json.dump({"end": sc.frame_end, "raw_cache": sc.sequence_editor.use_cache_raw, "strips": strips,
           "markers": sorted([m.frame, m.name] for m in sc.timeline_markers)},
          open(sys.argv[sys.argv.index("--") + 1], "w"))
`;

/** PNG, 8-bit RGB, full size, no view transform; then every frame (-a). */
const RENDER = `
import bpy, sys
sc = bpy.context.scene
sc.render.filepath = sys.argv[sys.argv.index("--") + 1]
sc.render.resolution_percentage = 100
sc.render.use_sequencer = True
sc.render.use_compositing = False
sc.render.image_settings.media_type = "IMAGE"
sc.render.image_settings.file_format = "PNG"
sc.render.image_settings.color_mode = "RGB"
sc.render.image_settings.color_depth = "8"
sc.view_settings.view_transform = "Standard"
sc.view_settings.look = "None"
bpy.ops.render.render(animation=True)
`;

const MIXDOWN = `
import bpy, sys
bpy.ops.sound.mixdown(filepath=sys.argv[sys.argv.index("--") + 1], container="WAV", codec="PCM", format="F32",
                      mixrate=48000, accuracy=256, check_existing=False)
`;

function blender(file: string, script: string, out: string) {
  const r = spawnSync("blender", ["-b", "--factory-startup", file, "--python-exit-code", "2", "--python-expr", script, "--", out], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    timeout: 300_000,
  });
  assert(r.status === 0, `blender failed (${r.status}):\n${r.stdout.slice(-2000)}\n${r.stderr.slice(-2000)}`);
}

/** Frames per second the sound is probed at: four times a frame of this. */
const PROBE_FPS = 30;

/** A frame Blender couldn't read from the movie: its missing-media frame, solid magenta. */
const MISSING = -1;

/** The frame number in each PNG of `dir`, in order (the stripe's bits, as ./stripeClip.ts reads a render), or {@link MISSING}. */
function pngNumbers(bin: string, dir: string): number[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
  const raw = spawnSync(bin, ["-v", "error", "-start_number", "1", "-i", join(dir, "f_%04d.png"), "-vf", "crop=320:8:0:8", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], {
    maxBuffer: 1 << 30,
  }).stdout as Buffer;
  const size = 320 * 8 * 3;
  assert(raw.length === files.length * size, `${files.length} PNGs, ${raw.length / size} decoded`);
  const out: number[] = [];
  for (let k = 0; k < files.length; k++) {
    const at = (x: number, y: number, c: number) => raw[k * size + (y * 320 + x) * 3 + c];
    // Magenta (its red and blue high, no green) where the stripe is only ever grey.
    if (at(160, 4, 0) > 150 && at(160, 4, 1) < 60 && at(160, 4, 2) > 150) {
      out.push(MISSING);
      continue;
    }
    let v = 0;
    for (let b = 0; b < 10; b++) {
      let sum = 0;
      for (let y = 0; y < 8; y++) for (let x = 32 * b + 8; x < 32 * b + 24; x++) sum += at(x, y, 1);
      if (sum / 128 >= 128) v |= 1 << b;
    }
    out.push(v);
  }
  return out;
}

/** A key's timeline frame as Blender reports it (at `fps`): the content's start, plus a sound strip's offset in whole frames. */
function keyFrames(s: BlendStripPlan, fps: number): number[] {
  const offset = s.role === "audio" ? Math.floor(Math.fround(s.soundOffset * fps) + 0.5) : 0;
  return s.keys.map((k) => s.start + offset + k.frame);
}

/** Seconds as milliseconds, for the log ("–" for none read). */
const ms = (seconds: number) => (Number.isNaN(seconds) ? "– ms" : `${(Math.abs(seconds) * 1000).toFixed(1)} ms`);

/**
 * How far the sound in `file` (a mixdown of `plan`) plays from the source the
 * render plays (`grid`'s: each range's cut-in, on at its speed from where its
 * sound starts), at most: probed four times a 30 fps frame, it must be within
 * `limit` (5 ms) everywhere. The export's atempo (overlap-add) wanders off
 * that line by up to ~20 ms where it splices; Blender's phase vocoder follows
 * it. Not probed within 1.5 frames of a sound strip's ends, nor within 0.1 s
 * of the source's whole seconds, where its time code jumps: a time stretch
 * mixes both sides of a jump through its window, tens of milliseconds of
 * source. Blender's can flip a stretched clip's polarity: either sign is read.
 */
function soundOff(
  bin: string,
  file: string,
  grid: FrameGrid,
  plan: BlendTimelinePlan,
  planFps: number,
  what: (s: string) => string,
  limit = 0.005,
  probed: (g: GridSegment, source: number) => boolean = () => true
): number {
  const ideal = (t: number): number | null => {
    const g = grid.segments.find((g) => t * TICKS_PER_SECOND >= g.at && t * TICKS_PER_SECOND < g.at + g.timing.ticks);
    const source = g ? g.timing.startMs / 1000 + (g.speed.p / g.speed.q) * (t - g.at / TICKS_PER_SECOND) : 0;
    return g && probed(g, source) ? source : null;
  };
  const ends = plan.strips.filter((s) => s.role === "audio").flatMap((s) => [(s.left - 1) / planFps, (s.right - 1) / planFps]);
  const seconds = (grid.frames * grid.rate.den) / grid.rate.num;
  const probes = Array.from({ length: Math.floor(seconds * 4 * PROBE_FPS) }, (_, k) => (k + 0.5) / (4 * PROBE_FPS)).filter((t) => {
    const at = ideal(t);
    return at !== null && Math.abs(at - Math.round(at)) >= 0.1 && ends.every((e) => Math.abs(t - e) > 1.5 / PROBE_FPS);
  });
  assert(probes.length > 0, what("no probes"));
  const wanted = probes.map((t) => ideal(t)!);
  const heard = heardSourceTimes(bin, file, probes, wanted);
  let worst = 0;
  const off: string[] = [];
  probes.forEach((t, k) => {
    const h = heard[k];
    assert(h !== null || limit === Infinity, what(`at ${t.toFixed(4)} s the render plays ${wanted[k].toFixed(4)} s of the source, Blender nothing`));
    if (h === null) return;
    if (Math.abs(h - wanted[k]) > Math.abs(worst)) worst = h - wanted[k];
    if (Math.abs(h - wanted[k]) >= limit) off.push(`${t.toFixed(4)} s: ${wanted[k].toFixed(4)} s of the source, Blender ${h.toFixed(4)} s`);
  });
  assert(off.length === 0, what(`Blender's sound off the render's source by up to ${ms(worst)}:\n${off.slice(0, 12).join("\n")}`));
  return worst;
}

/**
 * Where the source's whole seconds play in `file` against where the render
 * plays them, at most: each is a jump in the time code (its left channel's
 * sawtooth wrapping from +0.9 to −0.9), found as the zero crossing with the
 * steepest fall around it within 40 ms of where the render plays it, at most
 * 8 ms (a quarter of a frame) off that. A phase vocoder keeps a jump's place, even where it bends
 * the levels around it: in an audio-only project Blender's
 * stretch scales and shifts the code's levels after one, which the level
 * reading in {@link soundOff} can't read through. Not within 50 ms of a cut.
 */
function jumpsOff(bin: string, file: string, grid: FrameGrid, what: (s: string) => string): { worst: number; jumps: number } {
  const raw = spawnSync(bin, ["-v", "error", "-i", file, "-map", "0:a", "-ac", "2", "-ar", "48000", "-f", "f32le", "-"], { maxBuffer: 1 << 30 }).stdout as Buffer;
  const pcm = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  const left = (i: number) => pcm[2 * Math.max(0, Math.min(i, pcm.length / 2 - 1))];
  let worst = 0;
  let jumps = 0;
  for (const g of grid.segments) {
    const rate = g.speed.p / g.speed.q;
    const [from, to] = [g.timing.startMs / 1000, g.timing.endMs / 1000];
    for (let second = Math.ceil(from + 0.05); second <= to - 0.05; second++) {
      const at = g.at / TICKS_PER_SECOND + (second - from) / rate;
      let best: { slope: number; t: number } | null = null;
      for (let i = Math.round((at - 0.04) * 48000); i < Math.round((at + 0.04) * 48000); i++) {
        if (left(i) > 0 === left(i + 1) > 0) continue;
        // Its fall across 10 ms: the sawtooth's own climbs 0.04 a speed, a jump (smeared by the stretch's window) 1.8.
        const slope = Math.abs(left(i + 240) - left(i - 240));
        if (!best || slope > best.slope) best = { slope, t: (i + left(i) / (left(i) - left(i + 1))) / 48000 };
      }
      assert(best && best.slope > 0.8, what(`no jump where the render plays ${second} s of the source (${at.toFixed(4)} s)`));
      jumps++;
      if (Math.abs(best.t - at) > Math.abs(worst)) worst = best.t - at;
      assert(Math.abs(best.t - at) < 0.008, what(`${second} s of the source plays at ${best.t.toFixed(4)} s, the render's at ${at.toFixed(4)} s`));
    }
  }
  return { worst, jumps };
}

async function main() {
  const bin = nativeBinary();
  if (!bin || !existsSync(bin)) {
    console.log("SKIP blend renders: native ffmpeg not fetched (bun run fetch:ffmpeg --host)");
    return;
  }
  if (spawnSync("blender", ["--version"], { encoding: "utf8" }).status !== 0) {
    console.warn("SKIP blend renders: blender not installed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-blend-render-"));
  try {
    const render = nativeRender(bin, dir);
    // Each source once: its clip, and where its picture ends as the desktop reads it.
    const made = new Map<Source, { src: string; pictureEnd: number }>();
    const sourceOf = async (source: Source) => {
      let known = made.get(source);
      if (!known) {
        const src = join(dir, `source-${made.size}.mov`);
        makeStripeClip(bin, src, source.seconds, source.text, source.frames);
        const pictureEnd = await nativePictureEnd(bin, src, dir);
        assert(pictureEnd !== null, `${source.text} fps: a picture`);
        known = { src, pictureEnd };
        made.set(source, known);
      }
      return known;
    };
    for (const [i, { name, ranges, markers, source = AT_30 }] of EDITS.entries()) {
      const what = (s: string) => `${name}: ${s}`;
      const { src, pictureEnd } = await sourceOf(source);
      const { rate, seconds } = source;
      const FPS = rate.num / rate.den;
      const grid = frameGrid(ranges, rate, { duration: pictureEnd });
      if (source.frames !== undefined) assert(Math.max(...gridSourceFrames(grid)) === source.frames - 1, what(`to the picture's last frame, ${source.frames - 1}`));
      const plan = planBlend(ranges, rate, { duration: seconds, pictureEnd }, { video: true, audio: true });
      const out = await render(src, {
        request: undefined,
        plan: (g, sources) => ({
          ...buildVideoExport(ranges, { withAudio: true, format: "mp4", frameRate: rate, duration: seconds, pictureEnd }, { x264Preset: "veryfast" }, null, g, sources),
          codecArgs: [...frameRateArgs(rate), "-c:v", "ffv1", "-c:a", "pcm_s16le"],
          ext: "mkv",
        }),
        ranges,
        editedDuration: grid.frames / FPS,
      });
      const exported = shownFrames(bin, out.file, FPS).frames;
      assert(JSON.stringify(exported) === JSON.stringify(gridSourceFrames(grid)), what("the export is the grid"));

      const work = join(dir, `edit-${i}`);
      mkdirSync(join(work, "frames"), { recursive: true });
      const blend = join(work, "edit.blend");
      copyFileSync(src, join(work, "source.mov"));
      const project = await writeBlendProject({ keepRanges: ranges, markers, duration: seconds, pictureEnd, mediaFileName: "source.mov", frameRate: rate, withVideo: true, withAudio: true, width: 320, height: 48 });
      writeFileSync(blend, Buffer.from(await project.arrayBuffer()));

      // Loaded as planned: strips where planned, retimed by keys on the planned frames (shown, sound time-stretched
      // with its pitch kept), the source cache off for a slowed clip, the markers on their frames.
      blender(blend, INSPECT, join(work, "inspect.json"));
      const loaded = JSON.parse(readFileSync(join(work, "inspect.json"), "utf8"));
      const byChannel = [...plan.strips].sort((a, b) => Number(a.role !== "audio") - Number(b.role !== "audio") || a.left - b.left);
      assert(loaded.end === plan.frames, what(`Blender's scene ends on ${loaded.end}, the render's ${plan.frames} frames`));
      assert(loaded.raw_cache === !plan.noSourceCache, what("Blender's source cache"));
      assert(loaded.strips.length === byChannel.length, what(`${loaded.strips.length} strips loaded, ${byChannel.length} planned`));
      byChannel.forEach((p, k) => {
        const s = loaded.strips[k];
        const got = JSON.stringify([s.type, s.left, s.right, s.keys, s.shown, s.type === "SOUND" ? s.pitch : null]);
        const want = JSON.stringify([p.role === "audio" ? "SOUND" : "MOVIE", p.left, p.right, keyFrames(p, FPS), p.keys.length > 0, p.role === "audio" ? true : null]);
        assert(got === want, what(`strip ${s.name}: loaded ${got}, planned ${want}`));
      });
      const wantMarkers = markers.map((m) => [1 + Math.min(plan.frames - 1, Math.round(m.start * FPS)), m.name]).sort((a, b) => Number(a[0]) - Number(b[0]));
      assert(JSON.stringify(loaded.markers) === JSON.stringify(wantMarkers), what(`markers ${JSON.stringify(loaded.markers)}`));

      // Rendered: the export's frames, frame for frame.
      blender(blend, RENDER, join(work, "frames", "f_####"));
      const rendered = pngNumbers(bin, join(work, "frames"));
      const missing = rendered.map((n, k) => (n === MISSING ? k : -1)).filter((k) => k >= 0);
      assert(missing.length === 0, what(`Blender shows its missing-media frame at ${missing.slice(0, 20)}`));
      const differ = rendered.map((n, k) => (n === exported[k] ? -1 : k)).filter((k) => k >= 0);
      assert(rendered.length === exported.length && differ.length === 0, what(`Blender renders ${rendered.length} frames, the export ${exported.length}; they differ at ${differ.slice(0, 20)}`));

      blender(blend, MIXDOWN, join(work, "mix.wav"));
      // In an NTSC scene Blender's time stretch bends the code's levels after a whole second's jump (by about a third
      // of a step, measured), which the level reading can't read through: a stretched clip's sound is timed by its
      // jumps there (jumpsOff), as in an audio-only project. At 30 fps it bends them too, further into a long strip
      // (16 s at 0.5×: 13 ms off from 6.1 s of source on, a few unreadable, its jumps within 6.7 ms throughout), so a
      // stretched clip's levels are read over its first 4 s of source, its jumps over all of it. An edit with no
      // clip read by its levels is timed by its jumps alone.
      const atOne = (g: GridSegment) => g.speed.p === g.speed.q;
      const probedHere = (g: GridSegment, source: number) => atOne(g) || (rate.den === 1 && source - g.timing.startMs / 1000 < 4);
      const levels = (probed: (g: GridSegment, source: number) => boolean) => grid.segments.some((g) => probed(g, g.timing.startMs / 1000));
      const worst = levels(probedHere) ? soundOff(bin, join(work, "mix.wav"), grid, plan, FPS, what, 0.005, probedHere) : Number.NaN;
      // The same sound in an audio-only project, its strips on its own frames (100 fps).
      const audioRate = audioOnlyRate(ranges, seconds);
      const audioOnly = join(work, "audio.blend");
      const sounds = await writeBlendProject({ keepRanges: ranges, markers, duration: seconds, mediaFileName: "source.mov", frameRate: rate, withVideo: false, withAudio: true, width: 320, height: 48 });
      writeFileSync(audioOnly, Buffer.from(await sounds.arrayBuffer()));
      blender(audioOnly, MIXDOWN, join(work, "audio.wav"));
      const audioPlan = planBlend(ranges, audioRate, { duration: seconds }, { video: false, audio: true });
      const audioGrid = frameGrid(ranges, audioRate, { duration: seconds, withVideo: false });
      const worstAudio = levels(atOne) ? soundOff(bin, join(work, "audio.wav"), audioGrid, audioPlan, audioRate.num, (s) => what(`audio only: ${s}`), 0.005, atOne) : Number.NaN;
      const jumps = jumpsOff(bin, join(work, "mix.wav"), grid, what);
      const audioJumps = jumpsOff(bin, join(work, "audio.wav"), audioGrid, (s) => what(`audio only: ${s}`));
      const wander = soundOff(bin, out.file, grid, plan, FPS, (s) => s, Infinity);
      console.log(
        `${name}: ${rendered.length} frames as the export's; sound within ${ms(worst)} of the source (the export's ${ms(wander)}), ` +
          `its ${jumps.jumps} whole seconds within ${ms(jumps.worst)}; audio only: 1× within ${ms(worstAudio)}, whole seconds within ${ms(audioJumps.worst)}; ` +
          `${loaded.markers.length} markers`
      );
    }
    console.log("ALL BLEND RENDER TESTS PASSED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
