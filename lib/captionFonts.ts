/**
 * Which font draws each character of a caption.
 *
 * The four styled caption fonts are Latin (some also Cyrillic / Greek), so
 * captions fall back like a browser does: each character goes to the first
 * font in {@link FALLBACK_FONTS} — Inter, Noto Sans CJK, then a Noto Sans
 * per script — that has a glyph for it, by the fonts' own cmaps
 * (lib/captionFontCoverage.ts). The export writes the switches into the ASS
 * script as `\fn` overrides (ffmpeg.wasm's libass has no fontconfig to fall
 * back with), and the preview lists the same families in the same order in
 * CSS, so both pick the same font for every character. Shaping and direction
 * (Arabic joining, Indic conjuncts, right-to-left) are HarfBuzz and FriBidi's,
 * in libass and in the browser alike.
 *
 * Import-free (besides other dependency-free modules) for the Electron bundle.
 */
import {
  CAPTION_FONT_COVERAGE,
  CAPTION_FONT_METRICS,
  CAPTION_FONT_UNICODE_RANGE,
} from "./captionFontCoverage";
import { CAPTION_FONTS, type CaptionFontId, type FontMetrics } from "./captionStyle";

/** A font captions fall back to. */
export interface FallbackFont {
  key: FallbackKey;
  file: string;
  /** What the ASS script names (the CJK font's region face is picked per track). */
  assFamily: string;
  /** What the preview registers the same file as. */
  cssFamily: string;
  weight: number;
  /** Fetched at build time (scripts/fetch-caption-fonts.mjs), so maybe absent in dev. */
  downloaded: boolean;
}

/** Fallbacks after Inter: downloaded, and lazily loaded by the browser. */
export type DownloadedKey = keyof typeof CAPTION_FONT_UNICODE_RANGE;
export type FallbackKey = "inter" | DownloadedKey;

/** Noto Sans families by script: coverage key → the name in its family / file. */
const SCRIPTS: Record<Exclude<DownloadedKey, "cjk">, string> = {
  arabic: "Arabic",
  armenian: "Armenian",
  bengali: "Bengali",
  devanagari: "Devanagari",
  ethiopic: "Ethiopic",
  georgian: "Georgian",
  gujarati: "Gujarati",
  gurmukhi: "Gurmukhi",
  hebrew: "Hebrew",
  kannada: "Kannada",
  khmer: "Khmer",
  lao: "Lao",
  malayalam: "Malayalam",
  myanmar: "Myanmar",
  sinhala: "Sinhala",
  tamil: "Tamil",
  telugu: "Telugu",
  thai: "Thai",
};

/** The fallback chain, in order, after the style's own font. */
export const FALLBACK_FONTS: readonly FallbackFont[] = [
  {
    key: "inter",
    file: CAPTION_FONTS.inter.file,
    assFamily: CAPTION_FONTS.inter.assFamily,
    cssFamily: CAPTION_FONTS.inter.cssFamily,
    weight: CAPTION_FONTS.inter.weight,
    downloaded: false,
  },
  {
    key: "cjk",
    file: "NotoSansCJK-Bold.ttc",
    assFamily: "Noto Sans CJK SC",
    cssFamily: "Rescript Caption CJK",
    weight: 700,
    downloaded: true,
  },
  ...(Object.entries(SCRIPTS) as [Exclude<DownloadedKey, "cjk">, string][]).map(([key, name]) => ({
    key,
    file: `NotoSans${name}-Bold.ttf`,
    assFamily: `Noto Sans ${name}`,
    cssFamily: `Rescript Caption Noto ${name}`,
    weight: 700,
    downloaded: true,
  })),
];

const BY_KEY = new Map(FALLBACK_FONTS.map((f) => [f.key, f]));

export function fallbackFont(key: FallbackKey): FallbackFont {
  return BY_KEY.get(key)!;
}

/** CSS unicode-range of a downloaded fallback: what the styled fonts lack. */
export function fallbackUnicodeRange(key: DownloadedKey): string {
  return CAPTION_FONT_UNICODE_RANGE[key];
}

/**
 * Han characters are drawn differently by region; the collection has a face
 * per region and the ASS script names the one to use.
 */
export type CjkRegion = "jp" | "kr" | "sc" | "tc";
export const CJK_REGIONS: readonly CjkRegion[] = ["jp", "kr", "sc", "tc"];
const CJK_FAMILY: Record<CjkRegion, string> = {
  jp: "Noto Sans CJK JP",
  kr: "Noto Sans CJK KR",
  sc: "Noto Sans CJK SC",
  tc: "Noto Sans CJK TC",
};

export function cjkFamily(region: CjkRegion): string {
  return CJK_FAMILY[region];
}

/** Who draws a run: the style's font, a fallback, or nobody (`missing`). */
export type RunFont = "primary" | FallbackKey | "missing";

export interface TextRun {
  text: string;
  font: RunFont;
}

type CoverageKey = keyof typeof CAPTION_FONT_COVERAGE;
const decoded = new Map<CoverageKey, Uint32Array>();

/** A font's coverage as a flat [start, end, start, end, …] array, decoded once. */
function ranges(key: CoverageKey): Uint32Array {
  let out = decoded.get(key);
  if (!out) {
    const parts = CAPTION_FONT_COVERAGE[key].split(",");
    out = new Uint32Array(parts.length * 2);
    parts.forEach((part, i) => {
      const [a, b] = part.split("-");
      out![i * 2] = parseInt(a, 36);
      out![i * 2 + 1] = parseInt(b ?? a, 36);
    });
    decoded.set(key, out);
  }
  return out;
}

export function fontHasGlyph(key: CoverageKey, codePoint: number): boolean {
  const r = ranges(key);
  let lo = 0;
  let hi = r.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (codePoint < r[mid * 2]) hi = mid - 1;
    else if (codePoint > r[mid * 2 + 1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Which downloaded fallbacks are missing. They're fetched at build time, not
 * committed: a dev checkout that couldn't download one renders its script as
 * boxes (and says so) rather than failing the export.
 */
export interface FallbackFonts {
  unavailable?: ReadonlySet<FallbackKey>;
}

/** Characters that never need a glyph of their own (spaces, joiners, marks). */
const INHERITS = /[\s\u200b-\u200f\u2060\ufe00-\ufe0f\p{M}]/u;

function fontFor(
  primary: CaptionFontId,
  ch: string,
  unavailable: ReadonlySet<FallbackKey> | undefined
): RunFont {
  const cp = ch.codePointAt(0)!;
  if (fontHasGlyph(primary, cp)) return "primary";
  for (const { key } of FALLBACK_FONTS) {
    if (key === primary || unavailable?.has(key)) continue;
    if (fontHasGlyph(key, cp)) return key;
  }
  return "missing";
}

/**
 * Split `text` into runs drawn by one font each. Spaces, joiners and
 * combining marks stay with the character before them.
 */
export function captionRuns(
  text: string,
  primary: CaptionFontId,
  { unavailable }: FallbackFonts = {}
): TextRun[] {
  const runs: TextRun[] = [];
  for (const ch of text) {
    const last = runs[runs.length - 1];
    const font = last && INHERITS.test(ch) ? last.font : fontFor(primary, ch, unavailable);
    if (last && last.font === font) last.text += ch;
    else runs.push({ text: ch, font });
  }
  return runs;
}

/** Characters in `text` none of the caption fonts can draw (shown as boxes). */
export function missingGlyphs(
  text: string,
  primary: CaptionFontId,
  fallbacks: FallbackFonts = {}
): string[] {
  const missing = new Set<string>();
  for (const run of captionRuns(text, primary, fallbacks)) {
    if (run.font !== "missing") continue;
    for (const ch of run.text) if (!INHERITS.test(ch)) missing.add(ch);
  }
  return [...missing];
}

/**
 * The CJK face for a transcript, from its text: kana means Japanese, Hangul
 * Korean, otherwise Chinese (simplified forms; Traditional text reads fine in
 * them, and the transcript languages offered are Mandarin).
 */
export function detectCjkRegion(text: string): CjkRegion {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "jp";
  if (/\p{Script=Hangul}/u.test(text)) return "kr";
  return "sc";
}

/** The fallbacks `text` needs, in chain order. */
export function fallbacksUsed(text: string, primary: CaptionFontId): FallbackKey[] {
  const used = new Set<RunFont>(captionRuns(text, primary).map((r) => r.font));
  return FALLBACK_FONTS.map((f) => f.key).filter((k) => used.has(k));
}

export function runFontMetrics(primary: CaptionFontId, font: RunFont): FontMetrics {
  if (font === "primary" || font === "missing") return CAPTION_FONTS[primary].metrics;
  return CAPTION_FONT_METRICS[font];
}

/** How a caption line sits vertically, in em of the caption's font size. */
export interface LineLayout {
  /** libass: the tallest Windows ascent among the fonts the line uses (top → baseline). */
  ascent: number;
  /** libass: the deepest Windows descent (baseline → bottom). */
  descent: number;
  /**
   * Where a browser puts the baseline of the same text set with
   * `line-height: 0`, measured from the top of its (zero-height) line: each
   * font's inline box collapses to `(hheaAscent - hheaDescent) / 2` above the
   * baseline, the root strut (the style font) included, and the line starts
   * at the highest of them. Placing that line `ascent - cssBaseline` below
   * the line's top puts the baseline exactly where libass draws it, whatever
   * mix of fonts the line has.
   */
  cssBaseline: number;
}

export function lineLayout(texts: readonly string[], primary: CaptionFontId): LineLayout {
  const fonts = new Set<RunFont>();
  for (const text of texts) for (const run of captionRuns(text, primary)) fonts.add(run.font);
  if (fonts.size === 0) fonts.add("primary");
  let ascent = 0;
  let descent = 0;
  for (const font of fonts) {
    const m = runFontMetrics(primary, font);
    ascent = Math.max(ascent, m.winAscent / m.upem);
    descent = Math.max(descent, m.winDescent / m.upem);
  }
  let cssBaseline = -Infinity;
  for (const font of new Set<RunFont>([...fonts, "primary"])) {
    const m = runFontMetrics(primary, font);
    cssBaseline = Math.max(cssBaseline, (m.hheaAscent - m.hheaDescent) / 2 / m.upem);
  }
  return { ascent, descent, cssBaseline };
}

/**
 * CSS `font-family` for a caption: the primary font, then the same fallbacks,
 * then a system face of the same kind in case the bundled files didn't load.
 */
export function captionFontStack(primary: CaptionFontId): string {
  const families = [CAPTION_FONTS[primary].cssFamily, ...FALLBACK_FONTS.map((f) => f.cssFamily)];
  const bundled = [...new Set(families)].map((f) => `"${f}"`).join(", ");
  return `${bundled}, ${CAPTION_FONTS[primary].cssFallback}`;
}
