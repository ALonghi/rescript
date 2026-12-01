"use client";

import { useMemo, type CSSProperties } from "react";
import { useCutRanges } from "@/hooks/useCutRanges";
import {
  captionEventAt,
  captionEvents,
  captionWordLit,
  type CaptionEvent,
  type CaptionTrack,
} from "@/lib/captionAss";
import {
  CAPTION_FONTS,
  captionMetrics,
  type CaptionStyle,
  type FrameSize,
} from "@/lib/captionStyle";
import { wordSeparator } from "@/lib/captionCues";
import { captionFontStack, lineLayout, type CjkRegion } from "@/lib/captionFonts";
import { buildCaptionTrack } from "@/lib/captionTrack";
import { useEditorStore } from "@/lib/store";

/**
 * Burned-in captions drawn live over the preview, from the same track and
 * events the export renders with libass (`lib/captionAss.ts`), and laid out
 * with the same metrics: font size, line pitch, outline, box, margins.
 *
 * Sits over the video's own box (not the letterbox around it) as a size
 * container, so one source-frame pixel is `100 / frame.width` cqw and every
 * length scales with the player without measuring it.
 */
export default function CaptionOverlay({ frame }: { frame: FrameSize }) {
  const settings = useEditorStore((s) => s.captions);
  const words = useEditorStore((s) => s.words);
  const cuts = useCutRanges();
  const { style } = settings;

  const track = useMemo(
    () => (settings.enabled ? buildCaptionTrack(words, cuts, style, frame) : null),
    [settings.enabled, words, cuts, style, frame]
  );
  const events = useMemo(() => (track ? captionEvents(track, style) : []), [track, style]);
  // Only re-render when the picture changes, not on every playback tick.
  const event = useEditorStore((s) => captionEventAt(events, s.currentTime));

  if (!track) return null;
  // Turning captions on fades the layer in (a UI change, not part of the
  // picture); cues themselves cut in and out exactly as the export burns them.
  return (
    <div
      aria-hidden
      data-caption-overlay
      className="pointer-events-none absolute inset-0 overflow-hidden select-none transition-opacity duration-200 ease-out [container-type:size] starting:opacity-0"
    >
      {event && <CaptionPicture track={track} style={style} event={event} />}
    </div>
  );
}

/**
 * One caption picture, laid out in `track.frame` pixels. Must sit in a size
 * container that stands for the whole frame. Also draws the style swatches in
 * the caption panel, so they look exactly like the real thing.
 */
export function CaptionPicture({
  track,
  style,
  event,
}: {
  track: CaptionTrack;
  style: CaptionStyle;
  event: CaptionEvent;
}) {
  const { frame } = track;
  const font = CAPTION_FONTS[style.font];
  const m = captionMetrics(style, frame);
  /** Frame pixels → a CSS length that tracks the rendered video width. */
  const px = (n: number) => `${(n / frame.width) * 100}cqw`;

  const block: CSSProperties = {
    position: "absolute",
    left: px(m.marginXPx),
    right: px(m.marginXPx),
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    // The style font, then the same fallbacks the export routes characters to.
    fontFamily: captionFontStack(style.font),
    fontWeight: font.weight,
    fontSize: px(m.emPx),
    color: style.color,
    whiteSpace: "pre",
    fontKerning: "normal",
    // Each line sizes to its text; libass doesn't synthesize ligature-free text either.
    textRendering: "geometricPrecision",
  };
  if (style.position === "bottom") block.bottom = px(m.marginYPx);
  else if (style.position === "top") block.top = px(m.marginYPx);
  else {
    block.top = "50%";
    block.transform = "translateY(-50%)";
  }

  // libass draws its outline outside the glyph; a CSS stroke is centred on the
  // edge, so stroke twice as wide and paint it under the fill.
  const text: CSSProperties = { display: "block", position: "relative", lineHeight: 0 };
  if (m.outlinePx > 0) {
    text.WebkitTextStroke = `${px(m.outlinePx * 2)} ${style.outlineColor}`;
    text.paintOrder = "stroke fill";
  }
  if (m.shadowPx > 0) {
    text.textShadow = `${px(m.shadowPx)} ${px(m.shadowPx)} 0 rgb(0 0 0 / 0.5)`;
  }

  const line: CSSProperties = { display: "block" };
  if (style.box) {
    // BorderStyle 3: one box per line, padded by the outline width.
    line.background = hexWithAlpha(style.boxColor, style.boxOpacity);
    line.padding = px(m.boxPaddingPx);
    line.boxSizing = "content-box";
    line.marginTop = `-${px(m.boxPaddingPx)}`;
    line.marginBottom = `-${px(m.boxPaddingPx)}`;
  }

  const cue = track.cues[event.cue];
  let index = 0;
  return (
    <div style={block} lang={track.cjk ? CJK_LANG[track.cjk] : undefined}>
      {cue.lines.map((words, li) => {
        // Each line as tall as libass makes it (the fonts it uses decide),
        // with the baseline where libass puts it.
        const layout = lineLayout(
          words.map((w) => w.text),
          style.font
        );
        return (
          <span key={li} style={{ ...line, height: `${layout.ascent + layout.descent}em` }}>
            <span style={{ ...text, top: `${layout.ascent - layout.cssBaseline}em` }}>
              {words.map((word, wi) => {
                const lit = captionWordLit(style, event, index++);
                return (
                  <span key={wi}>
                    {wi > 0 ? wordSeparator(words[wi - 1].text, word.text) : ""}
                    <span style={lit ? { color: style.highlightColor } : undefined}>
                      {word.text}
                    </span>
                  </span>
                );
              })}
            </span>
          </span>
        );
      })}
    </div>
  );
}

/** BCP 47 tags for the CJK faces, so a browser drawing the fallback picks matching forms. */
const CJK_LANG: Record<CjkRegion, string> = { jp: "ja", kr: "ko", sc: "zh-Hans", tc: "zh-Hant" };

function hexWithAlpha(hex: string, opacity: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgb(${r} ${g} ${b} / ${opacity})`;
}
