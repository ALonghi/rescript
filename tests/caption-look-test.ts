/**
 * How burned-in captions look: the rounded background drawn to measured line
 * widths, the soft shadow layer, where both sit (lib/captionAss.ts), the
 * width measuring the renderer does before an export (lib/captionMeasure.ts),
 * and the words style thumbnails are drawn with (lib/captionTrack.ts) — then
 * real renders through both engines' libass, checked by pixel: the box has
 * rounded corners exactly where the script puts it, and the shadow is soft.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LIBASS_BLUR_SIGMA,
  buildCaptionAss,
  captionAnchor,
  captionBoxRect,
  roundedRectPath,
  type CaptionBurnIn,
  type CaptionTrack,
} from "../lib/captionAss";
import { lineLayout } from "../lib/captionFonts";
import { placeInsertions } from "../lib/insertions";
import { withLineWidths } from "../lib/captionMeasure";
import { CAPTION_FONTS, CAPTION_PRESETS, captionMetrics, type CaptionStyle } from "../lib/captionStyle";
import { buildCaptionTrack, captionSampleWords, captionWords } from "../lib/captionTrack";
import { resolveBinary } from "../electron/ffmpegRunner";
import type { Word } from "../lib/types";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

function near(actual: number, expected: number, message: string, tolerance = 1e-6) {
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error(`${message}: expected ${expected}, got ${actual}`);
  }
}

const root = join(import.meta.dirname, "..");
const FRAME = { width: 1280, height: 720 };
const boxed = CAPTION_PRESETS.boxed;

const track: CaptionTrack = {
  frame: FRAME,
  cues: [
    {
      start: 1,
      end: 2.5,
      lines: [
        [
          { text: "Hello", start: 1 },
          { text: "there", start: 1.4 },
        ],
        [{ text: "world", start: 2 }],
      ],
      widths: [300, 180],
    },
    { start: 4, end: 5, lines: [[{ text: "Bye", start: 4.2 }]], widths: [90] },
  ],
};

function geometryTests() {
  const m = captionMetrics(boxed, FRAME);
  eq(captionAnchor(boxed, FRAME), { x: 640, y: 720 - Math.round(m.marginYPx) }, "bottom: above the margin");
  eq(captionAnchor({ ...boxed, position: "top" }, FRAME).y, Math.round(m.marginYPx), "top: below the margin");
  eq(captionAnchor({ ...boxed, position: "middle" }, FRAME).y, 360, "middle: the centre");

  const rect = captionBoxRect(boxed, track, track.cues[0])!;
  const line = (lineLayout(["Hello", "there"], "inter").ascent + lineLayout(["Hello", "there"], "inter").descent) * m.emPx;
  near(rect.x + rect.width / 2, 640, "centred", 1e-9);
  near(rect.width, 300 + 2 * m.boxPadXPx, "as wide as the widest line, plus padding", 1e-9);
  near(rect.height, 2 * line + 2 * m.boxPadYPx, "as tall as the lines libass stacks, plus padding", 1e-9);
  near(rect.y + rect.height, captionAnchor(boxed, FRAME).y + m.boxPadYPx, "hangs from the anchor", 1e-9);
  const top = captionBoxRect({ ...boxed, position: "top" }, track, track.cues[0])!;
  near(top.y, Math.round(m.marginYPx) - m.boxPadYPx, "top: starts at the margin", 1e-9);
  const middle = captionBoxRect({ ...boxed, position: "middle" }, track, track.cues[0])!;
  near(middle.y + middle.height / 2, 360, "middle: centred on the frame", 1e-9);
  eq(captionBoxRect(boxed, track, { ...track.cues[0], widths: undefined }), null, "no widths, no box");
  eq(captionBoxRect(boxed, track, { ...track.cues[0], widths: [1] }), null, "a width per line");

  // A line that falls back to a taller font gets a taller box.
  const cjk = captionBoxRect(boxed, track, { ...track.cues[1], lines: [[{ text: "你好", start: 4.2 }]] })!;
  const latin = captionBoxRect(boxed, track, track.cues[1])!;
  assert(cjk.height > latin.height, "the box grows with the fonts a line uses");

  eq(
    roundedRectPath(100, 20, 15),
    "m 10 0 l 90 0 b 95.52 0 100 4.48 100 10 l 100 10 b 100 15.52 95.52 20 90 20 l 10 20 b 4.48 20 0 15.52 0 10 l 0 10 b 0 4.48 4.48 0 10 0",
    "corners as quarter circles, the radius capped at half the height"
  );
  console.log("geometry: ok");
}

function layerTests() {
  const style: CaptionStyle = { ...boxed, outlineWidth: 6, shadow: 0.5, highlight: "word" };
  const m = captionMetrics(style, FRAME);
  const ass = buildCaptionAss({ style, track });
  const f = ass.split("\n").find((l) => l.startsWith("Style: Caption,"))!.slice(7).split(",");
  eq(f[15], "1", "drawn background: the text keeps BorderStyle 1…");
  near(Number(f[16]), Math.round(m.outlinePx * 100) / 100, "…and its outline", 1e-9);
  eq(f[17], "0", "the shadow is a layer of its own");

  const dialogue = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  const boxes = dialogue.filter((l) => l.startsWith("Dialogue: 0,"));
  const shadows = dialogue.filter((l) => l.startsWith("Dialogue: 1,"));
  const texts = dialogue.filter((l) => l.startsWith("Dialogue: 2,"));
  eq([boxes.length, shadows.length, texts.length], [2, 2, 4], "a box and a shadow per cue, text per word");

  const rect = captionBoxRect(style, track, track.cues[0])!;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  eq(
    boxes[0],
    `Dialogue: 0,0:00:01.00,0:00:02.50,Caption,,0,0,0,,{\\an7\\pos(${r2(rect.x)},${r2(rect.y)})\\bord0\\shad0\\blur0\\1c&H000000&\\1a&H66&\\p1}${roundedRectPath(rect.width, rect.height, m.boxRadiusPx)}{\\p0}`,
    "the box: drawn at its rect, in the box colour and opacity, under the cue"
  );
  const anchor = captionAnchor(style, FRAME);
  const shadow = m.shadow!;
  assert(
    shadows[0].startsWith(
      `Dialogue: 1,0:00:01.00,0:00:02.50,Caption,,0,0,0,,{\\an2\\pos(640,${r2(anchor.y + shadow.offsetYPx)})\\bord0\\shad0\\1c&H000000&\\1a&H`
    ),
    `the shadow: the cue again, dropped below the text, in black: ${shadows[0]}`
  );
  assert(
    shadows[0].includes(`\\blur${r2(shadow.blurSigmaPx / LIBASS_BLUR_SIGMA)}}Hello there\\Nworld`),
    "blurred to the shadow's softness, without highlight colours"
  );
  assert(texts[0].includes("{\\an2\\pos(640,") && texts[0].includes("\\1c&H"), "the text: pinned, with its highlight");

  // A cue the renderer didn't measure: libass's own box for the whole track.
  const partial = buildCaptionAss({
    style,
    track: { ...track, cues: [track.cues[0], { ...track.cues[1], widths: undefined }] },
  });
  assert(!partial.includes("\\p1"), "no drawn boxes once any cue lacks widths");
  assert(!partial.includes("Dialogue: 1,"), "and no shadow layer over libass's box");
  eq(partial.split("\n").find((l) => l.startsWith("Style:"))!.split(",")[15], "4", "BorderStyle 4 instead");

  const noShadow = buildCaptionAss({ style: { ...style, shadow: 0 }, track });
  assert(!noShadow.includes("Dialogue: 1,"), "no shadow layer at 0");
  const noBox = buildCaptionAss({ style: { ...style, boxOpacity: 0 }, track });
  assert(!noBox.includes("\\p1"), "no box at opacity 0");
  console.log("layers: ok");
}

function measureTests() {
  const burnIn: CaptionBurnIn = {
    style: boxed,
    track: {
      frame: FRAME,
      cues: [
        { start: 0, end: 1, lines: [[{ text: "two", start: 0 }, { text: "words", start: 0.5 }]] },
        { start: 1, end: 2, lines: [[{ text: "今日は", start: 1 }, { text: "晴れ", start: 1.5 }], [{ text: "a", start: 1.6 }]] },
      ],
    },
  };
  const seen: string[] = [];
  const measured = withLineWidths(burnIn, (text) => {
    seen.push(text);
    return text.length * 10.004;
  });
  eq(seen, ["two words", "今日は晴れ", "a"], "each line as drawn: spaced words, unspaced CJK");
  eq(measured.track.cues.map((c) => c.widths), [[90.04], [50.02, 10]], "one width per line, to 0.01 px");
  eq(burnIn.track.cues[0].widths, undefined, "the original is left alone");
  console.log("measure: ok");
}

let nextId = 0;
const w = (text: string, start: number, end: number, speaker = 0): Word => ({
  id: nextId++, text, start, end, speaker, deleted: false,
});

function sampleTests() {
  const words = [
    w("First", 0.5, 0.8), w("caption", 0.9, 1.3), w("here.", 1.4, 1.8),
    w("Second", 5.0, 5.4), w("caption", 5.5, 5.9), w("begins", 6.0, 6.4), w("now", 6.5, 6.8),
  ];
  const frame = { width: 1920, height: 1080 };
  const classic = CAPTION_PRESETS.classic;
  eq(captionSampleWords(words, [], classic, frame, 1.0), ["First", "caption"], "the caption showing, up to 16 columns");
  eq(captionSampleWords(words, [], classic, frame, 6.6), ["Second", "caption"], "from its start");
  eq(captionSampleWords(words, [], classic, frame, 1.0, { columns: 40 }), ["First", "caption", "here."], "a wider budget");
  // A 1 s pause opened between "caption" and "here." breaks the caption there, in the sample as in the track.
  const pause = placeInsertions([{ id: 1, at: 1.35, duration: 1, fill: { kind: "pause" } }], [], 10);
  eq(
    buildCaptionTrack(words, [], classic, frame, pause).cues[1].lines.flat().map((x) => x.text),
    ["here."],
    "the track breaks at the pause"
  );
  eq(captionSampleWords(words, [], classic, frame, 1.5, { columns: 40, pauses: pause }), ["here."], "so does the sample");
  eq(captionSampleWords(words, [], classic, frame, 4.9)[0], "Second", "between captions, the nearest");
  eq(
    captionSampleWords(words, [], CAPTION_PRESETS.spotlight, frame, 1.0)[0],
    "First",
    "in the transcript's own case, whatever the style"
  );
  eq(captionSampleWords([], [], classic, frame, 0), [], "nothing to caption");

  // Grouping only the stretch around the playhead gives the whole track's
  // caption there, in every kind of style: random speech with sentence ends,
  // pauses and speaker changes.
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const vocab = ["alpha", "beta.", "gamma", "delta", "epsilon,", "zeta?", "eta", "theta", "iota", "kappa"];
  const many: Word[] = [];
  let t = 0;
  let speaker = 0;
  for (let i = 0; i < 1500; i++) {
    const d = 0.1 + rnd() * 0.4;
    if (rnd() < 0.01) speaker = 1 - speaker;
    many.push(w(vocab[Math.floor(rnd() * vocab.length)], t, t + d, speaker));
    t += d + rnd() * (rnd() < 0.05 ? 1.5 : 0.15);
  }
  const kept = captionWords(many, []);
  const upper = (words: string[]) => words.map((x) => x.toLocaleUpperCase());
  for (const style of [classic, CAPTION_PRESETS.spotlight, CAPTION_PRESETS.karaoke]) {
    const whole = buildCaptionTrack(many, [], style, frame);
    const cueOf: number[] = [];
    whole.cues.forEach((cue, i) => cue.lines.flat().forEach(() => cueOf.push(i)));
    for (let k = 0; k < 150; k++) {
      const time = rnd() * t;
      let at = kept.findIndex((x) => x.sourceEnd > time);
      if (at < 0) at = kept.length - 1;
      if (at > 0 && time < kept[at].sourceStart && time - kept[at - 1].sourceEnd < kept[at].sourceStart - time) at--;
      const line = upper(whole.cues[cueOf[at]].lines[0].map((x) => x.text));
      const sample = upper(captionSampleWords(many, [], style, frame, time));
      assert(sample.length > 0, "a sample");
      eq(sample, line.slice(0, sample.length), `the start of the track's caption at ${time.toFixed(2)} s`);
    }
  }
  console.log("sample words: ok");
}

// --- Renders ------------------------------------------------------------------

const W = 640;
const H = 360;

interface Picture {
  luma(x: number, y: number): number;
}

function picture(rgb: Uint8Array): Picture {
  return {
    luma: (x, y) => {
      const i = (Math.round(y) * W + Math.round(x)) * 3;
      return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
    },
  };
}

/** One white box with black text on black: rounded where the script says, nowhere else. */
const boxStyle: CaptionStyle = {
  ...CAPTION_PRESETS.pop,
  size: 9,
  color: "#000000",
  boxColor: "#ffffff",
  boxOpacity: 1,
  highlight: "none",
};
const boxBurn: CaptionBurnIn = {
  style: boxStyle,
  track: { frame: { width: W, height: H }, cues: [{ start: 0, end: 2, lines: [[{ text: "Round", start: 0 }]], widths: [200] }] },
};

/** White text with a full shadow on white: only the shadow shows. */
const shadowStyle: CaptionStyle = {
  ...CAPTION_PRESETS.classic,
  size: 12,
  outlineWidth: 0,
  shadow: 1,
  color: "#ffffff",
};
const shadowBurn: CaptionBurnIn = {
  style: shadowStyle,
  track: { frame: { width: W, height: H }, cues: [{ start: 0, end: 2, lines: [[{ text: "SHADOW", start: 0 }]] }] },
};

function verifyBox(label: string, pic: Picture) {
  const rect = captionBoxRect(boxStyle, boxBurn.track, boxBurn.track.cues[0])!;
  const midY = rect.y + rect.height / 2;
  assert(pic.luma(rect.x + 3, midY) > 200, `${label}: box inside its left edge`);
  assert(pic.luma(rect.x - 3, midY) < 40, `${label}: nothing outside its left edge`);
  assert(pic.luma(rect.x + rect.width - 3, midY) > 200, `${label}: box inside its right edge`);
  assert(pic.luma(rect.x + rect.width + 3, midY) < 40, `${label}: nothing outside its right edge`);
  assert(pic.luma(rect.x + rect.width / 2, rect.y + 2) > 200, `${label}: box along its top`);
  assert(pic.luma(rect.x + 1, rect.y + 1) < 60, `${label}: top-left corner rounded off`);
  assert(pic.luma(rect.x + rect.width - 1, rect.y + rect.height - 1) < 60, `${label}: bottom-right rounded off`);
  console.log(`${label} render: rounded box where the script puts it`);
}

function verifyShadow(label: string, pic: Picture) {
  const levels = new Set<number>();
  let darkest = 255;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const l = pic.luma(x, y);
      if (l < 245) levels.add(Math.round(l / 4));
      darkest = Math.min(darkest, l);
    }
  }
  assert(darkest < 170, `${label}: a shadow shows (darkest ${darkest})`);
  assert(darkest > 15, `${label}: translucent, not solid black (darkest ${darkest})`);
  assert(levels.size > 20, `${label}: soft, a gradient of greys (${levels.size} levels)`);
  console.log(`${label} render: soft, translucent shadow`);
}

function nativeFrame(bin: string, dir: string, burn: CaptionBurnIn, background: string): Picture {
  const ass = join(dir, "look.ass");
  writeFileSync(ass, buildCaptionAss(burn));
  const out = spawnSync(bin, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${background}:size=${W}x${H}:rate=10:duration=1`,
    "-vf", `ass=filename=${ass}:fontsdir=${join(root, "assets", "caption-fonts")}`,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, FONTCONFIG_FILE: "/dev/null" } });
  assert(out.status === 0 && out.stdout.length === W * H * 3, `native frame: ${out.stderr}`);
  return picture(new Uint8Array(out.stdout));
}

async function wasmFrames(bin: string, dir: string): Promise<{ box: Picture; shadow: Picture }> {
  const g = globalThis as Record<string, unknown>;
  g.self ??= globalThis;
  g.location ??= { href: "file:///" };
  const require = createRequire(import.meta.url);
  const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
  const createCore = require(join(coreDir, "ffmpeg-core.js")) as (opts: object) => Promise<{
    FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array; mkdir(path: string): void };
    exec(...args: string[]): number;
  }>;
  const core = await createCore({
    wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
    locateFile: (p: string) => join(coreDir, p),
    print: () => {},
    printErr: () => {},
  });
  core.FS.mkdir("/caption-fonts");
  for (const font of [boxStyle.font, shadowStyle.font]) {
    const file = CAPTION_FONTS[font].file;
    core.FS.writeFile(`/caption-fonts/${file}`, readFileSync(join(root, "assets", "caption-fonts", file)));
  }
  const render = (name: string, burn: CaptionBurnIn, background: string): Picture => {
    // The wasm core has no lavfi inputs: make the source natively.
    const src = join(dir, `${name}.mp4`);
    const made = spawnSync(bin, [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${background}:size=${W}x${H}:rate=10:duration=1`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-qp", "0", src,
    ]);
    assert(made.status === 0, `source ${name}`);
    core.FS.writeFile(`/${name}.mp4`, readFileSync(src));
    core.FS.writeFile(`/${name}.ass`, new TextEncoder().encode(buildCaptionAss(burn)));
    const code = core.exec(
      "-i", `/${name}.mp4`, "-vf", `ass=filename=/${name}.ass:fontsdir=/caption-fonts`,
      "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", `/${name}.rgb`
    );
    eq(code, 0, `wasm ${name} render exits 0`);
    return picture(core.FS.readFile(`/${name}.rgb`));
  };
  return { box: render("box", boxBurn, "black"), shadow: render("shadow", shadowBurn, "white") };
}

async function renderTests() {
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!bin || !existsSync(bin)) {
    console.log("SKIP renders: no native ffmpeg (bun run fetch:ffmpeg --host)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-caption-look-"));
  try {
    verifyBox("native", nativeFrame(bin, dir, boxBurn, "black"));
    verifyShadow("native", nativeFrame(bin, dir, shadowBurn, "white"));
    const wasm = await wasmFrames(bin, dir);
    verifyBox("wasm", wasm.box);
    verifyShadow("wasm", wasm.shadow);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

geometryTests();
layerTests();
measureTests();
sampleTests();
await renderTests();
console.log("ALL CAPTION LOOK TESTS PASSED");
