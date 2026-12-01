"use client";

import { useCaptionFontFaces } from "@/hooks/useCaptionFontFaces";
import { useId, useMemo } from "react";
import { useEditorStore } from "@/lib/store";
import {
  CAPTION_FONT_IDS,
  CAPTION_FONTS,
  CAPTION_OUTLINE_RANGE,
  CAPTION_SIZE_RANGE,
  type CaptionHighlight,
  type CaptionPosition,
} from "@/lib/captionStyle";
import { UI_LOCALE_META } from "@/lib/i18n";
import { useI18n } from "../I18nProvider";
import { ColorField, FieldLabel, RangeField, Segmented, Switch } from "./controls";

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

/**
 * Every field of the caption style, for fine-tuning a preset while the
 * preview shows the result. Changes apply (and save) as they're made.
 */
export default function CaptionCustomize() {
  useCaptionFontFaces();
  const { t, locale } = useI18n();
  const style = useEditorStore((s) => s.captions.style);
  const update = useEditorStore((s) => s.updateCaptionStyle);
  const uid = useId();
  const lang = UI_LOCALE_META[locale].htmlLang;
  const number = useMemo(() => new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }), [lang]);
  const percent = useMemo(() => new Intl.NumberFormat(lang, { style: "percent" }), [lang]);

  return (
    <div className="space-y-4 pt-1 pb-0.5">
      <div>
        <FieldLabel id={`${uid}-font`}>{t("captions.font")}</FieldLabel>
        <Segmented
          labelledBy={`${uid}-font`}
          value={style.font}
          columns={2}
          optionClassName="h-9"
          onChange={(font) => update({ font })}
          options={CAPTION_FONT_IDS.map((id) => {
            const f = CAPTION_FONTS[id];
            return {
              value: id,
              label: (
                <span
                  className="truncate text-[14px] leading-none"
                  style={{ fontFamily: `"${f.cssFamily}"`, fontWeight: f.weight }}
                >
                  {f.label}
                </span>
              ),
            };
          })}
        />
      </div>

      <RangeField
        label={t("captions.size")}
        value={style.size}
        min={CAPTION_SIZE_RANGE.min}
        max={CAPTION_SIZE_RANGE.max}
        step={0.5}
        display={number.format(style.size)}
        onChange={(size) => update({ size })}
      />

      <div>
        <FieldLabel
          aside={
            <Segmented
              label={t("captions.case")}
              value={style.uppercase ? "upper" : "as-is"}
              optionClassName="h-6 w-9 text-[11px]"
              onChange={(v) => update({ uppercase: v === "upper" })}
              options={[
                { value: "as-is", label: "Aa", ariaLabel: t("captions.caseAsIs") },
                { value: "upper", label: "AA", ariaLabel: t("captions.caseUpper") },
              ]}
            />
          }
        >
          {t("captions.text")}
        </FieldLabel>
        <ColorField
          label={t("captions.textColor")}
          value={style.color}
          onChange={(color) => update({ color })}
        />
      </div>

      <div className="space-y-3">
        <Segmented
          label={t("captions.outlineOrBox")}
          value={style.box ? "box" : "outline"}
          onChange={(v) => update({ box: v === "box" })}
          options={[
            { value: "outline", label: t("captions.outline") },
            { value: "box", label: t("captions.box") },
          ]}
        />
        {style.box ? (
          <>
            <ColorField
              label={t("captions.boxColor")}
              value={style.boxColor}
              onChange={(boxColor) => update({ boxColor })}
            />
            <RangeField
              label={t("captions.boxOpacity")}
              value={style.boxOpacity}
              min={0}
              max={1}
              step={0.05}
              display={percent.format(style.boxOpacity)}
              onChange={(boxOpacity) => update({ boxOpacity })}
            />
          </>
        ) : (
          <>
            <ColorField
              label={t("captions.outlineColor")}
              value={style.outlineColor}
              onChange={(outlineColor) => update({ outlineColor })}
            />
            <RangeField
              label={t("captions.outlineWidth")}
              value={style.outlineWidth}
              min={CAPTION_OUTLINE_RANGE.min}
              max={CAPTION_OUTLINE_RANGE.max}
              step={1}
              display={number.format(style.outlineWidth)}
              onChange={(outlineWidth) => update({ outlineWidth })}
            />
            <div className="flex items-center gap-3">
              <span id={`${uid}-shadow`} className="text-[12px] text-zinc-600 dark:text-zinc-300">
                {t("captions.shadow")}
              </span>
              <span className="ml-auto flex">
                <Switch
                  labelledBy={`${uid}-shadow`}
                  checked={style.shadow}
                  onChange={(shadow) => update({ shadow })}
                />
              </span>
            </div>
          </>
        )}
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3">
        <div className="min-w-0">
          <FieldLabel id={`${uid}-position`}>{t("captions.position")}</FieldLabel>
          <Segmented
            labelledBy={`${uid}-position`}
            value={style.position}
            onChange={(position) => update({ position })}
            options={POSITIONS.map((p) => ({
              value: p,
              label: <PositionGlyph position={p} />,
              ariaLabel: t(POSITION_KEYS[p]),
            }))}
          />
        </div>
        <div>
          <FieldLabel id={`${uid}-lines`}>{t("captions.lines")}</FieldLabel>
          <Segmented
            labelledBy={`${uid}-lines`}
            value={style.lines}
            optionClassName="h-8 w-10 tabular-nums"
            onChange={(lines) => update({ lines })}
            options={[
              { value: 1, label: "1", ariaLabel: t("captions.lines.one") },
              { value: 2, label: "2", ariaLabel: t("captions.lines.two") },
            ]}
          />
        </div>
      </div>

      <div className="space-y-3">
        <div>
          <FieldLabel id={`${uid}-highlight`}>{t("captions.highlight")}</FieldLabel>
          <Segmented
            labelledBy={`${uid}-highlight`}
            value={style.highlight}
            onChange={(highlight) => update({ highlight })}
            options={HIGHLIGHTS.map((h) => ({
              value: h,
              label: (
                <>
                  <HighlightGlyph mode={h} color={style.highlightColor} />
                  <span className="truncate">{t(HIGHLIGHT_KEYS[h].label)}</span>
                </>
              ),
              title: t(HIGHLIGHT_KEYS[h].title),
            }))}
          />
        </div>
        {style.highlight !== "none" && (
          <ColorField
            label={t("captions.highlightColor")}
            value={style.highlightColor}
            onChange={(highlightColor) => update({ highlightColor })}
          />
        )}
      </div>
    </div>
  );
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

/** Three "words": none lit, the last one lit, or filled up to it. */
function HighlightGlyph({ mode, color }: { mode: CaptionHighlight; color: string }) {
  const lit = (i: number) => (mode === "word" ? i === 2 : mode === "fill" ? i < 2 : false);
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-[2px]">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className={`block h-[5px] rounded-full ${i === 1 ? "w-2.5" : "w-1.5"} ${
            lit(i) ? "ring-[0.5px] ring-black/30 dark:ring-white/20" : "bg-current opacity-35"
          }`}
          style={lit(i) ? { backgroundColor: color } : undefined}
        />
      ))}
    </span>
  );
}
