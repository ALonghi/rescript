/**
 * Captions beyond Latin: script-aware word joining and line widths
 * (lib/captionCues.ts), the font fallback chain primary → Inter → Noto Sans
 * CJK and its coverage table (lib/captionFonts.ts), the ASS `\fn` switches
 * that carry it into the export, and — end to end — CJK text actually drawn
 * (not as boxes) by both engines' libass.
 *
 * The CJK font is fetched, not committed (scripts/fetch-caption-fonts.mjs);
 * the parts that need the file skip without it.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCues,
  displayWidth,
  hasWideChars,
  joinCueWords,
  SUBTITLE_CUE_LAYOUT,
  wordSeparator,
  wrapCueLines,
} from "../lib/captionCues";
import {
  captionRuns,
  detectCjkRegion,
  FALLBACK_FONTS,
  fallbacksUsed,
  fontHasGlyph,
  lineLayout,
  missingGlyphs,
} from "../lib/captionFonts";
import { buildCaptionAss, captionFontFiles, parseCaptionBurnIn } from "../lib/captionAss";
import { CAPTION_FONTS, CAPTION_PRESETS, captionMetrics } from "../lib/captionStyle";
import {
  buildCaptionTrack,
  captionCueLayout,
  captionWords,
  splitLongWords,
  unsupportedCaptionChars,
} from "../lib/captionTrack";
import { buildVideoExport, exportGrid } from "../lib/exportArgs";
import { captionScript } from "../lib/captionFrames";
import {
  nativeExportArgs,
  prepareCaptionJob,
  resolveBinary,
  resolveCaptionFontsDir,
  runFFmpeg,
} from "../electron/ffmpegRunner";
import { COVERAGE_PATH, coverageSource } from "../scripts/generate-caption-font-coverage.mjs";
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
const fontsDir = join(root, "assets", "caption-fonts");
const haveCjkFont = existsSync(join(fontsDir, "NotoSansCJK-Bold.ttc"));
const haveFallbacks = haveCjkFont && existsSync(join(fontsDir, "NotoSansArabic-Bold.ttf"));
const classic = CAPTION_PRESETS.classic;
const LANDSCAPE = { width: 1920, height: 1080 };

let nextId = 0;
const w = (text: string, start: number, end = start + 0.2): Word => ({
  id: nextId++, text, start, end, speaker: 0, deleted: false,
});

function textLayoutTests() {
  eq(displayWidth("hello"), 5, "ASCII is one column a character");
  eq(displayWidth("漢字"), 4, "CJK takes two");
  eq(displayWidth("한국"), 4, "Hangul takes two");
  eq(displayWidth("é"), 1, "combining marks take none");
  assert(hasWideChars("abc 字") && !hasWideChars("abc é"), "hasWideChars");

  eq(wordSeparator("hello", "world"), " ", "Latin words are spaced");
  eq(wordSeparator("今日", "は"), "", "Japanese tokens aren't");
  eq(wordSeparator("我用", "iPhone"), "", "nor Chinese next to Latin");
  eq(wordSeparator("한국어", "자막"), " ", "Korean is spaced");
  eq(wordSeparator("ไทย", "ภาษา"), "", "Thai isn't");
  eq(joinCueWords([{ text: "今日" }, { text: "は" }, { text: "晴れ。" }]), "今日は晴れ。", "join");
  eq(joinCueWords([{ text: "the" }, { text: "fox" }]), "the fox", "join Latin");

  // Unspaced CJK wraps by width, between characters.
  eq(wrapCueLines("一二三四五六七八九十", 8), ["一二三四", "五六七八", "九十"], "CJK wraps by columns");
  eq(wrapCueLines("ab cd", 42), ["ab cd"], "Latin unchanged");
  eq(
    wrapCueLines("ae\u0301ae\u0301", 2),
    ["ae\u0301", "ae\u0301"],
    "a hard break never parts a letter from its accent"
  );

  // Subtitle cues: 42 columns hold 21 Chinese characters a line.
  const chars = "我们今天讨论字幕的导出功能以及它为什么对视频创作者如此重要真的很有用";
  const zh = [...chars].map((c, i) => w(c, i * 0.1, i * 0.1 + 0.08));
  const cues = buildCues(zh, SUBTITLE_CUE_LAYOUT);
  for (const cue of cues) {
    assert(!cue.text.includes(" "), `no spaces between Chinese tokens: ${cue.text}`);
    for (const line of wrapCueLines(cue.text, 42)) assert(displayWidth(line) <= 42, "line fits");
    assert(wrapCueLines(cue.text, 42).length <= 2, "within two lines");
  }
  eq(cues.map((c) => c.text).join(""), chars, "every character kept, in order");
  console.log("text layout: ok");
}

function fallbackTests() {
  assert(fontHasGlyph("inter", "A".codePointAt(0)!), "Inter has A");
  assert(fontHasGlyph("inter", "Ж".codePointAt(0)!), "Inter has Cyrillic");
  assert(!fontHasGlyph("dm-serif", "Ж".codePointAt(0)!), "DM Serif lacks Cyrillic");
  assert(fontHasGlyph("cjk", "漢".codePointAt(0)!), "Noto CJK has Han");
  assert(!fontHasGlyph("cjk", "ا".codePointAt(0)!), "Noto CJK lacks Arabic");
  assert(fontHasGlyph("arabic", "ا".codePointAt(0)!), "Noto Sans Arabic has it");
  assert(
    !FALLBACK_FONTS.some((f) => fontHasGlyph(f.key, "ཀ".codePointAt(0)!)),
    "nobody has Tibetan"
  );

  eq(
    captionRuns("Hi Жук 漢字!", "dm-serif"),
    [
      { text: "Hi ", font: "primary" },
      { text: "Жук ", font: "inter" },
      { text: "漢字", font: "cjk" },
      { text: "!", font: "primary" },
    ],
    "each character goes to the first font that has it; spaces stay with the run"
  );
  eq(captionRuns("café", "inter"), [{ text: "café", font: "primary" }], "covered text is one run");
  eq(missingGlyphs("hello བོད 漢", "inter"), ["བ", "ད"], "missing glyphs (the vowel sign rides along)");
  eq(missingGlyphs("hello 漢 مرحبا שלום नमस्ते สวัสดี", "inter"), [], "nothing missing");
  eq(
    captionRuns("Hi مرحبا नमस्ते", "inter").map((r) => r.font),
    ["primary", "arabic", "devanagari"],
    "each script to its Noto Sans (spaces stay with the run before)"
  );
  eq(fallbacksUsed("Hi 漢 مرحبا", "inter"), ["cjk", "arabic"], "fallbacks in chain order");

  eq(detectCjkRegion("今日はいい天気"), "jp", "kana → Japanese");
  eq(detectCjkRegion("안녕하세요 漢字"), "kr", "Hangul → Korean");
  eq(detectCjkRegion("我们今天"), "sc", "Han only → Chinese");

  // Line metrics: a Latin line is the style font's; a CJK one as tall as Noto's.
  const inter = CAPTION_FONTS.inter.metrics;
  const latin = lineLayout(["hello", "world"], "inter");
  eq(latin.ascent, inter.winAscent / inter.upem, "Latin ascent");
  const mixed = lineLayout(["hello", "漢字"], "inter");
  eq(mixed.ascent, 1.16, "CJK ascent wins");
  eq(mixed.descent, 0.288, "CJK descent wins");
  assert(mixed.cssBaseline >= latin.cssBaseline, "CSS baseline follows the tallest strut");

  // Font files an export needs.
  const burn = (text: string, font = classic.font) => ({
    style: { ...classic, font },
    track: { frame: LANDSCAPE, cues: [{ start: 0, end: 1, lines: [[{ text, start: 0 }]] }] },
  });
  eq(captionFontFiles(burn("hello")), ["Inter-Bold.ttf"], "Latin: the style font only");
  eq(
    captionFontFiles(burn("Жук", "dm-serif")),
    ["DMSerifDisplay-Regular.ttf", "Inter-Bold.ttf"],
    "Cyrillic in DM Serif needs Inter"
  );
  eq(
    captionFontFiles(burn("漢字", "anton")),
    ["Anton-Regular.ttf", "NotoSansCJK-Bold.ttc"],
    "CJK needs Noto"
  );

  // The editor warns about what can't be drawn.
  eq(unsupportedCaptionChars([w("hello", 0), w("ᎣᏏᏲ", 1)], classic), ["Ꭳ", "Ꮟ", "Ᏺ"], "Cherokee flagged");
  eq(unsupportedCaptionChars([w("hello", 0), w("שלום", 1)], classic), [], "Hebrew isn't");
  eq(unsupportedCaptionChars([w("hello", 0), w("你好", 1)], classic), [], "CJK isn't");
  console.log("font fallback: ok");
}

function assTests() {
  const words = [w("今日", 0), w("は", 0.3), w("iPhone", 0.6), w("で", 0.9), w("撮影", 1.2), w("した。", 1.5)];
  const track = buildCaptionTrack(words, [], classic, LANDSCAPE);
  eq(track.cjk, "jp", "Japanese transcript picks the JP face");
  const ass = buildCaptionAss({ style: classic, track });
  const line = ass.split("\n").find((l) => l.startsWith("Dialogue:"))!;
  const m = captionMetrics(classic, LANDSCAPE);
  const cjkSize = Math.round(((m.emPx * 1448) / 1000) * 100) / 100;
  const interSize = Math.round(m.assFontSize * 100) / 100;
  assert(
    line.includes(`{\\fnNoto Sans CJK JP\\fs${cjkSize}\\b700}今日`),
    `CJK run switches to Noto at the same em: ${line}`
  );
  assert(line.includes(`{\\fnInter\\fs${interSize}\\b700}`), "and back to the style font");
  assert(!/今日 は|は iPhone/.test(line.replace(/\{[^}]*\}/g, "")), "no spaces between Japanese tokens");
  eq(buildCaptionTrack([w("hello", 0)], [], classic, LANDSCAPE).cjk, undefined, "no CJK, no region");

  // A line in a fallback script switches font once, not around every word:
  // each switch starts a glyph run with its own padded box / shadow in libass,
  // and runs split at every space overlap and darken.
  const hindi = ["नमस्ते", "दोस्तों", "आज", "हम"].map((t, i) => w(t, i * 0.4));
  const hindiAss = buildCaptionAss({
    style: { ...CAPTION_PRESETS.boxed, highlight: "word" },
    track: buildCaptionTrack(hindi, [], CAPTION_PRESETS.boxed, LANDSCAPE),
  });
  for (const d of hindiAss.split("\n").filter((l) => l.startsWith("Dialogue:"))) {
    eq((d.match(/\\fnNoto Sans Devanagari/g) ?? []).length, 1, `one switch per line: ${d}`);
  }

  // CJK lines fit in columns.
  const zh = [..."我们今天讨论字幕的导出功能以及它为什么对视频创作者如此重要"].map((c, i) => w(c, i * 0.1));
  const zhTrack = buildCaptionTrack(zh, [], classic, LANDSCAPE);
  eq(zhTrack.cjk, "sc", "Chinese picks SC");
  const { lineChars } = captionCueLayout(classic, LANDSCAPE, { wide: true });
  for (const cue of zhTrack.cues) {
    for (const l of cue.lines) assert(displayWidth(joinCueWords(l)) <= lineChars, "CJK line fits");
  }
  // A narrow font doesn't make CJK lines overflow: columns are ≥ ½ em.
  const anton = { ...classic, font: "anton" as const };
  const narrow = captionMetrics(anton, LANDSCAPE, { wide: true });
  assert(narrow.lineChars * 0.5 * narrow.emPx <= LANDSCAPE.width * 0.88, "Anton CJK line fits the frame");

  // Validation of the region.
  const ok = { style: classic, track: { ...track } };
  eq(parseCaptionBurnIn(JSON.parse(JSON.stringify(ok)))?.track.cjk, "jp", "region round-trips");
  eq(parseCaptionBurnIn({ ...ok, track: { ...track, cjk: "xx" } }), null, "bad region rejected");
  console.log("ass fallback runs: ok");
}

function reviewRegressionTests() {
  // Joining is linear: a long single-speaker document export used to take
  // seconds (the separator re-scanned everything joined so far).
  const many = Array.from({ length: 50_000 }, (_, i) => ({ text: ["hello", "今日", "😀ok"][i % 3] }));
  const t0 = performance.now();
  joinCueWords(many);
  const ms = performance.now() - t0;
  assert(ms < 400, `joining 50 000 words took ${ms.toFixed(0)} ms`);
  eq(wordSeparator("ok😀", "x"), " ", "a trailing surrogate pair is read whole");

  // Cues never need more lines than the style allows, however the words
  // break: five 8-character Japanese tokens used to make a 3-line cue in a
  // 2-line style (cue building counted lines differently from drawing them).
  const jp = Array.from({ length: 5 }, (_, i) => w("字幕焼付表示機能", i * 0.5, i * 0.5 + 0.4));
  for (const style of [classic, CAPTION_PRESETS.karaoke]) {
    const track = buildCaptionTrack(jp, [], style, LANDSCAPE);
    const { lineChars } = captionCueLayout(style, LANDSCAPE, { wide: true });
    for (const cue of track.cues) {
      assert(cue.lines.length <= style.lines, `${cue.lines.length} lines in a ${style.lines}-line style`);
      for (const l of cue.lines) assert(displayWidth(joinCueWords(l)) <= lineChars, "line fits");
    }
  }

  // A whole imported cue arriving as one unspaced "word" is split to fit,
  // its time shared out by width.
  const long = "我们今天讨论字幕的导出功能以及它为什么对视频创作者如此重要真的很有用而且很方便";
  const pieces = splitLongWords(captionWords([w(long, 10, 16)], []), 20);
  assert(pieces.length > 1, "split");
  eq(pieces.map((p) => p.text).join(""), long, "nothing lost");
  for (const p of pieces) assert(displayWidth(p.text) <= 20, "each piece fits");
  eq(pieces[0].sourceStart, 10, "first piece starts with the word");
  eq(Math.round(pieces[pieces.length - 1].sourceEnd * 1e6) / 1e6, 16, "last ends with it");
  for (let i = 1; i < pieces.length; i++) {
    assert(pieces[i].sourceStart > pieces[i - 1].sourceStart, "times ascend");
  }
  const imported = buildCaptionTrack([w(long, 10, 16)], [], classic, LANDSCAPE);
  const cols = captionCueLayout(classic, LANDSCAPE, { wide: true }).lineChars;
  for (const cue of imported.cues) {
    for (const l of cue.lines) assert(displayWidth(joinCueWords(l)) <= cols, "imported cue fits");
  }

  // Without the CJK font (not fetched), CJK draws as boxes instead of failing.
  const burn = {
    style: classic,
    track: { frame: LANDSCAPE, cues: [{ start: 0, end: 1, lines: [[{ text: "漢字", start: 0 }]] }], cjk: "sc" as const },
  };
  const noCjk = { unavailable: new Set(["cjk"] as const) };
  eq(captionFontFiles(burn, noCjk), ["Inter-Bold.ttf"], "no CJK file asked for");
  assert(!buildCaptionAss(burn, noCjk).includes("Noto Sans CJK"), "no switch to a missing font");
  eq(missingGlyphs("漢", "inter", noCjk), ["漢"], "and the editor warns about it");
  console.log("review regressions: ok");
}

function coverageFreshnessTest() {
  if (!haveFallbacks) {
    console.log("SKIP coverage freshness: Noto fonts not fetched (bun run fetch:fonts)");
    return;
  }
  eq(
    readFileSync(COVERAGE_PATH, "utf8"),
    coverageSource(),
    "lib/captionFontCoverage.ts matches the font files (bun scripts/generate-caption-font-coverage.mjs)"
  );
  console.log("coverage table: up to date");
}

// --- End to end: CJK drawn, not boxes ------------------------------------------

const W = 640;
const H = 360;

/** Height ÷ width of the white ink: "一一一" is a flat line drawn, tall boxes as tofu. */
function inkAspect(rgb: Uint8Array): number {
  let minX = W, maxX = -1, minY = H, maxY = -1;
  for (let i = 0; i < W * H; i++) {
    if (rgb[i * 3] > 200 && rgb[i * 3 + 1] > 200 && rgb[i * 3 + 2] > 200) {
      const x = i % W, y = (i / W) | 0;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
  }
  assert(maxX >= 0, "nothing drawn");
  return (maxY - minY + 1) / (maxX - minX + 1);
}

const style = { ...classic, outlineWidth: 0, size: 12 };
const burnIn = {
  style,
  track: {
    frame: { width: W, height: H },
    // Flat strokes when drawn: Han 一 and Arabic tatweels (ـ, shaped right to
    // left). A missing font shows tall boxes instead.
    cues: [{ start: 0, end: 2, lines: [[{ text: "一一一", start: 0 }, { text: "ـــــــ", start: 1 }]] }],
    cjk: "sc" as const,
  },
};

function grab(bin: string, file: string): Uint8Array {
  const out = spawnSync(bin, ["-hide_banner", "-loglevel", "error", "-ss", "0.5", "-i", file,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 1 << 26 });
  assert(out.status === 0, `grab: ${out.stderr}`);
  return new Uint8Array(out.stdout);
}

async function renderTests() {
  const bin = resolveBinary({ packaged: false, resourcesPath: "", repoRoot: root });
  if (!haveFallbacks || !bin || !existsSync(bin)) {
    console.log("SKIP fallback renders: needs the Noto fonts and native ffmpeg (fetch:fonts, fetch:ffmpeg --host)");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "rescript-cjk-"));
  try {
    const src = join(dir, "src.mp4");
    const made = spawnSync(bin, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
      `color=c=black:size=${W}x${H}:rate=30:duration=2`, "-c:v", "libx264", "-preset", "ultrafast",
      "-pix_fmt", "yuv420p", src], { encoding: "utf8" });
    assert(made.status === 0, made.stderr);
    const keeps = [{ start: 0, end: 2 }];

    // Native, as electron/media.ts runs it.
    const options = { withAudio: false, duration: 2 };
    const job = await prepareCaptionJob(join(dir, "job"), burnIn, resolveCaptionFontsDir({
      packaged: false, resourcesPath: "", repoRoot: root,
    }), keeps, options);
    const plan = buildVideoExport(keeps, options, { x264Preset: "veryfast" }, job.files);
    const graph = join(dir, "graph.txt");
    writeFileSync(graph, plan.filter);
    const out = join(dir, "native.mp4");
    const outcome = await runFFmpeg(bin, nativeExportArgs(src, graph, plan, out), job);
    assert(outcome.ok, `native CJK export: ${outcome.ok ? "" : outcome.stderrTail}`);
    const nativeAspect = inkAspect(grab(bin, out));
    assert(nativeAspect < 0.25, `native draws 一 and ـ as strokes, not boxes (aspect ${nativeAspect})`);

    // ffmpeg.wasm, with the files where lib/ffmpeg.ts writes them.
    const g = globalThis as Record<string, unknown>;
    g.self ??= globalThis;
    g.location ??= { href: "file:///" };
    const coreDir = join(root, "node_modules", "@ffmpeg", "core", "dist", "umd");
    const createCore = createRequire(import.meta.url)(join(coreDir, "ffmpeg-core.js"));
    const core = await createCore({
      wasmBinary: readFileSync(join(coreDir, "ffmpeg-core.wasm")),
      locateFile: (p: string) => join(coreDir, p),
      print: () => {},
      printErr: () => {},
    });
    core.FS.writeFile("/input_video", readFileSync(src));
    core.FS.mkdir("/caption-fonts");
    for (const file of captionFontFiles(burnIn)) {
      core.FS.writeFile(`/caption-fonts/${file}`, readFileSync(join(fontsDir, file)));
    }
    core.FS.writeFile("/captions.ass", new TextEncoder().encode(captionScript(burnIn, keeps, exportGrid(keeps, options))));
    const wasmPlan = buildVideoExport(keeps, options, {}, {
      assPath: "/captions.ass", fontsDir: "/caption-fonts", displaySize: burnIn.track.frame,
    });
    const code = core.exec("-i", "input_video", "-filter_complex", wasmPlan.filter,
      ...wasmPlan.streamArgs, ...wasmPlan.codecArgs, "-y", "/out.mp4", ...(wasmPlan.extraOutputs ?? []));
    eq(code, 0, "wasm CJK export exits 0");
    const wasmOut = join(dir, "wasm.mp4");
    writeFileSync(wasmOut, core.FS.readFile("/out.mp4"));
    const wasmAspect = inkAspect(grab(bin, wasmOut));
    assert(wasmAspect < 0.25, `wasm draws 一 and ـ as strokes, not boxes (aspect ${wasmAspect})`);

    // A fonts dir without the CJK font: the native export still succeeds.
    const latinOnly = join(dir, "latin-fonts");
    mkdirSync(latinOnly);
    copyFileSync(join(fontsDir, CAPTION_FONTS.inter.file), join(latinOnly, CAPTION_FONTS.inter.file));
    const bare = await prepareCaptionJob(join(dir, "job-bare"), burnIn, latinOnly, keeps, options);
    const barePlan = buildVideoExport(keeps, options, {}, bare.files);
    const bareGraph = join(dir, "graph-bare.txt");
    writeFileSync(bareGraph, barePlan.filter);
    const bareOut = await runFFmpeg(bin, nativeExportArgs(src, bareGraph, barePlan, join(dir, "bare.mp4")), bare);
    assert(bareOut.ok, "export without the CJK font still renders");
    console.log("CJK + Arabic renders: drawn by both engines");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

textLayoutTests();
fallbackTests();
assTests();
reviewRegressionTests();
coverageFreshnessTest();
await renderTests();
console.log("ALL CAPTION FONT TESTS PASSED");
