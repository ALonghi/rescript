"use client";

import { useId, useMemo } from "react";
import { ChevronRight } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import {
  CAPTION_PRESET_IDS,
  CAPTION_PRESETS,
  captionPresetModified,
  type CaptionPresetId,
} from "@/lib/captionStyle";
import { useCaptionPanel } from "@/hooks/useCaptionPanel";
import { useCaptionSnapshot } from "@/hooks/useCaptionSnapshot";
import { useCaptionFontsReady } from "@/hooks/useCaptionFontFaces";
import { useI18n } from "../I18nProvider";
import { CaptionSwatch } from "./CaptionSwatch";
import CaptionCustomize from "./CaptionCustomize";
import CaptionGlyphWarning from "./CaptionGlyphWarning";
import { Collapsible, FOCUS_RING, Switch, useRovingRadios } from "./controls";
import { captionPresetName } from "./presetNames";

/**
 * The caption panel's content: a title with the on/off switch, the styles —
 * each drawn on a still of the user's own video with their own words — and
 * Customize for fine tuning.
 */
export default function CaptionStylePanel({ titleId, open }: { titleId: string; open: boolean }) {
  const { t } = useI18n();
  const captions = useEditorStore((s) => s.captions);
  const hasWords = useEditorStore((s) => s.words.length > 0);
  const setEnabled = useEditorStore((s) => s.setCaptionsEnabled);
  const applyPreset = useEditorStore((s) => s.applyCaptionPreset);
  const customizeOpen = useCaptionPanel((s) => s.customizeOpen);
  const setCustomizeOpen = useCaptionPanel((s) => s.setCustomizeOpen);
  const tweaks = useCaptionPanel((s) => s.tweaks);
  const rememberTweaks = useCaptionPanel((s) => s.rememberTweaks);
  const { poster, sample } = useCaptionSnapshot(open);
  const fontsReady = useCaptionFontsReady(open);
  const uid = useId();
  const customizeId = `${uid}-customize`;

  const modified = captionPresetModified(captions);
  const selected = captions.enabled ? captions.preset : null;
  const fallbackSample = useMemo(() => t("captions.sample").split(/\s+/).filter(Boolean), [t]);
  const words = sample.length > 0 ? sample : fallbackSample;

  // Picking the preset that's already loaded keeps its tweaks — so turning
  // captions off and on again gives back exactly what was there. Switching
  // presets parks the tweaks of the one left behind, and picking that one
  // again brings them back; only Reset discards them.
  const choose = (preset: CaptionPresetId) => {
    if (preset !== captions.preset) {
      const kept = tweaks[preset];
      rememberTweaks(captions.preset, modified ? captions.style : null);
      applyPreset(preset, kept);
    }
    setEnabled(true);
  };
  const roving = useRovingRadios(CAPTION_PRESET_IDS, selected, choose);

  return (
    <>
      <div className="flex h-12 items-center gap-3 pr-3.5 pl-4">
        <h2 id={titleId} className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">
          {t("captions.title")}
        </h2>
        <span className="ml-auto flex">
          <Switch labelledBy={titleId} checked={captions.enabled} onChange={setEnabled} />
        </span>
      </div>

      <div className="px-3 pb-3">
        <div
          role="radiogroup"
          aria-label={t("captions.styles")}
          onKeyDown={roving.onKeyDown}
          className={`grid grid-cols-3 gap-x-2 gap-y-2.5 transition-opacity duration-300 ease-out ${
            fontsReady ? "opacity-100" : "opacity-0"
          }`}
        >
          {CAPTION_PRESET_IDS.map((preset, i) => {
            const isSelected = preset === selected;
            // Each style shows what picking it gives: the loaded one the style
            // as it stands, the others their parked tweaks if they have any.
            const loaded = preset === captions.preset;
            const parked = loaded ? undefined : tweaks[preset];
            const edited = loaded ? modified : Boolean(parked);
            return (
              <button
                key={preset}
                type="button"
                role="radio"
                aria-checked={isSelected}
                {...roving.item(i)}
                onClick={() => choose(preset)}
                className="group flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg text-left outline-none transition-[scale] duration-150 ease-out motion-safe:active:scale-[0.97]"
              >
                <span
                  className={`relative block aspect-video w-full overflow-hidden rounded-[9px] transition-shadow duration-150 ease-out group-focus-visible:outline-2 group-focus-visible:outline-offset-[5px] group-focus-visible:outline-indigo-500 ${
                    isSelected
                      ? "ring-2 ring-indigo-500 ring-offset-2 ring-offset-white dark:ring-indigo-400 dark:ring-offset-zinc-900"
                      : "ring-1 ring-zinc-900/10 group-hover:ring-zinc-900/25 dark:ring-white/10 dark:group-hover:ring-white/25"
                  }`}
                >
                  <CaptionSwatch
                    style={loaded ? captions.style : (parked ?? CAPTION_PRESETS[preset])}
                    sample={words}
                    poster={poster}
                  />
                </span>
                <span
                  className={`flex min-w-0 items-center gap-1 px-0.5 text-[11px] leading-4 transition-colors duration-150 ${
                    isSelected
                      ? "font-semibold text-zinc-900 dark:text-zinc-50"
                      : "font-medium text-zinc-500 group-hover:text-zinc-800 dark:text-zinc-400 dark:group-hover:text-zinc-200"
                  }`}
                >
                  <span className="truncate">
                    {captionPresetName(t, preset)}
                    {edited && <span className="sr-only">, {t("captions.modified")}</span>}
                  </span>
                  {/* Beside the name, not on the thumbnail, where it could cover the caption. */}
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
        {captions.enabled && !hasWords && (
          <p className="mt-3 text-[11px] leading-4 text-zinc-500 dark:text-zinc-400">{t("captions.noWords")}</p>
        )}
        {captions.enabled && <CaptionGlyphWarning className="mt-3" />}
      </div>

      {captions.enabled && (
        <div className="border-t border-zinc-100 px-3 dark:border-zinc-800">
          <div className="flex h-11 items-center gap-2">
            <button
              type="button"
              aria-expanded={customizeOpen}
              aria-controls={customizeId}
              onClick={() => setCustomizeOpen(!customizeOpen)}
              className={`-ml-1.5 flex h-8 cursor-pointer items-center gap-1.5 rounded-lg pr-2 pl-1.5 text-[12px] font-medium text-zinc-700 transition-colors duration-150 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800 ${FOCUS_RING}`}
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
            {modified && (
              <button
                type="button"
                onClick={() => applyPreset(captions.preset)}
                title={t("captions.resetTitle", { preset: captionPresetName(t, captions.preset) })}
                className={`ml-auto flex h-8 cursor-pointer items-center rounded-lg px-2 text-[12px] font-medium text-indigo-600 transition-[background-color,color,scale] duration-150 ease-out hover:bg-indigo-50 active:scale-[0.97] dark:text-indigo-300 dark:hover:bg-indigo-400/10 ${FOCUS_RING}`}
              >
                {t("captions.reset")}
              </button>
            )}
          </div>
          <Collapsible id={customizeId} open={customizeOpen}>
            <div className="pb-3">
              <CaptionCustomize />
            </div>
          </Collapsible>
        </div>
      )}
    </>
  );
}
