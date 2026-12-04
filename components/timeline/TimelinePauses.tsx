"use client";

import { memo, useMemo, type PointerEvent as ReactPointerEvent } from "react";
import { formatPauseDuration } from "@/lib/insertions";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { RULER_H, SELECTION_INSET, splitSides, WORDBAR_H, type TrackScale } from "./geometry";

/** Narrower than this (px), a pause shows no label. */
const LABEL_MIN_PX = 28;
/** Where the track lane starts inside a pause's block (which starts 5 px into the word lane). */
const TRACK_TOP_PX = WORDBAR_H - 5;

/**
 * The pauses the edit adds, each a block through both lanes where it plays:
 * its length on top, in line with the words, and the room tone it holds as a
 * flat line through the track. Pressing one selects it and puts the playhead
 * in it (holding a touch on it opens its menu); its right edge drags to
 * resize it. A pause split in two (lib/insertionSplit.ts) is one block with
 * the split as a line through it, each half with its own length and edge.
 * While the pointer is on a gap between words (`gap`), or a finger has tapped
 * one, a grip shows there to pull a new pause open.
 */
function TimelinePauses({
  scale,
  scrollLeft,
  width,
  hovered,
  joining,
  gap,
  onResizeDown,
  onOpenDown,
  onBlockDown,
}: {
  scale: TrackScale;
  scrollLeft: number;
  width: number;
  /** The pause under the pointer. */
  hovered: number | null;
  /** A split a menu entry is about to join, by its second half: drawn joined. */
  joining: number | null;
  /** The gap a pause can be pulled open in, original seconds. */
  gap: number | null;
  onResizeDown: (e: ReactPointerEvent, id: number) => void;
  onOpenDown: (e: ReactPointerEvent, point: number) => void;
  /** A press on a pause's block (not its resize edge). */
  onBlockDown: (e: ReactPointerEvent, id: number) => void;
}) {
  const { t } = useI18n();
  const selected = useEditorStore((s) => s.selectedInsertionId);
  const sides = useMemo(() => splitSides(scale.clock), [scale.clock]);
  const { pps } = scale;
  return (
    <>
      {scale.clock.spans.map(({ insertion, start, end }) => {
        if (insertion.fill.kind !== "pause") return null;
        const left = start * pps;
        const w = Math.max(2, (end - start) * pps);
        if (left + w < scrollLeft - 40 || left > scrollLeft + width + 40) return null;
        const active = selected === insertion.id;
        const hover = hovered === insertion.id;
        const label = formatPauseDuration(insertion.duration);
        const side = sides.get(insertion.id);
        // Split: no corners or edge where it meets its other half, whose edge is the split's line (none when it's about to be joined).
        const after = side?.next !== undefined ? "rounded-r-none border-r-0" : "";
        const before = side?.prev !== undefined ? `rounded-l-none ${joining === insertion.id ? "border-l-transparent" : ""}` : "";
        return (
          <div
            key={insertion.id}
            data-tl-interactive
            data-pause={insertion.id}
            role="img"
            aria-label={t("timeline.pause", { duration: label })}
            onPointerDown={(e) => onBlockDown(e, insertion.id)}
            className={`group absolute z-[6] flex cursor-pointer flex-col items-center overflow-hidden rounded-md border transition-[background-color,border-color,box-shadow] duration-150 ease-out ${after} ${before} ${
              active
                ? "border-sky-400 bg-sky-100/90 shadow-[0_0_0_3px_rgba(14,165,233,0.18)] dark:border-sky-400/80 dark:bg-sky-900/45"
                : hover
                  ? "border-sky-300 bg-sky-50 dark:border-sky-500/70 dark:bg-sky-950/60"
                  : "border-sky-200/90 bg-sky-50/80 dark:border-sky-800/80 dark:bg-sky-950/40"
            }`}
            style={{ left, width: w, top: RULER_H + 5, bottom: SELECTION_INSET }}
          >
            <span
              className={`pointer-events-none flex h-[18px] shrink-0 items-center text-[10px] font-medium tabular-nums leading-none text-sky-700 dark:text-sky-300 ${
                w < LABEL_MIN_PX ? "invisible" : ""
              }`}
            >
              {label}
            </span>
            {/* The room tone it holds: flat, through the middle of the track (on through a split). */}
            <span
              className={`pointer-events-none absolute h-px rounded-full bg-sky-400/70 dark:bg-sky-400/50 ${
                side?.prev !== undefined ? "left-0" : "left-1.5"
              } ${side?.next !== undefined ? "right-0" : "right-1.5"}`}
              style={{ top: `calc(${TRACK_TOP_PX}px + (100% - ${TRACK_TOP_PX}px) / 2)` }}
              aria-hidden
            />
            <span
              aria-hidden
              data-tl-interactive
              onPointerDown={(e) => onResizeDown(e, insertion.id)}
              title={t("timeline.pauseResize")}
              className="absolute inset-y-0 right-0 z-10 flex w-2 cursor-ew-resize justify-end pointer-coarse:w-4"
            >
              <span
                className={`my-1.5 w-1 rounded-full bg-sky-500 transition-opacity duration-150 dark:bg-sky-400 ${
                  active || hover ? "opacity-100" : "opacity-0"
                }`}
              />
            </span>
          </div>
        );
      })}
      {gap !== null && <PauseGrip x={scale.x(gap, "before")} onDown={(e) => onOpenDown(e, gap)} />}
    </>
  );
}

/** The grip a pause is pulled open by, on the gap between two words. */
function PauseGrip({ x, onDown }: { x: number; onDown: (e: ReactPointerEvent) => void }) {
  const { t } = useI18n();
  return (
    <div
      data-tl-interactive
      title={t("timeline.pauseGrip")}
      onPointerDown={onDown}
      className="group absolute z-[9] flex w-3.5 -translate-x-1/2 cursor-col-resize touch-none items-center justify-center transition-opacity duration-150 ease-out starting:opacity-0 pointer-coarse:w-9"
      style={{ left: x, top: RULER_H + 3, height: WORDBAR_H - 6 }}
    >
      <span className="h-full w-0.5 rounded-full bg-sky-500/80 dark:bg-sky-400/80" />
      <span className="absolute h-2.5 w-1.5 rounded-full bg-sky-500 shadow-[0_0_0_2px_rgba(255,255,255,0.9)] transition-transform duration-150 group-hover:scale-110 pointer-coarse:h-4 pointer-coarse:w-2.5 dark:bg-sky-400 dark:shadow-[0_0_0_2px_rgba(24,24,27,0.9)]" />
    </div>
  );
}

export default memo(TimelinePauses);
