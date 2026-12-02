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

/** Vertical metrics from a font file's head / hhea / OS/2 tables, in font units. */
export interface FontMetrics {
  upem: number;
  /** OS/2 usWinAscent / usWinDescent: what libass sizes and spaces lines by. */
  winAscent: number;
  winDescent: number;
  /** hhea ascender / -descender: what browsers lay a line out by. */
  hheaAscent: number;
  hheaDescent: number;
}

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
  /**
   * What the preview draws with if the bundled file can't be loaded (a dev
   * checkout whose `public/vendor` is stale): a system face of the same
   * kind, never the browser's default serif.
   */
  cssFallback: string;
  weight: number;
  metrics: FontMetrics;
  /**
   * CSS em per libass font-size unit: `upem / (winAscent + winDescent)`.
   * libass sizes a font by its Windows ascent + descent (GDI behaviour), CSS by
   * its em square, so the same nominal size renders at different scales.
   */
  emPerAssUnit: number;
  /** Mean advance of running English text, in em — for fitting lines to the frame. */
  avgCharEm: { lower: number; upper: number };
}

/** `upem / (winAscent + winDescent)`: see {@link CaptionFont.emPerAssUnit}. */
export function emPerAssUnit(m: FontMetrics): number {
  return m.upem / (m.winAscent + m.winDescent);
}

/** System faces the preview falls back to, by kind (see {@link CaptionFont.cssFallback}). */
const SANS_FALLBACK =
  'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const CONDENSED_FALLBACK = 'Impact, "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
const SERIF_FALLBACK = 'Georgia, "Iowan Old Style", "Palatino Linotype", serif';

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
    cssFallback: SANS_FALLBACK,
    weight: 700,
    metrics: { upem: 2048, winAscent: 1984, winDescent: 494, hheaAscent: 1984, hheaDescent: 494 },
    emPerAssUnit: 2048 / (1984 + 494),
    avgCharEm: { lower: 0.483, upper: 0.594 },
  },
  montserrat: {
    id: "montserrat",
    label: "Montserrat",
    file: "Montserrat-ExtraBold.ttf",
    assFamily: "Montserrat ExtraBold",
    cssFamily: "Rescript Caption Montserrat",
    cssFallback: SANS_FALLBACK,
    weight: 800,
    metrics: { upem: 1000, winAscent: 1109, winDescent: 453, hheaAscent: 968, hheaDescent: 251 },
    emPerAssUnit: 1000 / (1109 + 453),
    avgCharEm: { lower: 0.536, upper: 0.636 },
  },
  anton: {
    id: "anton",
    label: "Anton",
    file: "Anton-Regular.ttf",
    assFamily: "Anton",
    cssFamily: "Rescript Caption Anton",
    cssFallback: CONDENSED_FALLBACK,
    weight: 400,
    metrics: { upem: 2048, winAscent: 2876, winDescent: 674, hheaAscent: 2409, hheaDescent: 674 },
    emPerAssUnit: 2048 / (2876 + 674),
    avgCharEm: { lower: 0.4, upper: 0.409 },
  },
  "dm-serif": {
    id: "dm-serif",
    label: "DM Serif Display",
    file: "DMSerifDisplay-Regular.ttf",
    assFamily: "DM Serif Display",
    cssFamily: "Rescript Caption DM Serif Display",
    cssFallback: SERIF_FALLBACK,
    weight: 400,
    metrics: { upem: 1000, winAscent: 1036, winDescent: 335, hheaAscent: 1036, hheaDescent: 335 },
    emPerAssUnit: 1000 / (1036 + 335),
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
  /** Outline thickness as a percentage of the font size; 0 for none. */
  outlineWidth: number;
  /** Soft drop shadow under the text, 0 (none) to 1 (strong). */
  shadow: number;
  /** The rounded background behind each caption: its colour… */
  boxColor: HexColor;
  /** …and opacity, 0 (no background) to 1 (opaque). */
  boxOpacity: number;
  position: CaptionPosition;
  /** Most lines one caption may take. */
  lines: 1 | 2;
  highlight: CaptionHighlight;
  highlightColor: HexColor;
}

/** Bounds the IPC validator and the UI share. */
export const CAPTION_SIZE_RANGE = { min: 2, max: 15 } as const;
export const CAPTION_OUTLINE_RANGE = { min: 0, max: 25 } as const;

export type CaptionPresetId = "classic" | "boxed" | "elegant" | "spotlight" | "karaoke" | "pop";

/**
 * Ready-made looks, in picker order: three for subtitles, then three for
 * short-form video. Names live in i18n as `captions.preset.<id>`.
 */
export const CAPTION_PRESETS: Record<CaptionPresetId, CaptionStyle> = {
  /** White subtitles; a hairline outline and a soft shadow keep them legible on anything. */
  classic: {
    font: "inter",
    size: 5,
    color: "#ffffff",
    uppercase: false,
    outlineColor: "#000000",
    outlineWidth: 5,
    shadow: 0.5,
    boxColor: "#000000",
    boxOpacity: 0,
    position: "bottom",
    lines: 2,
    highlight: "none",
    highlightColor: "#ffd60a",
  },
  /** White on a soft, translucent rounded box, the spoken word lit — interviews, podcasts. */
  boxed: {
    font: "inter",
    size: 4.6,
    color: "#ffffff",
    uppercase: false,
    outlineColor: "#000000",
    outlineWidth: 0,
    shadow: 0,
    boxColor: "#000000",
    boxOpacity: 0.6,
    position: "bottom",
    lines: 2,
    highlight: "word",
    highlightColor: "#64d2ff",
  },
  /** Serif with a soft shadow and no outline — documentary, quotes. */
  elegant: {
    font: "dm-serif",
    size: 6,
    color: "#ffffff",
    uppercase: false,
    outlineColor: "#000000",
    outlineWidth: 0,
    shadow: 0.8,
    boxColor: "#000000",
    boxOpacity: 0,
    position: "bottom",
    lines: 2,
    highlight: "none",
    highlightColor: "#ffd60a",
  },
  /** Bold capitals with the spoken word in yellow — short-form social. */
  spotlight: {
    font: "montserrat",
    size: 6.4,
    color: "#ffffff",
    uppercase: true,
    outlineColor: "#000000",
    outlineWidth: 9,
    shadow: 0.6,
    boxColor: "#000000",
    boxOpacity: 0,
    position: "bottom",
    lines: 2,
    highlight: "word",
    highlightColor: "#ffd60a",
  },
  /** One big line at a time, filling in green as it's spoken. */
  karaoke: {
    font: "anton",
    size: 8.5,
    color: "#ffffff",
    uppercase: true,
    outlineColor: "#000000",
    outlineWidth: 7,
    shadow: 0.6,
    boxColor: "#000000",
    boxOpacity: 0,
    position: "middle",
    lines: 1,
    highlight: "fill",
    highlightColor: "#30d158",
  },
  /** Dark text on a bright rounded label, the spoken word in pink. */
  pop: {
    font: "montserrat",
    size: 5.2,
    color: "#000000",
    uppercase: false,
    outlineColor: "#000000",
    outlineWidth: 0,
    shadow: 0,
    boxColor: "#ffffff",
    boxOpacity: 1,
    position: "bottom",
    lines: 2,
    highlight: "word",
    highlightColor: "#ff375f",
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

/** Whether the style draws a background behind its captions. */
export function captionHasBox(style: CaptionStyle): boolean {
  return style.boxOpacity > 0;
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
  if (typeof v.uppercase !== "boolean") return null;
  if (!inRange(v.outlineWidth, CAPTION_OUTLINE_RANGE.min, CAPTION_OUTLINE_RANGE.max)) {
    return null;
  }
  if (!inRange(v.shadow, 0, 1) || !inRange(v.boxOpacity, 0, 1)) return null;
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
    shadow: v.shadow,
    boxColor: v.boxColor,
    boxOpacity: v.boxOpacity,
    position: v.position as CaptionPosition,
    lines: v.lines,
    highlight: v.highlight as CaptionHighlight,
    highlightColor: v.highlightColor,
  };
}

/** What an on/off shadow from an earlier build reads as. */
const LEGACY_SHADOW = 0.6;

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
  const raw: Record<string, unknown> =
    v.style && typeof v.style === "object" ? { ...(v.style as Record<string, unknown>) } : {};
  // Earlier builds had an on/off shadow and a box switch beside its opacity.
  if (typeof raw.shadow === "boolean") raw.shadow = raw.shadow ? LEGACY_SHADOW : 0;
  if (raw.box === false) raw.boxOpacity = 0;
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

/** A soft drop shadow, in frame pixels. */
export interface CaptionShadow {
  /** Straight down. */
  offsetYPx: number;
  /** Standard deviation of the Gaussian blur. */
  blurSigmaPx: number;
  /** 0–1, black. */
  opacity: number;
}

/** Everything about caption placement, in frame pixels. */
export interface CaptionMetrics {
  /** libass `Fontsize` (the ASS script's PlayRes is the frame size, so pixels). */
  assFontSize: number;
  /** The same size as CSS `font-size`. */
  emPx: number;
  /**
   * Height of a line set in the style's own font (libass: Windows ascent +
   * descent). A line that falls back to another font can be taller; see
   * `lineExtentEm` in lib/captionFonts.ts.
   */
  lineHeightPx: number;
  /** Outline drawn outside the glyphs; 0 for none. */
  outlinePx: number;
  /** The background box's padding left and right of the widest line… */
  boxPadXPx: number;
  /** …above the first line and below the last… */
  boxPadYPx: number;
  /** …and its corner radius. */
  boxRadiusPx: number;
  /**
   * Uniform padding when libass draws the box itself instead (BorderStyle 4,
   * square corners): a track without measured line widths.
   */
  boxPaddingPx: number;
  /** The soft shadow, or null for none. */
  shadow: CaptionShadow | null;
  /** Left / right margin. */
  marginXPx: number;
  /** Bottom margin for `bottom`, top margin for `top`; unused for `middle`. */
  marginYPx: number;
  /** Columns that fit on one line (what cue building wraps to; see `displayWidth`). */
  lineChars: number;
}

/** Background padding and corner radius, as shares of the font size. */
const BOX_PAD_X_EM = 0.4;
const BOX_PAD_Y_EM = 0.06;
const BOX_RADIUS_EM = 0.3;
/** libass's own box (no measured widths): one padding all round. */
const BOX_PADDING_EM = 0.22;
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

/**
 * The shadow a strength draws: stronger is darker, softer and drops a little
 * further, all in proportion to the type.
 */
export function captionShadow(strength: number, emPx: number): CaptionShadow | null {
  if (!(strength > 0)) return null;
  const s = Math.min(1, strength);
  return {
    offsetYPx: (0.02 + 0.04 * s) * emPx,
    blurSigmaPx: (0.04 + 0.08 * s) * emPx,
    opacity: 0.35 + 0.5 * s,
  };
}

/**
 * `wide`: the text includes East Asian wide characters, which are 1 em each
 * (2 columns): a column is then never narrower than half an em, or a line of
 * them would overflow in a narrow font like Anton.
 */
export function captionMetrics(
  style: CaptionStyle,
  frame: FrameSize,
  { wide = false }: { wide?: boolean } = {}
): CaptionMetrics {
  const font = CAPTION_FONTS[style.font];
  const width = Math.max(1, frame.width);
  const height = Math.max(1, frame.height);
  const emPx = (style.size / 100) * Math.min(width, height);
  const assFontSize = emPx / font.emPerAssUnit;
  const outlinePx = (style.outlineWidth / 100) * emPx;
  const box = captionHasBox(style);
  const boxPadXPx = BOX_PAD_X_EM * emPx;
  const marginXPx = MARGIN_X * width;
  const portrait = height > width;
  const marginY = portrait ? MARGIN_Y_PORTRAIT : MARGIN_Y_LANDSCAPE;
  const marginYPx = (style.position === "top" ? marginY.top : marginY.bottom) * height;
  const usable = width - 2 * marginXPx - 2 * Math.max(outlinePx, box ? boxPadXPx : 0);
  const advance = style.uppercase ? font.avgCharEm.upper : font.avgCharEm.lower;
  const charPx = emPx * (wide ? Math.max(advance, 0.5) : advance) * 1.05;
  const lineChars = Math.max(
    MIN_LINE_CHARS,
    Math.min(MAX_LINE_CHARS[style.lines], Math.floor(usable / charPx))
  );
  return {
    assFontSize,
    emPx,
    lineHeightPx: assFontSize,
    outlinePx,
    boxPadXPx,
    boxPadYPx: BOX_PAD_Y_EM * emPx,
    boxRadiusPx: BOX_RADIUS_EM * emPx,
    boxPaddingPx: BOX_PADDING_EM * emPx,
    shadow: captionShadow(style.shadow, emPx),
    marginXPx,
    marginYPx,
    lineChars,
  };
}
