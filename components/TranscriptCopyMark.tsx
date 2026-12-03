"use client";

import { memo, useMemo } from "react";
import { CopyPlus } from "lucide-react";
import { isCopy, wordsInRange, type PlacedInsertion } from "@/lib/insertions";
import { formatRate, isNormalRate } from "@/lib/speed";
import { useEditorStore } from "@/lib/store";
import { insertionRange } from "@/lib/trackRange";
import { useI18n } from "./I18nProvider";

/**
 * A copy the edit plays (a duplicate, a section moved or copied to the
 * start), where it plays in the transcript: the words it plays, set apart
 * as a copy. They're the very words of the recording, so a correction to one
 * reads the same in both places. A click selects the copy (as on the
 * timeline, where it then moves, duplicates or deletes) with the playhead
 * on the word clicked.
 */
function TranscriptCopyMark({ copy }: { copy: PlacedInsertion }) {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const selected = useEditorStore((s) => {
    const r = s.timeRange;
    return r?.from.kind === "insert" && r.from.id === copy.id && r.to.kind === "insert" && r.to.id === copy.id;
  });
  const fill = isCopy(copy) ? copy.fill : null;
  const copied = useMemo(() => (fill ? wordsInRange(words, fill) : []), [words, fill]);
  if (!fill) return null;
  const text = copied.map((w) => w.text).join(" ");
  const pick = (offset: number) => {
    const store = useEditorStore.getState();
    store.setTimeRange(insertionRange(copy));
    store.seekToInsertion(copy.id, offset);
  };
  return (
    <span
      role="button"
      tabIndex={0}
      data-copy-mark={copy.id}
      aria-pressed={selected}
      aria-label={t("transcript.copied", { text })}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => pick(0)}
      onKeyDown={(e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        pick(0);
      }}
      className={`mx-0.5 cursor-pointer rounded-md px-1 py-0.5 box-decoration-clone ring-1 ring-inset transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-violet-500 ${
        selected
          ? "bg-violet-100 text-violet-900 ring-violet-400 dark:bg-violet-900/50 dark:text-violet-100 dark:ring-violet-500/80"
          : "bg-violet-50 text-violet-800 ring-violet-200/90 hover:bg-violet-100/80 dark:bg-violet-950/40 dark:text-violet-200 dark:ring-violet-800/80 dark:hover:bg-violet-900/40"
      }`}
    >
      {copied.map((w, i) => (
        <span
          key={w.id}
          data-copy-wid={w.id}
          // The mark's icon stays on the line with the first word.
          className={i === 0 ? "whitespace-nowrap" : undefined}
          onClick={(e) => {
            e.stopPropagation();
            pick(Math.max(0, (w.start - fill.start) / fill.rate));
          }}
        >
          {i === 0 && <CopyPlus size={11} aria-hidden className="mr-1 inline-block align-[-1px] opacity-60" />}
          {w.text}
          {i < copied.length - 1 ? " " : ""}
        </span>
      ))}
      {copied.length === 0 && <CopyPlus size={11} aria-hidden className="inline-block align-[-1px] opacity-60" />}
      {!isNormalRate(fill.rate) && (
        <span className="ml-1 text-[11px] font-semibold tabular-nums text-amber-700 dark:text-amber-300">{formatRate(fill.rate)}</span>
      )}
    </span>
  );
}

export default memo(TranscriptCopyMark);
