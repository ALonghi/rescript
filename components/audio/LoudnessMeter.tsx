"use client";

import { ArrowRight } from "lucide-react";
import { selectLoudness } from "@/lib/audio/derived";
import { TRUE_PEAK_CEILING_DB } from "@/lib/audio/loudness";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { analysisState, formatDbtp, formatGain, formatLufs, meterModel, signedWhole } from "./audioModel";

/** Marks glide to a new reading; reduced motion jumps. */
const GLIDE =
  "transition-[left,width,opacity] duration-500 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none";

/**
 * The edit's loudness: the estimate now and, with a target set, what the
 * export takes it to, as numbers and on a meter (−48…−8 LUFS) with the
 * targets on offer as ticks. "≈" marks the number as an estimate; with a
 * target set, one line says it applies on export, where it is measured
 * exactly.
 */
export default function LoudnessMeter({ className = "" }: { className?: string }) {
  const { t } = useI18n();
  const readout = useEditorStore(selectLoudness);
  const analysis = useEditorStore(analysisState);
  const meter = meterModel(readout);
  const { currentLufs, targetLufs, changeDb } = readout;

  const note =
    analysis === "pending"
      ? t("audio.meter.pending")
      : analysis === "failed"
        ? null
        : currentLufs === null
        ? t("audio.meter.silent")
        : targetLufs === null
          ? null
          : t("audio.meter.noteTarget", { peak: formatDbtp(TRUE_PEAK_CEILING_DB) });
  const label =
    currentLufs === null
      ? t("audio.meter.title")
      : targetLufs === null
        ? t("audio.meter.labelNow", { now: formatLufs(currentLufs) })
        : t("audio.meter.labelTarget", { now: formatLufs(currentLufs), target: formatLufs(targetLufs) });

  return (
    <div className={className}>
      <div className="flex items-baseline gap-2">
        <span className="text-[12px] text-zinc-500 dark:text-zinc-400">{t("audio.meter.title")}</span>
        <span className="ml-auto flex items-center gap-1.5 text-[13px] font-semibold tabular-nums text-zinc-900 dark:text-zinc-50">
          {currentLufs === null ? (
            <span className="font-normal text-zinc-400 dark:text-zinc-500">—</span>
          ) : targetLufs === null ? (
            `≈ ${formatLufs(currentLufs)}`
          ) : (
            <>
              <span className="font-medium text-zinc-500 dark:text-zinc-400">≈ {signedWhole(currentLufs)}</span>
              <ArrowRight size={12} aria-hidden className="text-zinc-400 dark:text-zinc-500" />
              {formatLufs(targetLufs)}
            </>
          )}
        </span>
        {changeDb !== null && Math.round(changeDb) !== 0 && (
          <span
            title={t("audio.meter.changeTitle", { db: formatGain(changeDb) })}
            className="rounded-full bg-indigo-50 px-1.5 py-px text-[10.5px] font-semibold tabular-nums text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300"
          >
            {formatGain(changeDb)}
          </span>
        )}
      </div>

      <div role="img" aria-label={label} className="relative mt-2.5 h-1.5 rounded-full bg-zinc-200/80 dark:bg-zinc-700/70">
        {meter.ticks.map((tick) => (
          <span
            key={tick.id}
            aria-hidden
            className="absolute top-1/2 h-2.5 w-px -translate-x-1/2 -translate-y-1/2 bg-zinc-300 dark:bg-zinc-600"
            style={{ left: `${tick.at}%` }}
          />
        ))}
        {meter.span && (
          <span
            aria-hidden
            className={`absolute inset-y-0 rounded-full bg-gradient-to-r ${
              (changeDb ?? 0) >= 0
                ? "from-indigo-300/70 to-indigo-500 dark:from-indigo-400/40 dark:to-indigo-400"
                : "from-indigo-500 to-indigo-300/70 dark:from-indigo-400 dark:to-indigo-400/40"
            } ${GLIDE}`}
            style={{ left: `${meter.span.left}%`, width: `${meter.span.width}%` }}
          />
        )}
        {meter.now !== null && (
          <span
            aria-hidden
            className={`absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-sm ring-[1.5px] ring-zinc-500 dark:bg-zinc-900 dark:ring-zinc-300 ${GLIDE}`}
            style={{ left: `${meter.now}%` }}
          />
        )}
        {meter.target !== null && (
          <span
            aria-hidden
            className={`absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-indigo-600 ring-2 ring-white dark:bg-indigo-400 dark:ring-zinc-900 ${GLIDE}`}
            style={{ left: `${meter.target}%` }}
          />
        )}
        {analysis === "pending" && (
          <span aria-hidden className="absolute inset-0 rounded-full bg-zinc-300/60 motion-safe:animate-pulse dark:bg-zinc-600/60" />
        )}
      </div>
      {note && <p className="mt-2 text-[11px] leading-4 text-zinc-500 dark:text-zinc-400">{note}</p>}
    </div>
  );
}
