"use client";

import type { Dispatch, SetStateAction } from "react";
import { Maximize2, Mouse, ZoomIn, ZoomOut } from "lucide-react";
import { useI18n } from "../I18nProvider";
import { MAX_ZOOM, MIN_ZOOM } from "./useTimelineViewport";

/** Pixels per second below which words crowd together: the hint offers scrolling to zoom. */
const SMALL_PPS = 22;
/** How much a zoom button zooms. */
const STEP = 1.5;

const BUTTON =
  "flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:text-zinc-300 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 dark:disabled:text-zinc-600";

/** The timeline toolbar's zoom buttons: out, fit to the window, in. */
export default function TimelineZoom({
  zoom,
  setZoom,
}: {
  zoom: number;
  setZoom: Dispatch<SetStateAction<number>>;
}) {
  const { t } = useI18n();
  return (
    <>
      <div className="mx-0.5 h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z / STEP))}
          disabled={zoom <= MIN_ZOOM}
          title={t("timeline.zoomOut")}
          className={BUTTON}
        >
          <ZoomOut size={14} />
        </button>
        <button
          type="button"
          onClick={() => setZoom(1)}
          disabled={zoom === 1}
          title={t("timeline.fit")}
          className={BUTTON}
        >
          <Maximize2 size={13} />
        </button>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z * STEP))}
          disabled={zoom >= MAX_ZOOM}
          title={t("timeline.zoomIn")}
          className={BUTTON}
        >
          <ZoomIn size={14} />
        </button>
      </div>
    </>
  );
}

/**
 * "Scroll to zoom", in the toolbar while the timeline is zoomed out far
 * enough that words crowd together. Only with a mouse or trackpad (a fine
 * pointer), where scrolling the track does zoom: on touch it would mislead.
 * Only from `xl` up, where the toolbar's left side has room beside the time
 * and the audio control in every language; it's last there, so it moves
 * nothing as it comes and goes, and it's never over the track.
 */
export function ZoomHint({ pps, ready }: { pps: number; ready: boolean }) {
  const { t } = useI18n();
  if (!ready || pps >= SMALL_PPS) return null;
  return (
    <span className="ml-1 hidden shrink-0 items-center gap-1 whitespace-nowrap text-[11px] leading-none text-zinc-400 pointer-fine:xl:inline-flex dark:text-zinc-500">
      <Mouse size={12} aria-hidden />
      {t("timeline.scrollZoom")}
    </span>
  );
}
