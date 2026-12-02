"use client";

import { useEffect, useId, useMemo, useRef } from "react";
import { useEditorStore } from "@/lib/store";
import { captionPresetModified } from "@/lib/captionStyle";
import { useCaptionPanel } from "@/hooks/useCaptionPanel";
import { useCaptionSnapshot } from "@/hooks/useCaptionSnapshot";
import { useI18n } from "../I18nProvider";
import CaptionGlyphWarning from "../captions/CaptionGlyphWarning";
import { CaptionOffSwatch, CaptionSwatch } from "../captions/CaptionSwatch";
import { FOCUS_RING, Switch } from "../captions/controls";
import { captionPresetName } from "../captions/presetNames";

/**
 * The Video tab's captions row: whether captions get burned in, which style,
 * a switch, and a way back to the editor's caption panel to change the style
 * (it sits beside the preview, which this dialog covers).
 */
export default function CaptionOptions({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const captions = useEditorStore((s) => s.captions);
  const hasWords = useEditorStore((s) => s.words.length > 0);
  const setEnabled = useEditorStore((s) => s.setCaptionsEnabled);
  const labelId = useId();
  const { poster, sample: spoken } = useCaptionSnapshot(true);
  const fallbackSample = useMemo(() => t("captions.sample").split(/\s+/).filter(Boolean), [t]);
  const sample = spoken.length > 0 ? spoken : fallbackSample;

  const name = captionPresetName(t, captions.preset);
  const summary = !hasWords
    ? t("export.noWordsFirst")
    : !captions.enabled
      ? t("captions.off")
      : captionPresetModified(captions)
        ? t("export.captionsModified", { preset: name })
        : name;

  const editStyle = () => {
    useEditorStore.getState().setExportOpen(false);
    useCaptionPanel.getState().setOpen(true);
  };

  return (
    <div>
      <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
        {t("export.captions")}
      </p>
      <div className="flex items-center gap-3 rounded-xl bg-zinc-50 p-2 pr-3 dark:bg-zinc-800/60">
        <span className="relative aspect-video w-20 shrink-0 overflow-hidden rounded-md ring-1 ring-zinc-900/10 dark:ring-white/10">
          {captions.enabled && hasWords ? (
            <CaptionSwatch style={captions.style} sample={sample} poster={poster} />
          ) : (
            <CaptionOffSwatch poster={poster} />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p id={labelId} className="truncate text-sm text-zinc-800 dark:text-zinc-100">
            {t("export.captionsBurnIn")}
          </p>
          <p className="flex min-w-0 items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="truncate">{summary}</span>
            {hasWords && (
              <>
                <span aria-hidden>·</span>
                <button
                  type="button"
                  onClick={editStyle}
                  disabled={disabled}
                  className={`shrink-0 cursor-pointer rounded-sm font-medium text-zinc-700 underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-200 ${FOCUS_RING}`}
                >
                  {t("export.captionsEdit")}
                </button>
              </>
            )}
          </p>
        </div>
        <Switch
          labelledBy={labelId}
          checked={captions.enabled && hasWords}
          disabled={disabled || !hasWords}
          onChange={setEnabled}
        />
      </div>
      {captions.enabled && <CaptionGlyphWarning className="mt-2 px-1" />}
    </div>
  );
}

/**
 * A finished video render stops matching once the caption settings change —
 * here or in the editor's panel — so drop it, as a new format or resolution
 * does. `clear` is the dialog's `clearMediaExport`.
 */
export function useClearRenderOnCaptionChange(videoTab: boolean, clear: () => void) {
  const latest = useRef({ videoTab, clear });
  useEffect(() => {
    latest.current = { videoTab, clear };
  });
  useEffect(
    () =>
      useEditorStore.subscribe((state, prev) => {
        if (state.captions === prev.captions || !latest.current.videoTab) return;
        if (state.exportResult) latest.current.clear();
      }),
    []
  );
}
