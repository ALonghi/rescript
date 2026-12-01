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
  CJK_FONT,
  CJK_REGIONS,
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
  if (used.has("inter")) files.push(CAPTION_FONTS.inter.file);
  if (used.has("cjk")) files.push(CJK_FONT.file);
  return [...new Set(files)];
}

/**
 * A word as ASS text: escaped, with each run another font has to draw
 * wrapped in `\fn` / `\fs` / `\b` overrides (sized so its em matches the
 * style font's) and the style font restored after it.
 */
function wordAss(
  text: string,
  style: CaptionStyle,
  emPx: number,
  cjk: CjkRegion,
  fallbacks: FallbackFonts
): string {
  const primary = CAPTION_FONTS[style.font];
  const fontTag = (family: string, size: number, weight: number) =>
    `{\\fn${family}\\fs${fixed(size)}\\b${weight}}`;
  let out = "";
  for (const run of captionRuns(text, style.font, fallbacks)) {
    const escaped = escapeAssText(run.text);
    if (run.font === "primary" || run.font === "missing") {
      out += escaped;
      continue;
    }
    const metrics = runFontMetrics(style.font, run.font);
    const family = run.font === "cjk" ? cjkFamily(cjk) : CAPTION_FONTS.inter.assFamily;
    const weight = run.font === "cjk" ? CJK_FONT.weight : CAPTION_FONTS.inter.weight;
    out +=
      fontTag(family, emPx / emPerAssUnit(metrics), weight) +
      escaped +
      fontTag(primary.assFamily, emPx / primary.emPerAssUnit, primary.weight);
  }
  return out;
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
  // BorderStyle 3 draws an opaque box per line in the *outline* colour, padded
  // by the outline width; BorderStyle 1 is a normal outline + drop shadow.
  const borderStyle = style.box ? 3 : 1;
  const outlineColor = style.box
    ? assColor(style.boxColor, style.boxOpacity)
    : assColor(style.outlineColor);
  const outline = style.box ? m.boxPaddingPx : m.outlinePx;
  const shadowColor = assColor("#000000", 0.5);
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
    `Style: Caption,${font.assFamily},${fixed(m.assFontSize)},${primary},${primary},${outlineColor},${shadowColor},${font.weight},0,0,0,100,100,0,0,${borderStyle},${fixed(outline)},${fixed(m.shadowPx)},${ALIGNMENT[style.position]},${Math.round(m.marginXPx)},${Math.round(m.marginXPx)},${Math.round(marginV)},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  // Each cue's words as ASS, built once and reused by its per-word events.
  let cached = -1;
  let words: string[][] = [];
  const dialogue: string[] = [];
  for (const event of captionEvents(track, style)) {
    const start = assTime(event.start);
    const end = assTime(event.end);
    if (start === end) continue;
    const cue = track.cues[event.cue];
    if (cached !== event.cue) {
      cached = event.cue;
      words = cue.lines.map((line) =>
        line.map((w) => wordAss(w.text, style, m.emPx, cjk, fallbacks))
      );
    }
    let index = 0;
    const text = cue.lines
      .map((line, li) =>
        line
          .map((word, wi) => {
            const sep = wi > 0 ? wordSeparator(line[wi - 1].text, word.text) : "";
            const on = captionWordLit(style, event, index++);
            return sep + (on ? `${litTag}${words[li][wi]}${unlitTag}` : words[li][wi]);
          })
          .join("")
      )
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
