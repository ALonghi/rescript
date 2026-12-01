"use client";

import { memo, type CSSProperties } from "react";
import { CaptionsOff } from "lucide-react";
import type { CaptionEvent, CaptionTrack } from "@/lib/captionAss";
import { CAPTION_FONTS, captionMetrics, type CaptionStyle } from "@/lib/captionStyle";
import { CaptionPicture } from "../CaptionOverlay";

/** The frame the swatches pretend to show (16:9, any size works). */
const FRAME = { width: 1920, height: 1080 };
/**
 * Captions are small next to a whole frame, so a swatch shows a close-up of
 * the part of the frame they sit in: magnified this much at most…
 */
const MAX_ZOOM = 3.4;
/** …and less when the sample would otherwise run past this share of the width. */
const MAX_TEXT_SHARE = 0.84;

/**
 * A preset (or the current style) drawn on a dark, video-like scene: a
 * close-up of where the caption sits in the frame, rendered by the same code
 * as the live overlay — font, colours, outline or box, shadow, capitals and
 * the word highlight all as they'll be burned in.
 */
export const CaptionSwatch = memo(function CaptionSwatch({
  style,
  sample,
}: {
  style: CaptionStyle;
  /** Sample words; the highlight lights the last word, or fills up to it. */
  sample: string[];
}) {
  const words = sample.map((w) => (style.uppercase ? w.toLocaleUpperCase() : w));
  const track: CaptionTrack = {
    frame: FRAME,
    cues: [{ start: 0, end: 1, lines: [words.map((text) => ({ text, start: 0 }))] }],
  };
  const active =
    style.highlight === "none"
      ? -1
      : style.highlight === "word"
        ? words.length - 1
        : Math.max(0, words.length - 2);
  const event: CaptionEvent = { start: 0, end: 1, cue: 0, active };

  // Fit the sample: estimate its width from the font's average advance.
  const font = CAPTION_FONTS[style.font];
  const m = captionMetrics(style, FRAME);
  const chars = words.join(" ").length;
  const advance = style.uppercase ? font.avgCharEm.upper : font.avgCharEm.lower;
  const textPx = chars * advance * 1.05 * m.emPx + 2 * Math.max(m.outlinePx, m.boxPaddingPx);
  const zoom = Math.max(1, Math.min(MAX_ZOOM, (MAX_TEXT_SHARE * FRAME.width) / textPx));

  // The magnified frame, placed so the caption's part of it is in view.
  const frame: CSSProperties = {
    position: "absolute",
    width: `${zoom * 100}%`,
    height: `${zoom * 100}%`,
    left: `${((1 - zoom) / 2) * 100}%`,
    containerType: "size",
  };
  if (style.position === "bottom") frame.bottom = 0;
  else if (style.position === "top") frame.top = 0;
  else frame.top = `${((1 - zoom) / 2) * 100}%`;

  return (
    <span aria-hidden className="caption-scene absolute inset-0 overflow-hidden">
      <span style={frame}>
        <CaptionPicture track={track} style={style} event={event} />
      </span>
    </span>
  );
});

/** The "no captions" swatch: the same scene, nothing on it. */
export function CaptionOffSwatch() {
  return (
    <span aria-hidden className="caption-scene absolute inset-0 flex items-center justify-center">
      <CaptionsOff size={18} strokeWidth={1.75} className="text-white/55" />
    </span>
  );
}
