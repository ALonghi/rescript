"use client";

import type { ClipSegment, SceneBoundary } from "@/lib/types";
import { RULER_H, SELECTION_INSET, spanX, WORDBAR_H, type TrackScale } from "./geometry";
import type { MenuPreview } from "./timelineMenu";

const LANES = { top: RULER_H + 3, bottom: SELECTION_INSET };
/** The cut hatch, stronger than the timeline's own so a preview reads over it. */
const CUT_HATCH =
  "repeating-linear-gradient(135deg, rgba(239,68,68,0.32) 0 2px, transparent 2px 6px)";

/**
 * What the hovered menu entry would do, drawn over the track before it's
 * done: a span about to be cut is hatched red over both lanes, one about to
 * be restored outlined in emerald, a pause about to go struck through, and
 * two clips, or a split pause's or copy's halves, about to be joined
 * outlined as one.
 */
export default function TimelineMenuPreview({
  preview,
  scale,
  clips,
  sceneBoundaries,
}: {
  preview: MenuPreview | null;
  scale: TrackScale;
  clips: ClipSegment[];
  sceneBoundaries: SceneBoundary[];
}) {
  if (!preview) return null;
  const box = "pointer-events-none absolute z-[10] rounded-md transition-opacity duration-100 starting:opacity-0";
  switch (preview.kind) {
    case "cut":
      return (
        <>
          {preview.ranges.map((r) => (
            <div
              key={`${r.start}-${r.end}`}
              className={`${box} bg-red-500/10 outline-1 -outline-offset-1 outline-red-400/90 outline-dashed dark:bg-red-500/15 dark:outline-red-400/80`}
              style={{ ...spanX(scale, r.start, r.end), ...LANES, backgroundImage: CUT_HATCH }}
            />
          ))}
        </>
      );
    case "restore":
      return (
        <>
          {preview.ranges.map((r) => (
            <div
              key={`${r.start}-${r.end}`}
              className={`${box} bg-emerald-400/15 outline-1 -outline-offset-1 outline-emerald-500/90 outline-dashed dark:bg-emerald-400/15 dark:outline-emerald-400/80`}
              style={{ ...spanX(scale, r.start, r.end), ...LANES }}
            />
          ))}
        </>
      );
    case "remove-pause": {
      const span = scale.clock.span(preview.id);
      if (!span) return null;
      return (
        <div
          className={`${box} outline-1 -outline-offset-1 outline-red-400/90 outline-dashed dark:outline-red-400/80`}
          style={{
            left: span.start * scale.pps,
            width: Math.max(2, (span.end - span.start) * scale.pps),
            top: RULER_H + 5,
            bottom: SELECTION_INSET,
            backgroundImage: CUT_HATCH,
          }}
        />
      );
    }
    case "join": {
      const split = sceneBoundaries.find((b) => b.id === preview.id);
      if (!split) return null;
      const left = clips.find((c) => Math.abs(c.end - split.time) < 1e-6);
      const right = clips.find((c) => Math.abs(c.start - split.time) < 1e-6);
      if (!left || !right) return null;
      const span = spanX(scale, left.start, right.end);
      return (
        <div
          className={`${box} rounded-sm bg-indigo-500/10 ring-2 ring-indigo-400/70 dark:bg-indigo-400/10 dark:ring-indigo-300/60`}
          style={{ ...span, top: RULER_H + WORDBAR_H + SELECTION_INSET, bottom: SELECTION_INSET }}
        />
      );
    }
    case "join-insertions": {
      // The halves' blocks, which run through both lanes, as one.
      const first = scale.clock.span(preview.first);
      const second = scale.clock.span(preview.second);
      if (!first || !second) return null;
      return (
        <div
          className={`${box} bg-indigo-500/10 ring-2 ring-indigo-400/70 dark:bg-indigo-400/10 dark:ring-indigo-300/60`}
          style={{ left: first.start * scale.pps, width: Math.max(2, (second.end - first.start) * scale.pps), top: RULER_H + 3, bottom: SELECTION_INSET }}
        />
      );
    }
  }
}
