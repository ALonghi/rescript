"use client";

import { useEffect } from "react";
import { AudioLines } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import { useAnchoredPanel } from "@/hooks/useAnchoredPanel";
import { useAudioPanel } from "@/hooks/useAudioPanel";
import { stopAudition } from "@/hooks/useAudition";
import Popover, { PopoverContent, PopoverTrigger } from "../Popover";
import { useI18n } from "../I18nProvider";
import { PLAYBACK_SURFACES } from "../captions/CaptionsMenu";
import { FOCUS_RING } from "../captions/controls";
import AudioPanel from "./AudioPanel";
import { processingOn } from "./audioModel";
import { selectLeadItems } from "./cleanupModel";

/** Opening focuses the suggested fix, or else the leveling switch. */
const FOCUS_ON_OPEN = ["[data-audio-primary]", '[role="switch"]'];

/**
 * Audio entry point in the transcript bar: a chip that opens the audio panel.
 * Tinted while the audio is being processed (clean-up, leveling, a loudness
 * target or volume changes); a dot says there's a fix waiting; the icon
 * breathes while the preview catches up with a clean-up change. Shown once
 * the media turns out to have audio (or the project already processes it).
 */
export default function AudioMenu() {
  const { t } = useI18n();
  const hasAudio = useEditorStore((s) => s.hasAudio || s.audioAnalysis !== null);
  const enhanced = useEditorStore((s) => processingOn(s.audioSettings) || s.volumeRegions.length > 0);
  const suggested = useEditorStore((s) => selectLeadItems(s).length > 0);
  const rendering = useEditorStore((s) => s.cleanupPreview.status === "rendering");
  const open = useAudioPanel((s) => s.open);
  const setOpen = useAudioPanel((s) => s.setOpen);
  const { triggerId, panelId, titleId, onPanelKeyDown } = useAnchoredPanel({
    open,
    setOpen,
    focusSelectors: FOCUS_ON_OPEN,
  });

  // Leaving this project's editor closes the panel and stops a Listen.
  useEffect(
    () => () => {
      useAudioPanel.getState().reset();
      stopAudition();
    },
    []
  );

  if (!hasAudio && !enhanced) return null;

  const label = suggested
    ? t("audio.buttonSuggestions")
    : enhanced
      ? t("audio.buttonOn")
      : t("audio.title");
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      placement="bottom-end"
      keepOpenOn={PLAYBACK_SURFACES}
      shrinkToFit
    >
      <div className="relative z-30 shrink-0">
        <PopoverTrigger>
          <button
            id={triggerId}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={label}
            title={t("audio.buttonTitle")}
            onClick={() => setOpen(!open)}
            className={`flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs transition-[background-color,color,box-shadow,scale] duration-150 ease-out active:scale-[0.97] ${FOCUS_RING} ${
              enhanced
                ? `font-medium text-indigo-700 ring-1 ring-indigo-600/15 ring-inset hover:bg-indigo-100 dark:text-indigo-300 dark:ring-indigo-400/20 dark:hover:bg-indigo-400/15 ${
                    open ? "bg-indigo-100 dark:bg-indigo-400/15" : "bg-indigo-50 dark:bg-indigo-400/10"
                  }`
                : open
                  ? "bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
            }`}
          >
            <span className="relative flex">
              <AudioLines size={14} aria-hidden className={rendering ? "motion-safe:animate-pulse" : undefined} />
              {suggested && (
                <span
                  aria-hidden
                  className="absolute -top-0.5 -right-0.5 size-[7px] rounded-full bg-indigo-500 ring-[1.5px] ring-white motion-safe:animate-[pulse_2s_ease-in-out_3] dark:bg-indigo-400 dark:ring-zinc-900"
                />
              )}
            </span>
            <span className="hidden sm:inline">{t("audio.title")}</span>
          </button>
        </PopoverTrigger>

        <PopoverContent
          id={panelId}
          role="dialog"
          aria-labelledby={titleId}
          // Its controls answer Space (press, pick, toggle) rather than the
          // editor's play / pause; see Editor's shortcut handler.
          data-own-space=""
          onKeyDown={onPanelKeyDown}
          // z-50: above the transcript's own popovers, which it covers.
          className="z-50 w-[calc(100vw-1rem)] origin-top-right overflow-y-auto overscroll-contain transition-[opacity,scale] duration-150 ease-out starting:opacity-0 sm:w-[23.5rem] motion-safe:starting:scale-[0.97]"
        >
          <AudioPanel titleId={titleId} />
        </PopoverContent>
      </div>
    </Popover>
  );
}
