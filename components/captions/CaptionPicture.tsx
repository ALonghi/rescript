"use client";

import type { CSSProperties } from "react";
import { useCaptionFontFaces } from "@/hooks/useCaptionFontFaces";
import {
  captionAnchor,
  captionWordLit,
  type CaptionEvent,
  type CaptionTrack,
  type CaptionTrackWord,
} from "@/lib/captionAss";
import { wordSeparator } from "@/lib/captionCues";
import { captionFontStack, lineLayout, type CjkRegion } from "@/lib/captionFonts";
import {
  CAPTION_FONTS,
  captionHasBox,
  captionMetrics,
  type CaptionStyle,
} from "@/lib/captionStyle";

/**
 * One caption picture, laid out in `track.frame` pixels. Must sit in a size
 * container that stands for the whole frame. Also draws the style thumbnails
 * in the caption panel, so they look exactly like the real thing.
 *
 * Built like the export (lib/captionAss.ts): the background box around the
 * lines, a blurred translucent copy of the text as the shadow, then the
 * text with its outline.
 */
export default function CaptionPicture({
  track,
  style,
  event,
}: {
  track: CaptionTrack;
  style: CaptionStyle;
  event: CaptionEvent;
}) {
  useCaptionFontFaces();
  const { frame } = track;
  const font = CAPTION_FONTS[style.font];
  const m = captionMetrics(style, frame);
  const anchor = captionAnchor(style, frame, m);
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
  if (style.position === "bottom") block.bottom = px(Math.round(frame.height) - anchor.y);
  else if (style.position === "top") block.top = px(anchor.y);
  else {
    block.top = "50%";
    block.transform = "translateY(-50%)";
  }

  // One box behind the whole caption, as wide as its widest line plus the
  // padding. The negative margin keeps the text where libass puts it; the
  // box grows out around it.
  const box: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "center" };
  if (captionHasBox(style)) {
    box.background = hexWithAlpha(style.boxColor, style.boxOpacity);
    box.padding = `${px(m.boxPadYPx)} ${px(m.boxPadXPx)}`;
    box.margin = `-${px(m.boxPadYPx)} -${px(m.boxPadXPx)}`;
    box.borderRadius = px(m.boxRadiusPx);
  }

  // libass draws its outline outside the glyph; a CSS stroke is centred on the
  // edge, so stroke twice as wide and paint it under the fill.
  const ink: CSSProperties = {};
  if (m.outlinePx > 0) {
    ink.WebkitTextStroke = `${px(m.outlinePx * 2)} ${style.outlineColor}`;
    ink.paintOrder = "stroke fill";
  }

  const cue = track.cues[event.cue];
  const stack: CSSProperties = {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
  };
  return (
    <div style={block} lang={track.cjk ? CJK_LANG[track.cjk] : undefined}>
      <div style={box}>
        <div style={stack}>
          {m.shadow && (
            // The text's own shapes, no outline, blurred and dropped: the
            // export's shadow layer.
            <div
              style={{
                ...stack,
                position: "absolute",
                inset: 0,
                color: `rgb(0 0 0 / ${m.shadow.opacity})`,
                transform: `translateY(${px(m.shadow.offsetYPx)})`,
                filter: `blur(${px(m.shadow.blurSigmaPx)})`,
              }}
            >
              <CaptionLines lines={cue.lines} style={style} />
            </div>
          )}
          <CaptionLines lines={cue.lines} style={style} event={event} ink={ink} />
        </div>
      </div>
    </div>
  );
}

/**
 * A cue's lines, each as tall as libass makes it (the fonts it uses decide)
 * with the baseline where libass puts it. With `event`, its lit words take
 * the highlight colour.
 */
function CaptionLines({
  lines,
  style,
  event,
  ink,
}: {
  lines: CaptionTrackWord[][];
  style: CaptionStyle;
  event?: CaptionEvent;
  ink?: CSSProperties;
}) {
  let index = 0;
  return lines.map((words, li) => {
    const layout = lineLayout(
      words.map((w) => w.text),
      style.font
    );
    return (
      <span key={li} style={{ display: "block", height: `${layout.ascent + layout.descent}em` }}>
        <span
          style={{
            ...ink,
            display: "block",
            position: "relative",
            lineHeight: 0,
            top: `${layout.ascent - layout.cssBaseline}em`,
          }}
        >
          {words.map((word, wi) => {
            const lit = event ? captionWordLit(style, event, index) : false;
            index++;
            return (
              <span key={wi}>
                {wi > 0 ? wordSeparator(words[wi - 1].text, word.text) : ""}
                <span style={lit ? { color: style.highlightColor } : undefined}>{word.text}</span>
              </span>
            );
          })}
        </span>
      </span>
    );
  });
}

/**
 * BCP 47 tags for the CJK faces. A browser can only use a collection's first
 * face (Japanese), but Noto Sans CJK carries every region's forms as `locl`
 * substitutions, which the lang tag switches on — so the preview draws the
 * same Simplified / Korean forms as the region face the export names.
 */
const CJK_LANG: Record<CjkRegion, string> = { jp: "ja", kr: "ko", sc: "zh-Hans", tc: "zh-Hant" };

function hexWithAlpha(hex: string, opacity: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgb(${r} ${g} ${b} / ${opacity})`;
}
