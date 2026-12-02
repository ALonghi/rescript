"use client";

import { useCallback } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import PlaybackSpeedControl from "../PlaybackSpeedControl";

/**
 * The timeline's transport: play/pause between 5-second skips, with the
 * playback speed beside them. The header places it; it reads and drives
 * playback through the store.
 */
export default function TimelineTransport({ ready }: { ready: boolean }) {
  const { t } = useI18n();
  const playing = useEditorStore((s) => s.playing);

  const togglePlay = useCallback(() => {
    useEditorStore.getState().togglePlayback();
  }, []);

  const skip = useCallback((delta: number) => {
    const { videoEl, setCurrentTime } = useEditorStore.getState();
    if (!videoEl) return;
    const next = Math.min(Math.max(0, videoEl.currentTime + delta), videoEl.duration);
    videoEl.currentTime = next;
    setCurrentTime(next);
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
