"use client";

import { useId, useMemo } from "react";
import { ChevronRight, RotateCcw, X } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import {
  CAPTION_PRESET_IDS,
  CAPTION_PRESETS,
  captionPresetModified,
  type CaptionPresetId,
} from "@/lib/captionStyle";
import { useCaptionPanel } from "@/hooks/useCaptionPanel";
import { useI18n } from "../I18nProvider";
import { CaptionOffSwatch, CaptionSwatch } from "./CaptionSwatch";
import CaptionCustomize from "./CaptionCustomize";
import CaptionGlyphWarning from "./CaptionGlyphWarning";
import { FieldLabel, FOCUS_RING, useRovingRadios } from "./controls";
import { captionPresetName, CAPTION_PRESET_DESCRIPTION_KEYS } from "./presetNames";

type Choice = "off" | CaptionPresetId;
const CHOICES: Choice[] = ["off", ...CAPTION_PRESET_IDS];

/**
 * The caption panel's content: a header, the style picker (off, or one of
 * the presets, each drawn as it will look), the Customize section for fine
 * tuning, and a note on where captions end up.
 */
export default function CaptionStylePanel({
  titleId,
  onClose,
}: {
  titleId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const captions = useEditorStore((s) => s.captions);
  const hasWords = useEditorStore((s) => s.words.length > 0);
  const setEnabled = useEditorStore((s) => s.setCaptionsEnabled);
  const applyPreset = useEditorStore((s) => s.applyCaptionPreset);
  const customizeOpen = useCaptionPanel((s) => s.customizeOpen);
  const setCustomizeOpen = useCaptionPanel((s) => s.setCustomizeOpen);
  const tweaks = useCaptionPanel((s) => s.tweaks);
  const rememberTweaks = useCaptionPanel((s) => s.rememberTweaks);
  const uid = useId();
  const styleLabelId = `${uid}-style`;
  const customizeId = `${uid}-customize`;

  const modified = captionPresetModified(captions);
  const selected: Choice = captions.enabled ? captions.preset : "off";
  const sample = useMemo(() => t("captions.sample").split(/\s+/).filter(Boolean), [t]);

  // Picking the preset that's already loaded keeps its tweaks — so turning
  // captions off and on again gives back exactly what was there. Switching
  // presets parks the tweaks of the one left behind, and picking that one
  // again brings them back; only Reset discards them.
  const choose = (choice: Choice) => {
    if (choice === "off") {
      setEnabled(false);
      return;
    }
    if (choice !== captions.preset) {
      const kept = tweaks[choice];
      rememberTweaks(captions.preset, modified ? captions.style : null);
      applyPreset(choice, kept);
    }
    setEnabled(true);
  };
  const roving = useRovingRadios(CHOICES, selected, choose);

  const description =
    selected === "off"
      ? t("captions.offDescription")
      : t(CAPTION_PRESET_DESCRIPTION_KEYS[selected]);

  // In the sticky header, so it stays in view while Customize is scrolled.
  const showModified = captions.enabled && modified;

  return (
    <>
      <div className="sticky top-0 z-10 flex h-11 items-center gap-2 border-b border-zinc-100 bg-white/90 pr-1.5 pl-3 backdrop-blur-md dark:border-zinc-800 dark:bg-zinc-900/90">
        <h2 id={titleId} className="shrink-0 text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">
          {t("captions.title")}
        </h2>
        {showModified && (
          <span className="flex min-w-0 items-center gap-1 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
            <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-500 dark:bg-indigo-400" />
            <span className="truncate">{t("captions.modified")}</span>
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {showModified && (
            <button
              type="button"
              onClick={() => applyPreset(captions.preset)}
              title={t("captions.resetTitle", { preset: captionPresetName(t, captions.preset) })}
              className={`flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-zinc-600 transition-[background-color,color,scale] duration-150 ease-out hover:bg-zinc-100 hover:text-zinc-900 active:scale-[0.97] dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-50 ${FOCUS_RING}`}
            >
              <RotateCcw size={12} aria-hidden />
              {t("captions.reset")}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 ${FOCUS_RING}`}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="px-3 pt-2.5 pb-3">
        <FieldLabel id={styleLabelId}>{t("captions.style")}</FieldLabel>

        <div
          role="radiogroup"
          aria-labelledby={styleLabelId}
          onKeyDown={roving.onKeyDown}
          className="grid grid-cols-3 gap-x-2 gap-y-2.5"
        >
          {CHOICES.map((choice, i) => {
            const isSelected = choice === selected;
            const name = choice === "off" ? t("captions.off") : captionPresetName(t, choice);
            // Each preset shows what picking it gives: the loaded one the style
            // as it stands, the others their parked tweaks if they have any.
            const loaded = choice === captions.preset;
            const parked = choice === "off" || loaded ? undefined : tweaks[choice];
            const edited = loaded ? modified : Boolean(parked);
            return (
              <button
                key={choice}
                type="button"
                role="radio"
                aria-checked={isSelected}
                title={
                  choice === "off"
                    ? t("captions.offDescription")
                    : t(CAPTION_PRESET_DESCRIPTION_KEYS[choice])
                }
                {...roving.item(i)}
                onClick={() => choose(choice)}
                className="group flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg text-left outline-none transition-[scale] duration-150 ease-out motion-safe:active:scale-[0.97]"
              >
                <span
                  className={`relative block aspect-video w-full overflow-hidden rounded-lg transition-shadow duration-150 ease-out group-focus-visible:outline-2 group-focus-visible:outline-offset-[5px] group-focus-visible:outline-indigo-500 ${
                    isSelected
                      ? "ring-2 ring-indigo-500 ring-offset-2 ring-offset-white dark:ring-indigo-400 dark:ring-offset-zinc-900"
                      : "ring-1 ring-zinc-900/10 group-hover:ring-zinc-900/30 dark:ring-white/10 dark:group-hover:ring-white/30"
                  }`}
                >
                  {choice === "off" ? (
                    <CaptionOffSwatch />
                  ) : (
                    <CaptionSwatch
                      style={loaded ? captions.style : (parked ?? CAPTION_PRESETS[choice])}
                      sample={sample}
                    />
                  )}
                </span>
                <span
                  className={`flex min-w-0 items-center gap-1 px-0.5 text-[11px] leading-4 transition-colors duration-150 ${
                    isSelected
                      ? "font-semibold text-zinc-900 dark:text-zinc-50"
                      : "font-medium text-zinc-500 group-hover:text-zinc-800 dark:text-zinc-400 dark:group-hover:text-zinc-200"
                  }`}
                >
                  <span className="truncate">
                    {name}
                    {edited && <span className="sr-only">, {t("captions.modified")}</span>}
                  </span>
                  {/* Beside the name, not on the swatch, where it could cover the caption. */}
                  {edited && (
                    <span
                      aria-hidden
                      title={t("captions.modified")}
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-500 dark:bg-indigo-400"
                    />
                  )}
                </span>
              </button>
            );
          })}
        </div>

        <p className="mt-2.5 min-h-8 text-[11px] leading-4 text-zinc-500 dark:text-zinc-400">
          {captions.enabled && !hasWords ? t("captions.noWords") : description}
        </p>
        {captions.enabled && <CaptionGlyphWarning className="mt-1.5" />}

        {captions.enabled && (
          <div className="mt-2 border-t border-zinc-100 pt-1 dark:border-zinc-800">
            <button
              type="button"
              aria-expanded={customizeOpen}
              aria-controls={customizeId}
              onClick={() => setCustomizeOpen(!customizeOpen)}
              className={`-mx-1.5 flex h-9 w-[calc(100%+0.75rem)] cursor-pointer items-center gap-1.5 rounded-lg px-1.5 text-[12px] font-medium text-zinc-700 transition-colors duration-150 hover:bg-zinc-50 dark:text-zinc-200 dark:hover:bg-zinc-800/70 ${FOCUS_RING}`}
            >
              <ChevronRight
                size={14}
                aria-hidden
                className={`text-zinc-400 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
                  customizeOpen ? "rotate-90" : ""
                }`}
              />
              {t("captions.customize")}
            </button>
            {/* Rows animate 0fr → 1fr so the section grows to its own height. */}
            <div
              id={customizeId}
              inert={!customizeOpen}
              className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
                customizeOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
              }`}
            >
              {/* Padding inside the clip keeps focus rings visible. */}
              <div className="-mx-1 min-h-0 overflow-hidden px-1">
                <div className="pt-1.5 pb-1">
                  <CaptionCustomize />
                </div>
              </div>
            </div>
          </div>
        )}

        <p className="mt-3 border-t border-zinc-100 pt-2.5 text-[11px] leading-snug text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          {t("captions.note")}
        </p>
      </div>
    </>
  );
}
