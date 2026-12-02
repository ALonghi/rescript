"use client";

import type { ReactNode } from "react";
import { Play, Square, X } from "lucide-react";
import { useAudition } from "@/hooks/useAudition";
import { useI18n } from "../I18nProvider";
import { FOCUS_RING } from "../captions/controls";
import { clockTime } from "./audioModel";

/** One stretch of the recording in a list: what it says, what was done to it. */
export interface RangeItem {
  /** Unique in the app: it names the stretch's audition. */
  key: string;
  start: number;
  end: number;
  /** The words it covers, or null (the time range stands in). */
  text: string | null;
  /** The change, e.g. "+6 dB" (an icon brings its own screen-reader text). */
  badge: ReactNode;
  badgeClassName: string;
  /** Undo this change, when the list offers it. */
  onRemove?: () => void;
}

/**
 * Passages and volume changes as rows: press one to hear it (again to stop),
 * with the words it covers and how much it changed. Scrolls past five rows.
 */
export default function RangeList({ label, items }: { label: string; items: RangeItem[] }) {
  return (
    <ul aria-label={label} className="scrollbar-thin -mx-1.5 max-h-[11.5rem] overflow-y-auto overscroll-contain px-1.5 py-0.5">
      {items.map((item) => (
        <RangeRow key={item.key} item={item} />
      ))}
    </ul>
  );
}

function RangeRow({ item }: { item: RangeItem }) {
  const { t } = useI18n();
  const { playing, toggle } = useAudition(item.key);
  const where = clockTime(item.start);
  return (
    <li className="flex items-center gap-1">
      <button
        type="button"
        onClick={() => toggle(item.start, item.end)}
        aria-pressed={playing}
        className={`group flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg py-1 pr-1.5 pl-1 text-left transition-colors duration-150 pointer-coarse:py-2 ${FOCUS_RING} ${
          playing ? "bg-indigo-50 dark:bg-indigo-400/10" : "hover:bg-zinc-100/80 dark:hover:bg-zinc-800"
        }`}
      >
        <span
          aria-hidden
          className={`flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ${
            playing
              ? "bg-indigo-600 text-white dark:bg-indigo-500"
              : "bg-zinc-100 text-zinc-500 group-hover:bg-white group-hover:text-zinc-800 dark:bg-zinc-800 dark:text-zinc-400 dark:group-hover:bg-zinc-700 dark:group-hover:text-zinc-100"
          }`}
        >
          {playing ? <Square size={9} fill="currentColor" /> : <Play size={10} fill="currentColor" className="ml-px" />}
        </span>
        <span className="sr-only">{t("audio.listen")}</span>
        <span className="w-9 shrink-0 text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500">{where}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-700 dark:text-zinc-200">
          {item.text ? `“${item.text}”` : `${where}–${clockTime(item.end)}`}
        </span>
        <span
          className={`flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10.5px] font-semibold tabular-nums ${item.badgeClassName}`}
        >
          {item.badge}
        </span>
      </button>
      {item.onRemove && (
        <button
          type="button"
          onClick={(e) => {
            // The row goes with the press: keep focus in the list, on its neighbour.
            const row = e.currentTarget.closest("li");
            const neighbour = row?.nextElementSibling ?? row?.previousElementSibling;
            item.onRemove?.();
            requestAnimationFrame(() =>
              neighbour?.querySelector<HTMLElement>(":scope > button:last-child")?.focus()
            );
          }}
          aria-label={t("audio.changes.remove", { time: where })}
          title={t("audio.volume.resetTitle")}
          className={`flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-700 pointer-coarse:size-9 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 ${FOCUS_RING}`}
        >
          <X size={13} aria-hidden />
        </button>
      )}
    </li>
  );
}
