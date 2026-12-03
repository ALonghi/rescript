"use client";

import { memo } from "react";
import { Gauge } from "lucide-react";
import { formatRate, isNormalRate } from "@/lib/speed";
import { useEditorStore } from "@/lib/store";
import { RULER_H, WORDBAR_H, type TrackScale } from "./geometry";

/** A stretch's speed, small, where it starts. */
export function SpeedBadge({ rate, className = "" }: { rate: number; className?: string }) {
  return (
    <span
      className={`pointer-events-none flex h-4 items-center gap-0.5 rounded-full bg-white/90 pr-1.5 pl-1 text-[9.5px] font-semibold tabular-nums leading-none text-amber-700 shadow-sm ring-1 ring-amber-300/80 dark:bg-zinc-900/90 dark:text-amber-300 dark:ring-amber-700/70 ${className}`}
    >
      <Gauge size={9} aria-hidden strokeWidth={2.5} />
      {formatRate(rate)}
    </span>
  );
}

/**
 * The stretches of the recording played faster or slower: a thin line along
 * the top of the track where each one runs, and its speed where it starts.
 * (A copy's own speed is on the copy: ./TimelineCopies.tsx.)
 */
function TimelineSpeed({ scale, scrollLeft, width }: { scale: TrackScale; scrollLeft: number; width: number }) {
  const regions = useEditorStore((s) => s.speedRegions);
  return (
    <>
      {regions.map((r) => {
        if (isNormalRate(r.rate)) return null;
        const left = scale.x(r.start, "after");
        const w = Math.max(2, scale.x(r.end, "before") - left);
        if (left + w < scrollLeft - 60 || left > scrollLeft + width + 60) return null;
        return (
          <div
            key={r.id}
            aria-hidden
            className="pointer-events-none absolute z-[4]"
            style={{ left, width: w, top: RULER_H + WORDBAR_H }}
          >
            <span className="absolute inset-x-0 top-0 h-0.5 rounded-full bg-amber-400/80 dark:bg-amber-500/70" />
            <SpeedBadge rate={r.rate} className="absolute top-1.5 left-1" />
          </div>
        );
      })}
    </>
  );
}

export default memo(TimelineSpeed);
