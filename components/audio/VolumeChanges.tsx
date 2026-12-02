"use client";

import { useId, useMemo } from "react";
import { Asterisk, MousePointerClick, VolumeX } from "lucide-react";
import { selectKeepRanges } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { formatGain, volumeRows } from "./audioModel";
import RangeList, { type RangeItem } from "./RangeList";

const LOUDER = "bg-indigo-50 text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300";
const QUIETER = "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300";
const BLEEPED = "bg-rose-50 text-rose-700 dark:bg-rose-400/10 dark:text-rose-300";

/**
 * The volume set on selections (mutes and bleeps included): each change with
 * its words, a press to hear it and a way to undo it on its own. Without
 * any, how to make one.
 */
export default function VolumeChanges() {
  const { t } = useI18n();
  const regions = useEditorStore((s) => s.volumeRegions);
  const words = useEditorStore((s) => s.words);
  const keep = useEditorStore(selectKeepRanges);
  const remove = useEditorStore((s) => s.removeVolumeRegion);
  const titleId = useId();

  const items = useMemo<RangeItem[]>(
    () =>
      volumeRows(regions, words, keep).map((row) => ({
        key: `volume:${row.id}`,
        start: row.start,
        end: row.end,
        text: row.text,
        badge: row.bleep ? (
          <>
            <Asterisk size={11} aria-hidden />
            {t("audio.bleeped")}
          </>
        ) : row.muted ? (
          <>
            <VolumeX size={11} aria-hidden />
            {t("audio.muted")}
          </>
        ) : (
          formatGain(row.gainDb)
        ),
        badgeClassName: row.bleep ? BLEEPED : row.muted || row.gainDb < 0 ? QUIETER : LOUDER,
        onRemove: () => remove(row.id),
      })),
    [regions, words, keep, remove, t]
  );

  return (
    <section aria-labelledby={titleId} className="py-3">
      <h3 id={titleId} className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-900 dark:text-zinc-50">
        {t("audio.changes.title")}
        {items.length > 0 && (
          <span className="rounded-full bg-zinc-100 px-1.5 text-[10px] font-medium tabular-nums text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
            {items.length}
          </span>
        )}
      </h3>
      {items.length > 0 ? (
        <div className="mt-1.5">
          <RangeList label={t("audio.changes.title")} items={items} />
        </div>
      ) : (
        <p className="mt-1 flex items-start gap-1.5 text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">
          <MousePointerClick size={13} aria-hidden className="mt-px shrink-0 text-zinc-400 dark:text-zinc-500" />
          {t("audio.changes.empty")}
        </p>
      )}
    </section>
  );
}
