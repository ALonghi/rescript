"use client";

import { useEffect } from "react";
import { Captions } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import { useAnchoredPanel } from "@/hooks/useAnchoredPanel";
import { useCaptionPanel } from "@/hooks/useCaptionPanel";
import Popover, { PopoverContent, PopoverTrigger } from "../Popover";
import { useI18n } from "../I18nProvider";
import CaptionStylePanel from "./CaptionStylePanel";
import { FOCUS_RING } from "./controls";
import { captionPresetName } from "./presetNames";

/**
 * Presses here play or seek the preview (the video, the transport and the
 * timeline): they leave the panel open, so captions can be watched while
 * they're tuned.
 */
export const PLAYBACK_SURFACES = "[data-playback]";

/**
 * Opening puts focus on the chosen style, so arrow keys browse styles — or,
 * with captions off, on the switch that turns them on.
 */
const FOCUS_ON_OPEN = ['[role="radio"][aria-checked="true"]', '[role="switch"]'];

/**
 * Captions entry point in the transcript bar: a chip, tinted while captions
 * are on, that opens the caption panel. The panel hangs beside the preview —
 * over the transcript, below this bar — so the video stays in view while a
 * style is picked and tuned. Video projects only.
 */
export default function CaptionsMenu() {
  const { t } = useI18n();
  const isVideo = useEditorStore((s) => s.mediaKind === "video");
  const enabled = useEditorStore((s) => s.captions.enabled);
  const preset = useEditorStore((s) => s.captions.preset);
  const open = useCaptionPanel((s) => s.open);
  const setOpen = useCaptionPanel((s) => s.setOpen);
  const { triggerId, panelId, titleId, onPanelKeyDown } = useAnchoredPanel({
    open,
    setOpen,
    focusSelectors: FOCUS_ON_OPEN,
  });

  // The panel state is shared (the Export dialog can open the panel); leaving
  // this project's editor closes it and forgets its remembered tweaks.
  useEffect(() => () => useCaptionPanel.getState().reset(), []);

  if (!isVideo) return null;

  const presetName = captionPresetName(t, preset);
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
            aria-label={
              enabled ? t("captions.buttonOn", { preset: presetName }) : t("captions.buttonOff")
            }
            title={t("captions.buttonTitle")}
            onClick={() => setOpen(!open)}
            className={`flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs transition-[background-color,color,box-shadow,scale] duration-150 ease-out active:scale-[0.97] ${FOCUS_RING} ${
              enabled
                ? `font-medium text-indigo-700 ring-1 ring-indigo-600/15 ring-inset hover:bg-indigo-100 dark:text-indigo-300 dark:ring-indigo-400/20 dark:hover:bg-indigo-400/15 ${
                    open ? "bg-indigo-100 dark:bg-indigo-400/15" : "bg-indigo-50 dark:bg-indigo-400/10"
                  }`
                : open
                  ? "bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
            }`}
          >
            <Captions size={14} aria-hidden />
            <span className="hidden sm:inline">{t("captions.title")}</span>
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
          // z-50: above the transcript's own popovers (word toolbar, speaker
          // menus), which it covers.
          className="z-50 w-[calc(100vw-1rem)] origin-top-right sm:w-[22.5rem] overflow-y-auto overscroll-contain transition-[opacity,scale] duration-150 ease-out starting:opacity-0 motion-safe:starting:scale-[0.97]"
        >
          <CaptionStylePanel titleId={titleId} open={open} />
        </PopoverContent>
      </div>
    </Popover>
  );
}
