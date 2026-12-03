"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useEditorStore } from "@/lib/store";
import { findLongPauses, pauseTimeSaved, suggestPauseSettings } from "@/lib/silences";
import { useI18n } from "../I18nProvider";
import { Collapsible, FOCUS_RING, Stepper } from "../captions/controls";
import { formatPauseSeconds, formatTimeSaved, pauseLimits, type PauseSettings } from "./pauseSettings";

/**
 * "Shorten pauses", opened beneath its row in the Tools menu: set to this
 * speaker's own pause length (lib/silences.ts suggests both values from
 * their pauses), with how many pauses it shortens and the time it saves,
 * live as either value is nudged. Shortening is one undo step, and "Restore
 * silences" brings the pauses back.
 */
export default function ShortenPauses({ id, open, onDone }: { id: string; open: boolean; onDone: () => void }) {
  const { t, locale } = useI18n();
  const words = useEditorStore((s) => s.words);
  const duration = useEditorStore((s) => s.duration);
  const manualCuts = useEditorStore((s) => s.manualCuts);
  const shortenPauses = useEditorStore((s) => s.shortenPauses);
  const suggested = useMemo(() => suggestPauseSettings(words, duration, manualCuts), [words, duration, manualCuts]);
  const [chosen, setChosen] = useState<PauseSettings | null>(null);
  const settings = chosen ?? suggested;
  const pauses = useMemo(
    () => findLongPauses(words, duration, manualCuts, settings.longerThan, settings.target),
    [words, duration, manualCuts, settings.longerThan, settings.target]
  );
  const limits = pauseLimits(settings);
  const seconds = (value: number) => formatPauseSeconds(value, locale);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) rootRef.current?.querySelector<HTMLElement>('[role="spinbutton"]')?.focus({ preventScroll: true });
  }, [open]);

  const apply = () => {
    shortenPauses(settings.longerThan, settings.target);
    onDone();
  };

  return (
    <Collapsible id={id} open={open}>
      <div
        ref={rootRef}
        role="group"
        aria-label={t("tools.shortenPauses")}
        className="mx-1 mt-0.5 mb-1.5 rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/60"
      >
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
          <span className="truncate text-[12px] text-zinc-500 dark:text-zinc-400">{t("tools.pauses.longerThan")}</span>
          <Stepper
            label={t("tools.pauses.longerThan")}
            value={settings.longerThan}
            {...limits.longerThan}
            format={seconds}
            onChange={(longerThan) => setChosen((prev) => ({ ...(prev ?? suggested), longerThan }))}
          />
          <span className="truncate text-[12px] text-zinc-500 dark:text-zinc-400">{t("tools.pauses.downTo")}</span>
          <Stepper
            label={t("tools.pauses.downTo")}
            value={settings.target}
            {...limits.target}
            format={seconds}
            onChange={(target) => setChosen((prev) => ({ ...(prev ?? suggested), target }))}
          />
        </div>
        <div className="mt-2 flex items-center gap-2 border-t border-zinc-200/70 pt-2 dark:border-zinc-700/70">
          <span aria-live="polite" className="min-w-0 flex-1 text-[11.5px] leading-4 text-zinc-500 tabular-nums dark:text-zinc-400">
            {pauses.length === 0
              ? t("tools.pauses.none")
              : t(pauses.length === 1 ? "tools.pauses.one" : "tools.pauses.many", {
                  count: pauses.length,
                  time: formatTimeSaved(pauseTimeSaved(pauses), locale),
                })}
          </span>
          <button
            type="button"
            onClick={apply}
            disabled={pauses.length === 0}
            className={`flex h-7 shrink-0 cursor-pointer items-center rounded-full bg-indigo-600 px-3 text-[12px] font-semibold text-white shadow-sm shadow-indigo-900/20 transition-[background-color,scale,opacity] duration-150 ease-out hover:bg-indigo-500 motion-safe:active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-indigo-600 pointer-coarse:h-9 dark:bg-indigo-500 dark:hover:bg-indigo-400 ${FOCUS_RING}`}
          >
            {t("tools.pauses.apply")}
          </button>
        </div>
      </div>
    </Collapsible>
  );
}
