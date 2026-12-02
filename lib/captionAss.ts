/**
 * Burned-in captions as an ASS (Advanced SubStation Alpha) script for
 * ffmpeg's libass `ass` filter — in ffmpeg.wasm (`lib/ffmpeg.ts`) and in the
 * desktop app's native ffmpeg (`electron/media.ts`).
 *
 * The renderer lays the captions out (`lib/captionTrack.ts`: which words, which
 * lines, when) and sends a {@link CaptionBurnIn}; the script itself is built
 * here, from a validated request, on whichever side runs ffmpeg. The live
 * preview (`components/CaptionOverlay.tsx`) walks the same {@link captionEvents},
 * so what plays in the editor is what gets burned in.
 *
 * Times are in **original media** seconds, not edited-timeline seconds: the
 * export renders captions onto the source frames before they're trimmed and
 * concatenated (see `buildVideoExport`), so each caption stays on exactly the
 * frames it was spoken over however the cuts round to frame boundaries.
 */
import { wordSeparator } from "./captionCues";
import {
  CJK_REGIONS,
  FALLBACK_FONTS,
  fallbackFont,
  captionRuns,
  cjkFamily,
  runFontMetrics,
  type CjkRegion,
  type FallbackFonts,
  type RunFont,
} from "./captionFonts";
import {
  CAPTION_FONTS,
  captionMetrics,
  emPerAssUnit,
  parseCaptionStyle,
  type CaptionStyle,
  type FrameSize,
} from "./captionStyle";

/** One word of a caption, timed in original media seconds. */
export interface CaptionTrackWord {
  /** Display text (already upper-cased when the style asks for capitals). */
  text: string;
  /** When the word starts being spoken. */
  start: number;
}

/** One on-screen caption. */
export interface CaptionTrackCue {
  /** Shown over [start, end) in original media seconds. */
  start: number;
  end: number;
  /** Words, wrapped into display lines. */
  lines: CaptionTrackWord[][];
}

export interface CaptionTrack {
  /** Source frame size, display orientation: the script's coordinate space. */
  frame: FrameSize;
  /** Sorted by time and non-overlapping. */
  cues: CaptionTrackCue[];
  /**
   * The Noto Sans CJK face Chinese / Japanese / Korean text falls back to;
   * absent when no text needs it.
   */
  cjk?: CjkRegion;
}

/** Everything an export needs to burn captions in. */
export interface CaptionBurnIn {
  style: CaptionStyle;
  track: CaptionTrack;
}

/** One stretch of time during which the overlay shows a fixed picture. */
export interface CaptionEvent {
  start: number;
  end: number;
  /** Index into `track.cues`. */
  cue: number;
  /**
   * The word being spoken, counted across the cue's lines; -1 without a
   * highlight. With `fill`, every word up to this one is lit.
   */
  active: number;
}

/**
 * The timed pictures captions are made of. Without a highlight, one event per
 * cue. With one, the cue is split at each word's start, so the highlight moves
 * on as the next word begins (and stays on the last word through any pause).
 */
export function captionEvents(track: CaptionTrack, style: CaptionStyle): CaptionEvent[] {
  const events: CaptionEvent[] = [];
  track.cues.forEach((cue, index) => {
    if (style.highlight === "none") {
      if (cue.end > cue.start) events.push({ start: cue.start, end: cue.end, cue: index, active: -1 });
      return;
    }
    const words = cue.lines.flat();
    let start = cue.start;
    for (let i = 0; i < words.length; i++) {
      const next = i + 1 < words.length ? words[i + 1].start : cue.end;
      const end = Math.min(cue.end, Math.max(start, next));
      if (end > start) events.push({ start, end, cue: index, active: i });
      start = end;
    }
  });
  return events;
}

/** The event showing at `time`, by binary search; null between captions. */
export function captionEventAt(events: CaptionEvent[], time: number): CaptionEvent | null {
  let lo = 0;
  let hi = events.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const e = events[mid];
    if (time < e.start) hi = mid - 1;
    else if (time >= e.end) lo = mid + 1;
    else return e;
  }
  return null;
}

/** Whether word `index` (counted across lines) is lit in `event`. */
export function captionWordLit(
  style: CaptionStyle,
  event: CaptionEvent,
  index: number
): boolean {
  if (event.active < 0) return false;
  return style.highlight === "fill" ? index <= event.active : index === event.active;
}

// --- ASS --------------------------------------------------------------------

/** `#rrggbb` + opacity → ASS `&HAABBGGRR` (alpha 00 is opaque). */
export function assColor(hex: string, opacity = 1): string {
  const r = hex.slice(1, 3);
  const g = hex.slice(3, 5);
  const b = hex.slice(5, 7);
  const alpha = Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255);
  return `&H${alpha.toString(16).padStart(2, "0")}${b}${g}${r}`.toUpperCase();
}

/** `#rrggbb` → the `&HBBGGRR&` an override tag such as `\1c` takes. */
export function assTagColor(hex: string): string {
  return `&H${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}&`.toUpperCase();
}

/** `H:MM:SS.cc` — ASS times are centiseconds. */
export function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c).padStart(2, "0")}`;
}

/**
 * Make transcript text inert inside an ASS event: `{…}` would start an
 * override block and `\N` / `\n` / `\h` are line-break escapes. libass reads
 * `\{` / `\}` as literal braces; a backslash gets a zero-width word joiner
 * after it so it can't pair with the next character.
 */
export function escapeAssText(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\\/g, "\\\u2060")
    .replace(/[{}]/g, (c) => `\\${c}`);
}

const ALIGNMENT = { bottom: 2, middle: 5, top: 8 } as const;

function fixed(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/**
 * The font files `burnIn` draws with: the style's, plus any fallback its text
 * needs (and `fallbacks` says is there).
 */
export function captionFontFiles(
  { style, track }: CaptionBurnIn,
  fallbacks: FallbackFonts = {}
): string[] {
  const used = new Set<RunFont>(["primary"]);
  for (const cue of track.cues) {
    for (const line of cue.lines) {
      for (const word of line) {
        for (const run of captionRuns(word.text, style.font, fallbacks)) used.add(run.font);
      }
    }
  }
  const files = [CAPTION_FONTS[style.font].file];
  for (const font of FALLBACK_FONTS) if (used.has(font.key)) files.push(font.file);
  return [...new Set(files)];
}

/** A stretch of a line in one font: part of word `word`, or the space before it (-1). */
interface LineSegment {
  text: string;
  font: RunFont;
  word: number;
}

/**
 * A line's text cut where either the font or the word changes. Fonts are
 * chosen over the whole line, so the space between two words in a fallback
 * script stays in that font: each font switch starts a separate glyph run in
 * libass, and every run gets its own padded background — runs split at every
 * space would overlap and darken a translucent box or shadow.
 */
function lineSegments(
  line: readonly CaptionTrackWord[],
  firstWord: number,
  primary: CaptionStyle["font"],
  fallbacks: FallbackFonts
): LineSegment[] {
  // Each character's word (-1 for separators), then the line's font runs.
  const owner: number[] = [];
  let text = "";
  line.forEach((w, i) => {
    const sep = i > 0 ? wordSeparator(line[i - 1].text, w.text) : "";
    for (let k = 0; k < sep.length; k++) owner.push(-1);
    for (let k = 0; k < w.text.length; k++) owner.push(firstWord + i);
    text += sep + w.text;
  });
  const segments: LineSegment[] = [];
  let at = 0;
  for (const run of captionRuns(text, primary, fallbacks)) {
    for (let k = 0; k < run.text.length; k++, at++) {
      const last = segments[segments.length - 1];
      const word = owner[at];
      if (last && last.font === run.font && last.word === word) last.text += text[at];
      else segments.push({ text: text[at], font: run.font, word });
    }
  }
  return segments;
}

/**
 * The ASS script for `burnIn`: one style, one dialogue line per
 * {@link captionEvents} entry. `fallbacks`: which optional fonts the engine
 * has (characters only a missing one could draw come out as boxes).
 */
export function buildCaptionAss(
  { style, track }: CaptionBurnIn,
  fallbacks: FallbackFonts = {}
): string {
  const font = CAPTION_FONTS[style.font];
  const m = captionMetrics(style, track.frame);
  const cjk = track.cjk ?? "sc";
  const width = Math.round(track.frame.width);
  const height = Math.round(track.frame.height);
  const primary = assColor(style.color);
  const litTag = `{\\1c${assTagColor(style.highlightColor)}}`;
  const unlitTag = `{\\1c${assTagColor(style.color)}}`;
  // BorderStyle 4 (libass ≥ 0.17, which every bundled engine has) draws one
  // box behind the whole caption in the back colour, padded by the outline
  // width; the glyph outline itself is made invisible. (BorderStyle 3 boxes
  // each glyph run separately, so a translucent box darkens wherever runs
  // meet, e.g. at a switch to a fallback font.) BorderStyle 1 is a normal
  // outline + drop shadow.
  const borderStyle = style.box ? 4 : 1;
  const outlineColor = style.box ? assColor("#000000", 0) : assColor(style.outlineColor);
  const outline = style.box ? m.boxPaddingPx : m.outlinePx;
  const backColor = style.box
    ? assColor(style.boxColor, style.boxOpacity)
    : assColor("#000000", 0.5);
  const marginV = style.position === "middle" ? 0 : m.marginYPx;

  const header = [
    "[Script Info]",
    "; Rescript burned-in captions",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    // Lines are broken by us (to match the preview); smart wrapping only
    // steps in if a line somehow overflows the margins.
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Caption,${font.assFamily},${fixed(m.assFontSize)},${primary},${primary},${outlineColor},${backColor},${font.weight},0,0,0,100,100,0,0,${borderStyle},${fixed(outline)},${fixed(m.shadowPx)},${ALIGNMENT[style.position]},${Math.round(m.marginXPx)},${Math.round(m.marginXPx)},${Math.round(marginV)},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  // A font switch: the fallback's family, sized so its em matches the style
  // font's, at its weight. Each line starts in the style font.
  const fontTag = (run: RunFont) => {
    if (run === "primary" || run === "missing") {
      return `{\\fn${font.assFamily}\\fs${fixed(m.assFontSize)}\\b${font.weight}}`;
    }
    const fb = fallbackFont(run);
    const family = run === "cjk" ? cjkFamily(cjk) : fb.assFamily;
    const size = m.emPx / emPerAssUnit(runFontMetrics(style.font, run));
    return `{\\fn${family}\\fs${fixed(size)}\\b${fb.weight}}`;
  };
  const sameFont = (a: RunFont, b: RunFont) =>
    a === b || ((a === "primary" || a === "missing") && (b === "primary" || b === "missing"));

  // Each cue's segments, built once and reused by its per-word events.
  let cached = -1;
  let lines: LineSegment[][] = [];
  const dialogue: string[] = [];
  for (const event of captionEvents(track, style)) {
    const start = assTime(event.start);
    const end = assTime(event.end);
    if (start === end) continue;
    const cue = track.cues[event.cue];
    if (cached !== event.cue) {
      cached = event.cue;
      let first = 0;
      lines = cue.lines.map((line) => {
        const segments = lineSegments(line, first, style.font, fallbacks);
        first += line.length;
        return segments;
      });
    }
    const text = lines
      .map((segments) => {
        let out = "";
        let current: RunFont = "primary";
        let lit = false;
        for (const seg of segments) {
          if (!sameFont(seg.font, current)) {
            out += fontTag(seg.font);
            current = seg.font;
          }
          // A space keeps whatever colour it follows (it has no ink of its own).
          const on: boolean = seg.word >= 0 ? captionWordLit(style, event, seg.word) : lit;
          if (on !== lit) {
            out += on ? litTag : unlitTag;
            lit = on;
          }
          out += escapeAssText(seg.text);
        }
        if (lit) out += unlitTag;
        if (!sameFont(current, "primary")) out += fontTag("primary");
        return out;
      })
      .join("\\N");
    dialogue.push(`Dialogue: 0,${start},${end},Caption,,0,0,0,,${text}`);
  }
  return `${header.join("\n")}\n${dialogue.join("\n")}\n`;
}

// --- Validation -------------------------------------------------------------

/** Far beyond a long recording (~10 cues a minute for 10 hours). */
export const MAX_CAPTION_CUES = 50_000;
export const MAX_CAPTION_LINES = 4;
export const MAX_CAPTION_LINE_WORDS = 64;
export const MAX_CAPTION_WORD_CHARS = 256;
/** Frames larger than 16K on a side aren't real video. */
const MAX_FRAME_SIDE = 16_384;

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Validate captions that crossed a process boundary (the desktop export
 * request). Returns null for anything malformed, out of order or oversized.
 */
export function parseCaptionBurnIn(value: unknown): CaptionBurnIn | null {
  if (!value || typeof value !== "object") return null;
  const { style: rawStyle, track: rawTrack } = value as Record<string, unknown>;
  const style = parseCaptionStyle(rawStyle);
  if (!style || !rawTrack || typeof rawTrack !== "object") return null;
  const { frame, cues } = rawTrack as Record<string, unknown>;
  if (!frame || typeof frame !== "object") return null;
  const { width, height } = frame as Record<string, unknown>;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  const w = width as number;
  const h = height as number;
  if (w < 2 || h < 2 || w > MAX_FRAME_SIDE || h > MAX_FRAME_SIDE) return null;
  if (!Array.isArray(cues) || cues.length > MAX_CAPTION_CUES) return null;

  const parsed: CaptionTrackCue[] = [];
  let previousEnd = 0;
  for (const cue of cues) {
    if (!cue || typeof cue !== "object") return null;
    const { start, end, lines } = cue as Record<string, unknown>;
    if (!isTime(start) || !isTime(end) || end <= start || start < previousEnd) return null;
    previousEnd = end;
    if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_CAPTION_LINES) {
      return null;
    }
    const outLines: CaptionTrackWord[][] = [];
    for (const line of lines) {
      if (!Array.isArray(line) || line.length === 0 || line.length > MAX_CAPTION_LINE_WORDS) {
        return null;
      }
      const words: CaptionTrackWord[] = [];
      for (const word of line) {
        if (!word || typeof word !== "object") return null;
        const { text, start: wordStart } = word as Record<string, unknown>;
        if (typeof text !== "string" || text.length === 0) return null;
        if (text.length > MAX_CAPTION_WORD_CHARS || !isTime(wordStart)) return null;
        words.push({ text, start: wordStart });
      }
      outLines.push(words);
    }
    parsed.push({ start, end, lines: outLines });
  }
  const { cjk } = rawTrack as Record<string, unknown>;
  if (cjk !== undefined && !CJK_REGIONS.includes(cjk as CjkRegion)) return null;
  return {
    style,
    track: {
      frame: { width: w, height: h },
      cues: parsed,
      ...(cjk !== undefined ? { cjk: cjk as CjkRegion } : {}),
    },
  };
}
