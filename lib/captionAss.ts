/**
 * Burned-in captions as an ASS (Advanced SubStation Alpha) script for
 * ffmpeg's libass `ass` filter — in ffmpeg.wasm (`lib/ffmpeg.ts`) and in the
 * desktop app's native ffmpeg (`electron/exportRender.ts`).
 *
 * The renderer lays the captions out (`lib/captionTrack.ts`: which words, which
 * lines, when) and sends a {@link CaptionBurnIn}; the script itself is built
 * here, from a validated request, on whichever side runs ffmpeg. The live
 * preview (`components/CaptionOverlay.tsx`) walks the same {@link captionEvents},
 * so what plays in the editor is what gets burned in.
 *
 * A track's times are on the edited timeline, as the preview plays them. An
 * export moves them onto the frames of its render (lib/captionFrames.ts:
 * frame k at k cs) and burns the script onto the finished frames, so each
 * frame shows the caption of the moment its picture is from.
 */
import { wordSeparator } from "./captionCues";
import {
  CJK_REGIONS,
  FALLBACK_FONTS,
  fallbackFont,
  captionRuns,
  cjkFamily,
  lineLayout,
  runFontMetrics,
  type CjkRegion,
  type FallbackFonts,
  type RunFont,
} from "./captionFonts";
import {
  CAPTION_FONTS,
  captionHasBox,
  captionMetrics,
  emPerAssUnit,
  parseCaptionStyle,
  type CaptionMetrics,
  type CaptionStyle,
  type FrameSize,
} from "./captionStyle";

/** One word of a caption, timed on its track's clock (the edited timeline; a render's frames, lib/captionFrames.ts). */
export interface CaptionTrackWord {
  /** Display text (already upper-cased when the style asks for capitals). */
  text: string;
  /** When the word starts being spoken. */
  start: number;
}

/** One on-screen caption. */
export interface CaptionTrackCue {
  /** Shown over [start, end) on its track's clock. */
  start: number;
  end: number;
  /** Words, wrapped into display lines. */
  lines: CaptionTrackWord[][];
  /**
   * Each line's width in frame pixels as the browser sets it, measured at
   * export (`lib/captionMeasure.ts`) so the rounded background fits the
   * text. Without them libass draws its own square box.
   */
  widths?: number[];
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

/**
 * The event closest to `time`: the one showing, else whichever caption ends
 * or starts nearest. What the preview holds up while a style is being tuned
 * with the playhead between captions. Null only without events.
 */
export function captionEventNear(events: CaptionEvent[], time: number): CaptionEvent | null {
  if (events.length === 0) return null;
  let lo = 0;
  let hi = events.length - 1;
  // The first event starting after `time`.
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].start <= time) lo = mid + 1;
    else hi = mid - 1;
  }
  const before = lo > 0 ? events[lo - 1] : null;
  const after = lo < events.length ? events[lo] : null;
  if (before && time < before.end) return before;
  if (!before) return after;
  if (!after) return before;
  return time - before.end <= after.start - time ? before : after;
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

// --- Geometry ---------------------------------------------------------------

/** A rectangle in frame pixels. */
export interface CaptionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The point a caption is pinned to (`\pos` with the style's alignment): the
 * bottom, middle or top centre of its block of lines, in frame pixels.
 */
export function captionAnchor(
  style: CaptionStyle,
  frame: FrameSize,
  m: CaptionMetrics = captionMetrics(style, frame)
): { x: number; y: number } {
  const width = Math.round(frame.width);
  const height = Math.round(frame.height);
  const marginV = Math.round(m.marginYPx);
  const y =
    style.position === "bottom" ? height - marginV : style.position === "top" ? marginV : height / 2;
  return { x: width / 2, y };
}

/**
 * The background box behind a cue, around its lines as libass stacks them —
 * each line as tall as the fonts it uses ({@link lineLayout}), the block
 * pinned at {@link captionAnchor} — and as wide as the widest measured line.
 * Null when the cue has no measured widths. The preview draws the same box
 * with CSS padding around the same lines.
 */
export function captionBoxRect(
  style: CaptionStyle,
  track: CaptionTrack,
  cue: CaptionTrackCue,
  m: CaptionMetrics = captionMetrics(style, track.frame)
): CaptionRect | null {
  const widths = cue.widths;
  if (!widths || widths.length !== cue.lines.length || widths.length === 0) return null;
  let blockHeight = 0;
  for (const line of cue.lines) {
    const layout = lineLayout(
      line.map((w) => w.text),
      style.font
    );
    blockHeight += (layout.ascent + layout.descent) * m.emPx;
  }
  const anchor = captionAnchor(style, track.frame, m);
  const top =
    style.position === "bottom"
      ? anchor.y - blockHeight
      : style.position === "top"
        ? anchor.y
        : anchor.y - blockHeight / 2;
  const textWidth = Math.max(...widths);
  return {
    x: anchor.x - textWidth / 2 - m.boxPadXPx,
    y: top - m.boxPadYPx,
    width: textWidth + 2 * m.boxPadXPx,
    height: blockHeight + 2 * m.boxPadYPx,
  };
}

/** How far along a quarter circle's tangents one cubic Bézier puts its control points. */
const KAPPA = 0.5523;

/**
 * An ASS drawing (`\p1`) of a `width` × `height` rectangle with corners of
 * `radius`, from its top-left corner.
 */
export function roundedRectPath(width: number, height: number, radius: number): string {
  const w = width;
  const h = height;
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  const k = r * KAPPA;
  const n = fixed;
  return [
    `m ${n(r)} 0`,
    `l ${n(w - r)} 0`,
    `b ${n(w - r + k)} 0 ${n(w)} ${n(r - k)} ${n(w)} ${n(r)}`,
    `l ${n(w)} ${n(h - r)}`,
    `b ${n(w)} ${n(h - r + k)} ${n(w - r + k)} ${n(h)} ${n(w - r)} ${n(h)}`,
    `l ${n(r)} ${n(h)}`,
    `b ${n(r - k)} ${n(h)} 0 ${n(h - r + k)} 0 ${n(h - r)}`,
    `l 0 ${n(r)}`,
    `b 0 ${n(r - k)} ${n(r - k)} 0 ${n(r)} 0`,
  ].join(" ");
}

// --- ASS --------------------------------------------------------------------

/** `#rrggbb` + opacity → ASS `&HAABBGGRR` (alpha 00 is opaque). */
export function assColor(hex: string, opacity = 1): string {
  const r = hex.slice(1, 3);
  const g = hex.slice(3, 5);
  const b = hex.slice(5, 7);
  return `&H${alphaHex(opacity)}${b}${g}${r}`.toUpperCase();
}

/** `#rrggbb` → the `&HBBGGRR&` an override tag such as `\1c` takes. */
export function assTagColor(hex: string): string {
  return `&H${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}&`.toUpperCase();
}

/** Opacity → the `&HAA&` an alpha override tag such as `\1a` takes. */
export function assTagAlpha(opacity: number): string {
  return `&H${alphaHex(opacity)}&`;
}

function alphaHex(opacity: number): string {
  const alpha = Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255);
  return alpha.toString(16).padStart(2, "0").toUpperCase();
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
    .replace(/\\/g, "\\⁠")
    .replace(/[{}]/g, (c) => `\\${c}`);
}

const ALIGNMENT = { bottom: 2, middle: 5, top: 8 } as const;

/**
 * libass's `\blur n` is a Gaussian with a standard deviation of about this
 * many times n (measured from rendered edges), where CSS takes σ directly.
 */
export const LIBASS_BLUR_SIGMA = 0.83;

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
 * The ASS script for `burnIn`. Each caption is up to three layers, all pinned
 * to the same point so they line up exactly:
 *
 * 0. the background: a rounded box drawn to the measured line widths;
 * 1. the shadow: the text again in translucent black, blurred and dropped a
 *    little (libass's own shadow can't be soft without blurring the outline
 *    too, and comes out hollow under a clear fill);
 * 2. the text, one dialogue line per {@link captionEvents} entry so the
 *    highlight moves word by word.
 *
 * A track without measured widths gets libass's square BorderStyle 4 box
 * instead, which uses the outline width as its padding (so no outline then)
 * and casts no shadow. `fallbacks`: which optional fonts the engine has
 * (characters only a missing one could draw come out as boxes).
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
  const box = captionHasBox(style);
  const drawnBox =
    box && track.cues.every((cue) => cue.widths !== undefined && cue.widths.length === cue.lines.length);
  const libassBox = box && !drawnBox;
  const outlineColor = libassBox ? assColor("#000000", 0) : assColor(style.outlineColor);
  const outline = libassBox ? m.boxPaddingPx : m.outlinePx;
  const backColor = libassBox ? assColor(style.boxColor, style.boxOpacity) : assColor("#000000", 0);
  const shadow = libassBox ? null : m.shadow;
  const marginV = style.position === "middle" ? 0 : m.marginYPx;
  const anchor = captionAnchor(style, track.frame, m);
  const align = ALIGNMENT[style.position];
  const textPos = `\\an${align}\\pos(${fixed(anchor.x)},${fixed(anchor.y)})`;

  const header = [
    "[Script Info]",
    "; Rescript burned-in captions",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    // Lines are broken by us, and never re-wrapped: the preview doesn't
    // either, and the background and shadow are laid out for these lines.
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Caption,${font.assFamily},${fixed(m.assFontSize)},${primary},${primary},${outlineColor},${backColor},${font.weight},0,0,0,100,100,0,0,${libassBox ? 4 : 1},${fixed(outline)},0,${align},${Math.round(m.marginXPx)},${Math.round(m.marginXPx)},${Math.round(marginV)},1`,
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

  /** A cue's text; `event` colours its words (none: the shadow's plain copy). */
  const cueText = (lines: LineSegment[][], event: CaptionEvent | null) =>
    lines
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
          const on: boolean =
            event && seg.word >= 0 ? captionWordLit(style, event, seg.word) : lit;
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

  const boxTags = drawnBox
    ? `\\bord0\\shad0\\blur0\\1c${assTagColor(style.boxColor)}\\1a${assTagAlpha(style.boxOpacity)}`
    : "";
  const shadowTags = shadow
    ? `\\an${align}\\pos(${fixed(anchor.x)},${fixed(anchor.y + shadow.offsetYPx)})` +
      `\\bord0\\shad0\\1c&H000000&\\1a${assTagAlpha(shadow.opacity)}` +
      `\\blur${fixed(shadow.blurSigmaPx / LIBASS_BLUR_SIGMA)}`
    : "";

  // Events grouped by cue, in order.
  const byCue = new Map<number, CaptionEvent[]>();
  for (const event of captionEvents(track, style)) {
    const list = byCue.get(event.cue);
    if (list) list.push(event);
    else byCue.set(event.cue, [event]);
  }

  const dialogue: string[] = [];
  track.cues.forEach((cue, index) => {
    const events = byCue.get(index);
    if (!events) return;
    let first = 0;
    const lines = cue.lines.map((line) => {
      const segments = lineSegments(line, first, style.font, fallbacks);
      first += line.length;
      return segments;
    });
    const cueStart = assTime(events[0].start);
    const cueEnd = assTime(events[events.length - 1].end);
    if (cueStart !== cueEnd) {
      const rect = drawnBox ? captionBoxRect(style, track, cue, m) : null;
      if (rect) {
        dialogue.push(
          `Dialogue: 0,${cueStart},${cueEnd},Caption,,0,0,0,,{\\an7\\pos(${fixed(rect.x)},${fixed(rect.y)})${boxTags}\\p1}${roundedRectPath(rect.width, rect.height, m.boxRadiusPx)}{\\p0}`
        );
      }
      if (shadow) {
        dialogue.push(`Dialogue: 1,${cueStart},${cueEnd},Caption,,0,0,0,,{${shadowTags}}${cueText(lines, null)}`);
      }
    }
    for (const event of events) {
      const start = assTime(event.start);
      const end = assTime(event.end);
      if (start === end) continue;
      dialogue.push(`Dialogue: 2,${start},${end},Caption,,0,0,0,,{${textPos}}${cueText(lines, event)}`);
    }
  });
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

/** Measured line widths: one per line, each a sane size for the frame. */
function parseWidths(value: unknown, lines: number, frameWidth: number): number[] | null {
  if (!Array.isArray(value) || value.length !== lines) return null;
  for (const w of value) {
    if (typeof w !== "number" || !Number.isFinite(w) || w < 0 || w > frameWidth * 4) return null;
  }
  return value as number[];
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
    const { start, end, lines, widths } = cue as Record<string, unknown>;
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
    if (widths === undefined) {
      parsed.push({ start, end, lines: outLines });
      continue;
    }
    const outWidths = parseWidths(widths, outLines.length, w);
    if (!outWidths) return null;
    parsed.push({ start, end, lines: outLines, widths: [...outWidths] });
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
