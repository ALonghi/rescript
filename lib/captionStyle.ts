/**
 * Burned-in caption styling: the style model, bundled fonts, presets, and the
 * pixel metrics both renderers share — libass in the export
 * (`lib/captionAss.ts`) and the editor's live overlay
 * (`components/CaptionOverlay.tsx`).
 *
 * Import-free so the Electron main process can validate and render a style it
 * receives over IPC.
 */

/** Fonts shipped in `assets/caption-fonts/` (all SIL OFL 1.1). */
export type CaptionFontId = "inter" | "montserrat" | "anton" | "dm-serif";

export interface CaptionFont {
  id: CaptionFontId;
  /** Display name for pickers (a proper name; not translated). */
  label: string;
  /** File in `assets/caption-fonts/` (served at `/vendor/caption-fonts/`). */
  file: string;
  /** Family name libass matches the ASS style's `Fontname` against. */
  assFamily: string;
  /** CSS `font-family` the preview registers the same file under. */
  cssFamily: string;
  weight: number;
  /**
   * CSS em per libass font-size unit: `unitsPerEm / (winAscent + winDescent)`.
   * libass sizes a font by its Windows ascent + descent (GDI behaviour), CSS by
   * its em square, so the same nominal size renders at different scales.
   */
  emPerAssUnit: number;
  /**
   * How far below the CSS baseline libass puts its baseline, in em, for a line
   * box whose height is the libass line height (`1 / emPerAssUnit` em).
   * libass sets the baseline `winAscent` below the line top; browsers split the
   * leading evenly around hhea ascent + descent.
   */
  baselineShiftEm: number;
  /** Mean advance of running English text, in em — for fitting lines to the frame. */
  avgCharEm: { lower: number; upper: number };
}

/**
 * Metrics measured from the font files (head / hhea / OS/2 / hmtx). The
 * preview needs them to line up with libass; regenerate if a file changes.
 */
export const CAPTION_FONTS: Record<CaptionFontId, CaptionFont> = {
  inter: {
    id: "inter",
    label: "Inter",
    file: "Inter-Bold.ttf",
    assFamily: "Inter",
    cssFamily: "Rescript Caption Inter",
    weight: 700,
    emPerAssUnit: 2048 / (1984 + 494),
    baselineShiftEm: 0,
    avgCharEm: { lower: 0.483, upper: 0.594 },
  },
  montserrat: {
    id: "montserrat",
    label: "Montserrat",
    file: "Montserrat-ExtraBold.ttf",
    assFamily: "Montserrat ExtraBold",
    cssFamily: "Rescript Caption Montserrat",
    weight: 800,
    emPerAssUnit: 1000 / (1109 + 453),
    baselineShiftEm: (1109 - ((1109 + 453 - (968 + 251)) / 2 + 968)) / 1000,
    avgCharEm: { lower: 0.536, upper: 0.636 },
  },
  anton: {
    id: "anton",
    label: "Anton",
    file: "Anton-Regular.ttf",
    assFamily: "Anton",
    cssFamily: "Rescript Caption Anton",
    weight: 400,
    emPerAssUnit: 2048 / (2876 + 674),
    baselineShiftEm: (2876 - ((2876 + 674 - (2409 + 674)) / 2 + 2409)) / 2048,
    avgCharEm: { lower: 0.4, upper: 0.409 },
  },
  "dm-serif": {
    id: "dm-serif",
    label: "DM Serif Display",
    file: "DMSerifDisplay-Regular.ttf",
    assFamily: "DM Serif Display",
    cssFamily: "Rescript Caption DM Serif Display",
    weight: 400,
    emPerAssUnit: 1000 / (1036 + 335),
    baselineShiftEm: 0,
    avgCharEm: { lower: 0.444, upper: 0.532 },
  },
};

export const CAPTION_FONT_IDS = Object.keys(CAPTION_FONTS) as CaptionFontId[];

/** Where the preview loads the bundled fonts from (copied there on install). */
export const CAPTION_FONT_URL_BASE = "/vendor/caption-fonts";

export type CaptionPosition = "bottom" | "middle" | "top";
export const CAPTION_POSITIONS: readonly CaptionPosition[] = ["bottom", "middle", "top"];

/**
 * Active-word emphasis.
 * - `none`: the whole cue in the text colour.
 * - `word`: only the word being spoken in the highlight colour.
 * - `fill`: karaoke — every word up to and including the one being spoken.
 */
export type CaptionHighlight = "none" | "word" | "fill";
export const CAPTION_HIGHLIGHTS: readonly CaptionHighlight[] = ["none", "word", "fill"];

/** `#rrggbb`. */
export type HexColor = string;

export interface CaptionStyle {
  font: CaptionFontId;
  /** Font size (em) as a percentage of the frame's short side. */
  size: number;
  color: HexColor;
  /** Render the text in capitals. */
  uppercase: boolean;
  outlineColor: HexColor;
  /** Outline thickness as a percentage of the font size; 0 for none. Ignored with `box`. */
  outlineWidth: number;
  /** A filled box behind each line instead of an outline. */
  box: boolean;
  boxColor: HexColor;
  /** 0 (clear) to 1 (opaque). */
  boxOpacity: number;
  /** Soft drop shadow under the text (ignored with `box`). */
  shadow: boolean;
  position: CaptionPosition;
  /** Most lines one caption may take. */
  lines: 1 | 2;
  highlight: CaptionHighlight;
  highlightColor: HexColor;
}

/** Bounds the IPC validator and the UI share. */
export const CAPTION_SIZE_RANGE = { min: 2, max: 15 } as const;
export const CAPTION_OUTLINE_RANGE = { min: 0, max: 25 } as const;

export type CaptionPresetId = "classic" | "boxed" | "spotlight" | "karaoke" | "elegant";

/**
 * Ready-made looks. Names / descriptions live in i18n as
 * `captions.preset.<id>` (and `.description`).
 */
export const CAPTION_PRESETS: Record<CaptionPresetId, CaptionStyle> = {
  /** Plain white subtitles with a black outline. */
  classic: {
    font: "inter",
    size: 5.5,
    color: "#ffffff",
    uppercase: false,
    outlineColor: "#000000",
    outlineWidth: 12,
    box: false,
    boxColor: "#000000",
    boxOpacity: 0.75,
    shadow: false,
    position: "bottom",
    lines: 2,
    highlight: "none",
    highlightColor: "#ffe14d",
  },
  /** White on a dark box, active word lit — podcast / interview captions. */
  boxed: {
    font: "inter",
    size: 5,
    color: "#ffffff",
    uppercase: false,
    outlineColor: "#000000",
    outlineWidth: 0,
    box: true,
    boxColor: "#000000",
    boxOpacity: 0.75,
    shadow: false,
    position: "bottom",
    lines: 2,
    highlight: "word",
    highlightColor: "#7dd3fc",
  },
  /** Bold capitals with the spoken word in yellow — short-form social. */
  spotlight: {
    font: "montserrat",
    size: 7,
    color: "#ffffff",
    uppercase: true,
    outlineColor: "#000000",
    outlineWidth: 14,
    box: false,
    boxColor: "#000000",
    boxOpacity: 0.75,
    shadow: true,
    position: "bottom",
    lines: 2,
    highlight: "word",
    highlightColor: "#ffe14d",
  },
  /** One big line at a time, filling in green as it's spoken. */
  karaoke: {
    font: "anton",
    size: 9,
    color: "#ffffff",
    uppercase: true,
    outlineColor: "#000000",
    outlineWidth: 10,
    box: false,
    boxColor: "#000000",
    boxOpacity: 0.75,
    shadow: true,
    position: "middle",
    lines: 1,
    highlight: "fill",
    highlightColor: "#4ade80",
  },
  /** Serif with a soft shadow, no outline — documentary / quote cards. */
  elegant: {
    font: "dm-serif",
    size: 6,
    color: "#ffffff",
    uppercase: false,
    outlineColor: "#000000",
    outlineWidth: 0,
    box: false,
    boxColor: "#000000",
    boxOpacity: 0.75,
    shadow: true,
    position: "bottom",
    lines: 2,
    highlight: "none",
    highlightColor: "#ffe14d",
  },
};

export const CAPTION_PRESET_IDS = Object.keys(CAPTION_PRESETS) as CaptionPresetId[];
export const DEFAULT_CAPTION_PRESET: CaptionPresetId = "classic";

/** A project's burned-in caption choices (saved with the project). */
export interface CaptionSettings {
  /** Burn captions into video exports (and show them over the preview). */
  enabled: boolean;
  /** The preset last applied; `style` may have been tweaked since (see {@link captionPresetModified}). */
  preset: CaptionPresetId;
  style: CaptionStyle;
}

export const DEFAULT_CAPTION_SETTINGS: CaptionSettings = {
  enabled: false,
  preset: DEFAULT_CAPTION_PRESET,
  style: CAPTION_PRESETS[DEFAULT_CAPTION_PRESET],
};

/** Whether `style` differs from the preset it started from. */
export function captionPresetModified(settings: CaptionSettings): boolean {
  return !captionStylesEqual(settings.style, CAPTION_PRESETS[settings.preset]);
}

export function captionStylesEqual(a: CaptionStyle, b: CaptionStyle): boolean {
  return (Object.keys(a) as (keyof CaptionStyle)[]).every((k) => a[k] === b[k]);
}

// --- Validation -------------------------------------------------------------

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function isHex(value: unknown): value is HexColor {
  return typeof value === "string" && HEX_RE.test(value);
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Validate a style that crossed a process boundary. Strict: returns null for
 * anything malformed or out of range, so the main process never renders a
 * subtitle script from values it hasn't checked.
 */
export function parseCaptionStyle(value: unknown): CaptionStyle | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!CAPTION_FONT_IDS.includes(v.font as CaptionFontId)) return null;
  if (!inRange(v.size, CAPTION_SIZE_RANGE.min, CAPTION_SIZE_RANGE.max)) return null;
  if (!isHex(v.color) || !isHex(v.outlineColor) || !isHex(v.boxColor)) return null;
  if (!isHex(v.highlightColor)) return null;
  if (typeof v.uppercase !== "boolean" || typeof v.box !== "boolean") return null;
  if (typeof v.shadow !== "boolean") return null;
  if (!inRange(v.outlineWidth, CAPTION_OUTLINE_RANGE.min, CAPTION_OUTLINE_RANGE.max)) {
    return null;
  }
  if (!inRange(v.boxOpacity, 0, 1)) return null;
  if (!CAPTION_POSITIONS.includes(v.position as CaptionPosition)) return null;
  if (v.lines !== 1 && v.lines !== 2) return null;
  if (!CAPTION_HIGHLIGHTS.includes(v.highlight as CaptionHighlight)) return null;
  return {
    font: v.font as CaptionFontId,
    size: v.size,
    color: v.color,
    uppercase: v.uppercase,
    outlineColor: v.outlineColor,
    outlineWidth: v.outlineWidth,
    box: v.box,
    boxColor: v.boxColor,
    boxOpacity: v.boxOpacity,
    shadow: v.shadow,
    position: v.position as CaptionPosition,
    lines: v.lines,
    highlight: v.highlight as CaptionHighlight,
    highlightColor: v.highlightColor,
  };
}

/**
 * Read caption settings back from a saved project. Lenient: a missing or
 * partly invalid record (older saves, a newer build's extra fields) keeps
 * every valid field and takes the rest from the preset it names.
 */
export function normalizeCaptionSettings(value: unknown): CaptionSettings {
  if (!value || typeof value !== "object") return DEFAULT_CAPTION_SETTINGS;
  const v = value as Record<string, unknown>;
  const preset = CAPTION_PRESET_IDS.includes(v.preset as CaptionPresetId)
    ? (v.preset as CaptionPresetId)
    : DEFAULT_CAPTION_PRESET;
  const base = CAPTION_PRESETS[preset];
  const raw = v.style && typeof v.style === "object" ? (v.style as Record<string, unknown>) : {};
  const style = { ...base };
  for (const key of Object.keys(base) as (keyof CaptionStyle)[]) {
    if (!(key in raw)) continue;
    const candidate = parseCaptionStyle({ ...style, [key]: raw[key] });
    if (candidate) Object.assign(style, { [key]: candidate[key] });
  }
  return { enabled: v.enabled === true, preset, style };
}

// --- Layout -----------------------------------------------------------------

/** A frame size in pixels, in display orientation. */
export interface FrameSize {
  width: number;
  height: number;
}

/** Everything about caption placement, in frame pixels. */
export interface CaptionMetrics {
  /** libass `Fontsize` (the ASS script's PlayRes is the frame size, so pixels). */
  assFontSize: number;
  /** The same size as CSS `font-size`. */
  emPx: number;
  /** Distance between consecutive baselines (libass: ascent + descent). */
  lineHeightPx: number;
  /** Outline drawn outside the glyphs; 0 with a box. */
  outlinePx: number;
  /** Box padding around each line (libass draws it as the outline width). */
  boxPaddingPx: number;
  /** Drop shadow offset (down and right); 0 for none. */
  shadowPx: number;
  /** Left / right margin. */
  marginXPx: number;
  /** Bottom margin for `bottom`, top margin for `top`; unused for `middle`. */
  marginYPx: number;
  /** Characters that fit on one line (what cue building wraps to). */
  lineChars: number;
}

/** Box padding, as a share of the font size. */
const BOX_PADDING_EM = 0.22;
/** Shadow offset, as a share of the font size. */
const SHADOW_EM = 0.06;
/** Side margins, as a share of the frame width. */
const MARGIN_X = 0.06;
/**
 * Bottom / top margins, as a share of the frame height. Portrait video keeps
 * captions clear of the app chrome short-form players overlay at the bottom
 * (and the top) of the frame.
 */
const MARGIN_Y_LANDSCAPE = { bottom: 0.07, top: 0.07 };
const MARGIN_Y_PORTRAIT = { bottom: 0.17, top: 0.12 };
/**
 * Longest line we lay out, however wide the frame: long lines are hard to
 * read. A one-line style is a short, punchy phrase at a time — a few words,
 * not a subtitle line.
 */
const MAX_LINE_CHARS: Record<1 | 2, number> = { 1: 22, 2: 42 };
const MIN_LINE_CHARS = 8;

export function captionMetrics(style: CaptionStyle, frame: FrameSize): CaptionMetrics {
  const font = CAPTION_FONTS[style.font];
  const width = Math.max(1, frame.width);
  const height = Math.max(1, frame.height);
  const emPx = (style.size / 100) * Math.min(width, height);
  const assFontSize = emPx / font.emPerAssUnit;
  const outlinePx = style.box ? 0 : (style.outlineWidth / 100) * emPx;
  const boxPaddingPx = style.box ? BOX_PADDING_EM * emPx : 0;
  const shadowPx = style.shadow && !style.box ? SHADOW_EM * emPx : 0;
  const marginXPx = MARGIN_X * width;
  const portrait = height > width;
  const marginY = portrait ? MARGIN_Y_PORTRAIT : MARGIN_Y_LANDSCAPE;
  const marginYPx = (style.position === "top" ? marginY.top : marginY.bottom) * height;
  const usable = width - 2 * marginXPx - 2 * Math.max(outlinePx, boxPaddingPx);
  const charPx =
    emPx * (style.uppercase ? font.avgCharEm.upper : font.avgCharEm.lower) * 1.05;
  const lineChars = Math.max(
    MIN_LINE_CHARS,
    Math.min(MAX_LINE_CHARS[style.lines], Math.floor(usable / charPx))
  );
  return {
    assFontSize,
    emPx,
    lineHeightPx: assFontSize,
    outlinePx,
    boxPaddingPx,
    shadowPx,
    marginXPx,
    marginYPx,
    lineChars,
  };
}
