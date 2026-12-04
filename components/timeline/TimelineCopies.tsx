"use client";

import { memo, useMemo, type PointerEvent as ReactPointerEvent } from "react";
import { isCopy, wordsInRange } from "@/lib/insertions";
import { isNormalRate } from "@/lib/speed";
import { useEditorStore } from "@/lib/store";
import { RULER_H, SELECTION_INSET, WORDBAR_H, MIN_CHIP_PX, splitSides, type TrackScale } from "./geometry";
import { SpeedBadge } from "./TimelineSpeed";

/**
 * The copies the edit plays — duplicates, sections moved, copied to the
 * start — each a block through both lanes where it plays, with the words it
 * plays as chips (the waveform under it is the canvas's). A copy split in
 * two (lib/insertionSplit.ts) is one block with the split as a line through
 * it, each half selected, trimmed and dragged on its own. Presses go through
 * to the track, which selects a copy as a range and drags it to move it;
 * the block's edges drag to trim what it plays from the recording.
 */
function TimelineCopies({
  scale,
  scrollLeft,
  width,
  joining,
  onEdgeDown,
}: {
  scale: TrackScale;
  scrollLeft: number;
  width: number;
  /** A split a menu entry is about to join, by its second half: drawn joined. */
  joining: number | null;
  onEdgeDown: (e: ReactPointerEvent, id: number, edge: "start" | "end") => void;
}) {
  const words = useEditorStore((s) => s.words);
  const timeRange = useEditorStore((s) => s.timeRange);
  const sides = useMemo(() => splitSides(scale.clock), [scale.clock]);
  const { pps } = scale;
  return (
    <>
      {scale.clock.spans.map(({ insertion, start, end }) => {
        if (!isCopy(insertion)) return null;
        const left = start * pps;
        const w = Math.max(2, (end - start) * pps);
        if (left + w < scrollLeft - 40 || left > scrollLeft + width + 40) return null;
        const { fill } = insertion;
        const selected =
          timeRange?.from.kind === "insert" &&
          timeRange.from.id === insertion.id &&
          timeRange.to.kind === "insert" &&
          timeRange.to.id === insertion.id;
        const side = sides.get(insertion.id);
        // Split: no corners or edge where it meets its other half, whose edge is the split's line (none when it's about to be joined).
        const after = side?.next !== undefined ? "rounded-r-none border-r-0" : "";
        const before = side?.prev !== undefined ? `rounded-l-none ${joining === insertion.id ? "border-l-transparent" : ""}` : "";
        // Only the chips in view (a long copy holds many words).
        const visible = wordsInRange(words, fill).filter((word) => {
          const x0 = left + ((word.start - fill.start) / fill.rate) * pps;
          const x1 = left + ((word.end - fill.start) / fill.rate) * pps;
          return x0 < scrollLeft + width + 40 && x1 > scrollLeft - 40;
        });
        return (
          <div
            key={insertion.id}
            data-copy={insertion.id}
            className={`pointer-events-none absolute z-[2] overflow-hidden rounded-md border transition-[border-color,background-color,box-shadow] duration-150 ${after} ${before} ${
              selected
                ? "border-violet-400 bg-violet-100/30 shadow-[0_0_0_3px_rgba(139,92,246,0.16)] dark:border-violet-400/80 dark:bg-violet-900/30"
                : "border-violet-300/80 bg-violet-50/20 dark:border-violet-700/70 dark:bg-violet-950/20"
            }`}
            style={{ left, width: w, top: RULER_H + 3, bottom: SELECTION_INSET }}
          >
            {visible.map((word) => {
              const x = ((word.start - fill.start) / fill.rate) * pps;
              const chip = Math.max(MIN_CHIP_PX, ((Math.min(word.end, fill.end) - Math.max(word.start, fill.start)) / fill.rate) * pps - 1);
              return (
                <span
                  key={word.id}
                  className="absolute flex items-center overflow-hidden rounded-[5px] border border-violet-200/90 bg-white/90 text-[10px] leading-none text-violet-700 dark:border-violet-800/80 dark:bg-zinc-900/85 dark:text-violet-300"
                  style={{ left: Math.max(0, x), width: chip, top: 2, height: WORDBAR_H - 10 }}
                >
                  <span className="min-w-0 flex-1 truncate px-1.5">{word.text}</span>
                </span>
              );
            })}
            {/* A split copy plays at one speed: the badge once, on its first half. */}
            {!isNormalRate(fill.rate) && side?.prev === undefined && (
              <span className="absolute left-1" style={{ top: WORDBAR_H }}>
                <SpeedBadge rate={fill.rate} />
              </span>
            )}
            <CopyEdge side="start" active={selected} onDown={(e) => onEdgeDown(e, insertion.id, "start")} />
            <CopyEdge side="end" active={selected} onDown={(e) => onEdgeDown(e, insertion.id, "end")} />
          </div>
        );
      })}
    </>
  );
}

/** A copy's edge: drags what it plays from the recording, longer or shorter. */
function CopyEdge({ side, active, onDown }: { side: "start" | "end"; active: boolean; onDown: (e: ReactPointerEvent) => void }) {
  const start = side === "start";
  return (
    <span
      data-tl-interactive
      onPointerDown={onDown}
      className={`group pointer-events-auto absolute inset-y-0 z-10 flex w-2 cursor-ew-resize touch-none pointer-coarse:w-4 ${start ? "left-0 justify-start" : "right-0 justify-end"}`}
    >
      <span
        className={`my-1.5 w-1 rounded-full bg-violet-500 transition-opacity duration-150 dark:bg-violet-400 ${
          active ? "opacity-100" : "opacity-0 group-hover:opacity-100"
        }`}
      />
    </span>
  );
}

export default memo(TimelineCopies);
