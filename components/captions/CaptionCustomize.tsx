"use client";

import { useId, useMemo, useState, type ReactNode } from "react";
import { useCaptionFontFaces } from "@/hooks/useCaptionFontFaces";
import { captionFontStack } from "@/lib/captionFonts";
import { useEditorStore } from "@/lib/store";
import {
  CAPTION_FONT_IDS,
  CAPTION_FONTS,
  CAPTION_OUTLINE_RANGE,
  CAPTION_SIZE_RANGE,
  type CaptionHighlight,
  type CaptionPosition,
  type CaptionStyle,
} from "@/lib/captionStyle";
import { UI_LOCALE_META, type MessageKey } from "@/lib/i18n";
import { useI18n } from "../I18nProvider";
import { Collapsible, ColorPalette, ColorWell, Row, Segmented, Slider } from "./controls";

/** Position choices, top to bottom as they sit on the frame. */
const POSITIONS: CaptionPosition[] = ["top", "middle", "bottom"];
const POSITION_KEYS = {
  top: "captions.position.top",
  middle: "captions.position.middle",
  bottom: "captions.position.bottom",
} as const;
const HIGHLIGHTS: CaptionHighlight[] = ["none", "word", "fill"];
const HIGHLIGHT_KEYS = {
  none: { label: "captions.highlight.none", title: "captions.highlight.noneTitle" },
  word: { label: "captions.highlight.word", title: "captions.highlight.wordTitle" },
  fill: { label: "captions.highlight.fill", title: "captions.highlight.fillTitle" },
} as const;

/** The style's colours, each opened from a well in its row. */
type ColorKey = "text" | "highlight" | "outline" | "box";
type ColorField = "color" | "highlightColor" | "outlineColor" | "boxColor";
const COLORS: Record<ColorKey, { field: ColorField; label: MessageKey }> = {
  text: { field: "color", label: "captions.textColor" },
  highlight: { field: "highlightColor", label: "captions.highlightColor" },
  outline: { field: "outlineColor", label: "captions.outlineColor" },
  box: { field: "boxColor", label: "captions.boxColor" },
};

/** A colour with nothing to colour: no highlight, no outline, no background. */
function colorUnused(key: ColorKey, style: CaptionStyle): boolean {
  if (key === "highlight") return style.highlight === "none";
  if (key === "outline") return style.outlineWidth === 0;
  if (key === "box") return style.boxOpacity === 0;
  return false;
}

/**
 * Fine-tuning for the chosen style, one row per property, grouped as type,
 * emphasis, legibility and layout. Colours open from a well beside their
 * control instead of sitting out as rows of swatches. Changes apply (and
 * save) as they're made; the preview shows them.
 */
export default function CaptionCustomize() {
  useCaptionFontFaces();
  const { t, locale } = useI18n();
  const style = useEditorStore((s) => s.captions.style);
  const update = useEditorStore((s) => s.updateCaptionStyle);
  const uid = useId();
  const [picked, setPicked] = useState<ColorKey | null>(null);
  const lang = UI_LOCALE_META[locale].htmlLang;
  const number = useMemo(() => new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }), [lang]);
  const percent = useMemo(() => new Intl.NumberFormat(lang, { style: "percent" }), [lang]);
  // A palette closes once its colour has nothing left to colour.
  const open = picked && !colorUnused(picked, style) ? picked : null;

  const well = (key: ColorKey) => (
    <ColorWell
      label={t(COLORS[key].label)}
      value={style[COLORS[key].field]}
      expanded={open === key}
      controls={`${uid}-${key}`}
      disabled={colorUnused(key, style)}
      onToggle={() => setPicked(open === key ? null : key)}
    />
  );
  const palette = (key: ColorKey) => (
    <Collapsible id={`${uid}-${key}`} open={open === key}>
      <div className="pl-[5.25rem]">
        <ColorPalette
          label={t(COLORS[key].label)}
          value={style[COLORS[key].field]}
          onChange={(value) => update({ [COLORS[key].field]: value })}
        />
      </div>
    </Collapsible>
  );

  return (
    <div className="space-y-2.5">
      <Group>
        <Row label={t("captions.font")} labelId={`${uid}-font`}>
          <Segmented
            labelledBy={`${uid}-font`}
            className="flex-1"
            optionClassName="h-8"
            value={style.font}
            onChange={(font) => update({ font })}
            options={CAPTION_FONT_IDS.map((id) => ({
              value: id,
              ariaLabel: CAPTION_FONTS[id].label,
              label: (
                <span
                  className="text-[15px] leading-none"
                  style={{ fontFamily: captionFontStack(id), fontWeight: CAPTION_FONTS[id].weight }}
                >
                  Aa
                </span>
              ),
            }))}
          />
        </Row>
        <Row label={t("captions.size")}>
          <Slider
            label={t("captions.size")}
            value={style.size}
            min={CAPTION_SIZE_RANGE.min}
            max={CAPTION_SIZE_RANGE.max}
            step={0.1}
            valueText={number.format(style.size)}
            onChange={(size) => update({ size })}
            start={<span aria-hidden className="text-[10px] font-semibold">A</span>}
            end={<span aria-hidden className="text-[15px] font-semibold">A</span>}
          />
        </Row>
        <Row label={t("captions.text")}>
          {well("text")}
          <Segmented
            label={t("captions.case")}
            className="ml-auto w-[5.5rem]"
            value={style.uppercase ? "upper" : "as-is"}
            onChange={(v) => update({ uppercase: v === "upper" })}
            options={[
              { value: "as-is", label: "Aa", ariaLabel: t("captions.caseAsIs") },
              { value: "upper", label: "AA", ariaLabel: t("captions.caseUpper") },
            ]}
          />
        </Row>
        {palette("text")}
      </Group>

      <Group>
        <Row label={t("captions.highlight")} labelId={`${uid}-highlight`}>
          <Segmented
            labelledBy={`${uid}-highlight`}
            className="flex-1"
            value={style.highlight}
            onChange={(highlight) => update({ highlight })}
            options={HIGHLIGHTS.map((h) => ({
              value: h,
              label: <span className="truncate">{t(HIGHLIGHT_KEYS[h].label)}</span>,
              title: t(HIGHLIGHT_KEYS[h].title),
            }))}
          />
          {well("highlight")}
        </Row>
        {palette("highlight")}
      </Group>

      <Group>
        <Row label={t("captions.outline")}>
          <Slider
            label={t("captions.outline")}
            value={style.outlineWidth}
            min={CAPTION_OUTLINE_RANGE.min}
            max={CAPTION_OUTLINE_RANGE.max}
            step={1}
            valueText={number.format(style.outlineWidth)}
            onChange={(outlineWidth) => update({ outlineWidth })}
          />
          {well("outline")}
        </Row>
        {palette("outline")}
        <Row label={t("captions.shadow")}>
          <Slider
            label={t("captions.shadow")}
            value={style.shadow}
            min={0}
            max={1}
            step={0.05}
            valueText={percent.format(style.shadow)}
            onChange={(shadow) => update({ shadow })}
          />
          {/* Keeps the track as long as the ones with a colour well. */}
          <span aria-hidden className="w-[22px] shrink-0 pointer-coarse:w-8" />
        </Row>
        <Row label={t("captions.background")}>
          <Slider
            label={t("captions.background")}
            value={style.boxOpacity}
            min={0}
            max={1}
            step={0.05}
            valueText={percent.format(style.boxOpacity)}
            onChange={(boxOpacity) => update({ boxOpacity })}
          />
          {well("box")}
        </Row>
        {palette("box")}
      </Group>

      <Group>
        <Row label={t("captions.position")} labelId={`${uid}-position`}>
          <Segmented
            labelledBy={`${uid}-position`}
            className="flex-1"
            value={style.position}
            onChange={(position) => update({ position })}
            options={POSITIONS.map((p) => ({
              value: p,
              label: <PositionGlyph position={p} />,
              ariaLabel: t(POSITION_KEYS[p]),
            }))}
          />
        </Row>
        <Row label={t("captions.lines")} labelId={`${uid}-lines`}>
          <Segmented
            labelledBy={`${uid}-lines`}
            className="flex-1"
            value={style.lines}
            onChange={(lines) => update({ lines })}
            options={[
              { value: 1, label: "1", ariaLabel: t("captions.lines.one") },
              { value: 2, label: "2", ariaLabel: t("captions.lines.two") },
            ]}
          />
        </Row>
      </Group>
    </div>
  );
}

function Group({ children }: { children: ReactNode }) {
  return <div className="space-y-0.5">{children}</div>;
}

/** A tiny frame with a bar where the captions go. */
function PositionGlyph({ position }: { position: CaptionPosition }) {
  const bar =
    position === "top" ? "top-[2px]" : position === "bottom" ? "bottom-[2px]" : "top-1/2 -translate-y-1/2";
  return (
    <span aria-hidden className="relative block h-3 w-[18px] rounded-[3px] border-[1.5px] border-current">
      <span className={`absolute inset-x-[2.5px] h-[2px] rounded-full bg-current ${bar}`} />
    </span>
  );
}
