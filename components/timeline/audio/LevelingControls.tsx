"use client";

import type { CSSProperties } from "react";
import { AudioWaveform } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import { strengthLabel } from "@/components/audio/audioModel";
import { useI18n } from "../../I18nProvider";
import { PILL_BUTTON, POPOVER_FOCUS } from "./AnchoredPopover";

/**
 * Voice leveling from the timeline: what it does, its strength, and turning
 * it off or on. Settings, as in the audio panel: saved with the project,
 * not undo steps. The strength and the switch wait for the audio's analysis.
 */
export default function LevelingControls() {
  const { t } = useI18n();
  const leveling = useEditorStore((s) => s.audioSettings.leveling);
  const analysed = useEditorStore((s) => s.audioAnalysis != null);
  const percent = Math.round(leveling.amount * 100);

  return (
    <>
      <div className="flex items-center gap-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-sky-100 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300">
          <AudioWaveform size={13} aria-hidden />
        </span>
        <span className="min-w-0 text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{t("audio.timeline.levelingTitle")}</span>
        {analysed && (
          <button
            type="button"
            onClick={() => useEditorStore.getState().setLevelingEnabled(!leveling.enabled)}
            className={`${PILL_BUTTON} ml-auto h-7 shrink-0 px-2.5 ${
              leveling.enabled
                ? "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-600"
                : "bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            } ${POPOVER_FOCUS}`}
          >
            {leveling.enabled ? t("audio.timeline.turnOff") : t("audio.timeline.turnOn")}
          </button>
        )}
      </div>
      <p className="mt-1 text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">{t("audio.timeline.levelingHelp")}</p>
      {analysed && leveling.enabled && (
        <label className="mt-2.5 block">
          <span className="flex items-baseline justify-between gap-2 text-[11.5px] text-zinc-600 dark:text-zinc-300">
            <span>{t("audio.timeline.strength")}</span>
            <span className="tabular-nums text-zinc-500 dark:text-zinc-400">
              {t(strengthLabel(leveling.amount))}, {percent}%
            </span>
          </span>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={percent}
            onChange={(e) => useEditorStore.getState().setLevelingAmount(Number(e.target.value) / 100)}
            className="caption-range mt-0.5 block w-full"
            style={{ "--fill": `${percent}%` } as CSSProperties}
          />
        </label>
      )}
    </>
  );
}
