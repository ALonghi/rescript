"use client";

import { useMemo } from "react";
import { selectKeepRanges, selectLevelingPassages } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { formatGain, passageRows } from "./audioModel";
import RangeList, { type RangeItem } from "./RangeList";
import ToolSection, { StrengthRow } from "./ToolSection";

const LIFTED = "bg-sky-50 text-sky-700 dark:bg-sky-400/10 dark:text-sky-300";
const LOWERED = "bg-amber-50 text-amber-700 dark:bg-amber-400/10 dark:text-amber-300";

/**
 * Voice leveling: a switch, and once it's on, its strength and every passage
 * it lifts or lowers (with the words, how much, and a press to hear it), so
 * what it does is in view rather than taken on trust. The transcript washes
 * those words too while the panel is open.
 */
export default function LevelingSection() {
  const { t } = useI18n();
  const leveling = useEditorStore((s) => s.audioSettings.leveling);
  const setEnabled = useEditorStore((s) => s.setLevelingEnabled);
  const setAmount = useEditorStore((s) => s.setLevelingAmount);
  const passages = useEditorStore(selectLevelingPassages);
  const keep = useEditorStore(selectKeepRanges);
  const words = useEditorStore((s) => s.words);
  const hasAnalysis = useEditorStore((s) => s.audioAnalysis !== null);

  const items = useMemo<RangeItem[]>(
    () =>
      passageRows(passages, words, keep).map((row) => ({
        key: `passage:${row.start.toFixed(2)}`,
        start: row.start,
        end: row.end,
        text: row.text,
        badge: formatGain(row.gainDb),
        badgeClassName: row.gainDb > 0 ? LIFTED : LOWERED,
      })),
    [passages, words, keep]
  );

  return (
    <ToolSection
      title={t("audio.level.title")}
      detail={t("audio.level.help")}
      checked={leveling.enabled}
      onChange={setEnabled}
    >
      <StrengthRow tool={t("audio.level.title")} amount={leveling.amount} onChange={setAmount} />
      {hasAnalysis && (
        <div className="mt-2">
          <p className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
            {t("audio.level.passages")}
            {items.length > 0 && (
              <span className="rounded-full bg-zinc-100 px-1.5 text-[10px] tabular-nums text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                {items.length}
              </span>
            )}
          </p>
          {items.length > 0 ? (
            <RangeList label={t("audio.level.passages")} items={items} />
          ) : (
            <p className="text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">{t("audio.level.none")}</p>
          )}
        </div>
      )}
    </ToolSection>
  );
}
