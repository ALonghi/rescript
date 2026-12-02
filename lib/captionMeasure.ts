/**
 * Line widths for burned-in caption backgrounds.
 *
 * libass draws text but can't tell the script how wide it came out, and the
 * rounded background (lib/captionAss.ts) has to fit the text it sits behind.
 * So the renderer measures each line before an export, in the same fonts at
 * the same size, the way the preview sets it — the browser shapes with
 * HarfBuzz like libass does, with the same files — and the widths travel
 * with the track.
 */
import type { CaptionBurnIn } from "./captionAss";
import { joinCueWords } from "./captionCues";
import { registerCaptionFontFaces } from "./captionFontFaces";
import { captionFontStack } from "./captionFonts";
import { CAPTION_FONTS, captionHasBox, captionMetrics } from "./captionStyle";
import { exportCaptions } from "./captionTrack";

/**
 * `burnIn` with each cue's line widths. `measure` gives a line's width in
 * frame pixels, set at the caption's size.
 */
export function withLineWidths(
  burnIn: CaptionBurnIn,
  measure: (text: string) => number
): CaptionBurnIn {
  return {
    ...burnIn,
    track: {
      ...burnIn.track,
      cues: burnIn.track.cues.map((cue) => ({
        ...cue,
        widths: cue.lines.map((line) => Math.round(Math.max(0, measure(joinCueWords(line))) * 100) / 100),
      })),
    },
  };
}

function measuringContext(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(1, 1).getContext("2d");
  if (typeof document === "undefined") return null;
  return document.createElement("canvas").getContext("2d");
}

/**
 * Measure `burnIn`'s lines in this browser, once the fonts they need have
 * loaded. Only a style with a background needs them; anything else, or a
 * page that can't measure, comes back as it was (libass then draws its own
 * square box).
 */
export async function measureCaptionLines(burnIn: CaptionBurnIn): Promise<CaptionBurnIn> {
  const { style, track } = burnIn;
  if (!captionHasBox(style) || typeof document === "undefined" || !document.fonts) return burnIn;
  const m = captionMetrics(style, track.frame);
  const font = `${CAPTION_FONTS[style.font].weight} ${m.emPx}px ${captionFontStack(style.font)}`;
  const chars = new Set<string>();
  for (const cue of track.cues) {
    for (const line of cue.lines) for (const word of line) for (const ch of word.text) chars.add(ch);
  }
  try {
    // Register the faces (nothing may have drawn a caption yet), then load
    // the style's font and whichever fallbacks these characters reach.
    registerCaptionFontFaces();
    await document.fonts.load(font, [...chars].join(""));
  } catch {
    // Measured with whatever did load.
  }
  const ctx = measuringContext();
  if (!ctx) return burnIn;
  ctx.font = font;
  ctx.fontKerning = "normal";
  return withLineWidths(burnIn, (text) => ctx.measureText(text).width);
}

/** What a video export burns in ({@link exportCaptions}), measured for its background. */
export async function measuredExportCaptions(
  ...args: Parameters<typeof exportCaptions>
): Promise<CaptionBurnIn | null> {
  const burnIn = exportCaptions(...args);
  return burnIn ? measureCaptionLines(burnIn) : null;
}
