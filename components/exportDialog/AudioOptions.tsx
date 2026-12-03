"use client";

import { useEffect, useId, useRef } from "react";
import { AudioLines } from "lucide-react";
import { selectOneSided, selectPauseNoise } from "@/lib/audio/cleanupDerived";
import { useEditorStore } from "@/lib/store";
import { useAudioPanel } from "@/hooks/useAudioPanel";
import { useI18n } from "../I18nProvider";
import { FOCUS_RING } from "../captions/controls";
import LoudnessMeter from "../audio/LoudnessMeter";
import LoudnessTargetPicker from "../audio/LoudnessTargetPicker";
import { cleanupLines } from "../audio/cleanupModel";

/**
 * The Video and Audio tabs' sound: the loudness target (the audio panel's
 * setting, applied here on export), the edit's estimated loudness and what
 * the export makes of it, what else is done to the sound (clean-up,
 * leveling, volume changes), and a way back to the audio panel (beside the
 * transcript, which this dialog covers).
 */
export default function AudioOptions({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const labelId = useId();
  const cleanup = useEditorStore((s) => s.audioSettings.cleanup);
  const oneSided = useEditorStore((s) => selectOneSided(s) !== null);
  const noise = useEditorStore(selectPauseNoise);
  const leveling = useEditorStore((s) => s.audioSettings.leveling.enabled);
  const changes = useEditorStore((s) => s.volumeRegions.length);
  const done = [
    ...cleanupLines(cleanup, oneSided, noise).map((line) => t(line.key)),
    leveling ? t("export.audioLeveling") : null,
    changes === 1 ? t("export.audioChangeOne") : changes > 1 ? t("export.audioChangeMany", { count: changes }) : null,
  ].filter((part): part is string => part !== null);

  const editAudio = () => {
    useEditorStore.getState().setExportOpen(false);
    useAudioPanel.getState().setOpen(true);
  };

  return (
    <div>
      <p id={labelId} className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
        {t("export.loudness")}
      </p>
      {/* A disabled fieldset disables the picker's radios while rendering. */}
      <fieldset disabled={disabled} className="min-w-0 transition-opacity disabled:opacity-40">
        {/* The dialog's other option rows mark the pick a shade darker. */}
        <LoudnessTargetPicker labelledBy={labelId} optionClassName="dark:aria-checked:bg-zinc-700" />
      </fieldset>
      <div className="mt-2 rounded-xl bg-zinc-50 p-3 dark:bg-zinc-800/60">
        <LoudnessMeter />
        <p className="mt-2.5 flex min-w-0 items-center gap-1.5 border-t border-zinc-200/70 pt-2.5 text-xs text-zinc-500 dark:border-zinc-700/70 dark:text-zinc-400">
          <AudioLines size={12} aria-hidden className="shrink-0 text-zinc-400 dark:text-zinc-500" />
          <span className="truncate" title={done.length > 1 ? done.join(" · ") : undefined}>
            {done.length > 0 ? done.join(" · ") : t("export.audioUntouched")}
          </span>
          <span aria-hidden>·</span>
          <button
            type="button"
            onClick={editAudio}
            disabled={disabled}
            className={`shrink-0 cursor-pointer rounded-sm font-medium text-zinc-700 underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-200 ${FOCUS_RING}`}
          >
            {t("export.audioEdit")}
          </button>
        </p>
      </div>
    </div>
  );
}

/**
 * A finished render stops matching once the sound changes — leveling, the
 * loudness target or a volume change, here or in the audio panel (undo
 * included) — so drop it, as a new format does. `clear` is the dialog's
 * `clearMediaExport`; `mediaTab` is whether a video or audio tab is showing.
 */
export function useClearRenderOnAudioChange(mediaTab: boolean, clear: () => void) {
  const latest = useRef({ mediaTab, clear });
  useEffect(() => {
    latest.current = { mediaTab, clear };
  });
  useEffect(
    () =>
      useEditorStore.subscribe((state, prev) => {
        if (state.audioSettings === prev.audioSettings && state.volumeRegions === prev.volumeRegions) return;
        if (state.exportResult && latest.current.mediaTab) latest.current.clear();
      }),
    []
  );
}
