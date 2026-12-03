"use client";

import { memo } from "react";
import { formatPauseDuration, type PlacedInsertion } from "@/lib/insertions";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "./I18nProvider";

/**
 * A pause the edit adds, where it falls in the transcript: a small capsule
 * with its length. Pressing it selects the pause (as on the timeline, where
 * ⌫ then removes it) and puts the playhead at its start.
 */
function TranscriptPauseMark({ pause }: { pause: PlacedInsertion }) {
  const { t } = useI18n();
  const selected = useEditorStore((s) => s.selectedInsertionId === pause.id);
  const label = formatPauseDuration(pause.duration);
  return (
    <button
      type="button"
      data-pause-mark={pause.id}
      aria-pressed={selected}
      aria-label={t("timeline.pause", { duration: label })}
      title={t("timeline.pause", { duration: label })}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        const store = useEditorStore.getState();
        store.selectInsertion(pause.id);
        store.seekToPause(pause.id, pause.point, 0);
      }}
      className={`mx-0.5 inline-flex h-[18px] cursor-pointer select-none items-center gap-[3px] rounded-full px-1.5 align-[1px] text-[10.5px] font-medium leading-none tabular-nums ring-1 ring-inset transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-500 ${
        selected
          ? "bg-sky-100 text-sky-700 ring-sky-400 dark:bg-sky-900/60 dark:text-sky-200 dark:ring-sky-500/80"
          : "bg-sky-50 text-sky-600/90 ring-sky-200/90 hover:bg-sky-100 hover:text-sky-700 dark:bg-sky-950/50 dark:text-sky-300/90 dark:ring-sky-800/80 dark:hover:bg-sky-900/50"
      }`}
    >
      <span aria-hidden className="flex gap-[2px]">
        <span className="h-2 w-[2px] rounded-full bg-current opacity-70" />
        <span className="h-2 w-[2px] rounded-full bg-current opacity-70" />
      </span>
      {label}
    </button>
  );
}

export default memo(TranscriptPauseMark);
