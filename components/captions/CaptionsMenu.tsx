"use client";

import { useCallback, useEffect, useId, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Captions } from "lucide-react";
import { useEditorStore } from "@/lib/store";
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
const PLAYBACK_SURFACES = "[data-playback]";

/** Tabbable controls in the panel (radio groups count once: their tab stop). */
const TABBABLE =
  'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex="0"]';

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
  const uid = useId();
  const triggerId = `${uid}-trigger`;
  const panelId = `${uid}-panel`;
  const titleId = `${uid}-title`;

  // The panel state is shared (the Export dialog can open the panel); leaving
  // this project's editor closes it and forgets its remembered tweaks.
  useEffect(() => () => useCaptionPanel.getState().reset(), []);

  // Opening puts focus on the chosen style, so arrow keys browse styles —
  // or, with captions off, on the switch that turns them on.
  useEffect(() => {
    if (!open) return;
    const panel = document.getElementById(panelId);
    const target =
      panel?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
      panel?.querySelector<HTMLElement>('[role="switch"]');
    target?.focus({ preventScroll: true });
  }, [open, panelId]);

  // The panel has no click-catching backdrop (the preview behind it stays
  // live), and in the desktop app a press on the title bar's drag strip never
  // reaches the page — so that press couldn't close it. While it's open, the
  // strip stops being a drag handle (globals.css); one click closes the panel
  // and the window drags again.
  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    root.setAttribute("data-drag-paused", "");
    return () => root.removeAttribute("data-drag-paused");
  }, [open]);

  // PopoverTrigger owns the button's ref; reach it by id for focus return.
  const close = useCallback(() => {
    setOpen(false);
    document.getElementById(triggerId)?.focus();
  }, [setOpen, triggerId]);

  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      // Here rather than only in Popover, so focus goes back to the trigger
      // and the transcript selection behind the panel is left alone.
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "Tab") return;
    // The panel is portaled to the end of the page: tabbing off either end
    // would land somewhere unrelated. Hand focus back to the trigger instead.
    const tabbable = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>(TABBABLE)
    ).filter((el) => !el.closest("[inert]"));
    const edge = e.shiftKey ? tabbable[0] : tabbable[tabbable.length - 1];
    if (edge && document.activeElement === edge) {
      e.preventDefault();
      close();
    }
  };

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
