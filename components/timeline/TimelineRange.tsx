"use client";

import { memo, type PointerEvent as ReactPointerEvent } from "react";
import { useEditorStore } from "@/lib/store";
import { coversInsertion, rangeTrack } from "@/lib/trackRange";
import { RULER_H, type TrackScale } from "./geometry";
import type { MoveGhost } from "./useTimelinePointer";

/**
 * The selected range over the track: a band through every lane, its span
 * marked on the ruler, and a bracket at each end that drags to change it —
 * except on a pause or a copy selected whole, whose own edges are there and
 * resize or trim it (./TimelinePauses.tsx, ./TimelineCopies.tsx). While the
 * selection is dragged to move it, it dims where it is, a ghost of it follows
 * the pointer, and a line shows where it would land.
 */
function TimelineRange({
  scale,
  ghost,
  onEdgeDown,
}: {
  scale: TrackScale;
  ghost: MoveGhost | null;
  onEdgeDown: (e: ReactPointerEvent, edge: "start" | "end") => void;
}) {
  const timeRange = useEditorStore((s) => s.timeRange);
  // A pause or copy selected whole: its own edges are there, so no bracket over them.
  const whole = useEditorStore((s) => !!s.timeRange && s.insertions.some((i) => coversInsertion(s.timeRange!, i)));
  const span = timeRange ? rangeTrack(scale.clock, timeRange) : null;
  const left = span ? span.start * scale.pps : 0;
  const width = span ? Math.max(1, (span.end - span.start) * scale.pps) : 0;
  return (
    <>
      {span && (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute top-0 z-[5] bg-indigo-500/20 dark:bg-indigo-400/25"
            style={{ left, width, height: RULER_H }}
          />
          <div
            aria-hidden
            className={`pointer-events-none absolute bottom-0 z-[1] rounded-[3px] bg-indigo-500/[0.07] ring-1 ring-inset ring-indigo-500/45 transition-opacity duration-150 dark:bg-indigo-400/[0.09] dark:ring-indigo-400/45 ${
              ghost ? "opacity-40" : ""
            }`}
            style={{ left, width, top: RULER_H }}
          />
          {!whole && (
            <>
              <RangeEdge x={left} side="start" onDown={(e) => onEdgeDown(e, "start")} />
              <RangeEdge x={left + width} side="end" onDown={(e) => onEdgeDown(e, "end")} />
            </>
          )}
        </>
      )}
      {ghost && (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-1 z-[12] rounded-md bg-indigo-500/15 shadow-lg shadow-indigo-900/15 ring-1 ring-indigo-500/70 dark:bg-indigo-400/20 dark:shadow-black/40 dark:ring-indigo-300/70"
            style={{ left: ghost.left, width: ghost.width, top: RULER_H + 2 }}
          />
          {ghost.target !== null && (
            <div
              aria-hidden
              className="pointer-events-none absolute top-0 bottom-0 z-[13] w-0.5 -translate-x-1/2 rounded-full bg-indigo-500 shadow-[0_0_0_3px_rgba(99,102,241,0.22)] transition-[left] duration-75 ease-out motion-reduce:transition-none dark:bg-indigo-400"
              style={{ left: ghost.target }}
            >
              <span className="absolute -top-px left-1/2 h-2 w-2.5 -translate-x-1/2 rounded-b-sm bg-indigo-500 dark:bg-indigo-400" />
            </div>
          )}
        </>
      )}
    </>
  );
}

/** A bracket at one end of the range: drags that end. */
function RangeEdge({ x, side, onDown }: { x: number; side: "start" | "end"; onDown: (e: ReactPointerEvent) => void }) {
  const start = side === "start";
  return (
    <div
      data-tl-interactive
      onPointerDown={onDown}
      className="group absolute top-0 bottom-0 z-[9] w-3 -translate-x-1/2 cursor-ew-resize touch-none pointer-coarse:w-6"
      style={{ left: x }}
    >
      <span className="absolute top-0 bottom-0 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-indigo-500 transition-[width] duration-100 group-hover:w-[3px] dark:bg-indigo-400" />
      {/* The bracket's foot on the ruler, turned inward. */}
      <span
        className={`absolute top-0 h-[7px] w-[7px] bg-indigo-500 dark:bg-indigo-400 ${
          start ? "left-1/2 rounded-br-[3px]" : "right-1/2 rounded-bl-[3px]"
        }`}
      />
    </div>
  );
}

export default memo(TimelineRange);
