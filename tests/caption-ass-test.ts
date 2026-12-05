/**
 * Burned-in captions as ffmpeg renders them: the ASS script
 * (lib/captionAss.ts), the validation the desktop main process applies to a
 * caption request, the export filtergraph (lib/exportArgs.ts), and — end to
 * end — real renders through both engines' libass:
 *
 * - the bundled native ffmpeg, exactly as electron/exportRender.ts runs it (skipped
 *   when the binary hasn't been fetched: `bun run fetch:ffmpeg --host`);
 * - the ffmpeg.wasm core the web export uses, with the files laid out the way
 *   lib/ffmpeg.ts writes them.
 *
 * The renders check pixels: captions appear and clear at the right edited
 * times across a cut, and the highlight sits on the right word.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assColor,
  assTagColor,
  assTime,
  buildCaptionAss,
  captionEventAt,
  captionEventNear,
  captionEvents,
  escapeAssText,
  parseCaptionBurnIn,
  type CaptionBurnIn,
  type CaptionTrack,
} from "../lib/captionAss";
import { CAPTION_FONTS, CAPTION_PRESETS, type CaptionStyle } from "../lib/captionStyle";
import { captionBurnIn } from "../lib/captionTrack";
import { captionScript } from "../lib/captionFrames";
import { getCutRanges, getKeepRanges, originalToEdited } from "../lib/edits";
import {
  buildVideoExport,
  captionFilter,
  escapeFilterValue,
  exportGrid,
  parseVideoFrameRate,
} from "../lib/exportArgs";
import { parseExportRequest } from "../lib/exportRequest";
import {
  nativeExportArgs,
  prepareCaptionJob,
  resolveBinary,
  resolveCaptionFontsDir,
  runFFmpeg,
} from "../electron/ffmpegRunner";
import type { Word } from "../lib/types";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

const root = join(import.meta.dirname, "..");
const classic = CAPTION_PRESETS.classic;

const track: CaptionTrack = {
  frame: { width: 1280, height: 720 },
  cues: [
    {
      start: 1,
      end: 2.5,
      lines: [
        [
          { text: "Hello", start: 1 },
          { text: "{big}", start: 1.4 },
        ],
        [{ text: "world\\N", start: 2 }],
      ],
    },
    { start: 4, end: 5, lines: [[{ text: "Bye", start: 4.2 }]] },
  ],
};

function formattingTests() {
  eq(assColor("#ff8000"), "&H000080FF", "colour is AABBGGRR");
  eq(assColor("#000000", 0.75), "&H40000000", "opacity → alpha");
  eq(assColor("#FFFFFF", 0), "&HFFFFFFFF", "fully clear");
  eq(assTagColor("#12ab9c"), "&H9CAB12&", "override tag colour");
  eq(assTime(0), "0:00:00.00", "zero");
  eq(assTime(3723.456), "1:02:03.46", "h:mm:ss.cc, rounded");
  eq(assTime(59.999), "0:01:00.00", "carry");
  eq(escapeAssText("a{b}c"), "a\\{b\\}c", "braces escaped");
  eq(escapeAssText("x\\N"), "x\\\u2060N", "backslash can't form an escape");
  eq(escapeAssText("two\nlines"), "two lines", "newlines flattened");
  console.log("ass formatting: ok");
}

function eventTests() {
  const none = captionEvents(track, classic);
  eq(
    none.map((e) => [e.start, e.end, e.cue, e.active]),
    [
      [1, 2.5, 0, -1],
      [4, 5, 1, -1],
    ],
    "no highlight: one event per cue"
  );
  const word = captionEvents(track, { ...classic, highlight: "word" });
  eq(
    word.map((e) => [e.start, e.end, e.cue, e.active]),
    [
      [1, 1.4, 0, 0],
      [1.4, 2, 0, 1],
      [2, 2.5, 0, 2],
      [4, 5, 1, 0],
    ],
    "per-word events tile each cue; the first word lights from the cue's start"
  );
  eq(captionEventAt(word, 0.5), null, "before the first caption");
  eq(captionEventAt(word, 1.5)?.active, 1, "second word at 1.5");
  eq(captionEventAt(word, 2.49)?.active, 2, "last word held to the cue's end");
  eq(captionEventAt(word, 3), null, "between captions");
  eq(captionEventAt(word, 5), null, "end is exclusive");
  eq(captionEventNear(word, 1.5)?.active, 1, "near: the event showing");
  eq(captionEventNear(word, 0.2), word[0], "near: before everything, the first");
  eq(captionEventNear(word, 3), word[2], "near: closer to the end of the first caption…");
  eq(captionEventNear(word, 3.6), word[3], "…or to the start of the next");
  eq(captionEventNear(word, 9), word[3], "near: after everything, the last");
  eq(captionEventNear([], 1), null, "near: nothing without events");
  console.log("caption events: ok");
}

function assScriptTests() {
  // A background without measured widths: libass's own square box.
  const style: CaptionStyle = { ...CAPTION_PRESETS.boxed, highlight: "word", highlightColor: "#ff0000" };
  const ass = buildCaptionAss({ style, track });
  assert(ass.includes("PlayResX: 1280\nPlayResY: 720"), "PlayRes is the frame");
  assert(ass.includes("ScaledBorderAndShadow: yes"), "borders scale with the frame");
  assert(ass.includes("WrapStyle: 2"), "our line breaks are kept: no re-wrapping");
  const styleLine = ass.split("\n").find((l) => l.startsWith("Style: Caption,"));
  assert(styleLine, "has the Caption style");
  const f = styleLine.slice("Style: ".length).split(",");
  eq(f[1], CAPTION_FONTS.inter.assFamily, "font family");
  eq(f[5], assColor("#000000", 0), "glyph outline invisible under libass's box");
  eq(f[6], assColor("#000000", style.boxOpacity), "box colour carried as BackColour");
  eq(f[7], "700", "weight");
  eq(f[15], "4", "BorderStyle 4: one box behind the whole caption");
  eq(f[17], "0", "libass casts no shadow of its own");
  eq(f[18], "2", "bottom centre");
  const dialogue = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  eq(dialogue.length, 4, "one dialogue per event: no drawn box, no shadow layer");
  eq(
    dialogue[0],
    "Dialogue: 2,0:00:01.00,0:00:01.40,Caption,,0,0,0,,{\\an2\\pos(640,670)}{\\1c&H0000FF&}Hello {\\1c&HFFFFFF&}\\{big\\}\\Nworld\\⁠N",
    "pinned above the bottom margin; highlighted first word (its space rides along), escaped text, \\N between lines"
  );
  assert(dialogue[2].includes("{\\1c&H0000FF&}world"), "third word lit in the third event");

  const fill = buildCaptionAss({ style: { ...style, highlight: "fill" }, track });
  const third = fill.split("\n").filter((l) => l.startsWith("Dialogue:"))[2];
  assert(
    third.includes("{\\1c&H0000FF&}Hello \\{big\\}{\\1c&HFFFFFF&}\\N"),
    `fill lights every word so far, as one run per line: ${third}`
  );
  assert(third.includes("\\N{\\1c&H0000FF&}world"), "including the current one");

  const outline = buildCaptionAss({ style: { ...classic, position: "middle" }, track });
  const o = outline.split("\n").find((l) => l.startsWith("Style:"))!.split(",");
  eq(o[15], "1", "BorderStyle 1 for an outline");
  eq(o[18], "5", "middle");
  eq(o[21], "0", "no vertical margin in the middle");
  assert(outline.includes("{\\an5\\pos(640,360)}"), "middle captions pinned to the centre");
  console.log("ass script: ok");
}

function validationTests() {
  const ok: CaptionBurnIn = { style: classic, track };
  eq(parseCaptionBurnIn(JSON.parse(JSON.stringify(ok))), ok, "round-trips");
  const bad: Array<[string, unknown]> = [
    ["null", null],
    ["bad style", { ...ok, style: { ...classic, size: 1000 } }],
    ["no track", { style: classic }],
    ["frame", { style: classic, track: { ...track, frame: { width: 0, height: 720 } } }],
    ["huge frame", { style: classic, track: { ...track, frame: { width: 99999, height: 720 } } }],
    ["fractional frame", { style: classic, track: { ...track, frame: { width: 10.5, height: 720 } } }],
    ["overlap", { style: classic, track: { ...track, cues: [track.cues[0], { ...track.cues[1], start: 2 }] } }],
    ["empty cue", { style: classic, track: { ...track, cues: [{ start: 1, end: 2, lines: [] }] } }],
    ["empty line", { style: classic, track: { ...track, cues: [{ start: 1, end: 2, lines: [[]] }] } }],
    ["backwards", { style: classic, track: { ...track, cues: [{ ...track.cues[0], end: 0.5 }] } }],
    ["NaN time", { style: classic, track: { ...track, cues: [{ ...track.cues[0], start: Number.NaN }] } }],
    ["word text", { style: classic, track: { ...track, cues: [{ start: 1, end: 2, lines: [[{ text: 5, start: 1 }]] }] } }],
    ["long word", { style: classic, track: { ...track, cues: [{ start: 1, end: 2, lines: [[{ text: "x".repeat(300), start: 1 }]] }] } }],
    ["too many lines", { style: classic, track: { ...track, cues: [{ start: 1, end: 2, lines: Array(5).fill([{ text: "a", start: 1 }]) }] } }],
    ["widths per line", { style: classic, track: { ...track, cues: [{ ...track.cues[1], widths: [10, 20] }] } }],
    ["NaN width", { style: classic, track: { ...track, cues: [{ ...track.cues[1], widths: [Number.NaN] }] } }],
    ["negative width", { style: classic, track: { ...track, cues: [{ ...track.cues[1], widths: [-1] }] } }],
    ["huge width", { style: classic, track: { ...track, cues: [{ ...track.cues[1], widths: [1e9] }] } }],
    ["width type", { style: classic, track: { ...track, cues: [{ ...track.cues[1], widths: ["9"] }] } }],
  ];
  for (const [label, value] of bad) eq(parseCaptionBurnIn(value), null, `rejects ${label}`);
  const measured: CaptionBurnIn = {
    style: classic,
    track: { ...track, cues: track.cues.map((c) => ({ ...c, widths: c.lines.map(() => 321.5) })) },
  };
  eq(parseCaptionBurnIn(JSON.parse(JSON.stringify(measured))), measured, "measured widths round-trip");

  const request = {
    kind: "video",
    keepRanges: [{ start: 0, end: 3 }],
    editedDuration: 3,
    options: { withAudio: true, format: "mp4", resolution: "original", duration: 3 },
  };
  eq(parseExportRequest(request)?.kind, "video", "no captions is fine");
  assert(!("captions" in parseExportRequest(request)!), "absent stays absent");
  eq(parseExportRequest({ ...request, captions: ok })?.kind === "video" &&
    (parseExportRequest({ ...request, captions: ok }) as { captions?: unknown }).captions, ok,
    "valid captions pass through");
  eq(parseExportRequest({ ...request, captions: { style: classic } }), null, "bad captions reject the request");
  eq(parseExportRequest({ ...request, captions: null }), null, "null captions reject the request");
  console.log("validation: ok");
}

function filterGraphTests() {
  const files = {
    assPath: "captions.ass",
    fontsDir: "fonts",
    displaySize: { width: 1920, height: 1080 },
  };
  const one = buildVideoExport([{ start: 1, end: 2 }], { withAudio: false }, {}, files);
  // Captions on the finished frames, after the frame grid (lib/videoGraph.ts), on their frame clock (lib/captionFrames.ts).
  eq(one.filter, "[0:v]fps=30/1:start_time=0,tpad=stop_mode=clone:stop_duration=2.100000[gc0];[gc0]trim=start=1.000000:end=2.100000,tpad=stop_mode=clone:stop_duration=1.166667,setpts='st(0,0+ceil((2*round(T*30/1)-61)/2));round((if(lte(ld(0),0),0,if(gte(ld(0),30),ld(0)+0,ld(0)))-30)*1/(30*TB))',trim=end=0.033333[gv0];[gv0]split=2[gv0a][gv0b];[gv0b]trim=end_frame=1,setpts=PTS-10/TB[glead];anullsrc=r=100000:cl=mono:n=65535:d=1.000000[gs0];anullsrc=r=100000:cl=mono:n=65535:d=0.000000[gs1];[glead][gs0][gv0a][gs1]concat=n=2:v=1:a=1[gvcat][gpace];[gvcat]fps=30/1:start_time=0,tpad=stop_mode=clone:stop=30,trim=end_frame=30[gridv];[gridv]settb=1/200,setpts=2*N+1,ass=filename=captions.ass:fontsdir=fonts:original_size=1920x1080,settb=1/30,setpts=N[outv]", "one range: captions on the finished frames");
  const two = buildVideoExport(
    [
      { start: 0, end: 1.5 },
      { start: 2.25, end: 4 },
    ],
    { resolution: "720" },
    {},
    files
  );
  eq(two.filter, "[0:v]fps=30/1:start_time=0,tpad=stop_mode=clone:stop_duration=4.100000[gc0];[gc0]segment=timestamps=2.233333[gr0][gr1];[gr0]select='between(t,-0.016667,1.483333)',setpts='st(0,0+ceil((2*round(T*30/1)-1)/2));round((if(lte(ld(0),0),0,ld(0))-45)*1/(30*TB))'[gv0];[gr1]trim=start=2.233333:end=4.100000,tpad=stop_mode=clone:stop_duration=1.933333,setpts='st(0,0+ceil((2*round(T*30/1)-135)/2));round((if(lte(ld(0),0),0,if(gte(ld(0),53),ld(0)+0,ld(0)))-53)*1/(30*TB))',trim=end=0.033333[gv1];[gv0]split=2[gv0a][gv0b];[gv0b]trim=end_frame=1,setpts=PTS-10/TB[glead];anullsrc=r=100000:cl=mono:n=65535:d=1.500000[gs0];anullsrc=r=100000:cl=mono:n=65535:d=1.766670[gs1];anullsrc=r=100000:cl=mono:n=65535:d=0.000000[gs2];[glead][gs0][gv0a][gs1][gv1][gs2]concat=n=3:v=1:a=1[gvcat][gpace];[gvcat]fps=30/1:start_time=0,tpad=stop_mode=clone:stop=98,trim=end_frame=98[gridv];[gridv]settb=1/200,setpts=2*N+1,ass=filename=captions.ass:fontsdir=fonts:original_size=1920x1080,settb=1/30,setpts=N[outv];[0:a]asetnsamples=n=48000:p=0,asplit=2[seg0][seg1];[seg0]atrim=start=0.000:end=1.500,apad=whole_dur=1.5000,asetpts=N/SR/TB,afade=t=in:d=0.0050,afade=t=out:st=1.4950:d=0.0050[a0];[seg1]atrim=start=2.250:end=4.000,apad=whole_dur=1.7500,asetpts=N/SR/TB,afade=t=in:d=0.0050,afade=t=out:st=1.7450:d=0.0050[a1];[a0][a1]concat=n=2:v=0:a=1[outa];[outv]scale=w='trunc(iw*min(1,720/min(iw,ih))/2)*2':h='trunc(ih*min(1,720/min(iw,ih))/2)*2'[vout]", "several ranges: captions once, on the joined frames; scale after them");
  eq(two.streamArgs, ["-map", "[vout]", "-map", "[outa]", "-map_chapters", "-1"], "maps unchanged");
  eq(buildVideoExport([{ start: 0, end: 1 }]).filter, "[0:v]fps=30/1:start_time=0,tpad=stop_mode=clone:stop_duration=1.100000[gc0];[gc0]trim=start=0.000000:end=1.100000,tpad=stop_mode=clone:stop_duration=1.166667,setpts='st(0,0+ceil((2*round(T*30/1)-1)/2));round((if(lte(ld(0),0),0,if(gte(ld(0),30),ld(0)+0,ld(0)))-30)*1/(30*TB))',trim=end=0.033333[gv0];[gv0]split=2[gv0a][gv0b];[gv0b]trim=end_frame=1,setpts=PTS-10/TB[glead];anullsrc=r=100000:cl=mono:n=65535:d=1.000000[gs0];anullsrc=r=100000:cl=mono:n=65535:d=0.000000[gs1];[glead][gs0][gv0a][gs1]concat=n=2:v=1:a=1[gvcat][gpace];[gvcat]fps=30/1:start_time=0,tpad=stop_mode=clone:stop=30,trim=end_frame=30[outv];[0:a]atrim=start=0.000:end=1.000,apad=whole_dur=1.0000,asetpts=N/SR/TB,afade=t=in:d=0.0050,afade=t=out:st=0.9950:d=0.0050[a0];[a0]concat=n=1:v=0:a=1[outa]", "no captions: no burn");
  eq(escapeFilterValue("C:/x"), "C\\\\:/x", "colon escaped at both levels");
  eq(escapeFilterValue("a'b"), "a\\\\\\'b", "quote escaped at both levels");
  eq(escapeFilterValue("[x],y;z"), "\\[x\\]\\,y\\;z", "graph specials escaped");
  eq(
    captionFilter({
      assPath: "/captions.ass",
      fontsDir: "/caption-fonts",
      displaySize: { width: 1440.4, height: 1080 },
    }),
    "ass=filename=/captions.ass:fontsdir=/caption-fonts:original_size=1440x1080",
    "wasm paths need no escaping; display size rounded"
  );
  eq(
    resolveCaptionFontsDir({ packaged: true, resourcesPath: "/res", repoRoot: "/repo" }),
    join("/res", "caption-fonts"),
    "packaged fonts sit beside ffmpeg in resources"
  );
  eq(
    resolveCaptionFontsDir({ packaged: false, resourcesPath: "/res", repoRoot: "/repo" }),
    join("/repo", "assets", "caption-fonts"),
    "dev fonts come from assets/"
  );
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert(
    pkg.build.extraResources.some(
      (r: { from: string; to: string }) => r.from === "assets/caption-fonts" && r.to === "caption-fonts"
    ),
    "electron-builder ships the caption fonts"
  );
  for (const font of Object.values(CAPTION_FONTS)) {
    assert(existsSync(join(root, "assets", "caption-fonts", font.file)), `${font.file} bundled`);
  }
  console.log("filter graph: ok");
}

// --- End-to-end renders -------------------------------------------------------

const W = 640;
const H = 360;
const RED = "#ff0000";
const style: CaptionStyle = {
  ...CAPTION_PRESETS.classic,
  outlineWidth: 0,
  highlight: "word",
  highlightColor: RED,
  size: 9,
};

let nextId = 0;
const w = (text: string, start: number, end: number): Word => ({
  id: nextId++, text, start, end, speaker: 0, deleted: false,
});

/**
 * Source time: "one two three" from 1 s, a cut 2.6–6.0, "four five" from 6.2,
 * then a kept 2.9 s pause and "six" at 10.
 */
const words: Word[] = [
  w("one", 1.0, 1.4),
  w("two", 1.5, 1.9),
  w("three", 2.0, 2.4),
  w("four", 6.2, 6.6),
  w("five", 6.7, 7.1),
  w("six", 10.0, 10.4),
];
const DURATION = 12;
const cuts = getCutRanges(words, DURATION, [{ id: 1, start: 2.6, end: 6.0 }]);
const keeps = getKeepRanges(cuts, DURATION);
const burnIn = captionBurnIn(words, cuts, style, { width: W, height: H })!;
const edited = (t: number) => originalToEdited(t, cuts);

/** Where the frame's red (highlight) and white (text) pixels are. */
interface FrameInk {
  red: number;
  white: number;
  redX: number;
  whiteX: number;
}

function ink(rgb: Uint8Array): FrameInk {
  let red = 0, white = 0, redX = 0, whiteX = 0;
  for (let i = 0; i < W * H; i++) {
    const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2];
    const x = i % W;
    if (r > 200 && g < 70 && b < 70) { red++; redX += x; }
    else if (r > 200 && g > 200 && b > 200) { white++; whiteX += x; }
  }
  return { red, white, redX: red ? redX / red : 0, whiteX: white ? whiteX / white : 0 };
}

/** Expectations at edited times: which word is lit (left / right of the rest), or nothing. */
const checks: Array<{ t: number; label: string; lit?: "left" | "right" | "only"; blank?: boolean }> = [
  { t: edited(0.5), label: "before any speech", blank: true },
  { t: edited(1.2), label: '"one" lit (left end)', lit: "left" },
  { t: edited(6.85), label: '"five" lit after the cut (right end)', lit: "right" },
  { t: edited(8.8), label: "kept pause: caption cleared", blank: true },
  { t: edited(10.2), label: '"six" lit', lit: "only" },
];

function verifyFrames(label: string, frames: Uint8Array[]) {
  checks.forEach((check, i) => {
    const f = ink(frames[i]);
    if (check.blank) {
      assert(f.red === 0 && f.white < 20, `${label}: ${check.label} — expected no caption, got ${JSON.stringify(f)}`);
      return;
    }
    assert(f.red > 50, `${label}: ${check.label} — no highlight (${JSON.stringify(f)})`);
    if (check.lit === "left") assert(f.redX < f.whiteX, `${label}: ${check.label} — highlight not left`);
    if (check.lit === "right") assert(f.redX > f.whiteX, `${label}: ${check.label} — highlight not right`);
    if (check.lit === "only") assert(f.white < f.red / 4, `${label}: ${check.label} — expected a lone lit word`);
  });
  console.log(`${label} render: captions in sync across the cut`);
}

/** A black 640×360 / 30 fps source with a tone, `DURATION` long. */
function makeSource(bin: string, dir: string): string {
  const src = join(dir, "src.mp4");
  const out = spawnSync(bin, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=black:size=${W}x${H}:rate=30:duration=${DURATION}`,
    "-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000:duration=${DURATION}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", src,
  ], { encoding: "utf8" });
  assert(out.status === 0, `source: ${out.stderr}`);
  return src;
}

/** The source's frame rate, as extraction reads it (30 fps). */
const RATE = { num: 30, den: 1 };

/**
 * A cut export keeps the source's 30 fps, with every source frame of the kept
 * ranges: the engines differ (native ffmpeg 7, wasm 5.1), the output must not.
 */
function verifyFrameRate(bin: string, label: string, file: string) {
  const out = spawnSync(bin, ["-hide_banner", "-i", file, "-map", "0:v", "-c", "copy", "-f", "framecrc", "-"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert(out.status === 0, `${label}: read back frames: ${out.stderr.slice(-1000)}`);
  const rate = out.stderr.split(/\r?\n/).map(parseVideoFrameRate).find(Boolean) ?? null;
  eq(rate, RATE, `${label}: export keeps the source frame rate`);
  const frames = out.stdout.split("\n").filter((l) => /^\s*0,/.test(l)).length;
  // Source frames at k/30 s that fall in [start, end) of a kept range.
  const first = (t: number) => Math.ceil(t * 30 - 1e-6);
  const want = keeps.reduce((n, r) => n + first(r.end) - first(r.start), 0);
  eq(frames, want, `${label}: every kept frame, no more`);
}

function grabFrame(bin: string, file: string, t: number): Uint8Array {
  const out = spawnSync(bin, [
    "-hide_banner", "-loglevel", "error", "-ss", t.toFixed(3), "-i", file,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { maxBuffer: 64 * 1024 * 1024 });
  assert(out.status === 0 && out.stdout.length === W * H * 3, `grab ${t}: ${out.stderr}`);
  return new Uint8Array(out.stdout);
}

async function nativeRender(bin: string, dir: string) {
  const src = makeSource(bin, dir);
  // A job directory with every character the filtergraph would choke on.
  const jobDir = join(dir, "job dir 'quoted' [x], y; z:w");
  const options = { withAudio: true, frameRate: RATE, duration: DURATION };
  const job = await prepareCaptionJob(jobDir, burnIn, resolveCaptionFontsDir({
    packaged: false, resourcesPath: "", repoRoot: root,
  }), keeps, options);
  const plan = buildVideoExport(keeps, options, { x264Preset: "veryfast" }, job.files);
  const graph = join(dir, "graph.txt");
  writeFileSync(graph, plan.filter);
  const out = join(dir, "native.mp4");
  const logs: string[] = [];
  const outcome = await runFFmpeg(bin, nativeExportArgs(src, graph, plan, out), {
    cwd: job.cwd,
    env: job.env,
    onStderrLine: (line) => logs.push(line),
  });
  assert(outcome.ok, `native caption export failed:\n${outcome.ok ? "" : outcome.stderrTail}`);
  assert(!logs.some((l) => /fontconfig (error|warning)/i.test(l)), "private fontconfig: no host config noise");
  verifyFrames("native", checks.map((c) => grabFrame(bin, out, c.t)));
  verifyFrameRate(bin, "native", out);
  return out;
}

/** The web export's core, driven directly (lib/ffmpeg.ts wraps it in a worker). */
async function wasmRender(dir: string, grabber: string) {
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const require = createRequire(import.meta.url);
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = require(join(coreDir, "ffmpeg-core.js")) as (opts: object) => Promise<{
    FS: {
      writeFile(path: string, data: Uint8Array | string): void;
      readFile(path: string): Uint8Array;
      mkdir(path: string): void;
    };
    exec(...args: string[]): number;
    setLogger?(fn: (m: { message: string }) => void): void;
  }>;
  const core = await createCore({
    wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
    locateFile: (p: string) => join(coreDir, p),
    print: () => {},
    printErr: () => {},
  });
  // Same layout as lib/ffmpeg.ts writeCaptionFiles.
  const font = CAPTION_FONTS[style.font];
  core.FS.writeFile("/input_video", readFileSync(join(dir, "src.mp4")));
  core.FS.mkdir("/caption-fonts");
  core.FS.writeFile(`/caption-fonts/${font.file}`, readFileSync(join(root, "assets", "caption-fonts", font.file)));
  const options = { withAudio: true, frameRate: RATE, duration: DURATION };
  core.FS.writeFile("/captions.ass", new TextEncoder().encode(captionScript(burnIn, keeps, exportGrid(keeps, options))));
  const plan = buildVideoExport(keeps, options, {}, {
    assPath: "/captions.ass",
    fontsDir: "/caption-fonts",
    displaySize: burnIn.track.frame,
  });
  const code = core.exec(
    "-i", "input_video", "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs,
    "-y", "/out.mp4", ...(plan.extraOutputs ?? [])
  );
  eq(code, 0, "wasm caption export exits 0");
  const out = join(dir, "wasm.mp4");
  writeFileSync(out, core.FS.readFile("/out.mp4"));
  verifyFrames("wasm", checks.map((c) => grabFrame(grabber, out, c.t)));
  verifyFrameRate(grabber, "wasm", out);
}

async function renderTests() {
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!bin || !existsSync(bin)) {
    console.log("SKIP renders: no native ffmpeg (bun run fetch:ffmpeg --host) to make the source and read frames");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-captions-"));
  try {
    await nativeRender(bin, dir);
    await wasmRender(dir, bin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

formattingTests();
eventTests();
assScriptTests();
validationTests();
filterGraphTests();
await renderTests();
console.log("ALL CAPTION ASS TESTS PASSED");
