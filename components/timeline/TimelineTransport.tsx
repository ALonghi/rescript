"use client";

import { useCallback, useMemo } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { formatTime, getEditedDuration } from "@/lib/edits";
import { selectEditClock, selectPlacedInsertions } from "@/lib/editPlan";
import { pausedDuration } from "@/lib/insertions";
import { useEditorStore } from "@/lib/store";
import type { TimeRange } from "@/lib/types";
import { useI18n } from "../I18nProvider";
import PlaybackSpeedControl from "../PlaybackSpeedControl";

/**
 * The timeline's transport: play/pause between 5-second skips, with the
 * playback speed beside them, and the time readout (`TimelineTime`). The
 * header places them; the transport reads and drives playback through the
 * store.
 */
export default function TimelineTransport({ ready }: { ready: boolean }) {
  const { t } = useI18n();
  const playing = useEditorStore((s) => s.playing);

  const togglePlay = useCallback(() => {
    useEditorStore.getState().togglePlayback();
  }, []);

  const skip = useCallback((delta: number) => {
    const { videoEl, seekTo } = useEditorStore.getState();
    if (!videoEl) return;
    seekTo(Math.min(Math.max(0, videoEl.currentTime + delta), videoEl.duration));
  }, []);

  // Speed hangs off the cluster's left edge, the way podcast players seat it,
  // so Play stays dead centre whatever the chip says.
  return (
    <div className="relative flex items-center gap-1.5">
      <div className="absolute right-full top-1/2 mr-2 -translate-y-1/2">
        <PlaybackSpeedControl disabled={!ready} />
      </div>
      <button
        type="button"
        disabled={!ready}
        onClick={() => skip(-5)}
        title={t("timeline.back5")}
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:text-zinc-300 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 dark:disabled:text-zinc-600"
      >
        <ChevronLeft size={14} />
      </button>
      <button
        type="button"
        disabled={!ready}
        onClick={togglePlay}
        title={t("timeline.playPause")}
        className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-900 transition hover:bg-zinc-100 active:scale-95 disabled:cursor-not-allowed disabled:text-zinc-300 disabled:hover:bg-transparent dark:text-zinc-100 dark:hover:bg-zinc-800 dark:disabled:text-zinc-600"
      >
        {playing ? (
          <Pause size={15} />
        ) : (
          <Play size={15} className="ml-px" />
        )}
      </button>
      <button
        type="button"
        disabled={!ready}
        onClick={() => skip(5)}
        title={t("timeline.forward5")}
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:cursor-not-allowed disabled:text-zinc-300 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 dark:disabled:text-zinc-600"
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

/**
 * Where the playhead is in the edit (pauses included), out of how long the
 * edit runs, and (from `sm` up) how much the cuts take out, as edited time.
 */
export function TimelineTime({
  currentTime,
  cuts,
  duration,
}: {
  currentTime: number;
  cuts: TimeRange[];
  duration: number;
}) {
  const { t } = useI18n();
  const clock = useEditorStore(selectEditClock);
  const paused = pausedDuration(useEditorStore(selectPlacedInsertions));
  const pausePlayhead = useEditorStore((s) => s.pausePlayhead);
  const kept = useMemo(() => getEditedDuration(cuts, duration), [cuts, duration]);
  const trimmed = duration - kept;
  const now = (pausePlayhead && clock.atPause(pausePlayhead.id, pausePlayhead.offset)) ?? clock.toEdited(currentTime);
  return (
    <>
      <span className="shrink-0 text-[11px] font-mono tabular-nums leading-none text-zinc-900 dark:text-zinc-100">
        {formatTime(now)}
        <span className="text-zinc-400 dark:text-zinc-500"> / {formatTime(kept > 0 ? kept + paused : 0)}</span>
      </span>
      {trimmed > 0.01 && (
        <span
          title={t("timeline.removed", {
            trimmed: formatTime(trimmed),
            duration: formatTime(duration),
          })}
          className="hidden sm:inline-block shrink-0 font-mono rounded-sm bg-red-50 px-1.5 py-0.5 text-[10px] font-medium tabular-nums leading-none text-red-600 dark:bg-red-950/40 dark:text-red-400"
        >
          −{formatTime(trimmed)}
        </span>
      )}
    </>
  );
}
