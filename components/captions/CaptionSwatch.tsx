"use client";

import { memo, type CSSProperties } from "react";
import { CaptionsOff } from "lucide-react";
import type { CaptionEvent, CaptionTrack } from "@/lib/captionAss";
import { displayWidth, joinCueWords } from "@/lib/captionCues";
import {
  CAPTION_FONTS,
  captionHasBox,
  captionMetrics,
  type CaptionStyle,
} from "@/lib/captionStyle";
import CaptionPicture from "./CaptionPicture";

/** The frame a thumbnail stands for (16:9; any size works). */
const FRAME = { width: 1920, height: 1080 };
/**
 * Captions are small next to a whole frame, so a thumbnail sets them larger
 * than life — up to this many times their size…
 */
const MAX_ZOOM = 5;
/** …and less once the sample would run past this share of the width. */
const MAX_TEXT_SHARE = 0.84;

/** The video still behind a thumbnail, or the neutral stand-in. */
function sceneStyle(poster: string | null | undefined): CSSProperties | undefined {
  return poster ? { backgroundImage: `url("${poster}")` } : undefined;
}

/**
 * A caption style drawn on the user's own footage: a still of their video
 * with a few of their words set in the style — font, colours, outline,
 * background, shadow, capitals and the word highlight, by the same code as
 * the live overlay — larger than life so it reads at thumbnail size.
 */
export const CaptionSwatch = memo(function CaptionSwatch({
  style,
  sample,
  poster,
}: {
  style: CaptionStyle;
  /** Sample words; the highlight lights the last word, or fills up to it. */
  sample: string[];
  /** The video still (an object URL); null draws a neutral scene. */
  poster?: string | null;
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
  const columns = displayWidth(joinCueWords(track.cues[0].lines[0]));
  const advance = style.uppercase ? font.avgCharEm.upper : font.avgCharEm.lower;
  const pad = 2 * Math.max(m.outlinePx, captionHasBox(style) ? m.boxPadXPx : 0);
  const textPx = columns * advance * 1.05 * m.emPx + pad;
  const zoom = Math.max(1, Math.min(MAX_ZOOM, (MAX_TEXT_SHARE * FRAME.width) / textPx));
  const shown: CaptionStyle = { ...style, size: style.size * zoom };

  return (
    <span aria-hidden className="caption-scene absolute inset-0 overflow-hidden" style={sceneStyle(poster)}>
      <span className="absolute inset-0 [container-type:size]">
        {words.length > 0 && <CaptionPicture track={track} style={shown} event={event} />}
      </span>
    </span>
  );
});

/** No captions: the same still, dimmed, with a crossed-out captions mark. */
export function CaptionOffSwatch({ poster }: { poster?: string | null }) {
  return (
    <span
      aria-hidden
      className="caption-scene absolute inset-0 flex items-center justify-center"
      style={sceneStyle(poster)}
    >
      <span className="absolute inset-0 bg-black/45" />
      <CaptionsOff size={16} strokeWidth={1.75} className="relative text-white/80" />
    </span>
  );
}
